#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend tests: the real automations.js against test/fake-helper.js and a fake /proc tree.
// Plain node, no dependencies; run on the car's Node 8.16.2 by scripts/test-all.js.
'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake-helper.js');
const FAKE_CAR = path.join(__dirname, 'fake-car-helper.js');
const workerCount = require('./jobs').workerCount;
// The service's version, as the decision log's "service start" line names it; read so a release edits no test.
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'component.json'), 'utf8')).version;
const VERSION_RE = VERSION.replace(/\./g, '\\.');
const TIMING = JSON.stringify({ backoffMinMs: 100, backoffMaxMs: 400, stableMs: 5000, errorAfter: 3, stopTimeoutMs: 500 });

// The fake car runs CAR_SPEED times faster than the real one: these tests check easy exit's wiring, and its behaviour
// at the car's own speeds is the core seam's (test/easy-exit/). The round trip and the module's reaction shrink with
// it (actMs stays half of udsMs), so the backend's first STOP, planned at the real speeds until it has measured the
// seat's, still lands within 10 counts on an idle machine (at 3 it doesn't: a return on a fresh helper ends 12-14
// counts past); a test checks where a real move ended only within MOVE_END_SLACK. Kept:
// watchdogMs (motion.js plans its resends on the module's 3 s stop), and shadow mode's virtual car (shadow.js's own
// defaults), and the signals' repeat periods (a repeat changes nothing). What a faster car doesn't shorten, because
// the backend times it: motion.js's settleMs 300 + confirmMs 200 after each STOP, startGraceMs 400 + speedWindowMs 300
// before a live speed, staggerMs 600; the Comfort and hook polls (100 ms here) and the 100 ms broadcast coalescing.
const CAR_SPEED = 2;
// counts: how far from its target a real move of the fake seat may end. Under load a STOP lands late and the seat
// runs on past the 10 counts it ends within when idle. A quarter of the 200-count exit, so a move that
// went nowhere or the wrong way still fails.
const MOVE_END_SLACK = 50;
const SIM_DEFAULTS = require('./easy-exit/sim-car').DEFAULTS;
// FAKE_CAR_OPTS for the fast car; extra goes over it as given (not scaled), its rates axis by axis.
function carOpts(extra) {
  const rates = {};
  Object.keys(SIM_DEFAULTS.rates).forEach((a) => { rates[a] = SIM_DEFAULTS.rates[a].map((r) => r * CAR_SPEED); });
  const o = { rates: rates, udsMs: Math.round(SIM_DEFAULTS.udsMs / CAR_SPEED), actMs: Math.round(SIM_DEFAULTS.actMs / CAR_SPEED),
    startMs: Math.round(SIM_DEFAULTS.startMs / CAR_SPEED) };
  extra = extra || {};
  Object.assign(o, extra, { rates: Object.assign(o.rates, extra.rates) });
  return JSON.stringify(o);
}

let passed = 0;
const failures = [];   // '<name> [<first line of the error>]', repeated on the last line so a run cut with tail keeps them
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'automations-test-')); }
function rmrf(p) {
  if (!fs.existsSync(p)) return;
  if (fs.lstatSync(p).isDirectory()) { fs.readdirSync(p).forEach((f) => rmrf(path.join(p, f))); fs.rmdirSync(p); }
  else fs.unlinkSync(p);
}
// copies a test's tmpdir (regular files only: the socket is skipped) for AUTOMATIONS_TEST_KEEP
function copyFiles(from, to) {
  fs.mkdirSync(to);
  fs.readdirSync(from).forEach((f) => {
    const s = fs.lstatSync(path.join(from, f));
    if (s.isDirectory()) copyFiles(path.join(from, f), path.join(to, f));
    else if (s.isFile()) fs.writeFileSync(path.join(to, f), fs.readFileSync(path.join(from, f)));
  });
}
// AUTOMATIONS_TEST_KEEP=<folder>: a failed test's tmpdir (helper, car and decision logs, state files) and its whole
// backend output (backend.out) are copied to <folder>/<name>-<pid>, for flake hunts; the FAIL lines name the copy
function keepFailed(name, dir, out) {
  const keep = process.env.AUTOMATIONS_TEST_KEEP;
  if (!keep) return null;
  try {
    const to = path.join(keep, name.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 60) + '-' + process.pid + '-' + Date.now());
    copyFiles(dir, to);
    fs.writeFileSync(path.join(to, 'backend.out'), out);
    return to;
  } catch (e) { return 'not kept (' + e.message + ')'; }
}

// A fake /proc with an HMI (pid 1234) whose maps list the hook or not, and an unrelated process.
function fakeProc(dir, hmi) {
  const proc = path.join(dir, 'proc');
  fs.mkdirSync(proc);
  fs.mkdirSync(path.join(proc, '1'));
  fs.writeFileSync(path.join(proc, '1', 'comm'), 'systemd\n');
  fs.writeFileSync(path.join(proc, 'self'), '');
  if (hmi) {
    fs.mkdirSync(path.join(proc, '1234'));
    fs.writeFileSync(path.join(proc, '1234', 'comm'), 'HmiMain3D\n');
    setMaps(proc, hmi === 'hook');
  }
  return proc;
}
// version: the hook's, as the Store's folder names it (null: a path with no version in it)
function setMaps(proc, withHook, version) {
  const lines = ['7f0000000000-7f0000001000 r-xp 00000000 b3:07 12 /var/opt/mgu-inputgate/versions/1.2.1/mgu-inputgate.so'];
  if (withHook) lines.push('7f0000002000-7f0000003000 r-xp 00000000 b3:0a 34 /var/opt/automations-roller-hook/' +
    (version === null ? '' : 'versions/' + (version || '0.1.0') + '/') + 'libroller-remap-hook.so');
  fs.writeFileSync(path.join(proc, '1234', 'maps'), lines.join('\n') + '\n');
}

class Backend {
  constructor(opts) {
    this.dir = opts.dir;
    this.sock = path.join(this.dir, 'run', 'automations', 'ctl.sock');
    this.settings = path.join(this.dir, 'var', 'settings.json');
    this.modeFile = path.join(this.dir, 'mode');
    this.helperLog = path.join(this.dir, 'helper.log');
    this.flag = path.join(this.dir, 'var', 'hook-disabled');
    this.eeState = path.join(this.dir, 'var', 'easy-exit.json');
    this.eeShadowState = path.join(this.dir, 'var', 'easy-exit-shadow.json');
    this.eeLog = path.join(this.dir, 'var', 'easy-exit.log');
    this.carCtl = path.join(this.dir, 'car-ctl');
    this.carState = path.join(this.dir, 'car-state.json');
    this.carLog = path.join(this.dir, 'car.log');
    this.carReqLog = path.join(this.dir, 'car-req.log');
    this.comfortDir = path.join(this.dir, 'iteriodev-comfort');   // absent: Comfort not installed
    this.proc = opts.proc;
    this.helper = FAKE;
    this.out = '';
    this.nodeArgs = null;
    this.carOpts = carOpts();
  }
  mode(m) { fs.writeFileSync(this.modeFile, m); }
  start() {
    const env = Object.assign({}, process.env, {
      AUTOMATIONS_SOCKET: this.sock, AUTOMATIONS_SETTINGS: this.settings, AUTOMATIONS_HELPER: this.helper, AUTOMATIONS_HOOK_FLAG: this.flag,
      AUTOMATIONS_PROC: this.proc, AUTOMATIONS_HOOK_POLL_MS: '100', AUTOMATIONS_TIMING: TIMING,
      FAKE_HELPER_MODE_FILE: this.modeFile, FAKE_HELPER_LOG: this.helperLog,
      AUTOMATIONS_EASY_EXIT_HELPER: FAKE_CAR, AUTOMATIONS_EASY_EXIT_STATE: this.eeState,
      AUTOMATIONS_EASY_EXIT_SHADOW_STATE: this.eeShadowState, AUTOMATIONS_EASY_EXIT_LOG: this.eeLog,
      AUTOMATIONS_COMFORT_DATA: path.join(this.comfortDir, 'data.json'), AUTOMATIONS_COMFORT_POLL_MS: '100',
      FAKE_CAR_CTL: this.carCtl, FAKE_CAR_STATE: this.carState, FAKE_CAR_LOG: this.carLog,
      FAKE_CAR_REQUEST_LOG: this.carReqLog, FAKE_CAR_OPTS: this.carOpts,
    });
    this.p = childProcess.spawn(process.execPath, this.nodeArgs || [path.join(ROOT, 'automations.js')],
      { env: env, stdio: ['ignore', 'ignore', 'pipe'] });
    this.p.stderr.on('data', (d) => { this.out += d; });
    this.exited = new Promise((r) => this.p.on('exit', (code, sig) => r({ code: code, sig: sig })));
    return waitFor(() => fs.existsSync(this.sock), 'socket appears').then(() => this.accepting());
  }
  // The socket file exists from bind() on, a moment before the server listens: wait until a connection is taken.
  async accepting() {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const ok = await new Promise((resolve) => {
        const c = net.connect(this.sock);
        c.on('connect', () => { c.destroy(); resolve(true); });
        c.on('error', () => resolve(false));
      });
      if (ok) return;
      await sleep(20);
    }
    throw new Error('timed out waiting: the backend accepts connections');
  }
  // The fake car (test/fake-car-helper.js): set({ cond, gear, speedKmh, beltDR, doorDR, remoteStart, ... }) changes
  // it; car() is what it last wrote.
  // Comfort's data file as Comfort writes it (one line, temp file + rename): an object, or a string as is; null
  // removes it (the folder stays: Comfort installed)
  comfort(data) {
    if (!fs.existsSync(this.comfortDir)) fs.mkdirSync(this.comfortDir);
    const file = path.join(this.comfortDir, 'data.json');
    if (data === null) { try { fs.unlinkSync(file); } catch (e) { /* none */ } return; }
    fs.writeFileSync(file + '.tmp', typeof data === 'string' ? data : JSON.stringify(data));
    fs.renameSync(file + '.tmp', file);
  }
  setCar(patch) { fs.appendFileSync(this.carCtl, JSON.stringify({ set: patch }) + '\n'); }
  driveTo(axis, to) { fs.appendFileSync(this.carCtl, JSON.stringify({ driveTo: { axis: axis, to: to } }) + '\n'); }
  car() { try { return JSON.parse(fs.readFileSync(this.carState, 'utf8')); } catch (e) { return null; } }
  requests() {
    try { return fs.readFileSync(this.carReqLog, 'utf8').split('\n').filter(Boolean); } catch (e) { return []; }
  }
  decisionLog() {
    try { return fs.readFileSync(this.eeLog, 'utf8'); } catch (e) { return ''; }
  }
  // The decision log's length now, for heard() to look only past it.
  logMark() { return this.decisionLog().length; }
  // Resolves once the decision log has text past mark (a signal the backend heard).
  heard(mark, text, what, ms) {
    return waitFor(() => this.decisionLog().slice(mark).indexOf(text) >= 0, what, ms || 3000);
  }
  // Resolves once no motor of the fake car runs.
  stopped(what, ms) { return waitFor(() => { const c = this.car(); return !!c && c.motors.length === 0; }, what, ms || 3000); }
  helperPids(kind, log) {
    let s = '';
    try { s = fs.readFileSync(log || this.helperLog, 'utf8'); } catch (e) { return []; }
    return s.split('\n').filter((l) => l.indexOf(kind + ' ') === 0).map((l) => parseInt(l.split(' ')[1], 10));
  }
  stop() {
    if (this.p.exitCode !== null || this.p.signalCode !== null) return this.exited;
    this.p.kill('SIGTERM');
    return this.exited;
  }
}

async function waitFor(fn, what, ms) {
  const end = Date.now() + (ms || 5000);
  while (Date.now() < end) { if (fn()) return; await sleep(20); }
  throw new Error('timed out waiting: ' + what);
}

class Client {
  constructor(sock) {
    this.lines = [];
    this.buf = '';
    this.c = net.connect(sock);
    this.c.setEncoding('utf8');
    this.c.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) { this.lines.push(JSON.parse(this.buf.slice(0, i))); this.buf = this.buf.slice(i + 1); }
    });
    this.closed = new Promise((r) => this.c.on('close', r));
    this.c.on('error', () => {});
  }
  send(o) { this.c.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\n'); }
  states() { return this.lines.filter((l) => l.state).map((l) => l.state); }
  last() { const s = this.states(); return s[s.length - 1]; }
  // Waits until the state sent on connect has arrived: at least one state, not exactly one. A startup broadcast can
  // come in the same read (on Node 8 under load it does), and the count goes from 0 to 2 between two polls. Both
  // carry the state as it is then, so last() is the current state either way.
  waitFirstState(what) { return waitFor(() => this.states().length >= 1, what || 'first state'); }
  async waitStatus(status, ms) {
    await waitFor(() => { const l = this.last(); return l && l.rollerRemap.status === status; }, 'status ' + status, ms);
    return this.last();
  }
  async reply(id) {
    await waitFor(() => this.lines.some((l) => l.id === id && 'ok' in l), 'reply ' + id);
    return this.lines.filter((l) => l.id === id && 'ok' in l)[0];
  }
  end() { this.c.end(); }
}

function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }
// SIGKILLs a process if it still runs; one that exits first (ESRCH) is fine, any other error throws.
function killIfAlive(pid) {
  try { process.kill(pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
}

const tests = [];
function test(name, fn, timeout) { tests.push({ name: name, fn: fn, timeout: timeout }); }

test('first start: state sent on connect, roller off at medium, socket mode 0666', async (t) => {
  await t.b.start();
  // the server chmods right after listen: start() may see the socket a moment before
  await waitFor(() => (fs.statSync(t.b.sock).mode & 0o777) === 0o666, 'socket mode 0666');
  const c = t.client();
  await c.waitFirstState();
  assert.deepStrictEqual(c.last(), { version: 1, master: { enabled: true, hookLoaded: true, restartNeeded: false }, rollerRemap: { enabled: false, status: 'off', detail: '', acceleration: 'medium', accelerationApplied: null, doubleSteps: false, pressMutes: false, pressSupported: false },
    easyExit: { enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true, shadow: false,
      passenger: { enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true } } });
  assert.ok(!fs.existsSync(t.b.flag), 'no flag file');
  assert.deepStrictEqual(t.b.helperPids('start'), []);
  assert.ok(!fs.existsSync(t.b.settings), 'defaults are not written until something is set');
});

test('version-1 settings: low becomes medium, medium and high become medium, a missing enabled stays on (0.1.1 default)', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  const cases = [
    [{ version: 1, master: { enabled: true }, rollerRemap: { enabled: false, acceleration: 'low' } }, 'off', 'medium'],
    [{ version: 1, master: { enabled: true }, rollerRemap: { enabled: false, acceleration: 'high' } }, 'off', 'medium'],
    [{ version: 1, master: { enabled: true }, rollerRemap: { acceleration: 'medium' } }, 'active', 'medium'],
    [{ version: 1, rollerRemap: { enabled: true, acceleration: 'off' } }, 'active', 'off'],
    [{ master: { enabled: true } }, 'active', 'medium']
  ];
  for (const [file, status, level] of cases) {
    fs.writeFileSync(t.b.settings, JSON.stringify(file));
    await t.b.start();
    const c = t.client();
    await c.waitStatus(status);
    assert.strictEqual(c.last().rollerRemap.acceleration, level, JSON.stringify(file));
    if (status === 'off') assert.deepStrictEqual(t.b.helperPids('start'), [], 'a saved off stays off');
    c.send({ cmd: 'set', id: 1, feature: 'master', enabled: true });
    await c.reply(1);
    await t.b.stop();
  }
  // a set writes version 2 and the migrated level
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 1, rollerRemap: { enabled: false, acceleration: 'low' } }));
  await t.b.start();
  const d = t.client();
  await d.waitStatus('off');
  d.send({ cmd: 'set', id: 2, feature: 'rollerRemap', enabled: true });
  await d.waitStatus('active');
  const saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8'));
  assert.deepStrictEqual([saved.version, saved.rollerRemap], [4, { enabled: true, acceleration: 'medium', doubleSteps: false, pressMutes: false }]);
  assert.ok(/^args \d+ --accel medium --control-stdin$/m.test(fs.readFileSync(t.b.helperLog, 'utf8')));
  await t.b.stop();
  // version 2: low is the new low, and a missing enabled is the default (off)
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 2, rollerRemap: { acceleration: 'low' } }));
  await t.b.start();
  const e = t.client();
  await e.waitStatus('off');
  assert.strictEqual(e.last().rollerRemap.acceleration, 'low');
});

test('set on: ok reply, starting then active; setting saved atomically', async (t) => {
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 7, feature: 'rollerRemap', enabled: true });
  assert.deepStrictEqual(await t.c(c).reply(7), { ok: true, id: 7 });
  await c.waitStatus('active');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).rollerRemap, { enabled: true, acceleration: 'medium', doubleSteps: false, pressMutes: false });
  assert.deepStrictEqual(fs.readdirSync(path.dirname(t.b.settings)).sort(), ['roller.log', 'settings.json']);
  assert.strictEqual(t.b.helperPids('start').length, 1);
});

test('a second client gets the change too; get sends state then reply; id optional', async (t) => {
  await t.b.start();
  const a = t.client();
  const b = t.client();
  await waitFor(() => a.states().length && b.states().length, 'first states');
  a.send({ cmd: 'set', feature: 'rollerRemap', enabled: true });
  await waitFor(() => a.lines.some((l) => l.ok === true && !('id' in l)), 'reply without id');
  await b.waitStatus('active');
  const n = b.lines.length;
  b.send({ cmd: 'get', id: 'x' });
  await b.reply('x');
  assert.ok(b.lines[n].state, 'state before the reply');
  assert.deepStrictEqual(b.lines[n + 1], { ok: true, id: 'x' });
});

test('setting persists across restarts; restart with it on starts the helper', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 1, rollerRemap: { enabled: true }, future: { x: 1 } }));
  await t.b.start();
  const c = t.client();
  await c.waitStatus('active');
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: false });
  await c.waitStatus('off');
  const saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8'));
  assert.deepStrictEqual(saved.future, { x: 1 }, 'unknown fields kept');
  assert.strictEqual(saved.rollerRemap.enabled, false);
});

test('a corrupt settings file means defaults (off at medium), no crash', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.settings, '{"rollerRemap": ');
  await t.b.start();
  const c = t.client();
  await c.waitStatus('off');
  assert.strictEqual(c.last().rollerRemap.acceleration, 'medium');
});

test('set off stops the helper with SIGTERM; same value again is ok', async (t) => {
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  await c.waitStatus('active');
  const pid = t.b.helperPids('start')[0];
  c.send({ cmd: 'set', id: 2, feature: 'rollerRemap', enabled: false });
  await c.waitStatus('off');
  await waitFor(() => !alive(pid), 'helper gone');
  assert.deepStrictEqual(t.b.helperPids('term'), [pid]);
  c.send({ cmd: 'set', id: 3, feature: 'rollerRemap', enabled: false });
  assert.deepStrictEqual(await c.reply(3), { ok: true, id: 3 });
});

test('quick off/on: one helper ends up running', async (t) => {
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  await c.waitStatus('active');
  c.send({ cmd: 'set', id: 2, feature: 'rollerRemap', enabled: false });
  c.send({ cmd: 'set', id: 3, feature: 'rollerRemap', enabled: true });
  await c.reply(3);
  await sleep(500);   // negative: no second helper is left running
  await c.waitStatus('active');
  const running = t.b.helperPids('start').filter(alive);
  assert.strictEqual(running.length, 1);
});

test('helper waiting for the AudioManager: starting; flapping: starting then active again', async (t) => {
  t.b.mode('wait');
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  await c.waitStatus('starting');
  await sleep(300);   // negative: the status stays starting while the helper waits for the AudioManager
  assert.strictEqual(c.last().rollerRemap.status, 'starting');
  c.send({ cmd: 'set', id: 2, feature: 'rollerRemap', enabled: false });
  await c.waitStatus('off');
  t.b.mode('flap');
  c.send({ cmd: 'set', id: 3, feature: 'rollerRemap', enabled: true });
  await c.waitStatus('active');
  await c.waitStatus('starting');
  await c.waitStatus('active');
});

test('helper keeps crashing: restarted with backoff, then error with the reason; recovers', async (t) => {
  t.b.mode('crash');
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  const s = await c.waitStatus('error');
  assert.ok(/exit code 1: vsomeip init failed/.test(s.rollerRemap.detail), s.rollerRemap.detail);
  assert.ok(t.b.helperPids('start').length >= 3);
  t.b.mode('ok');
  await c.waitStatus('active', 3000);
  assert.strictEqual(c.last().rollerRemap.detail, '');
});

test('roller log: the guard\'s lines and the helper\'s phases, with their time, beside the settings; kept across a ' +
  'backend restart', async (t) => {
  const file = path.join(t.dir, 'var', 'roller.log');
  const read = () => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; } };
  const T = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z ';
  t.b.mode('guard');
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  await waitFor(() => /turn limited/.test(read()), 'the limited turn in roller.log');
  let lines = read().split('\n').filter(Boolean);
  assert.ok(new RegExp('^' + T + 'helper: starting \\(pid \\d+\\)$').test(lines[0]), lines.join('\n'));
  assert.ok(new RegExp('^' + T + 'roller-remap-helper: turn ignored: value 0xff \\(\\+128 click\\(s\\)\\), more than 10$')
    .test(lines[1]), lines.join('\n'));
  assert.ok(new RegExp('^' + T + 'roller-remap-helper: turn limited: \\+4 click\\(s\\) passed as \\+1, upward burst; ' +
    '2 more not logged$').test(lines[2]), lines.join('\n'));
  assert.strictEqual(lines.length, 3, 'nothing else of the helper\'s: ' + lines.join('\n'));
  c.end();
  await t.b.stop();
  lines = read().split('\n').filter(Boolean);
  assert.ok(new RegExp('^' + T + 'helper: stopped \\(').test(lines[3]), lines.join('\n'));
  // a crashing helper after the restart: its backoff, after the earlier lines
  t.b.mode('crash');
  t.b.out = '';
  await t.b.start();
  await waitFor(() => /helper: backoff/.test(read()), 'a backoff line in roller.log');
  lines = read().split('\n').filter(Boolean);
  assert.ok(/turn ignored/.test(lines[1]) && /turn limited/.test(lines[2]), 'the earlier lines are kept: ' + lines.join('\n'));
  const back = lines.filter((l) => /helper: backoff/.test(l))[0];
  assert.ok(new RegExp('^' + T + 'helper: backoff \\(helper exit code 1: vsomeip init failed; restart in \\d+ ms, ' +
    'failure 1\\)$').test(back), back);
});

test('missing helper binary: error, no crash of the backend', async (t) => {
  t.b.helper = path.join(t.dir, 'no-such-helper');
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  const s = await c.waitStatus('error');
  assert.ok(/ENOENT/.test(s.rollerRemap.detail), s.rollerRemap.detail);
});

test('no-hook when the HMI maps lack the hook; active once it is there; no HMI at all is no-hook', async (t) => {
  setMaps(t.proc, false);
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  const s = await c.waitStatus('no-hook');
  assert.ok(/pid 1234/.test(s.rollerRemap.detail));
  await waitFor(() => t.b.helperPids('start').length === 1, 'helper runs anyway');
  setMaps(t.proc, true);
  await c.waitStatus('active');
  rmrf(path.join(t.proc, '1234'));
  const s2 = await c.waitStatus('no-hook');
  assert.strictEqual(s2.rollerRemap.detail, 'HMI process not found');
});

test('protocol errors: unknown command, unknown feature, bad enabled, not JSON; connection stays open', async (t) => {
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'reboot', id: 1 });
  c.send({ cmd: 'set', id: 2, feature: 'nope', enabled: true });
  c.send({ cmd: 'set', id: 3, feature: 'rollerRemap', enabled: 'yes' });
  c.send('this is not json');
  c.send('[1,2]');
  c.send({ cmd: 'get', id: 4 });
  assert.deepStrictEqual(await c.reply(1), { ok: false, id: 1, error: 'unknown command' });
  assert.deepStrictEqual(await c.reply(2), { ok: false, id: 2, error: 'unknown feature' });
  assert.strictEqual((await c.reply(3)).ok, false);
  assert.deepStrictEqual(await c.reply(4), { ok: true, id: 4 });
  assert.ok(/not JSON/.test(t.b.out));
});

test('broadcasts are coalesced (at most one per 100 ms)', async (t) => {
  t.b.mode('wait');
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  const before = c.states().length;   // the state on connect, and a startup broadcast if it came with it
  const t0 = Date.now();
  for (let i = 0; i < 10; i++) c.send({ cmd: 'set', feature: 'rollerRemap', enabled: i % 2 === 0 });
  await sleep(450);   // deliberate: wait one window so the coalesced broadcasts are counted over it
  const n = c.states().length - before;
  assert.ok(n >= 1 && n <= Math.ceil((Date.now() - t0) / 100) + 1, n + ' broadcasts');
});

test('SIGTERM: helper stopped first, socket removed, exit 0', async (t) => {
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  await c.waitStatus('active');
  const pid = t.b.helperPids('start')[0];
  const r = await t.b.stop();
  assert.deepStrictEqual(r, { code: 0, sig: null });
  assert.ok(!alive(pid), 'helper gone');
  assert.ok(!fs.existsSync(t.b.sock), 'socket removed');
});

test('SIGTERM with a helper that ignores it: SIGKILL after the stop timeout, exit 0', async (t) => {
  t.b.mode('stubborn');
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  await c.waitStatus('active');
  const pid = t.b.helperPids('start')[0];
  const t0 = Date.now();
  const r = await t.b.stop();
  assert.strictEqual(r.code, 0);
  assert.ok(Date.now() - t0 >= 400, 'waited for the stop timeout');
  assert.ok(!alive(pid), 'helper killed');
});

test('master off: helper stopped, then flag written; status master-off with the kept setting', async (t) => {
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  await c.waitStatus('active');
  const pid = t.b.helperPids('start')[0];
  c.send({ cmd: 'set', id: 2, feature: 'master', enabled: false });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  const s = await c.waitStatus('master-off');
  assert.strictEqual(s.rollerRemap.enabled, true, 'feature setting kept');
  await waitFor(() => !alive(pid) && fs.existsSync(t.b.flag), 'helper gone and flag written');
  assert.deepStrictEqual(t.b.helperPids('term'), [pid]);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(t.b.flag)).sort(), ['hook-disabled', 'roller.log', 'settings.json']);
  const saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8'));
  assert.deepStrictEqual([saved.master.enabled, saved.rollerRemap.enabled], [false, true]);
  await waitFor(() => c.last().master.enabled === false, 'master off in the state');
  assert.deepStrictEqual(c.last().master, { enabled: false, hookLoaded: true, restartNeeded: false }, 'off with the hook loaded needs no restart (it passes everything on)');
});

test('master off refuses feature sets; master on removes the flag and restarts the helper', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 1, master: { enabled: false }, rollerRemap: { enabled: true } }));
  await t.b.start();
  const c = t.client();
  await c.waitStatus('master-off');
  await waitFor(() => fs.existsSync(t.b.flag), 'flag written at start while master is off');
  assert.deepStrictEqual(t.b.helperPids('start'), []);
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: false });
  assert.deepStrictEqual(await c.reply(1), { ok: false, id: 1, error: 'master off' });
  c.send({ cmd: 'set', id: 2, feature: 'master', enabled: false });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  c.send({ cmd: 'set', id: 3, feature: 'master', enabled: true });
  assert.deepStrictEqual(await c.reply(3), { ok: true, id: 3 });
  await c.waitStatus('active');
  assert.ok(!fs.existsSync(t.b.flag), 'flag removed');
  assert.strictEqual(t.b.helperPids('start').length, 1);
  assert.deepStrictEqual(c.last().master, { enabled: true, hookLoaded: true, restartNeeded: false });
});

test('restartNeeded only while on and the hook is not loaded', async (t) => {
  setMaps(t.proc, false);
  await t.b.start();
  const c = t.client();
  await waitFor(() => c.last() && c.last().master.restartNeeded === true, 'on, hook not loaded');
  assert.deepStrictEqual(c.last().master, { enabled: true, hookLoaded: false, restartNeeded: true });
  setMaps(t.proc, true);
  await waitFor(() => c.last().master.restartNeeded === false, 'on, hook loaded');
  c.send({ cmd: 'set', id: 1, feature: 'master', enabled: false });
  await waitFor(() => c.last().master.enabled === false, 'off, hook loaded');
  assert.deepStrictEqual(c.last().master, { enabled: false, hookLoaded: true, restartNeeded: false });
  setMaps(t.proc, false);
  await waitFor(() => c.last().master.hookLoaded === false, 'off, hook gone');
  assert.deepStrictEqual(c.last().master, { enabled: false, hookLoaded: false, restartNeeded: false });
});

test('a settings file from before the master switch reads as master on', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 1, rollerRemap: { enabled: true } }));
  await t.b.start();
  const c = t.client();
  const s = await c.waitStatus('active');
  assert.strictEqual(s.master.enabled, true);
  assert.ok(!fs.existsSync(t.b.flag));
});

test('acceleration: default medium, passed to the helper at start and confirmed back', async (t) => {
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  await c.waitStatus('active');
  await waitFor(() => c.last().rollerRemap.accelerationApplied === 'medium', 'applied medium');
  assert.strictEqual(c.last().rollerRemap.acceleration, 'medium');
  assert.ok(/^args \d+ --accel medium --control-stdin$/m.test(fs.readFileSync(t.b.helperLog, 'utf8')));
});

test('acceleration: set live goes to the running helper (no restart), saved, confirmed', async (t) => {
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true });
  await c.waitStatus('active');
  const pid = t.b.helperPids('start')[0];
  c.send({ cmd: 'set', id: 2, feature: 'rollerRemap', acceleration: 'low' });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  await waitFor(() => c.last().rollerRemap.acceleration === 'low' && c.last().rollerRemap.accelerationApplied === 'low', 'low applied');
  assert.ok(new RegExp('^cmd ' + pid + ' accel low$', 'm').test(fs.readFileSync(t.b.helperLog, 'utf8')), 'sent over stdin');
  assert.deepStrictEqual(t.b.helperPids('start'), [pid], 'same helper, no restart');
  assert.strictEqual(JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).rollerRemap.acceleration, 'low');
  c.send({ cmd: 'set', id: 3, feature: 'rollerRemap', acceleration: 'off' });
  await waitFor(() => c.last().rollerRemap.accelerationApplied === 'off', 'off applied');
  assert.strictEqual(c.last().rollerRemap.status, 'active');
});

test('acceleration: set while the feature is off is saved and used at the next start; persists across restarts', async (t) => {
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', acceleration: 'low' });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().rollerRemap.acceleration === 'low', 'low in the state');
  assert.strictEqual(c.last().rollerRemap.accelerationApplied, null, 'no helper runs');
  c.send({ cmd: 'set', id: 2, feature: 'rollerRemap', enabled: true });
  await waitFor(() => c.last().rollerRemap.accelerationApplied === 'low', 'started with low');
  assert.ok(/^args \d+ --accel low --control-stdin$/m.test(fs.readFileSync(t.b.helperLog, 'utf8')));
  await t.b.stop();
  await t.b.start();
  const c2 = t.client();
  await waitFor(() => c2.last() && c2.last().rollerRemap.accelerationApplied === 'low', 'low after a backend restart');
});

test('acceleration: bad values refused; master off refuses; enabled and acceleration in one set', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 2, rollerRemap: { enabled: false, acceleration: 'ludicrous' } }));
  await t.b.start();
  const c = t.client();
  await waitFor(() => c.last() && c.last().rollerRemap.acceleration === 'medium', 'an unknown saved level reads as medium');
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', acceleration: 'high' });
  c.send({ cmd: 'set', id: 2, feature: 'master', acceleration: 'low' });
  c.send({ cmd: 'set', id: 3, feature: 'rollerRemap' });
  assert.deepStrictEqual(await c.reply(1), { ok: false, id: 1, error: 'acceleration must be one of off, low, medium' });
  assert.strictEqual((await c.reply(2)).ok, false);
  assert.strictEqual((await c.reply(3)).ok, false);
  c.send({ cmd: 'set', id: 4, feature: 'rollerRemap', enabled: true, acceleration: 'low' });
  assert.deepStrictEqual(await c.reply(4), { ok: true, id: 4 });
  await waitFor(() => c.last().rollerRemap.status === 'active' && c.last().rollerRemap.accelerationApplied === 'low', 'on with low');
  c.send({ cmd: 'set', id: 5, feature: 'master', enabled: false });
  await c.waitStatus('master-off');
  await waitFor(() => c.last().rollerRemap.accelerationApplied === null, 'no helper, nothing applied');
  c.send({ cmd: 'set', id: 6, feature: 'rollerRemap', acceleration: 'medium' });
  assert.deepStrictEqual(await c.reply(6), { ok: false, id: 6, error: 'master off' });
  assert.strictEqual(c.last().rollerRemap.acceleration, 'low');
});

test('double steps: live to the running helper, passed at the next start, saved, bad values refused', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 3, rollerRemap: { enabled: true, acceleration: 'low', doubleSteps: 'yes' } }));
  await t.b.start();
  const c = t.client();
  await c.waitStatus('active');
  assert.strictEqual(c.last().rollerRemap.doubleSteps, false, 'only a real true is on');
  const log = () => fs.readFileSync(t.b.helperLog, 'utf8');
  assert.ok(/^args \d+ --accel low --control-stdin$/m.test(log()), 'off: no --double');
  const pid = t.b.helperPids('start')[0];
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', doubleSteps: true });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().rollerRemap.doubleSteps === true, 'on in the state');
  await waitFor(() => new RegExp('^cmd ' + pid + ' double on$', 'm').test(log()), 'sent over stdin');
  assert.deepStrictEqual(t.b.helperPids('start'), [pid], 'same helper, no restart');
  assert.strictEqual(c.last().rollerRemap.acceleration, 'low', 'the level stays');
  c.send({ cmd: 'set', id: 2, feature: 'rollerRemap', doubleSteps: 1 });
  assert.strictEqual((await c.reply(2)).ok, false);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).rollerRemap, { enabled: true, acceleration: 'low', doubleSteps: true, pressMutes: false });
  await t.b.stop();
  await t.b.start();
  const c2 = t.client();
  await c2.waitStatus('active');
  assert.ok(/^args \d+ --accel low --control-stdin --double$/m.test(log()), 'passed at the start');
  c2.send({ cmd: 'set', id: 3, feature: 'rollerRemap', doubleSteps: false, acceleration: 'medium' });
  assert.deepStrictEqual(await c2.reply(3), { ok: true, id: 3 });
  await waitFor(() => /^cmd \d+ double off$/m.test(log()) && /^cmd \d+ accel medium$/m.test(log()), 'both changes sent');
  await waitFor(() => c2.last().rollerRemap.doubleSteps === false && c2.last().rollerRemap.acceleration === 'medium', 'both in the state');
});

test('press mutes: off by default, live to the running helper, passed at the next start, saved, bad values refused', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 3, rollerRemap: { enabled: true, acceleration: 'low', pressMutes: 1 } }));
  await t.b.start();
  const c = t.client();
  await c.waitStatus('active');
  assert.strictEqual(c.last().rollerRemap.pressMutes, false, 'only a real true is on');
  const log = () => fs.readFileSync(t.b.helperLog, 'utf8');
  assert.ok(/^args \d+ --accel low --control-stdin$/m.test(log()), 'off: no --mute');
  const pid = t.b.helperPids('start')[0];
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', pressMutes: true });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().rollerRemap.pressMutes === true, 'on in the state');
  await waitFor(() => new RegExp('^cmd ' + pid + ' mute on$', 'm').test(log()), 'sent over stdin');
  assert.deepStrictEqual(t.b.helperPids('start'), [pid], 'same helper, no restart');
  c.send({ cmd: 'set', id: 2, feature: 'rollerRemap', pressMutes: 'yes' });
  assert.deepStrictEqual(await c.reply(2), { ok: false, id: 2, error: 'pressMutes must be true or false' });
  c.send({ cmd: 'set', id: 3, feature: 'rollerRemap', enabled: false });
  await c.waitStatus('off');
  assert.strictEqual(c.last().rollerRemap.pressMutes, true, 'kept while the roller is off');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).rollerRemap,
    { enabled: false, acceleration: 'low', pressMutes: true, doubleSteps: false });
  await t.b.stop();
  await t.b.start();
  const c2 = t.client();
  c2.send({ cmd: 'set', id: 4, feature: 'rollerRemap', enabled: true });
  await c2.waitStatus('active');
  assert.ok(/^args \d+ --accel low --control-stdin --mute$/m.test(log()), 'passed at the start');
  c2.send({ cmd: 'set', id: 5, feature: 'rollerRemap', pressMutes: false });
  await waitFor(() => /^cmd \d+ mute off$/m.test(log()) && c2.last().rollerRemap.pressMutes === false, 'off again, live');
});

test('pressSupported: whether the loaded hook takes the press, by its version; the volume works with an old one', async (t) => {
  await t.b.start();   // the fake HMI has hook 0.1.0
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'rollerRemap', enabled: true, pressMutes: true });
  await c.waitStatus('active');
  assert.strictEqual(c.last().rollerRemap.pressSupported, false, '0.1.0 forwards only the turns; the roller is active all the same');
  const steps = [['0.2.0', true], ['0.1.9', false], ['0.10.0', true], [null, false], ['1.0.0', true]];
  for (let i = 0; i < steps.length; i++) {
    setMaps(t.proc, true, steps[i][0]);
    await waitFor(() => c.last().rollerRemap.pressSupported === steps[i][1], 'hook ' + steps[i][0] + ': ' + steps[i][1]);
  }
  assert.strictEqual(c.last().rollerRemap.status, 'active');
  setMaps(t.proc, false);
  await c.waitStatus('no-hook');
  assert.strictEqual(c.last().rollerRemap.pressSupported, false, 'no hook, no press');
});

// The feature interface (lib/backend.js), in-process with two fake feature modules: the master switch and `set`
// work over every feature, with nothing feature-specific in the backend.
function fakeFeature(name, calls) {
  const EventEmitter = require('events');
  const f = new EventEmitter();
  f.name = name;
  f.running = false;
  f.loadSettings = (raw) => ({ enabled: !!raw && raw.enabled === true, level: (raw && raw.level) || 'a' });
  f.parseSet = (msg) => {
    if (msg.level === undefined) return { patch: {} };
    if (['a', 'b'].indexOf(msg.level) < 0) return { error: 'level must be a or b' };
    return { patch: { level: msg.level } };
  };
  f.state = (section) => ({ enabled: section.enabled, status: f.running ? 'active' : 'off', detail: '', level: section.level });
  f.apply = (section) => { calls.push(name + (section.enabled ? ' run ' : ' idle ') + section.level); f.running = section.enabled; };
  f.stop = (cb) => { calls.push(name + ' stop'); setTimeout(() => { f.running = false; cb(); }, 20); };
  return f;
}
function fakeHook() { const EventEmitter = require('events'); const h = new EventEmitter(); h.loaded = true; h.detail = ''; return h; }
function inProcess(t, saved) {
  const Backend = require('../lib/backend').Backend;
  const file = path.join(t.dir, 'var', 'settings.json');
  if (saved) { fs.mkdirSync(path.join(t.dir, 'var')); fs.writeFileSync(file, JSON.stringify(saved)); }
  const calls = [];
  const b = new Backend({ settingsFile: file, flagFile: path.join(t.dir, 'var', 'hook-disabled'), hook: fakeHook(),
    features: [fakeFeature('one', calls), fakeFeature('two', calls)], log: () => {} });
  return { b: b, calls: calls, file: file, flag: path.join(t.dir, 'var', 'hook-disabled') };
}

test('feature modules: start applies every feature; master off stops every one, then writes the flag; on starts the enabled ones', async (t) => {
  const x = inProcess(t, { version: 2, master: { enabled: true }, one: { enabled: true, level: 'b' } });
  x.b.start();
  assert.deepStrictEqual(x.calls, ['one run b', 'two idle a']);
  assert.deepStrictEqual(x.b.getState(), { version: 1, master: { enabled: true, hookLoaded: true, restartNeeded: false },
    one: { enabled: true, status: 'active', detail: '', level: 'b' }, two: { enabled: false, status: 'off', detail: '', level: 'a' } });
  x.calls.length = 0;
  assert.strictEqual(x.b.set({ feature: 'master', enabled: false }), null);
  assert.deepStrictEqual(x.calls, ['one stop', 'two stop']);
  assert.ok(!fs.existsSync(x.flag), 'flag only after every feature has stopped');
  await waitFor(() => fs.existsSync(x.flag), 'flag written');
  const s = x.b.getState();
  assert.deepStrictEqual([s.one.status, s.two.status, s.one.enabled], ['master-off', 'master-off', true]);
  x.calls.length = 0;
  assert.strictEqual(x.b.set({ feature: 'master', enabled: true }), null);
  assert.ok(!fs.existsSync(x.flag), 'flag removed');
  assert.deepStrictEqual(x.calls, ['one run b', 'two idle a']);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(x.file, 'utf8')).master, { enabled: true });
});

test('feature modules: set goes to the named feature (saved, applied); refused while master is off, for an unknown feature, and as the feature says', async (t) => {
  const x = inProcess(t, { version: 2, master: { enabled: true } });
  x.b.start();
  x.calls.length = 0;
  assert.strictEqual(x.b.set({ feature: 'two', enabled: true, level: 'b' }), null);
  assert.deepStrictEqual(x.calls, ['two run b'], 'only the named feature, once');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(x.file, 'utf8')).two, { enabled: true, level: 'b' });
  assert.strictEqual(x.b.set({ feature: 'two', level: 'b' }), null);
  assert.deepStrictEqual(x.calls, ['two run b'], 'the same value again changes nothing');
  assert.strictEqual(x.b.set({ feature: 'three', enabled: true }), 'unknown feature');
  assert.strictEqual(x.b.set({ feature: 'one', level: 'z' }), 'level must be a or b');
  assert.strictEqual(x.b.set({ feature: 'one', enabled: 1 }), 'enabled must be true or false');
  assert.strictEqual(x.b.set({ feature: 'one' }), 'enabled must be true or false');
  assert.ok(x.b.set({ feature: 'master', level: 'a' }), 'master takes only enabled');
  x.b.set({ feature: 'master', enabled: false });
  assert.strictEqual(x.b.set({ feature: 'one', enabled: true }), 'master off');
  assert.strictEqual(x.b.set({ feature: 'two', level: 'a' }), 'master off');
  assert.strictEqual(JSON.parse(fs.readFileSync(x.file, 'utf8')).two.level, 'b');
  await waitFor(() => fs.existsSync(x.flag), 'flag written');
});

// Easy exit (the process seam: wiring only; the behaviour is tested at the core seam, test/easy-exit/core-test.js).
const COND_ENDING = 0x0c;
const COND_RESIDING = 0x05;

test('easy exit: a fresh install, switched on from the app (nothing else set), the car switches off in P, the fake ' +
  'seat ends 200 counts back (Automatic, Medium); the app sees each state', async (t) => {
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  const saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8'));
  assert.deepStrictEqual([saved.version, saved.easyExit], [4, { enabled: true, exitMode: 'automatic', moveBack: 'medium',
    saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true, shadow: false,
    passenger: { enabled: false, exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true } }]);
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const before = t.b.car().seat.SLV;
  t.b.setCar({ cond: COND_ENDING });
  setTimeout(() => t.b.setCar({ cond: COND_RESIDING }), 240);
  await waitFor(() => c.last().easyExit.status === 'out', 'out', 10000);
  await t.b.stopped('the seat stopped');
  const car = t.b.car();
  assert.ok(Math.abs(car.seat.SLV - (before - 200)) <= MOVE_END_SLACK, 'fore-aft ' + before + ' -> ' + car.seat.SLV);
  assert.strictEqual(car.jobs[car.jobs.length - 1].dir, 0, 'the last job is a STOP');
  assert.deepStrictEqual(car.motors, [], 'no motor runs');
  // (starting may be coalesced away: broadcasts are at most every 100 ms)
  const seen = c.states().map((s) => s.easyExit.status).filter((x, i, a) => x !== a[i - 1]);
  assert.deepStrictEqual(seen.slice(-3), ['ready', 'exiting', 'out'], seen.join(' '));
  const st = JSON.parse(fs.readFileSync(t.b.eeState, 'utf8'));
  assert.strictEqual(st.sitting.SLV, before, 'the sitting position is saved');
  assert.strictEqual(st.automatic, true, 'and that the car is an automatic (it reported P)');
});

test('easy exit: "Disabled with rear passengers" is on by default: the rear-left belt buckled, the switch-off moves ' +
  'nothing and the app sees blocked; set off from the app, persisted', async (t) => {
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  assert.strictEqual(c.last().easyExit.rearBlock, true);
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  t.b.setCar({ beltRL: 1 });
  await waitFor(() => /signal belt rear-left 1 \(buckled\)/.test(t.b.decisionLog()), 'the rear-left belt heard', 3000);
  t.b.setCar({ cond: COND_ENDING });
  await waitFor(() => /switched off while standing, the rear-left belt buckled/.test(t.b.decisionLog()), 'the switch-off handled', 3000);
  t.b.setCar({ cond: COND_RESIDING });
  await waitFor(() => c.last().easyExit.status === 'blocked', 'blocked', 5000);
  assert.strictEqual(c.last().easyExit.detail, 'rear passenger');
  assert.deepStrictEqual(t.b.car().jobs, [], 'no motor job');
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', rearBlock: false });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  await waitFor(() => c.last().easyExit.rearBlock === false, 'rearBlock off');
  assert.strictEqual(JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).easyExit.rearBlock, false);
  c.send({ cmd: 'set', id: 3, feature: 'easyExit', rearBlock: 'yes' });
  assert.strictEqual((await c.reply(3)).error, 'rearBlock must be true or false');
});

test('easy exit: a rear-left belt buckled during the drive then unbuckled is persisted, survives a backend restart ' +
  'and blocks the switch-off (blocked: rear passenger); the next switch-on after the off clears it', async (t) => {
  await t.b.start();
  let c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 0, feature: 'easyExit', shadow: false });
  assert.deepStrictEqual(await c.reply(0), { ok: true, id: 0 });
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  t.b.setCar({ beltRL: 1 });
  await waitFor(() => /signal belt rear-left 1 \(buckled\)/.test(t.b.decisionLog()), 'the rear-left belt buckle heard', 3000);
  t.b.setCar({ beltRL: 0 });
  await waitFor(() => {
    const log = t.b.decisionLog();
    return log.lastIndexOf('signal belt rear-left 0 (unbuckled)') > log.indexOf('signal belt rear-left 1 (buckled)');
  }, 'the rear-left belt unbuckle heard', 3000);
  const saved = () => { try { return JSON.parse(fs.readFileSync(t.b.eeState, 'utf8')); } catch (e) { return {}; } };
  await waitFor(() => saved().rearBelt === true, 'the memory saved');
  await t.b.stop();
  t.b.out = '';
  await t.b.start();
  c = t.client();
  await waitFor(() => c.last() && c.last().easyExit.status === 'ready', 'ready after the restart');
  await sleep(500);   // negative: a restart while the car is on does not clear the rear-belt memory
  assert.strictEqual(saved().rearBelt, true, 'a restart while the car is on does not clear it');
  t.b.setCar({ cond: COND_ENDING });
  await waitFor(() => /switched off while standing, the rear-left belt .*blocked, no exit/.test(t.b.decisionLog()), 'the switch-off handled', 3000);
  t.b.setCar({ cond: COND_RESIDING });
  await waitFor(() => c.last().easyExit.status === 'blocked', 'blocked', 5000);
  assert.strictEqual(c.last().easyExit.detail, 'rear passenger');
  assert.deepStrictEqual(t.b.car().jobs, [], 'no motor job');
  assert.strictEqual(saved().rearBelt, true, 'the switch-off does not clear it');
  t.b.setCar({ cond: 0x08 });
  await waitFor(() => saved().rearBelt === undefined, 'the memory cleared on disk');
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready after the switch-on');
});

test('easy exit: "Return even if the seat was moved" is on by default; set off from the app, persisted; a bad ' +
  'value is refused', async (t) => {
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  assert.strictEqual(c.last().easyExit.returnIfMoved, true);
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', returnIfMoved: false });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.returnIfMoved === false, 'returnIfMoved off');
  assert.strictEqual(JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).easyExit.returnIfMoved, false);
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', returnIfMoved: 1 });
  assert.strictEqual((await c.reply(2)).error, 'returnIfMoved must be true or false');
});

test('easy exit: settings from before version 3 read as off; off stops the car helper', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 2, master: { enabled: true }, easyExit: { enabled: true } }));
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  assert.deepStrictEqual(c.last().easyExit, { enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true, shadow: false,
    passenger: { enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true } });
  assert.deepStrictEqual(t.b.helperPids('start', t.b.carLog), [], 'no car helper while off');
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  const pid = t.b.helperPids('start', t.b.carLog)[0];
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', enabled: false });
  await waitFor(() => c.last().easyExit.status === 'off', 'off');
  await waitFor(() => !alive(pid), 'car helper stopped');
  c.send({ cmd: 'set', id: 3, feature: 'easyExit', enabled: 'yes' });
  assert.strictEqual((await c.reply(3)).error, 'enabled must be true or false');
});

test('easy exit: out, the backend restarts: Out restored, nothing moves; the next buckle returns the seat and ' +
  'clears the saved positions (written atomically); the gearbox memory stays', async (t) => {
  await t.b.start();
  let c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 0, feature: 'easyExit', shadow: false });
  assert.deepStrictEqual(await c.reply(0), { ok: true, id: 0 });
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const sat = t.b.car().seat.SLV;
  t.b.setCar({ beltDR: 1 });
  t.b.setCar({ cond: COND_ENDING });
  setTimeout(() => t.b.setCar({ cond: COND_RESIDING }), 240);
  await waitFor(() => c.last().easyExit.status === 'out', 'out', 10000);
  await waitFor(() => fs.existsSync(t.b.eeState), 'the state saved');
  assert.deepStrictEqual(fs.readdirSync(path.dirname(t.b.eeState)).filter((f) => /tmp/.test(f)), [], 'no temp file left');
  const out = t.b.car().seat.SLV;
  await t.b.stop();

  // the restarted backend (its helper plays the same car: the driver still buckled, the door shut)
  t.b.out = '';
  await t.b.start();
  c = t.client();
  await waitFor(() => c.last() && c.last().easyExit.status === 'out', 'out after the restart');
  await sleep(1500);   // negative: the restart moves nothing
  assert.deepStrictEqual(t.b.car().jobs, [], 'nothing moved after the restart');
  assert.strictEqual(c.last().easyExit.status, 'out');
  assert.ok(Math.abs(t.b.car().seat.SLV - out) <= 2, 'still out');
  const mark = t.b.logMark();
  t.b.setCar({ beltDR: 0 });
  await t.b.heard(mark, 'signal belt driver 0 (unbuckled)', 'the driver belt unbuckle heard');
  t.b.setCar({ beltDR: 1 });
  await waitFor(() => c.states().some((s) => s.easyExit.status === 'returning'), 'returning', 5000);
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready again', 10000);
  await t.b.stopped('the seat stopped');
  assert.ok(Math.abs(t.b.car().seat.SLV - sat) <= MOVE_END_SLACK, 'back: ' + sat + ' -> ' + t.b.car().seat.SLV);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(t.b.eeState, 'utf8')), { automatic: true }, 'the positions cleared');
});

test('easy exit: "save current position" from the app stores the fake seat\'s fore-aft and height (all four with ' +
  '"Save all axes"); the exit settings persist and the next exit goes there', async (t) => {
  await t.b.start();
  let c = t.client();
  await c.waitFirstState();
  assert.deepStrictEqual(c.last().easyExit, { enabled: false, status: 'off', detail: '', exitMode: 'automatic',
    moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true, shadow: false,
    passenger: { enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true } });
  c.send({ cmd: 'saveExitPosition', id: 1 });
  assert.deepStrictEqual(await c.reply(1), { ok: false, id: 1, error: 'easy exit is off' });
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', enabled: true, exitMode: 'fixed' });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const seat = t.b.car().seat;
  c.send({ cmd: 'saveExitPosition', id: 3 });
  assert.deepStrictEqual(await c.reply(3), { ok: true, id: 3 });
  await waitFor(() => c.last().easyExit.exitPosition, 'the saved position in the state');
  assert.deepStrictEqual(c.last().easyExit.exitPosition, { SLV: seat.SLV, SHV: seat.SHV });
  c.send({ cmd: 'set', id: 4, feature: 'easyExit', saveAllAxes: true, moveBack: 'max' });
  assert.deepStrictEqual(await c.reply(4), { ok: true, id: 4 });
  c.send({ cmd: 'saveExitPosition', id: 5 });
  assert.deepStrictEqual(await c.reply(5), { ok: true, id: 5 });
  await waitFor(() => Object.keys(c.last().easyExit.exitPosition).length === 4, 'all four axes');
  assert.deepStrictEqual(c.last().easyExit.exitPosition, seat);
  c.send({ cmd: 'set', id: 6, feature: 'easyExit', exitMode: 'sideways' });
  assert.strictEqual((await c.reply(6)).error, 'exitMode must be one of fixed, automatic');
  c.send({ cmd: 'set', id: 7, feature: 'easyExit', exitPosition: { SLV: 1 } });
  assert.ok(/exitPosition/.test((await c.reply(7)).error), 'the position is only saved from the seat');
  const saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).easyExit;
  assert.deepStrictEqual(saved, { enabled: true, exitMode: 'fixed', moveBack: 'max', saveAllAxes: true, exitPosition: seat,
    rearBlock: true, returnIfMoved: true, shadow: false,
    passenger: { enabled: false, exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true } });

  // after a restart the settings are back, and the exit goes to the saved position (here: where the seat is now,
  // so the seat module gets no motor job at all)
  await t.b.stop();
  await t.b.start();
  c = t.client();
  await waitFor(() => c.last() && c.last().easyExit.status === 'ready', 'ready after the restart');
  assert.deepStrictEqual(c.last().easyExit.exitPosition, seat);
  t.b.setCar({ cond: COND_ENDING });
  setTimeout(() => t.b.setCar({ cond: COND_RESIDING }), 240);
  await waitFor(() => c.last().easyExit.status === 'out', 'out', 10000);
  assert.deepStrictEqual(t.b.car().jobs.filter((j) => j.dir !== 0), [], 'already there: no motor job');
});

// Passenger seat: the process seam, settings and shadow mode across both seats.
const SEAT_TO = (car, seat) => (seat === 'passenger' ? car.passengerSeat : car.seat);

test('easy exit passenger: nested settings load with the passenger off from a version-3 file and invalid parts fall back safely', async (t) => {
  const ee = require('../lib/easy-exit');
  const off = { enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true };
  const s0 = ee.loadSettings(undefined, 3);
  assert.deepStrictEqual(s0.passenger, { enabled: false, exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true });
  assert.strictEqual(ee.loadSettings({ enabled: true, passenger: { enabled: true } }, 2).passenger.enabled, false, 'an older file never turns the passenger on');
  [{ enabled: 'yes' }, 'broken', [], { enabled: true, rearBlock: 'no' }, { enabled: true, returnIfMoved: 0 }, { enabled: true, exitMode: 'sideways', moveBack: 'huge', saveAllAxes: 1, exitPosition: { SLV: 1 } }]
    .forEach((raw) => {
      const p = ee.loadSettings({ passenger: raw }, 3).passenger;
      assert.strictEqual(p.enabled, false, JSON.stringify(raw));
      assert.ok(['fixed', 'automatic'].indexOf(p.exitMode) >= 0 && ['little', 'medium', 'max'].indexOf(p.moveBack) >= 0, JSON.stringify(raw));
      assert.strictEqual(typeof p.saveAllAxes, 'boolean');
    });
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 3, master: { enabled: true }, easyExit: { enabled: false, shadow: true } }));
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  assert.strictEqual(c.last().easyExit.passenger.enabled, false);
  assert.strictEqual(c.last().easyExit.passenger.status, 'off');
  await t.b.stop();
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 3, master: { enabled: true },
    easyExit: { enabled: false, shadow: true, passenger: { enabled: true, exitMode: 'bogus', moveBack: 5, saveAllAxes: 'yes', exitPosition: { SLV: 1 } } } }));
  await t.b.start();
  const c2 = t.client();
  await c2.waitFirstState('first state invalid');
  assert.deepStrictEqual(c2.last().easyExit.passenger, Object.assign({}, off, { enabled: false }));
  assert.deepStrictEqual(t.b.helperPids('start', t.b.carLog), [], 'no helper for an invalid enabled passenger part with the driver off');
});

test('easy exit passenger: its own rearBlock and returnIfMoved are set alone or with its other fields, reported in ' +
  'the state and persisted; a bad value is refused; a top-level set changes only the driver\'s', async (t) => {
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  const both = () => {
    const e = c.last().easyExit;
    return [e.rearBlock, e.returnIfMoved, e.passenger.rearBlock, e.passenger.returnIfMoved];
  };
  assert.deepStrictEqual(both(), [true, true, true, true], 'all on by default');
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', passenger: { rearBlock: false } });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.passenger.rearBlock === false, 'the passenger\'s rearBlock off');
  assert.deepStrictEqual(both(), [true, true, false, true]);
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', passenger: { returnIfMoved: false, exitMode: 'fixed' } });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  await waitFor(() => c.last().easyExit.passenger.returnIfMoved === false, 'the passenger\'s returnIfMoved off');
  assert.deepStrictEqual(both(), [true, true, false, false]);
  assert.strictEqual(c.last().easyExit.passenger.exitMode, 'fixed');
  let saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).easyExit;
  assert.deepStrictEqual([saved.rearBlock, saved.returnIfMoved, saved.passenger.rearBlock, saved.passenger.returnIfMoved],
    [true, true, false, false], 'persisted');
  c.send({ cmd: 'set', id: 3, feature: 'easyExit', rearBlock: false, returnIfMoved: false });
  assert.deepStrictEqual(await c.reply(3), { ok: true, id: 3 });
  c.send({ cmd: 'set', id: 4, feature: 'easyExit', passenger: { rearBlock: true, returnIfMoved: true } });
  assert.deepStrictEqual(await c.reply(4), { ok: true, id: 4 });
  await waitFor(() => c.last().easyExit.passenger.rearBlock === true, 'the passenger\'s back on');
  assert.deepStrictEqual(both(), [false, false, true, true], 'the top-level set changed only the driver\'s');
  saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).easyExit;
  assert.deepStrictEqual([saved.rearBlock, saved.returnIfMoved, saved.passenger.rearBlock, saved.passenger.returnIfMoved],
    [false, false, true, true], 'persisted');
  c.send({ cmd: 'set', id: 5, feature: 'easyExit', passenger: { rearBlock: 'yes' } });
  assert.strictEqual((await c.reply(5)).error, 'passenger.rearBlock must be true or false');
  c.send({ cmd: 'set', id: 6, feature: 'easyExit', passenger: { enabled: true, returnIfMoved: 1 } });
  assert.strictEqual((await c.reply(6)).error, 'passenger.returnIfMoved must be true or false');
  assert.strictEqual(c.last().easyExit.passenger.enabled, false, 'a refused set changes nothing');
});

test('easy exit passenger: a settings file without its own rearBlock and returnIfMoved starts them from the ' +
  'top-level values once; from then on they are independent', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  const driver = { enabled: false, exitMode: 'fixed', moveBack: 'max', saveAllAxes: true, exitPosition: null,
    rearBlock: false, returnIfMoved: false, shadow: false };
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 3, master: { enabled: true },
    easyExit: Object.assign({}, driver, { passenger: { enabled: false, exitMode: 'automatic' } }) }));
  await t.b.start();
  let c = t.client();
  await c.waitFirstState();
  const e = c.last().easyExit;
  Object.keys(driver).forEach((k) => assert.deepStrictEqual(e[k], driver[k], k + ': the driver\'s loads unchanged'));
  assert.strictEqual(e.passenger.rearBlock, false, 'the passenger\'s rearBlock from the top level');
  assert.strictEqual(e.passenger.returnIfMoved, false, 'the passenger\'s returnIfMoved from the top level');
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', rearBlock: true, returnIfMoved: true });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.rearBlock === true, 'the driver\'s on');
  assert.deepStrictEqual([c.last().easyExit.passenger.rearBlock, c.last().easyExit.passenger.returnIfMoved], [false, false],
    'the passenger\'s stay as they started');
  await t.b.stop();
  await t.b.start();
  c = t.client();
  await c.waitFirstState('first state after the restart');
  assert.deepStrictEqual([c.last().easyExit.rearBlock, c.last().easyExit.passenger.rearBlock,
    c.last().easyExit.returnIfMoved, c.last().easyExit.passenger.returnIfMoved], [true, false, true, false], 'kept after a restart');
});

test('easy exit passenger: enabled alone runs the helper, unbuckling while occupied and standing exits 0x6E only, a new buckle with the door shut returns; no request goes to 0x6D', async (t) => {
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', shadow: false });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', passenger: { enabled: true, exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false } });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  await waitFor(() => c.last().easyExit.passenger.status === 'ready', 'passenger ready');
  assert.strictEqual(c.last().easyExit.status, 'off', 'the driver is off');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).easyExit;
  assert.strictEqual(saved.enabled, false);
  assert.deepStrictEqual(saved.passenger, { enabled: true, exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true });
  t.b.setCar({ beltPS: 1, occPS: 3 });
  await waitFor(() => {
    const log = t.b.decisionLog();
    return /signal belt passenger 1 \(buckled\)/.test(log) && /signal passenger occupancy 3/.test(log);
  }, 'the passenger buckled and occupied heard', 3000);
  const driverBefore = t.b.car().seat.SLV, psBefore = t.b.car().passengerSeat.SLV;
  t.b.setCar({ beltPS: 0 });
  await waitFor(() => c.last().easyExit.passenger.status === 'out', 'passenger out', 10000);
  await t.b.stopped('the passenger seat stopped');
  const out = t.b.car().passengerSeat.SLV;
  assert.ok(Math.abs(out - (psBefore - 200)) <= MOVE_END_SLACK, 'passenger fore-aft ' + psBefore + ' -> ' + out);
  assert.strictEqual(t.b.car().seat.SLV, driverBefore, 'the driver seat did not move');
  assert.strictEqual(c.last().easyExit.status, 'off');
  const st = JSON.parse(fs.readFileSync(t.b.eeState, 'utf8'));
  assert.strictEqual(st.passenger.sitting.SLV, psBefore);
  assert.ok(st.passenger.out && st.passenger.out.SLV <= out + 2, 'passenger out persisted');
  assert.strictEqual(st.sitting, undefined, 'no driver state');
  let mark = t.b.logMark();
  t.b.setCar({ doorPS: 1 });
  await t.b.heard(mark, 'signal door passenger open', 'the passenger door open heard');
  t.b.setCar({ beltPS: 1 });
  await sleep(300);   // negative: a buckle with the door open must not start a return
  assert.strictEqual(c.last().easyExit.passenger.status, 'out', 'door open at the buckle: no return');
  mark = t.b.logMark();
  t.b.setCar({ doorPS: 0 });
  await t.b.heard(mark, 'signal door passenger shut', 'the passenger door shut heard');
  mark = t.b.logMark();
  t.b.setCar({ beltPS: 0 });
  await t.b.heard(mark, 'signal belt passenger 0 (unbuckled)', 'the passenger belt unbuckle heard');
  t.b.setCar({ beltPS: 1 });
  await waitFor(() => c.states().some((s) => s.easyExit.passenger.status === 'returning'), 'passenger returning', 5000);
  await waitFor(() => c.last().easyExit.passenger.status === 'ready', 'passenger ready again', 10000);
  await t.b.stopped('the passenger seat stopped');
  assert.ok(Math.abs(t.b.car().passengerSeat.SLV - psBefore) <= MOVE_END_SLACK, 'passenger back: ' + psBefore + ' -> ' + t.b.car().passengerSeat.SLV);
  // nothing at all was sent to the driver's seat module 0x6D
  const reqs = t.b.requests();
  assert.ok(reqs.some((l) => / f26e/.test(l) || / f26e/.test(l.toLowerCase())), 'passenger gateway calls seen');
  assert.deepStrictEqual(reqs.filter((l) => /f26d/i.test(l)), [], 'no request to 0x6D: ' + reqs.filter((l) => /f26d/i.test(l)));
  const log = t.b.decisionLog();
  assert.ok(/signal belt passenger 1 \(buckled\)/.test(log), 'passenger belt signal');
  assert.ok(/signal passenger occupancy 3/.test(log), 'passenger occupancy signal');
  assert.ok(/signal door passenger/.test(log), 'passenger door signal');
  assert.ok(/passenger: motor job SLV rearward \(-\) sent start/.test(log), 'passenger job entry names the seat');
  assert.ok(/passenger: move exit start real position/.test(log) && /passenger: move exit end real position/.test(log), 'passenger move entries');
  assert.ok(/passenger: status exiting/.test(log) && /passenger: status out/.test(log), 'passenger status entries');
});

test('easy exit: with the passenger off nothing at all goes to 0x6E, during a full driver exit and return', async (t) => {
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', shadow: false });
  await c.reply(1);
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', enabled: true });
  await c.reply(2);
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  t.b.setCar({ beltDR: 1 });
  t.b.setCar({ cond: COND_ENDING });
  setTimeout(() => t.b.setCar({ cond: COND_RESIDING }), 240);
  await waitFor(() => c.last().easyExit.status === 'out', 'out', 10000);
  const mark = t.b.logMark();
  t.b.setCar({ beltDR: 0 });
  await t.b.heard(mark, 'signal belt driver 0 (unbuckled)', 'the driver belt unbuckle heard');
  t.b.setCar({ beltDR: 1 });
  await waitFor(() => c.states().some((s) => s.easyExit.status === 'returning'), 'returning', 5000);
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready again', 10000);
  const reqs = t.b.requests();
  assert.ok(reqs.some((l) => /f26d/i.test(l)), 'driver gateway calls seen');
  assert.deepStrictEqual(reqs.filter((l) => /f26e/i.test(l)), [], 'nothing sent to 0x6E with the passenger off');
  assert.strictEqual(c.last().easyExit.passenger.enabled, false);
  assert.strictEqual(c.last().easyExit.passenger.status, 'off');
});

test('easy exit passenger: saveExitPosition with seat passenger saves the passenger seat and its settings; seat driver still works; an unknown seat is refused', async (t) => {
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', passenger: { enabled: true, exitMode: 'fixed' } });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.passenger.status === 'ready', 'passenger ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const car = t.b.car();
  t.b.setCar({ beltPS: 0, occPS: 3 });
  await waitFor(() => /signal passenger occupancy 3/.test(t.b.decisionLog()), 'the passenger occupancy heard', 3000);
  c.send({ cmd: 'saveExitPosition', id: 2, seat: 'passenger' });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  await waitFor(() => c.last().easyExit.passenger.exitPosition, 'passenger exit position in state');
  assert.deepStrictEqual(c.last().easyExit.passenger.exitPosition, { SLV: car.passengerSeat.SLV, SHV: car.passengerSeat.SHV });
  assert.strictEqual(c.last().easyExit.exitPosition, null, 'the driver\'s saved position untouched');
  c.send({ cmd: 'saveExitPosition', id: 3, seat: 'middle' });
  assert.deepStrictEqual(await c.reply(3), { ok: false, id: 3, error: 'unknown seat' });
  c.send({ cmd: 'set', id: 4, feature: 'easyExit', passenger: { saveAllAxes: true } });
  assert.deepStrictEqual(await c.reply(4), { ok: true, id: 4 });
  c.send({ cmd: 'saveExitPosition', id: 5, seat: 'passenger' });
  assert.deepStrictEqual(await c.reply(5), { ok: true, id: 5 });
  await waitFor(() => Object.keys(c.last().easyExit.passenger.exitPosition).length === 4, 'all four passenger axes');
  assert.deepStrictEqual(c.last().easyExit.passenger.exitPosition, car.passengerSeat);
  const saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).easyExit.passenger;
  assert.deepStrictEqual(saved.exitPosition, car.passengerSeat);
  assert.deepStrictEqual(saved.enabled, true);
  c.send({ cmd: 'set', id: 6, feature: 'easyExit', passenger: { exitMode: 'sideways' } });
  assert.strictEqual((await c.reply(6)).error, 'passenger.exitMode must be one of fixed, automatic');
  c.send({ cmd: 'set', id: 7, feature: 'easyExit', passenger: { exitPosition: { SLV: 1 } } });
  assert.ok(/exitPosition/.test((await c.reply(7)).error));
  c.send({ cmd: 'saveExitPosition', id: 8 });
  assert.deepStrictEqual(await c.reply(8), { ok: false, id: 8, error: 'easy exit is off' }, 'driver save still defaults to driver');
});

test('easy exit passenger: a save answered after the passenger seat was switched off keeps it off (patch from settings now)', async (t) => {
  t.b.carOpts = '';   // the car's real round trip: the switch-off below has to land while the position read is out
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  // the driver stays on so the helper keeps running while the passenger seat is read
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true, passenger: { enabled: true, exitMode: 'fixed' } });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.status === 'ready' && c.last().easyExit.passenger.status === 'ready', 'both ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  c.send({ cmd: 'saveExitPosition', id: 2, seat: 'passenger' });
  // the seat is switched off before its position read can be answered
  c.send({ cmd: 'set', id: 3, feature: 'easyExit', passenger: { enabled: false } });
  assert.deepStrictEqual(await c.reply(3), { ok: true, id: 3 });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  const saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).easyExit.passenger;
  assert.strictEqual(saved.enabled, false, 'the seat stays off: ' + JSON.stringify(saved));
  assert.ok(saved.exitPosition && saved.exitPosition.SLV > 0, 'the position was still saved: ' + JSON.stringify(saved));
  assert.strictEqual(c.last().easyExit.passenger.enabled, false);
  await waitFor(() => c.last().easyExit.passenger.status === 'off', 'passenger off');
});

test('easy exit: changing shadow is refused while the passenger seat is on; switching shadow off and on covers both seats in shadow state', async (t) => {
  shadowSettings(t);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', passenger: { enabled: true } });
  await c.reply(1);
  await waitFor(() => c.last().easyExit.passenger.status === 'ready', 'passenger ready');
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', shadow: false });
  const r = await c.reply(2);
  assert.strictEqual(r.ok, false);
  assert.ok(/shadow/.test(r.error) && /off/.test(r.error), r.error);
  assert.strictEqual(c.last().easyExit.shadow, true);
  c.send({ cmd: 'set', id: 3, feature: 'easyExit', passenger: { enabled: false } });
  await c.reply(3);
  await waitFor(() => c.last().easyExit.passenger.status === 'off', 'passenger off');
  c.send({ cmd: 'set', id: 4, feature: 'easyExit', shadow: false });
  assert.deepStrictEqual(await c.reply(4), { ok: true, id: 4 });
  await waitFor(() => c.last().easyExit.shadow === false, 'shadow false in state');
});

test('easy exit shadow: both seats move virtually, no motor byte reaches the helper for either address, both virtual offsets persist and restore', async (t) => {
  shadowSettings(t);
  await t.b.start();
  let c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await c.reply(1);
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', passenger: { enabled: true } });
  await c.reply(2);
  await waitFor(() => c.last().easyExit.status === 'ready' && c.last().easyExit.passenger.status === 'ready', 'both ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const before = t.b.car();
  t.b.setCar({ beltDR: 1, beltPS: 1, occPS: 3 });
  await waitFor(() => {
    const log = t.b.decisionLog();
    return /signal belt driver 1 \(buckled\)/.test(log) && /signal belt passenger 1 \(buckled\)/.test(log) && /signal passenger occupancy 3/.test(log);
  }, 'both belts buckled and passenger occupied heard', 3000);
  t.b.setCar({ cond: COND_ENDING });
  setTimeout(() => t.b.setCar({ cond: COND_RESIDING }), 240);
  await waitFor(() => c.last().easyExit.status === 'exiting', 'driver exiting', 5000);
  t.b.setCar({ beltPS: 0 });
  await waitFor(() => c.last().easyExit.status === 'out' && c.last().easyExit.passenger.status === 'out', 'both virtual out', 15000);
  await waitFor(() => fs.existsSync(t.b.eeShadowState), 'shadow state saved');
  const st = JSON.parse(fs.readFileSync(t.b.eeShadowState, 'utf8'));
  assert.ok(st.core.sitting && st.core.out && st.core.passenger && st.core.passenger.sitting && st.core.passenger.out,
    'both seats in the shadow core state: ' + JSON.stringify(st));
  assert.ok(Math.abs(st.offset.SLV + 200) <= 10, 'driver virtual offset: ' + JSON.stringify(st.offset));
  assert.ok(st.offset.passenger && Math.abs(st.offset.passenger.SLV + 200) <= 10, 'passenger virtual offset: ' + JSON.stringify(st.offset));
  const after = t.b.car();
  assert.deepStrictEqual([after.seat, after.passengerSeat], [before.seat, before.passengerSeat], 'neither real seat moved');
  assertShadowHelperLines(t.b.requests());
  await t.b.stop();
  t.b.out = '';
  await t.b.start();
  c = t.client();
  await waitFor(() => c.last() && c.last().easyExit.status === 'out' && c.last().easyExit.passenger.status === 'out', 'both out after restart');
  await sleep(600);   // negative: the restart moves no real seat
  assert.deepStrictEqual([t.b.car().seat, t.b.car().passengerSeat], [before.seat, before.passengerSeat], 'still no real movement');
  assertShadowHelperLines(t.b.requests());
});

test('easy exit: master off and Comfort on stop both seats and report the reason for both', async (t) => {
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', shadow: false });
  await c.reply(1);
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', enabled: true });
  await c.reply(2);
  c.send({ cmd: 'set', id: 3, feature: 'easyExit', passenger: { enabled: true } });
  await c.reply(3);
  await waitFor(() => c.last().easyExit.status === 'ready' && c.last().easyExit.passenger.status === 'ready', 'both ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  t.b.setCar({ beltDR: 1, beltPS: 1, occPS: 3 });
  await waitFor(() => {
    const log = t.b.decisionLog();
    return /signal belt driver 1 \(buckled\)/.test(log) && /signal belt passenger 1 \(buckled\)/.test(log) && /signal passenger occupancy 3/.test(log);
  }, 'both belts buckled and passenger occupied heard', 3000);
  t.b.setCar({ cond: COND_ENDING }); setTimeout(() => t.b.setCar({ cond: COND_RESIDING }), 240);
  await waitFor(() => c.last().easyExit.status === 'exiting', 'driver exiting', 6000);
  t.b.setCar({ beltPS: 0 });
  await waitFor(() => c.last().easyExit.status === 'exiting' && c.last().easyExit.passenger.status === 'exiting', 'both moving', 6000);
  await waitFor(() => {
    const car = t.b.car();
    return car.jobs.some((j) => j.seat === 'driver' && j.dir !== 0) && car.jobs.some((j) => j.seat === 'passenger' && j.dir !== 0);
  }, 'both seats moving on their first position read', 6000);
  c.send({ cmd: 'set', id: 4, feature: 'master', enabled: false });
  await c.reply(4);
  await waitFor(() => c.last().easyExit.status === 'master-off' && c.last().easyExit.passenger.status === 'master-off', 'both master-off', 6000);
  await t.b.stopped('both seats stopped', 4000);
  assert.deepStrictEqual(t.b.car().motors, [], 'both seats stopped');
  c.send({ cmd: 'set', id: 5, feature: 'master', enabled: true });
  await c.reply(5);
  await waitFor(() => c.last().easyExit.status === 'out' && c.last().easyExit.passenger.status === 'out', 'both out after master back', 6000);
  t.b.comfort(COMFORT_ON);
  await waitFor(() => c.last().easyExit.status === 'comfort' && c.last().easyExit.passenger.status === 'comfort', 'both comfort', 5000);
  t.b.comfort(COMFORT_OFF);
  await waitFor(() => c.last().easyExit.status === 'out' && c.last().easyExit.passenger.status === 'out', 'both out after comfort off', 5000);
});

// Comfort's easy exit and the master switch: the Disabled reasons.
const COMFORT_ON = { exit: { driver: { SLV: 32898, SHV: 32754, LNV: 32471, SNV: 32710 }, passenger: null }, settings: { easyExit: true } };
const COMFORT_OFF = { exit: { driver: null, passenger: null }, settings: { easyExit: false } };

// Easy exit on and ready, the car standing in P with the driver buckled, then switched off: resolves once the seat
// is on its way out (exiting, at least 40 counts moved).
async function exitStarted(t, c) {
  c.send({ cmd: 'set', id: 99, feature: 'easyExit', shadow: false });
  assert.deepStrictEqual(await c.reply(99), { ok: true, id: 99 });
  c.send({ cmd: 'set', id: 100, feature: 'easyExit', enabled: true, moveBack: 'max' });
  assert.deepStrictEqual(await c.reply(100), { ok: true, id: 100 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const sat = t.b.car().seat.SLV;
  t.b.setCar({ beltDR: 1 });
  t.b.setCar({ cond: COND_ENDING });
  setTimeout(() => t.b.setCar({ cond: COND_RESIDING }), 240);
  await waitFor(() => c.last().easyExit.status === 'exiting', 'exiting', 5000);
  await waitFor(() => t.b.car().seat.SLV < sat - 40, 'the seat moves', 5000);
  return sat;
}

// The seat has stopped part way: no motor runs, the last job a STOP, fore-aft between where it sat and its target.
async function stoppedBetween(t, sat) {
  await t.b.stopped('the seat stops');
  await sleep(400);   // negative: the seat stays stopped after it stops
  const car = t.b.car();
  assert.deepStrictEqual(car.motors, [], 'no motor runs');
  assert.strictEqual(car.jobs[car.jobs.length - 1].dir, 0, 'the last job is a STOP');
  assert.ok(car.seat.SLV < sat - 20 && car.seat.SLV > sat - 230, 'stopped part way: ' + sat + ' -> ' + car.seat.SLV);
  return car.seat.SLV;
}

test('easy exit: Comfort\'s easy exit on (or its data file missing while Comfort is installed): the app sees ' +
  'comfort, and switching ours on is refused with the reason; Comfort\'s off, ours switches on', async (t) => {
  t.b.comfort(null);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  await waitFor(() => c.last().easyExit.status === 'comfort', 'comfort (no data file: Comfort\'s default is on)');
  t.b.comfort(COMFORT_ON);
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  assert.deepStrictEqual(await c.reply(1), { ok: false, id: 1, error: 'Comfort\'s easy exit is on' });
  assert.strictEqual(c.last().easyExit.enabled, false);
  assert.deepStrictEqual(t.b.helperPids('start', t.b.carLog), [], 'no car helper');
  t.b.comfort('{"settings":');   // not JSON: counts as on (Comfort reads it so too)
  await sleep(300);   // negative: a broken Comfort data file does not turn Comfort's easy exit off
  assert.strictEqual(c.last().easyExit.status, 'comfort');
  t.b.comfort(COMFORT_OFF);
  await waitFor(() => c.last().easyExit.status === 'off', 'off once Comfort\'s is off');
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', enabled: true });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
});

test('easy exit: Comfort changed while the master switch is off is read afresh when it comes back on ' +
  '(off: comfort -> ready; on: ready -> comfort)', async (t) => {
  t.b.comfort(COMFORT_OFF);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await c.reply(1);
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  t.b.comfort(COMFORT_ON);
  await waitFor(() => c.last().easyExit.status === 'comfort', 'comfort');
  // master off: the poll stops; Comfort switches off while it is off; master on reads it afresh -> ready
  c.send({ cmd: 'set', id: 2, feature: 'master', enabled: false });
  await c.reply(2);
  await waitFor(() => c.last().easyExit.status === 'master-off', 'master off');
  t.b.comfort(COMFORT_OFF);
  await sleep(300);   // negative: the status stays master-off while the master is off
  assert.strictEqual(c.last().easyExit.status, 'master-off');
  c.send({ cmd: 'set', id: 3, feature: 'master', enabled: true });
  await c.reply(3);
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready after master on', 5000);
  // the other way: Comfort switches on while the master is off; master on reads it afresh -> comfort
  c.send({ cmd: 'set', id: 4, feature: 'master', enabled: false });
  await c.reply(4);
  await waitFor(() => c.last().easyExit.status === 'master-off', 'master off again');
  t.b.comfort(COMFORT_ON);
  await sleep(300);   // deliberate: let the poll see Comfort's change while the master is off; master on reads it afresh
  c.send({ cmd: 'set', id: 5, feature: 'master', enabled: true });
  await c.reply(5);
  await waitFor(() => c.last().easyExit.status === 'comfort', 'comfort after master on', 5000);
});

test('easy exit: Comfort not installed (no folder) does not disable ours', async (t) => {
  await t.b.start();
  const c = t.client();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
});

test('easy exit: Comfort\'s easy exit switched on while ours moves the seat: it stops at once (Disabled, the ' +
  'sitting position kept, the car helper stopped); off again, ours is back out and the buckle returns the seat', async (t) => {
  t.b.comfort(COMFORT_OFF);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  const sat = await exitStarted(t, c);
  const pid = t.b.helperPids('start', t.b.carLog)[0];
  t.b.comfort(COMFORT_ON);
  await waitFor(() => c.last().easyExit.status === 'comfort', 'comfort');
  assert.strictEqual(c.last().easyExit.enabled, true, 'our setting is kept');
  const between = await stoppedBetween(t, sat);
  await waitFor(() => !alive(pid), 'car helper stopped');
  t.b.comfort(COMFORT_OFF);
  await waitFor(() => c.last().easyExit.status === 'out', 'out again (the sitting position kept)', 5000);
  assert.ok(Math.abs(t.b.car().seat.SLV - between) <= 2, 'nothing moved');
  const mark = t.b.logMark();
  t.b.setCar({ beltDR: 0 });
  await t.b.heard(mark, 'signal belt driver 0 (unbuckled)', 'the driver belt unbuckle heard');
  t.b.setCar({ beltDR: 1 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'returned', 10000);
  await t.b.stopped('the seat stopped');
  assert.ok(Math.abs(t.b.car().seat.SLV - sat) <= MOVE_END_SLACK, 'back where the driver sat: ' + sat + ' -> ' + t.b.car().seat.SLV);
});

test('easy exit: the master switch off while the seat moves stops it at once (master-off); on again, out with the ' +
  'sitting position kept', async (t) => {
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  const sat = await exitStarted(t, c);
  c.send({ cmd: 'set', id: 1, feature: 'master', enabled: false });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.status === 'master-off', 'master-off');
  const between = await stoppedBetween(t, sat);
  c.send({ cmd: 'set', id: 2, feature: 'master', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'out', 'out', 5000);
  assert.ok(Math.abs(t.b.car().seat.SLV - between) <= 2, 'nothing moved');
  const saved = () => { try { return JSON.parse(fs.readFileSync(t.b.eeState, 'utf8')); } catch (e) { return {}; } };
  await waitFor(() => saved().sitting, 'the sitting position saved');
  assert.strictEqual(saved().sitting.SLV, sat, 'the sitting position kept');
});

// --- easy exit shadow mode ---------------------------------------------------------------------------------------

const Proto = require('../lib/easy-exit/protocol');

// Every line the fake seat module received (helper's protocol): only sub lines and exact gateway session/position
// requests may ever arrive; no motor job and no STOP.
function assertShadowHelperLines(requests) {
  const allowed = [];
  [Proto.DRIVER_SEAT, Proto.PASSENGER_SEAT].forEach((unit) => {
    allowed.push(Proto.udsRequest(unit, Proto.READ_POSITIONS), Proto.udsRequest(unit, Proto.SESSION_EXTENDED),
      Proto.udsRequest(unit, Proto.SESSION_DEFAULT));
  });
  const allowedSet = allowed.map((h) => h.toLowerCase());
  requests.forEach((line) => {
    const w = line.split(' ');
    if (w[0] === 'sub') return;
    assert.strictEqual(w[0], 'call', 'unexpected helper line: ' + line);
    assert.strictEqual(w.slice(2, 6).join(' '), Proto.GATEWAY_CALL, 'not the gateway: ' + line);
    assert.ok(allowedSet.indexOf(String(w[6]).toLowerCase()) >= 0, 'helper got a line shadow mode must block: ' + line);
  });
}

// Before t.b.start(): a settings file that keeps easy exit in shadow mode (off by default; set over the protocol).
function shadowSettings(t) {
  if (!fs.existsSync(path.join(t.dir, 'var'))) fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 4, master: { enabled: true },
    easyExit: { enabled: false, shadow: true } }));
}

// The fake car standing in P, switched off (ending, then residing).
function shadowSwitchOff(t) {
  t.b.setCar({ beltDR: 1 });
  t.b.setCar({ cond: COND_ENDING });
  setTimeout(() => t.b.setCar({ cond: COND_RESIDING }), 240);
}

test('easy exit shadow: a full exit and return run the core (exiting, out, returning, ready), no motor job or STOP ' +
  'reaches the helper, the fake seat does not move, and the decision log records the move and signals', async (t) => {
  shadowSettings(t);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const before = t.b.car().seat;
  shadowSwitchOff(t);
  await waitFor(() => c.last().easyExit.status === 'exiting', 'exiting', 5000);
  await sleep(400);   // negative: no move entries are written to the log while the move is buffered
  assert.ok(!/status exiting/.test(t.b.decisionLog()), 'entries are buffered during the move');
  await waitFor(() => c.last().easyExit.status === 'out', 'out', 10000);
  assert.ok(!fs.existsSync(t.b.eeState), 'shadow mode never writes the real easy-exit.json');
  await waitFor(() => fs.existsSync(t.b.eeShadowState), 'the shadow state saved');
  const st = JSON.parse(fs.readFileSync(t.b.eeShadowState, 'utf8'));
  assert.ok(st.core && st.core.sitting && st.core.out, 'core state saved with the offset: ' + JSON.stringify(st));
  assert.ok(Math.abs(st.offset.SLV + 200) <= 10, 'virtual offset back 200: ' + st.offset.SLV);
  await waitFor(() => /move exit end/.test(t.b.decisionLog()), 'the exit log flushed');
  const mark = t.b.logMark();
  t.b.setCar({ beltDR: 0 });
  await t.b.heard(mark, 'signal belt driver 0 (unbuckled)', 'the driver belt unbuckle heard');
  t.b.setCar({ beltDR: 1 });
  await waitFor(() => c.states().some((s) => s.easyExit.status === 'returning'), 'returning', 5000);
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready again', 10000);
  await sleep(300);   // negative: the fake seat never moved (the return was virtual)
  assert.deepStrictEqual(t.b.car().seat, before, 'the fake seat never moved');
  assertShadowHelperLines(t.b.requests());
  const seen = c.states().map((s) => s.easyExit.status).filter((x, i, a) => x !== a[i - 1]);
  ['exiting', 'out', 'returning', 'ready'].forEach((s) => assert.ok(seen.indexOf(s) >= 0, 'saw ' + s + ': ' + seen.join(' ')));
  await waitFor(() => /move return end/.test(t.b.decisionLog()), 'the return log flushed');
  const log = t.b.decisionLog();
  assert.ok(new RegExp('service start mode shadow version ' + VERSION_RE + '(\\s|$)').test(log), 'service start: ' + log.slice(0, 800));
  assert.ok(/core: switched off while standing: exit/.test(log), 'core log line');
  ['exiting', 'out', 'returning', 'ready'].forEach((s) => assert.ok(new RegExp('status ' + s + '(\\s|$)').test(log), 'status ' + s));
  assert.ok(/signal condition 12 \(ending\)/.test(log), 'condition change');
  assert.ok(/signal gear 3 \(P\)/.test(log), 'gear change');
  assert.ok(/signal belt driver/.test(log), 'driver belt');
  assert.ok(/signal belt rear-left/.test(log), 'rear-left belt');
  assert.ok(/signal door driver/.test(log), 'door');
  assert.ok(/signal remote start/.test(log), 'remote start');
  assert.ok(/signal parking brake/.test(log), 'parking brake');
  assert.ok(/signal speed 0 km\/h \(standing\)/.test(log), 'speed crossing the standing threshold');
  assert.ok(log.split('\n').some((l) => /^\S+ signal seat switch released$/.test(l)),
    'driver seat switch');
  assert.ok(log.split('\n').some((l) => /^\S+ passenger: signal seat switch released$/.test(l)),
    'passenger seat switch');
  assert.ok(/motor job SLV rearward \(-\) would send start/.test(log), 'job start');
  assert.ok(/motor job SLV .* would send STOP at/.test(log), 'STOP');
  assert.ok(/move exit start real position \{/.test(log), 'exit start real position');
  assert.ok(/move exit end real position \{/.test(log), 'exit end real position');
  assert.ok(/move return start real position \{/.test(log), 'return start real position');
  assert.ok(/move return end real position \{/.test(log), 'return end real position');
  assert.ok(!fs.existsSync(t.b.eeState), 'the real state file stayed absent');
});

test('easy exit shadow: switching the driver off mid-move still lets its finishing reads and session close pass; nothing goes to 0x6E when the passenger was never on', async (t) => {
  shadowSettings(t);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  shadowSwitchOff(t);
  await waitFor(() => c.last().easyExit.status === 'exiting', 'exiting', 5000);
  await waitFor(() => t.b.requests().filter((l) => /f26d22/i.test(l)).length >= 2, 'the driver move has started', 5000);
  const before = t.b.requests().length;
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', enabled: false });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  await waitFor(() => c.last().easyExit.status === 'off', 'off');
  await waitFor(() => /move exit end/.test(t.b.decisionLog()), 'the move ended', 8000);
  const after = t.b.requests().slice(before);
  assert.ok(after.some((l) => /f26d22/i.test(l)), 'a driver position read still reached the helper after off: ' + JSON.stringify(after));
  assert.ok(after.some((l) => /f26d10000001000000010100/i.test(l)), 'the driver session close reached the helper after off: ' +
    JSON.stringify(after));
  assert.deepStrictEqual(t.b.requests().filter((l) => /f26e/i.test(l)), [], 'nothing sent to 0x6E when the passenger was never on');
  assertShadowHelperLines(t.b.requests());
});

test('easy exit shadow: switching the passenger off mid-move still lets its finishing reads and session close pass', async (t) => {
  shadowSettings(t);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', passenger: { enabled: true } });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.passenger.status === 'ready', 'passenger ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  t.b.setCar({ beltPS: 1, occPS: 3 });
  await waitFor(() => {
    const log = t.b.decisionLog();
    return /signal belt passenger 1 \(buckled\)/.test(log) && /signal passenger occupancy 3/.test(log);
  }, 'the passenger buckled and occupied heard', 3000);
  t.b.setCar({ beltPS: 0 });
  await waitFor(() => c.last().easyExit.passenger.status === 'exiting', 'passenger exiting', 5000);
  await waitFor(() => t.b.requests().filter((l) => /f26e22/i.test(l)).length >= 2, 'the passenger move has started', 5000);
  const before = t.b.requests().length;
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', passenger: { enabled: false } });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  await waitFor(() => c.last().easyExit.passenger.status === 'off', 'passenger off');
  await waitFor(() => /move exit end/.test(t.b.decisionLog()), 'the passenger move ended', 8000);
  const after = t.b.requests().slice(before);
  assert.ok(after.some((l) => /f26e22/i.test(l)), 'a passenger position read still reached the helper after off: ' +
    JSON.stringify(after));
  assert.ok(after.some((l) => /f26e10000001000000010100/i.test(l)), 'the passenger session close reached the helper after off: ' +
    JSON.stringify(after));
  assert.deepStrictEqual(t.b.requests().filter((l) => /f26d/i.test(l)), [], 'nothing sent to 0x6D');
  assertShadowHelperLines(t.b.requests());
});

test('easy exit shadow: an interruption during the exit (switch-on) triggers a STOP, synthesised silently: the ' +
  'helper sees no motor job or STOP and the fake seat does not move', async (t) => {
  shadowSettings(t);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const before = t.b.car().seat;
  shadowSwitchOff(t);
  await waitFor(() => c.last().easyExit.status === 'exiting', 'exiting', 5000);
  await waitFor(() => t.b.requests().filter((l) => /f26d22/i.test(l)).length >= 2, 'the exit move has started', 5000);
  t.b.setCar({ cond: 0x08 });   // switched on during the exit: STOP, Out
  await waitFor(() => c.last().easyExit.status === 'out', 'out after the stop', 5000);
  await waitFor(() => /STOP/.test(t.b.decisionLog()), 'the STOP logged', 3000);
  const log = t.b.decisionLog();
  assert.ok(/motor job SLV rearward .* would send/.test(log), 'the job that would have run: ' + log);
  assert.ok(/motor job SLV rearward .* would send STOP/.test(log), 'its STOP: ' + log);
  assert.deepStrictEqual(t.b.car().seat, before, 'the fake seat never moved');
  assertShadowHelperLines(t.b.requests());
});

test('easy exit: the boot clock is read from /proc/uptime, which counts sleeps; where it can\'t be read, one warning ' +
  'at the start', async (t) => {
  const ee = require('../lib/easy-exit');
  const logs = [];
  const make = (clock) => ee.createEasyExit({ helper: path.join(t.dir, 'no-helper'), stateFile: path.join(t.dir, 'ee.json'),
    log: (s) => logs.push(s), clock: clock });
  make();
  assert.deepStrictEqual(logs.filter((l) => /uptime/.test(l)), [], 'read on Linux');
  const up = parseFloat(fs.readFileSync('/proc/uptime', 'utf8'));
  assert.ok(up > 0, 'uptime ' + up);
  let reads = 0;
  make({ wall: () => Date.now(), mono: () => 0, boot: () => { reads++; throw new Error('ENOENT'); } });
  assert.strictEqual(logs.filter((l) => /\/proc\/uptime/.test(l)).length, 1, logs.join('\n'));
  assert.ok(/wall clock/.test(logs.filter((l) => /\/proc\/uptime/.test(l))[0]), 'says what it uses instead: ' + logs.join('\n'));
  assert.strictEqual(reads, 1, 'tried once');
});

test('easy exit: shadow is off by default; a file older than version 4 reads it as off, a version-4 file keeps exactly true', async (t) => {
  const ee = require('../lib/easy-exit');
  const notes = [];
  const note = (s) => notes.push(s);
  assert.strictEqual(ee.loadSettings(undefined, 4, note).shadow, false);
  assert.strictEqual(ee.loadSettings({}, 4, note).shadow, false);
  assert.strictEqual(ee.loadSettings({ shadow: 'true' }, 4, note).shadow, false);
  assert.strictEqual(ee.loadSettings({ shadow: 1 }, 4, note).shadow, false);
  assert.strictEqual(ee.loadSettings({ shadow: true }, 4, note).shadow, true);
  assert.strictEqual(ee.loadSettings({ shadow: false }, 3, note).shadow, false);
  assert.strictEqual(ee.loadSettings({ enabled: true }, 2, note).shadow, false);
  assert.strictEqual(ee.loadSettings({ shadow: true }, undefined, note).shadow, false, 'a file without a version is old');
  assert.deepStrictEqual(notes, ['easy exit shadow mode turned off'], 'only the flipped true is noted');
  notes.length = 0;
  assert.strictEqual(ee.loadSettings({ shadow: true }, 3, note).shadow, false);
  assert.deepStrictEqual(notes, ['easy exit shadow mode turned off']);
  assert.strictEqual(ee.loadSettings({ shadow: true }, 3).shadow, false, 'no note function is fine');
  fs.mkdirSync(path.join(t.dir, 'var'));
  const FLIP = 'settings: version 3 file: easy exit shadow mode turned off';
  const V3_TRUE = '{"version":3,"master":{"enabled":true},"easyExit":{"enabled":true,"shadow":true}}';
  // [file text (null: no file), shadow and enabled wanted, the flip logged]; missing, broken and old files are live and off
  const cases = [
    [null, false, false, false],
    ['{"version":3,"master":{"enabled":true},"easyExit":', false, false, false],
    ['{"version":2,"master":{"enabled":true},"easyExit":{"enabled":true}}', false, false, false],
    [V3_TRUE, false, true, true],
    ['{"version":3,"master":{"enabled":true},"easyExit":{"enabled":true,"shadow":false}}', false, true, false],
    ['{"version":4,"master":{"enabled":true},"easyExit":{"enabled":false,"shadow":true}}', true, false, false],
    ['{"version":4,"master":{"enabled":true},"easyExit":{"enabled":false,"shadow":false}}', false, false, false],
  ];
  for (const [text, shadow, enabled, flipped] of cases) {
    if (text === null) { try { fs.unlinkSync(t.b.settings); } catch (e) { /* none */ } } else fs.writeFileSync(t.b.settings, text);
    t.b.out = '';
    await t.b.start();
    const c = t.client();
    await c.waitFirstState();
    assert.deepStrictEqual([c.last().easyExit.shadow, c.last().easyExit.enabled], [shadow, enabled], String(text));
    assert.strictEqual(t.b.out.indexOf(FLIP) >= 0, flipped, 'the flip logged only for a saved true in an older file: ' +
      text + '\n' + t.b.out);
    await t.b.stop();
  }
  // a version-3 true, once saved, is a version-4 false
  fs.writeFileSync(t.b.settings, V3_TRUE);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', moveBack: 'little' });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  const saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8'));
  assert.deepStrictEqual([saved.version, saved.easyExit.shadow, saved.easyExit.enabled], [4, false, true]);
});

test('easy exit: a live start deletes a leftover shadow state file; a shadow start keeps it', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  const leftover = JSON.stringify({ core: { sitting: { SLV: 33000 }, out: { SLV: 32800 } }, offset: { SLV: -200, SHV: 0, LNV: 0, SNV: 0 } });
  fs.writeFileSync(t.b.eeShadowState, leftover);
  shadowSettings(t);
  await t.b.start();
  let c = t.client();
  await c.waitFirstState();
  assert.strictEqual(c.last().easyExit.shadow, true);
  await sleep(200);   // negative: a shadow start leaves its own state file alone
  assert.strictEqual(fs.readFileSync(t.b.eeShadowState, 'utf8'), leftover, 'kept in shadow mode');
  await t.b.stop();
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 3, master: { enabled: true }, easyExit: { enabled: false, shadow: true } }));
  await t.b.start();
  c = t.client();
  await c.waitFirstState();
  assert.strictEqual(c.last().easyExit.shadow, false);
  await waitFor(() => !fs.existsSync(t.b.eeShadowState), 'the leftover shadow state deleted at the live start');
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', shadow: true });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'ready', 'shadow mode ready, not out from the deleted file');
});

test('easy exit: started with the master switch off, a leftover shadow state file goes when it is switched on (live)', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.eeShadowState, JSON.stringify({ core: null, offset: null }));
  fs.writeFileSync(t.b.settings, JSON.stringify({ master: { enabled: false }, easyExit: { enabled: false, shadow: true } }));
  t.b.out = '';
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  assert.ok(t.b.out.indexOf('settings: unversioned file: easy exit shadow mode turned off') >= 0, t.b.out);
  await sleep(200);   // negative: nothing of easy exit starts while the master switch is off
  assert.ok(fs.existsSync(t.b.eeShadowState), 'kept while the master switch is off');
  c.send({ cmd: 'set', id: 1, feature: 'master', enabled: true });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => !fs.existsSync(t.b.eeShadowState), 'deleted at the live start');
  assert.strictEqual(c.last().easyExit.shadow, false);
});

test('easy exit: shadow is in the state and set; changing it is refused while enabled, while a move runs, and ' +
  'with enabled: true; accepted while off; saved', async (t) => {
  shadowSettings(t);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  assert.strictEqual(c.last().easyExit.shadow, true);
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await c.reply(1);
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', shadow: false });
  let r = await c.reply(2);
  assert.strictEqual(r.ok, false);
  assert.ok(/shadow/.test(r.error) && /off/.test(r.error), r.error);
  assert.strictEqual(c.last().easyExit.shadow, true);
  c.send({ cmd: 'set', id: 3, feature: 'easyExit', enabled: false });
  await c.reply(3);
  await waitFor(() => c.last().easyExit.status === 'off', 'off');
  c.send({ cmd: 'set', id: 4, feature: 'easyExit', shadow: false, enabled: true });
  r = await c.reply(4);
  assert.strictEqual(r.ok, false);
  assert.ok(/shadow/.test(r.error), r.error);
  assert.strictEqual(c.last().easyExit.enabled, false);
  assert.strictEqual(c.last().easyExit.shadow, true);
  c.send({ cmd: 'set', id: 5, feature: 'easyExit', shadow: 'yes' });
  assert.strictEqual((await c.reply(5)).error, 'shadow must be true or false');
  c.send({ cmd: 'set', id: 6, feature: 'easyExit', shadow: false });
  assert.deepStrictEqual(await c.reply(6), { ok: true, id: 6 });
  await waitFor(() => c.last().easyExit.shadow === false, 'shadow false in state');
  assert.strictEqual(JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).easyExit.shadow, false);
  // the same value again is fine
  c.send({ cmd: 'set', id: 7, feature: 'easyExit', shadow: false });
  assert.deepStrictEqual(await c.reply(7), { ok: true, id: 7 });
});

test('easy exit: switching shadow off and on keeps the state files separate; a virtual out causes no real move', async (t) => {
  shadowSettings(t);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const before = t.b.car().seat;
  shadowSwitchOff(t);
  await waitFor(() => c.last().easyExit.status === 'out', 'virtual out', 10000);
  await waitFor(() => fs.existsSync(t.b.eeShadowState), 'shadow state written');
  assert.ok(!fs.existsSync(t.b.eeState), 'real state absent in shadow mode');
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', enabled: false });
  await c.reply(2);
  await waitFor(() => c.last().easyExit.status === 'off', 'off');
  c.send({ cmd: 'set', id: 3, feature: 'easyExit', shadow: false });
  assert.deepStrictEqual(await c.reply(3), { ok: true, id: 3 });
  await waitFor(() => c.last().easyExit.shadow === false, 'real mode');
  await waitFor(() => / mode live\n/.test(t.b.decisionLog()), 'mode change to live logged');
  assert.ok(!fs.existsSync(t.b.eeShadowState), 'going back to real mode deletes the shadow state file');
  assert.ok(!fs.existsSync(t.b.eeState), 'the virtual out never became a real state');
  c.send({ cmd: 'set', id: 4, feature: 'easyExit', enabled: true });
  await c.reply(4);
  await waitFor(() => c.last().easyExit.status === 'ready', 'real mode ready, not out');
  await sleep(400);   // negative: real mode stays ready and moves nothing
  assert.strictEqual(c.last().easyExit.status, 'ready');
  assert.deepStrictEqual(t.b.car().seat, before, 'no real move');
  assert.deepStrictEqual(t.b.car().jobs, [], 'no real motor job');
  // a real saved state is not read in shadow mode, and is left untouched
  c.send({ cmd: 'set', id: 5, feature: 'easyExit', enabled: false });
  await waitFor(() => c.last().easyExit.status === 'off', 'off again');
  const real = JSON.stringify({ automatic: true, sitting: { SLV: 33000 }, out: { SLV: 32800 } });
  fs.writeFileSync(t.b.eeState, real);
  c.send({ cmd: 'set', id: 6, feature: 'easyExit', shadow: true });
  assert.deepStrictEqual(await c.reply(6), { ok: true, id: 6 });
  await waitFor(() => c.last().easyExit.shadow === true, 'shadow mode again');
  await waitFor(() => / mode shadow\n/.test(t.b.decisionLog()), 'mode change back to shadow logged');
  assert.strictEqual(fs.readFileSync(t.b.eeState, 'utf8'), real, 'real easy-exit.json untouched in shadow mode');
  assert.ok(!fs.existsSync(t.b.eeShadowState), 'shadow state still absent (not taken from real)');
  c.send({ cmd: 'set', id: 7, feature: 'easyExit', enabled: true });
  await c.reply(7);
  await waitFor(() => c.last().easyExit.status === 'ready', 'shadow mode ready, not out from real state');
  await sleep(400);   // negative: shadow mode ignores the real saved state (stays ready, moves nothing)
  assert.strictEqual(c.last().easyExit.status, 'ready');
  assert.strictEqual(fs.readFileSync(t.b.eeState, 'utf8'), real, 'real state still untouched');
  assert.deepStrictEqual(t.b.car().seat, before, 'still no real move');
  assertShadowHelperLines(t.b.requests());
});

test('easy exit shadow: a restart while virtually out restores Out from the shadow state and then returns, ' +
  'moving no real seat', async (t) => {
  shadowSettings(t);
  await t.b.start();
  let c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const before = t.b.car().seat;
  shadowSwitchOff(t);
  await waitFor(() => c.last().easyExit.status === 'out', 'virtual out', 10000);
  await waitFor(() => fs.existsSync(t.b.eeShadowState), 'shadow state saved');
  const saved = JSON.parse(fs.readFileSync(t.b.eeShadowState, 'utf8'));
  assert.ok(saved.core.out && Math.abs(saved.offset.SLV + 200) <= 10, JSON.stringify(saved));
  await t.b.stop();
  t.b.out = '';
  await t.b.start();
  c = t.client();
  await waitFor(() => c.last() && c.last().easyExit.status === 'out', 'out after the restart');
  await sleep(800);   // negative: the restart moves no real seat
  assert.deepStrictEqual(t.b.car().seat, before, 'no real movement after the restart');
  assert.ok(!fs.existsSync(t.b.eeState), 'still never the real state file');
  const mark = t.b.logMark();
  t.b.setCar({ beltDR: 0 });
  await t.b.heard(mark, 'signal belt driver 0 (unbuckled)', 'the driver belt unbuckle heard');
  t.b.setCar({ beltDR: 1 });
  await waitFor(() => c.states().some((s) => s.easyExit.status === 'returning'), 'returning', 5000);
  await waitFor(() => c.last().easyExit.status === 'ready', 'returned', 10000);
  await sleep(300);   // negative: the virtual return moves no real seat
  assert.deepStrictEqual(t.b.car().seat, before, 'the return moved only the virtual seat');
  assertShadowHelperLines(t.b.requests());
  const log = t.b.decisionLog();
  assert.strictEqual((log.match(/service start/g) || []).length, 2, 'one service start per backend start');
  assert.strictEqual((log.match(new RegExp('service start mode shadow version ' + VERSION_RE + '(\\s|$)', 'gm')) || []).length, 2);
  assert.ok(/signal condition|signal gear/.test(log));
});

test('easy exit live: the decision log records the same entries (mode live, positions real only, sent jobs and ' +
  'STOPs) and buffers during the move', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.writeFileSync(t.b.settings, JSON.stringify({ version: 3, master: { enabled: true },
    easyExit: { enabled: true, shadow: false } }));
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const sat = t.b.car().seat;
  t.b.setCar({ beltDR: 1 });
  t.b.setCar({ cond: COND_ENDING });
  setTimeout(() => t.b.setCar({ cond: COND_RESIDING }), 240);
  await waitFor(() => c.last().easyExit.status === 'exiting', 'exiting', 5000);
  await sleep(400);   // negative: no move entries are written to the log while the live move is buffered
  assert.ok(!/status exiting/.test(t.b.decisionLog()), 'entries are buffered during a live move');
  await waitFor(() => c.last().easyExit.status === 'out', 'out', 10000);
  await waitFor(() => /move exit end/.test(t.b.decisionLog()), 'the live move log flushed');
  const log = t.b.decisionLog();
  assert.ok(new RegExp('service start mode live version ' + VERSION_RE + '(\\s|$)').test(log), 'service start says live and version: ' + log.slice(0, 500));
  assert.ok(/status exiting/.test(log) && /status out/.test(log), 'status changes');
  assert.ok(/signal condition 12 \(ending\)/.test(log) && /signal gear 3 \(P\)/.test(log), 'signal changes');
  assert.ok(/core: switched off while standing: exit/.test(log), 'core log line');
  assert.ok(/motor job SLV rearward \(-\) sent start real \d+/.test(log), 'sent job with real position: ' + log);
  assert.ok(/motor job SLV .* sent STOP at real \d+/.test(log), 'sent STOP with real position');
  assert.ok(/move exit start real position \{/.test(log) && /move exit end real position \{/.test(log), 'real positions');
  assert.ok(!/virtual/.test(log), 'live log has no virtual position');
  assert.ok(!/would send/.test(log), 'live log says sent, not would send');
  assert.ok(sat.SLV > 0);
});

test('easy exit live: a decision logger whose every method throws does not stop or delay a STOP (the seat stops ' +
  'just as without it)', async (t) => {
  const dl = path.join(ROOT, 'lib', 'easy-exit', 'decision-log.js');
  const auto = path.join(ROOT, 'automations.js');
  const preload = 'const dl=require(' + JSON.stringify(dl) + ');' +
    "['write','setBuffering','flush','line','append'].forEach(function(k){dl.DecisionLog.prototype[k]=function(){throw new Error(k);};});" +
    "dl.SignalTracker.prototype.update=function(){throw new Error('update');};" +
    'require(' + JSON.stringify(auto) + ');';
  const run = async (throwing) => {
    const dir = tmpdir();
    const proc = fakeProc(dir, 'hook');
    const b = new Backend({ dir: dir, proc: proc });
    b.mode('ok');
    b.carOpts = carOpts({ rates: { SLV: [20, 20] } });
    const clients = [];
    try {
      if (throwing) b.nodeArgs = ['-e', preload];
      fs.mkdirSync(path.join(dir, 'var'));
      fs.writeFileSync(b.settings, JSON.stringify({ version: 3, master: { enabled: true },
        easyExit: { enabled: true, shadow: false } }));
      await b.start();
      const c = new Client(b.sock);
      clients.push(c);
      await waitFor(() => c.last() && c.last().easyExit.status === 'ready', 'ready', 8000);
      await waitFor(() => b.car(), 'the fake car writes its state');
      const sat = b.car().seat.SLV;
      b.setCar({ beltDR: 1 });
      b.setCar({ cond: COND_ENDING });
      setTimeout(() => b.setCar({ cond: COND_RESIDING }), 240);
      await waitFor(() => b.car().seat.SLV < sat - 30, 'the seat moves', 6000);
      b.setCar({ cond: 0x08 });   // switch-on during the exit: an urgent STOP
      await waitFor(() => c.last().easyExit.status === 'out', 'out after the stop', 6000);
      await b.stopped('the seat stops');
      await sleep(300);   // negative: the seat stays stopped after the STOP
      const car = b.car();
      return { status: c.last().easyExit.status, seat: car.seat.SLV, last: car.jobs[car.jobs.length - 1],
        motors: car.motors, requests: b.requests() };
    } finally {
      clients.forEach((c) => c.c.destroy());
      if (b.p) {
        if (b.p.exitCode === null && b.p.signalCode === null) b.p.kill('SIGKILL');
        await b.exited;
      }
      b.helperPids('start').concat(b.helperPids('start', b.carLog)).forEach(killIfAlive);
      rmrf(dir);
    }
  };
  const normal = await run(false);
  const throwing = await run(true);
  assert.strictEqual(throwing.status, normal.status);
  assert.strictEqual(throwing.status, 'out');
  assert.deepStrictEqual(throwing.motors, []);
  assert.strictEqual(throwing.last.dir, 0, 'last job is the STOP');
  assert.strictEqual(normal.last.dir, 0);
  assert.ok(Math.abs(throwing.seat - normal.seat) <= 6, 'stopped at the same place: ' + normal.seat + ' vs ' + throwing.seat);
}, 30000);

test('easy exit: the helper dying mid-exit and mid-return gives the same status sequence in live and shadow mode ' +
  '(the core is left in exiting/returning in both; not patched here)', async (t) => {
  const run = async (mode, phase) => {
    const dir = tmpdir();
    const proc = fakeProc(dir, 'hook');
    const b = new Backend({ dir: dir, proc: proc });
    b.mode('ok');
    const clients = [];
    try {
      fs.mkdirSync(path.join(dir, 'var'));
      fs.writeFileSync(b.settings, JSON.stringify({ version: 4, master: { enabled: true },
        easyExit: { enabled: true, shadow: mode === 'shadow' } }));
      await b.start();
      const c = new Client(b.sock);
      clients.push(c);
      await waitFor(() => c.last() && c.last().easyExit.status === 'ready', 'ready ' + mode + ' ' + phase, 8000);
      await waitFor(() => b.car(), 'the fake car writes its state');
      b.setCar({ beltDR: 1 });
      let moveReqMark = b.requests().length;
      b.setCar({ cond: COND_ENDING });
      setTimeout(() => b.setCar({ cond: COND_RESIDING }), 240);
      if (phase === 'return') {
        await waitFor(() => c.last().easyExit.status === 'out', 'out for return ' + mode, 10000);
        const mark = b.logMark();
        b.setCar({ beltDR: 0 });
        await b.heard(mark, 'signal belt driver 0 (unbuckled)', 'the driver belt unbuckle heard ' + mode, 4000);
        moveReqMark = b.requests().length;
        b.setCar({ beltDR: 1 });
        await waitFor(() => c.last().easyExit.status === 'returning', 'returning ' + mode, 5000);
      } else {
        await waitFor(() => c.last().easyExit.status === 'exiting', 'exiting ' + mode, 5000);
      }
      // a second position read: the move is under way (in shadow mode no motor job reaches the helper to wait for)
      await waitFor(() => b.requests().slice(moveReqMark).filter((l) => /f26d22/i.test(l)).length >= 2,
        'the move under way ' + phase + ' ' + mode, 5000);
      const pids = b.helperPids('start', b.carLog);
      process.kill(pids[pids.length - 1], 'SIGKILL');
      await waitFor(() => b.helperPids('start', b.carLog).length > pids.length, 'helper restart ' + mode, 5000);
      await sleep(600);   // negative: the helper restart does not add statuses (the core stays in exiting/returning)
      const seq = [];
      c.states().map((s) => s.easyExit.status).forEach((s) => {
        if (!seq.length || seq[seq.length - 1] !== s) seq.push(s);
      });
      return seq;
    } finally {
      clients.forEach((c) => c.c.destroy());
      if (b.p) {
        if (b.p.exitCode === null && b.p.signalCode === null) b.p.kill('SIGKILL');
        await b.exited;
      }
      b.helperPids('start').concat(b.helperPids('start', b.carLog)).forEach(killIfAlive);
      rmrf(dir);
    }
  };
  const liveExit = await run('live', 'exit');
  const shadowExit = await run('shadow', 'exit');
  assert.deepStrictEqual(shadowExit, liveExit, 'mid-exit live [' + liveExit.join(', ') + '] shadow [' + shadowExit.join(', ') + ']');
  const liveReturn = await run('live', 'return');
  const shadowReturn = await run('shadow', 'return');
  assert.deepStrictEqual(shadowReturn, liveReturn, 'mid-return live [' + liveReturn.join(', ') + '] shadow [' +
    shadowReturn.join(', ') + ']');
}, 60000);

test('easy exit shadow: real seat movement still shows through the offset; saveExitPosition saves the real ' +
  'position (offset removed)', async (t) => {
  shadowSettings(t);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const sat = t.b.car().seat;
  shadowSwitchOff(t);
  await waitFor(() => c.last().easyExit.status === 'out', 'virtual out', 10000);
  // save current position while virtually out: must be the real seat, not real + virtual offset
  c.send({ cmd: 'saveExitPosition', id: 2 });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  await waitFor(() => c.last().easyExit.exitPosition, 'saved exit position');
  assert.deepStrictEqual(c.last().easyExit.exitPosition, { SLV: sat.SLV, SHV: sat.SHV });
  // move the real seat by itself (the seat switch / a memory recall)
  const movedTo = sat.SLV + 20;
  t.b.driveTo('SLV', movedTo);
  await waitFor(() => Math.abs(t.b.car().seat.SLV - movedTo) <= 1, 'the real seat moved', 4000);
  const realNow = t.b.car().seat;
  const mark = t.b.logMark();
  t.b.setCar({ beltDR: 0 });
  await t.b.heard(mark, 'signal belt driver 0 (unbuckled)', 'the driver belt unbuckle heard');
  t.b.setCar({ beltDR: 1 });
  await waitFor(() => c.states().some((s) => s.easyExit.status === 'returning'), 'returning', 5000);
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready', 10000);
  await sleep(300);   // negative: the virtual return does not move the real seat
  const car = t.b.car();
  assert.ok(Math.abs(car.seat.SLV - realNow.SLV) <= 2, 'real seat stayed where it was moved: ' + realNow.SLV + ' -> ' + car.seat.SLV);
  const log = t.b.decisionLog();
  const m = /move return start real position (\{[^}]+\}) virtual position/.exec(log);
  assert.ok(m, 'return start logged: ' + log);
  const startReal = JSON.parse(m[1]);
  assert.ok(Math.abs(startReal.SLV - realNow.SLV) <= 1, 'real movement showed through: ' + JSON.stringify(startReal) +
    ' vs ' + realNow.SLV);
  assertShadowHelperLines(t.b.requests());
  // the return finished: the virtual offset is reset to 0 before the state is saved
  const afterReturn = JSON.parse(fs.readFileSync(t.b.eeShadowState, 'utf8'));
  assert.deepStrictEqual(afterReturn.offset, { SLV: 0, SHV: 0, LNV: 0, SNV: 0 }, 'offset reset to 0: ' +
    JSON.stringify(afterReturn.offset));
  assert.ok(!afterReturn.core.sitting, 'no sitting position after the return');
  // the next exit starts from the real seat (where it was actually moved to)
  const onMark = t.b.logMark();
  t.b.setCar({ cond: 0x0a });
  await t.b.heard(onMark, 'signal condition 10 (driving)', 'the car switched on');
  t.b.setCar({ cond: COND_ENDING });
  setTimeout(() => t.b.setCar({ cond: COND_RESIDING }), 240);
  await waitFor(() => c.last().easyExit.status === 'out', 'the next exit is out', 10000);
  const next = JSON.parse(fs.readFileSync(t.b.eeShadowState, 'utf8'));
  assert.ok(next.core && next.core.sitting, 'the next exit saved its sitting position');
  assert.ok(Math.abs(next.core.sitting.SLV - realNow.SLV) <= 1, 'next sitting is the real position: ' +
    next.core.sitting.SLV + ' vs ' + realNow.SLV);
}, 30000);

test('easy exit shadow: an unwritable decision log and a directory there never break the feature', async (t) => {
  fs.mkdirSync(path.join(t.dir, 'var'));
  fs.mkdirSync(t.b.eeLog);   // the log path is a directory: every write fails
  shadowSettings(t);
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const before = t.b.car().seat;
  shadowSwitchOff(t);
  await waitFor(() => c.last().easyExit.status === 'out', 'out despite the unwritable log', 10000);
  assert.deepStrictEqual(t.b.car().seat, before, 'no real movement');
  assertShadowHelperLines(t.b.requests());
});

test('easy exit decision log: changes only, never periodic signals; rotation at 256 KB to one .1; buffered during a ' +
  'move; unwritable paths survive', async (t) => {
  const decisionLogLib = require('../lib/easy-exit/decision-log');
  assert.strictEqual(decisionLogLib.DEFAULT_MAX_BYTES, 256 * 1024);
  const dir = path.join(t.dir, 'unit');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'x.log');
  let wall = Date.parse('2026-12-15T10:00:00.000Z');
  const lg = new decisionLogLib.DecisionLog({ file: file, now: () => wall, log: () => {} });
  for (let i = 0; i < 6000; i++) lg.write('line ' + i + ' ' + 'x'.repeat(40));
  const files = fs.readdirSync(dir).filter((f) => /^x\.log/.test(f)).sort();
  assert.deepStrictEqual(files, ['x.log', 'x.log.1'], 'one .1 kept');
  assert.ok(fs.statSync(file).size <= 256 * 1024 && fs.statSync(file + '.1').size <= 256 * 1024, 'bounded at 256 KB');
  const first = fs.readFileSync(file, 'utf8').split('\n')[0];
  assert.ok(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /.test(first), 'ISO wall-clock time: ' + first);
  // buffering
  const file2 = path.join(dir, 'buf.log');
  const lg2 = new decisionLogLib.DecisionLog({ file: file2, now: () => wall, log: () => {} });
  lg2.setBuffering(true);
  lg2.write('one');
  lg2.write('two');
  assert.ok(!fs.existsSync(file2), 'nothing written while buffering');
  lg2.setBuffering(false);
  assert.deepStrictEqual(fs.readFileSync(file2, 'utf8').trim().split('\n').length, 2);
  // a missing folder and a directory as the log path: no throw, feature unaffected
  const bad = new decisionLogLib.DecisionLog({ file: path.join(dir, 'no', 'such', 'x.log'), log: () => {} });
  bad.write('x');
  const dirLog = new decisionLogLib.DecisionLog({ file: dir, log: () => {} });
  dirLog.write('x');
  // signal tracker: repeated values (including periodic belts with new alive counters) are not logged, a real
  // change and a crossing of 0.5 km/h are
  const tr = new decisionLogLib.SignalTracker();
  assert.deepStrictEqual(tr.update('ev 0x1531 0x8002 0a0011120a0a02'), ['signal condition 10 (driving)']);
  assert.deepStrictEqual(tr.update('ev 0x1531 0x8002 0a0011120a0a02'), []);
  assert.deepStrictEqual(tr.update('ev 0x1531 0x8002 0c0011120c0c02'), ['signal condition 12 (ending)']);
  assert.deepStrictEqual(tr.update('ev 0x1536 0x8004 03'), ['signal gear 3 (P)']);
  assert.deepStrictEqual(tr.update('ev 0x1536 0x8004 03'), []);
  assert.deepStrictEqual(tr.update('ev 0x1536 0x8004 05'), ['signal gear 5 (D)']);
  assert.deepStrictEqual(tr.update('ev 0xb519 0x8008 0000'), ['signal speed 0 km/h (standing)']);
  assert.deepStrictEqual(tr.update('ev 0xb519 0x8008 0200'), ['signal speed 8 km/h (rolling)']);
  assert.deepStrictEqual(tr.update('ev 0xb519 0x8008 0280'), [], 'no log while still rolling');
  assert.deepStrictEqual(tr.update('ev 0xb519 0x8008 0000'), ['signal speed 0 km/h (standing)']);
  const seatHex = (pairs) => {
    const b = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1];
    pairs.forEach((p) => { b[p[0]] = p[1]; });
    return Proto.hexOf(b);
  };
  const drv = (pairs) => tr.update('ev 0xb512 0x8017 ' + seatHex(pairs));
  const ps = (pairs) => tr.update('ev 0xb512 0x8015 ' + seatHex(pairs));
  assert.deepStrictEqual(drv([]), ['signal seat switch released']);
  assert.deepStrictEqual(drv([]), [], 'no change');
  assert.deepStrictEqual(drv([[0, 1]]), ['signal seat switch held: fore-aft forward']);
  assert.deepStrictEqual(drv([[0, 1]]), [], 'no change');
  assert.deepStrictEqual(drv([[0, 2]]), ['signal seat switch held: fore-aft rearward']);
  assert.deepStrictEqual(drv([[1, 2]]), ['signal seat switch held: height down']);
  assert.deepStrictEqual(drv([]), ['signal seat switch released']);
  assert.deepStrictEqual(drv([[9, 1]]), ['signal seat switch held: memory 1']);
  assert.deepStrictEqual(drv([]), ['signal seat switch released']);
  assert.deepStrictEqual(drv([[9, 2]]), ['signal seat switch held: memory 2']);
  assert.deepStrictEqual(drv([]), ['signal seat switch released']);
  assert.deepStrictEqual(drv([[5, 1]]), ['signal seat switch unknown: byte 5 = 01 (unknown)']);
  assert.deepStrictEqual(drv([[5, 1]]), [], 'no change');
  assert.deepStrictEqual(drv([]), ['signal seat switch released']);
  assert.deepStrictEqual(ps([]), ['passenger: signal seat switch released']);
  assert.deepStrictEqual(ps([[1, 1]]), ['passenger: signal seat switch held: height up']);
  assert.deepStrictEqual(ps([]), ['passenger: signal seat switch released']);
  // the seat module's own fore-aft byte (each change) and the front backrests from the Check Control list
  assert.deepStrictEqual(tr.update('ev 0xb512 0x800a 393bffffff'), ['signal seat module position driver 3b']);
  assert.deepStrictEqual(tr.update('ev 0xb512 0x800a 3a3bffffff'), [], 'byte 0 alone is no change');
  assert.deepStrictEqual(tr.update('ev 0xb512 0x800a 3944ffffff'), ['signal seat module position driver 44']);
  assert.deepStrictEqual(tr.update('ev 0xb512 0x8007 3a15ffffff'), ['signal seat module position passenger 15']);
  // the list counts only while the car is on (it is ending here)
  assert.deepStrictEqual(tr.update('ev 0xb51b 0x801c 0000000f0117fffe'), [], 'ignored while off');
  assert.deepStrictEqual(tr.update('ev 0x1531 0x8002 0a0011120a0a02'), ['signal condition 10 (driving)']);
  assert.deepStrictEqual(tr.update('ev 0xb51b 0x801c 00000000fffefffe'),
    ['signal backrest driver not folded', 'signal backrest passenger not folded']);
  assert.deepStrictEqual(tr.update('ev 0xb51b 0x801c 0000000f0117fffe'), ['signal backrest driver folded']);
  assert.deepStrictEqual(tr.update('ev 0xb51b 0x801c 0000000f0117fffe'), [], 'no change');
  assert.deepStrictEqual(tr.update('ev 0xb51b 0x801c 00000118000efffe'),
    ['signal backrest driver not folded', 'signal backrest passenger folded']);
  // a switch-off forgets the fold (the car no longer updates the list)
  assert.deepStrictEqual(tr.update('ev 0x1531 0x8002 0c0011120c0c02'),
    ['signal condition 12 (ending)', 'signal backrest passenger not folded']);
  // periodic gear/belt repeats in the process test: an idle standing car appends nothing to the log
  await t.b.start();
  const c = t.client();
  await c.waitFirstState();
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  await sleep(500);   // negative: no periodic entries after the initial signals settle
  const log1 = t.b.decisionLog();
  await sleep(900);   // negative: periodic gear/belt repeats add no log entries
  const log2 = t.b.decisionLog();
  assert.strictEqual(log2, log1, 'no periodic entries while the car repeats its signals');
  assert.ok((log1.match(/signal gear/g) || []).length <= 1, 'gear logged once: ' + log1);
  assert.ok((log1.match(/signal belt driver/g) || []).length <= 1, 'driver belt logged once');
});

// --- decision log: failed writes kept in memory (ee/13-drift) ---------------------------------------------------

test('easy exit decision log: failed writes are kept in memory (bounded to 200, oldest dropped and counted), written ' +
  'in order with their original times on the next write; warning once per failure period', async (t) => {
  const decisionLogLib = require('../lib/easy-exit/decision-log');
  const dir = path.join(t.dir, 'unit-retry');
  fs.mkdirSync(dir);
  const base = Date.parse('2026-01-01T12:00:00.000Z');
  // the log path is a directory while the disk cannot be written: every write fails, as on the car after a wake
  const file = path.join(dir, 'fail.log');
  fs.mkdirSync(file);
  let wall = base;
  const warnings = [];
  const lg = new decisionLogLib.DecisionLog({ file: file, now: () => wall, log: (m) => warnings.push(m) });
  wall = base + 1000; lg.write('one');
  wall = base + 2000; lg.write('two');
  assert.strictEqual(warnings.length, 1, 'one warning for the failure period');
  fs.rmdirSync(file);
  wall = base + 3000; lg.write('three');
  let lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.deepStrictEqual(lines.map((l) => l.slice(25)), ['one', 'two', 'three'], 'in order, before the next line');
  assert.strictEqual(lines[0].slice(0, 24), new Date(base + 1000).toISOString(), 'original time stamp kept');
  assert.strictEqual(lines[1].slice(0, 24), new Date(base + 2000).toISOString());
  // a second failure period warns again (the existing file is out of the way while the path fails)
  fs.renameSync(file, file + '.saved');
  fs.mkdirSync(file);
  wall = base + 4000; lg.write('four');
  assert.strictEqual(warnings.length, 2, 'warning again after a success');
  fs.rmdirSync(file);
  fs.renameSync(file + '.saved', file);
  wall = base + 5000; lg.write('five');
  lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.deepStrictEqual(lines.map((l) => l.slice(25)), ['one', 'two', 'three', 'four', 'five']);

  // bounded: 250 failed lines keep the newest 200 and note the 50 dropped; the size limit still applies after
  const file2 = path.join(dir, 'bound.log');
  fs.mkdirSync(file2);
  const warnings2 = [];
  const lg2 = new decisionLogLib.DecisionLog({ file: file2, now: () => wall, log: (m) => warnings2.push(m) });
  for (let i = 0; i < 250; i++) {
    wall = base + 10000 + i * 10;
    lg2.write('line ' + i + ' ' + 'x'.repeat(10));
  }
  assert.strictEqual(warnings2.length, 1);
  fs.rmdirSync(file2);
  wall = base + 20000;
  lg2.write('last line ' + 'y'.repeat(10));
  const all = fs.readFileSync(file2, 'utf8').trim().split('\n');
  assert.strictEqual(all.length, 202, 'note + 200 kept + the new line');
  assert.ok(/50 .*dropped/.test(all[0]), 'says how many were dropped: ' + all[0]);
  assert.ok(/ line 50 /.test(all[1]), 'oldest kept is line 50: ' + all[1]);
  assert.strictEqual(all[1].slice(0, 24), new Date(base + 10000 + 50 * 10).toISOString(), 'kept its original time');
  assert.ok(/^line 249 /.test(all[200].slice(25)), 'newest kept is line 249: ' + all[200]);
  assert.ok(/ last line /.test(all[201]), 'then the new line: ' + all[201]);

  // catching up with rotation: still bounded at maxBytes with one .1 file, the newest line written
  const rotDir = path.join(dir, 'rot-dir');
  fs.writeFileSync(rotDir, 'a file where the log folder should be: every write fails');
  const file3 = path.join(rotDir, 'rot.log');
  const lg3 = new decisionLogLib.DecisionLog({ file: file3, now: () => wall, maxBytes: 1024, log: () => {} });
  for (let i = 0; i < 50; i++) { wall += 10; lg3.write('kept ' + i + ' ' + 'z'.repeat(10)); }
  fs.unlinkSync(rotDir);
  fs.mkdirSync(rotDir);
  wall += 10; lg3.write('newest line');
  const last = fs.readFileSync(file3, 'utf8').trim().split('\n').pop();
  assert.ok(/ newest line$/.test(last), 'the new line is last: ' + last);
  assert.ok(fs.statSync(file3).size <= 1024 && fs.statSync(file3 + '.1').size <= 1024, 'bounded at maxBytes');
  assert.deepStrictEqual(fs.readdirSync(rotDir).filter((f) => /^rot\.log/.test(f)).sort(), ['rot.log', 'rot.log.1']);
});

test('easy exit shadow allowlist: only canonical sub lines and exact driver-seat position/session gateway calls ' +
  'pass; motor jobs and STOPs are synthesised; malformed lines, other units, odd case, spacing, trailing bytes, ' +
  'unknown requests and urgent never pass', async (t) => {
  const S = require('../lib/easy-exit/shadow');
  const P = Proto;
  const call = (req, urgent) => P.callLine(9, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, req), !!urgent);
  ['sub 1 0x1531 1 1 2 0x8002', call(P.READ_POSITIONS), call(P.SESSION_EXTENDED), call(P.SESSION_DEFAULT)].forEach((line) => {
    const c = S.classify(line);
    assert.strictEqual(c.allow, true, line + ' -> ' + JSON.stringify(c));
  });
  assert.strictEqual(S.classify(call(P.READ_POSITIONS)).kind, 'read');
  assert.strictEqual(S.classify(call(P.SESSION_EXTENDED)).kind, 'session');
  P.AXES.forEach((axis) => {
    [P.PLUS, P.MINUS].forEach((dir) => {
      const line = P.callLine(9, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, P.motorJob(axis, dir)), false);
      const c = S.classify(line);
      assert.deepStrictEqual([c.allow, c.kind, c.axis, c.dir], [false, 'job', axis, dir], line);
      const STOP = P.callLine(9, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, P.motorStop(axis)), true);
      const cs = S.classify(STOP);
      assert.deepStrictEqual([cs.allow, cs.kind, cs.axis, cs.dir], [false, 'stop', axis, 0], STOP);
    });
  });
  const motorHex = P.udsRequest(P.DRIVER_SEAT, P.motorJob('SLV', P.MINUS)).toLowerCase();
  const motorUpper = P.callLine(3, P.GATEWAY_CALL, motorHex.toUpperCase(), false);
  assert.strictEqual(S.classify(motorUpper).allow, false, 'odd-case motor frame blocked');
  const passengerRead = P.callLine(4, P.GATEWAY_CALL, P.udsRequest(P.PASSENGER_SEAT, P.READ_POSITIONS), false);
  assert.deepStrictEqual([S.classify(passengerRead).allow, S.classify(passengerRead).kind, S.classify(passengerRead).seat],
    [true, 'read', 'passenger'], 'the passenger seat is allowed too');
  const otherUnit = P.callLine(4, P.GATEWAY_CALL, P.udsRequest(0x6f, P.READ_POSITIONS), false);
  assert.deepStrictEqual([S.classify(otherUnit).allow, S.classify(otherUnit).kind], [false, 'unknown'], 'another unit');
  const trailing = P.callLine(5, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, P.READ_POSITIONS) + '00', false);
  assert.strictEqual(S.classify(trailing).allow, false, 'trailing bytes');
  const spaced = 'call 6 ' + P.GATEWAY_CALL + '  ' + P.udsRequest(P.DRIVER_SEAT, P.READ_POSITIONS);
  assert.strictEqual(S.classify(spaced).allow, false, 'double spacing');
  assert.strictEqual(S.classify(' ' + call(P.READ_POSITIONS)).allow, false, 'leading space');
  assert.strictEqual(S.classify(call(P.READ_POSITIONS).replace(/ /g, '\t')).allow, false, 'tabs');
  const urgentRead = P.callLine(7, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, P.READ_POSITIONS), true);
  assert.deepStrictEqual([S.classify(urgentRead).allow, S.classify(urgentRead).kind], [false, 'unknown'], 'urgent read');
  const unknownReq = P.callLine(8, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, [0x22, 0xd7, 0x01]), false);
  assert.strictEqual(S.classify(unknownReq).allow, false, 'other driver seat request');
  ['', 'call', 'call 1', 'call x 0xf8a6 128 1 1 -', 'sub', 'sub 1 0x1531', 'sub 1 0x1531 1 1 2 zz',
    'junk 1 2 3', null, undefined].forEach((line) => {
    const c = S.classify(line);
    assert.strictEqual(c.allow, false, String(line));
  });
  // unknown with an id is answered with error <id> ... (and never passes)
  const st = S.init({ now: 1000 });
  const res = S.send(st, unknownReq, 1000);
  // a seat that is off lets no gateway call through in shadow mode (only subs); motor jobs/STOPs still go to the
  // virtual seat, never to the helper
  const offPass = S.init({ now: 1000, seats: { driver: true, passenger: false } });
  const rp = S.send(offPass, passengerRead, 1000);
  assert.deepStrictEqual([rp.allow, rp.action], [false, 'unknown'], 'passenger read blocked while off');
  assert.ok(/^error 4 .*seat disabled/.test(S.take(offPass, 1000)[0]), 'answered with an error');
  assert.deepStrictEqual([res.allow, res.action], [false, 'unknown']);
  const errs = S.take(st, 1000);
  assert.ok(errs.length === 1 && /^error 8 .*shadow/.test(errs[0]), JSON.stringify(errs));
  // job/STOP synthesis: ok <id> then gateway event ~200 ms later; virtual offset moves, coasts and self-stops
  const s2 = S.init({ now: 1000 });
  const j = S.send(s2, P.callLine(11, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, P.motorJob('SLV', P.MINUS)), false), 1000);
  assert.deepStrictEqual([j.allow, j.action], [false, 'job']);
  assert.strictEqual(S.wakeAt(s2), 1005);
  assert.deepStrictEqual(S.take(s2, 1004), []);
  assert.deepStrictEqual(S.take(s2, 1005), ['ok 11 00000001']);
  assert.strictEqual(S.wakeAt(s2), 1200);
  const ev = S.take(s2, 1200);
  assert.ok(ev.length === 1 && /^ev 0xf8a6 0x8001 [0-9a-f]+$/.test(ev[0]), JSON.stringify(ev));
  assert.strictEqual(S.wakeAt(s2), null);
  assert.ok(S.offsetAt(s2, 1300).SLV <= -5 && S.offsetAt(s2, 1300).SLV >= -6, 'moving: ' + S.offsetAt(s2, 1300).SLV);
  S.send(s2, P.callLine(12, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, P.motorStop('SLV')), true), 2000);
  const beforeStop = S.offsetAt(s2, 2099).SLV;
  const coasted = S.offsetAt(s2, 2217).SLV;
  assert.ok(coasted < beforeStop - 4 && coasted > beforeStop - 8, 'coast ~6 counts: ' + beforeStop + ' -> ' + coasted);
  assert.strictEqual(S.offsetAt(s2, 9000).SLV, coasted, 'stopped');
  // module's own stop 3 s after the last job (no STOP)
  const s3 = S.init({ now: 1000 });
  S.send(s3, P.callLine(21, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, P.motorJob('SHV', P.PLUS)), false), 1000);
  const atEnd = S.offsetAt(s3, 4100).SHV;
  assert.ok(atEnd > 200, 'ran until the watchdog: ' + atEnd);
  assert.strictEqual(S.offsetAt(s3, 9000).SHV, atEnd, 'its own stop 3 s after the last job');
  // position answer gets the offset added; other lines unchanged
  const real = { SLV: 33000, SHV: 32700, LNV: 32500, SNV: 32700 };
  const uds = [0x62, 0xd7, 0x02];
  P.AXES.forEach((a) => uds.push(real[a] >> 8, real[a] & 255));
  const posLine = 'ev 0xf8a6 0x8001 ' + S.gatewayEventHex(uds);
  const s4 = S.init({ now: 0, offset: { SLV: -200, SHV: 10 } });
  const tr = S.transformLine(s4, posLine, 0);
  const parsed = P.parsePositions(P.parseUdsReply(P.parseLine(tr).hex).uds);
  assert.deepStrictEqual([parsed.SLV, parsed.SHV, parsed.LNV, parsed.SNV], [32800, 32710, 32500, 32700]);
  // 32768 is a position like any other
  const middle = 'ev 0xf8a6 0x8001 ' + S.gatewayEventHex([0x62, 0xd7, 0x02, 0x80, 0, 0x80, 0, 0x80, 0, 0x80, 0]);
  assert.deepStrictEqual(P.parsePositions(P.parseUdsReply(P.parseLine(S.transformLine(s4, middle, 0)).hex).uds),
    { SLV: 32568, SHV: 32778, LNV: 32768, SNV: 32768 });
  assert.strictEqual(S.transformLine(s4, 'ev 0x1536 0x8004 03', 0), 'ev 0x1536 0x8004 03');
  // a helper restart mid-move leaves no motors, actions or answers stuck
  const s5 = S.init({ now: 1000 });
  S.send(s5, P.callLine(31, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, P.motorJob('SLV', P.PLUS)), false), 1000);
  const moving = S.offsetAt(s5, 1500).SLV;
  assert.ok(moving > 0);
  S.helperDown(s5, 1500);
  assert.strictEqual(S.wakeAt(s5), null);
  assert.deepStrictEqual(S.take(s5, 5000), []);
  assert.strictEqual(S.offsetAt(s5, 9000).SLV, moving, 'frozen at the helper gone');
  S.send(s5, P.callLine(32, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, P.motorJob('SLV', P.PLUS)), false), 10000);
  assert.ok(S.offsetAt(s5, 10400).SLV > moving, 'works again after the restart');
  // while the helper is down, motor jobs and STOPs are dropped with no answer and no movement
  const s6 = S.init({ now: 1000 });
  S.helperDown(s6, 1000);
  const dj = S.send(s6, P.callLine(41, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, P.motorJob('SLV', P.MINUS)), false), 1500, true);
  assert.deepStrictEqual([dj.action, dj.dropped, dj.allow], ['job', true, false]);
  const ds = S.send(s6, P.callLine(42, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, P.motorStop('SLV')), true), 1600, true);
  assert.deepStrictEqual([ds.action, ds.dropped, ds.allow], ['stop', true, false]);
  assert.strictEqual(S.wakeAt(s6), null);
  assert.deepStrictEqual(S.take(s6, 5000), []);
  assert.strictEqual(S.offsetAt(s6, 9000).SLV, 0, 'no virtual movement while down');
});

function firstLine(e) { return String(e && e.message || e).split('\n')[0]; }
function firstFive(list) { return list.slice(0, 5).join('; ') + (list.length > 5 ? '; and ' + (list.length - 5) + ' more' : ''); }

// A worker is this file again with AUTOMATIONS_TEST_WORKER=<index into tests>: it runs that one test, prints what the
// serial run prints for it, and ends with one RESULT line the parent takes off.
const RESULT = '#result ';

async function main() {
  const worker = process.env.AUTOMATIONS_TEST_WORKER;
  if (worker !== undefined) {
    const r = await runOne(tests[+worker]);
    process.stdout.write(RESULT + JSON.stringify(r) + '\n', () => process.exit(0));
    return;
  }
  const only = process.argv[2];
  const picked = tests.map((tc, i) => i).filter((i) => !only || tests[i].name.indexOf(only) >= 0);
  const w = workerCount(picked.length, 'test');   // test/jobs.js: 1 runs them one at a time, here
  console.log('# process tests: ' + picked.length + ' tests, ' + w.n + (w.n === 1 ? ' worker, serial' : ' workers') + ' (' + w.why + ')');
  if (w.n === 1) {
    for (const i of picked) tally(await runOne(tests[i]));
  } else {
    await pool(picked, w.n);
  }
  // exit once it is written: a pipe on macOS is written asynchronously, and an exit right away can lose it
  process.stdout.write((failures.length ? 'FAILED' : 'PASSED') + ': ' + passed + ' passed, ' + failures.length + ' failed' +
    (failures.length ? ': ' + firstFive(failures) : '') + ' (node ' + process.version + ')\n', () => process.exit(failures.length ? 1 : 0));
}

function tally(r) { if (r.ok) passed++; else failures.push(r.failure); }

// Runs the tests at these indexes n at a time, each in its own worker; a test's lines print together when it ends.
// Last test first: the long easy exit tests are at the end of the file, and started late they would set the time.
function pool(indexes, n) {
  return new Promise((resolve) => {
    const queue = indexes.slice().reverse();
    let running = 0;
    function next() {
      if (!queue.length && !running) { resolve(); return; }
      while (running < n && queue.length) start(queue.shift());
    }
    function start(i) {
      running++;
      const p = childProcess.spawn(process.execPath, [__filename],
        { env: Object.assign({}, process.env, { AUTOMATIONS_TEST_WORKER: String(i) }), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.setEncoding('utf8');
      p.stderr.setEncoding('utf8');
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err += d; });
      let ended = false;
      // once, on close or on a failed spawn (which may close too)
      const end = (how) => {
        if (ended) return;
        ended = true;
        running--;
        const lines = out.split('\n');
        let at = -1;
        lines.forEach((l, k) => { if (l.indexOf(RESULT) === 0) at = k; });   // the last one: the worker's own
        let r = null;
        if (at >= 0) {
          try { r = JSON.parse(lines[at].slice(RESULT.length)); } catch (e) { /* garbled: as if none */ }
          lines.splice(at, 1);
        }
        const text = lines.join('\n').replace(/\n+$/, '');
        if (text) console.log(text);
        if (err && r) process.stderr.write(err);   // as the serial run lets it through; without a result it is below
        if (!r) {
          // the worker died without a result (a crash outside the test's own try, or no worker at all)
          const why = 'worker ' + how + ' without a result';
          console.log('FAIL ' + tests[i].name + '\n     ' + why + (err ? '\n     stderr:\n' +
            err.split('\n').slice(-15).map((l) => '       ' + l).join('\n') : ''));
          r = { ok: false, failure: tests[i].name + ' [' + why + ']' };
        }
        tally(r);
        next();
      };
      p.on('error', (e) => end('failed to start (' + e.message + ')'));
      p.on('close', (code, sig) => end('exited ' + (sig || code)));
    }
    next();
  });
}

// Runs one test in this process and prints its lines; { ok, failure }.
async function runOne(tc) {
  const dir = tmpdir();
  const proc = fakeProc(dir, 'hook');
  const b = new Backend({ dir: dir, proc: proc });
  b.mode('ok');
  const clients = [];
  const t = { dir: dir, proc: proc, b: b, client: () => { const c = new Client(b.sock); clients.push(c); return c; }, c: (c) => c };
  let timer;
  const began = Date.now();
  const secs = () => ' (' + ((Date.now() - began) / 1000).toFixed(1) + ' s)';
  let r;
  try {
    await Promise.race([tc.fn(t), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('test timed out')), tc.timeout || 15000); })]);
    console.log('ok   ' + tc.name + secs());
    r = { ok: true };
  } catch (e) {
    console.log('FAIL ' + tc.name + secs() + '\n     ' + (e && e.stack || e).toString().split('\n').slice(0, 3).join('\n     '));
    console.log('     backend log:\n' + b.out.split('\n').slice(-15).map((l) => '       ' + l).join('\n'));
    r = { ok: false, failure: tc.name + ' [' + firstLine(e) + ']' };
  } finally {
    clearTimeout(timer);
    clients.forEach((c) => c.c.destroy());
    if (b.p) {
      if (b.p.exitCode === null && b.p.signalCode === null) b.p.kill('SIGKILL');
      await b.exited;
    }
    b.helperPids('start').concat(b.helperPids('start', b.carLog)).forEach(killIfAlive);
    // after the backend and helpers are gone, so the copied logs are complete
    const kept = r && r.ok ? null : keepFailed(tc.name, dir, b.out);
    if (kept) console.log('     kept: ' + kept);
    rmrf(dir);
  }
  return r;
}

// an error outside a test (its setup or cleanup) still ends the run on one FAILED line, with exit 1
main().catch((e) => {
  console.log('FAIL outside a test\n     ' + (e && e.stack || e).toString().split('\n').slice(0, 3).join('\n     '));
  failures.push('outside a test [' + firstLine(e) + ']');
  process.stdout.write('FAILED: ' + passed + ' passed, then stopped: ' + firstFive(failures) + ' (node ' + process.version + ')\n',
    () => process.exit(1));
});
