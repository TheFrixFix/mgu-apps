#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend tests: the real automations.js against test/fake-helper.js and a fake /proc tree.
// Plain node, no dependencies; runs on the Mac's node and on the car's Node 8.16.2 (test/node8.sh).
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
const TIMING = JSON.stringify({ backoffMinMs: 100, backoffMaxMs: 400, stableMs: 5000, errorAfter: 3, stopTimeoutMs: 500 });

let passed = 0;
let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'automations-test-')); }
function rmrf(p) {
  if (!fs.existsSync(p)) return;
  if (fs.lstatSync(p).isDirectory()) { fs.readdirSync(p).forEach((f) => rmrf(path.join(p, f))); fs.rmdirSync(p); }
  else fs.unlinkSync(p);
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
function setMaps(proc, withHook) {
  const lines = ['7f0000000000-7f0000001000 r-xp 00000000 b3:07 12 /var/opt/mgu-inputgate/versions/1.2.1/mgu-inputgate.so'];
  if (withHook) lines.push('7f0000002000-7f0000003000 r-xp 00000000 b3:0a 34 /var/opt/automations/versions/0.1.0/libroller-remap-hook.so');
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
    this.carCtl = path.join(this.dir, 'car-ctl');
    this.carState = path.join(this.dir, 'car-state.json');
    this.carLog = path.join(this.dir, 'car.log');
    this.comfortDir = path.join(this.dir, 'iteriodev-comfort');   // absent: Comfort not installed
    this.proc = opts.proc;
    this.helper = FAKE;
    this.out = '';
  }
  mode(m) { fs.writeFileSync(this.modeFile, m); }
  start() {
    const env = Object.assign({}, process.env, {
      AUTOMATIONS_SOCKET: this.sock, AUTOMATIONS_SETTINGS: this.settings, AUTOMATIONS_HELPER: this.helper, AUTOMATIONS_HOOK_FLAG: this.flag,
      AUTOMATIONS_PROC: this.proc, AUTOMATIONS_HOOK_POLL_MS: '100', AUTOMATIONS_TIMING: TIMING,
      FAKE_HELPER_MODE_FILE: this.modeFile, FAKE_HELPER_LOG: this.helperLog,
      AUTOMATIONS_EASY_EXIT_HELPER: FAKE_CAR, AUTOMATIONS_EASY_EXIT_STATE: this.eeState,
      AUTOMATIONS_COMFORT_DATA: path.join(this.comfortDir, 'data.json'), AUTOMATIONS_COMFORT_POLL_MS: '100',
      FAKE_CAR_CTL: this.carCtl, FAKE_CAR_STATE: this.carState, FAKE_CAR_LOG: this.carLog,
    });
    this.p = childProcess.spawn(process.execPath, [path.join(ROOT, 'automations.js')], { env: env, stdio: ['ignore', 'ignore', 'pipe'] });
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
  car() { try { return JSON.parse(fs.readFileSync(this.carState, 'utf8')); } catch (e) { return null; } }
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

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

test('first start: state sent on connect, roller off at medium, socket mode 0666', async (t) => {
  await t.b.start();
  // the server chmods right after listen: start() may see the socket a moment before
  await waitFor(() => (fs.statSync(t.b.sock).mode & 0o777) === 0o666, 'socket mode 0666');
  const c = t.client();
  await waitFor(() => c.states().length === 1, 'first state');
  assert.deepStrictEqual(c.last(), { version: 1, master: { enabled: true, hookLoaded: true, restartNeeded: false }, rollerRemap: { enabled: false, status: 'off', detail: '', acceleration: 'medium', accelerationApplied: null },
    easyExit: { enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true } });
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
  assert.deepStrictEqual([saved.version, saved.rollerRemap], [3, { enabled: true, acceleration: 'medium' }]);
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
  await waitFor(() => c.states().length === 1, 'first state');
  c.send({ cmd: 'set', id: 7, feature: 'rollerRemap', enabled: true });
  assert.deepStrictEqual(await t.c(c).reply(7), { ok: true, id: 7 });
  await c.waitStatus('active');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(t.b.settings, 'utf8')).rollerRemap, { enabled: true, acceleration: 'medium' });
  assert.deepStrictEqual(fs.readdirSync(path.dirname(t.b.settings)), ['settings.json']);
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
  await sleep(500);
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
  await sleep(300);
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
  await waitFor(() => c.states().length === 1, 'first state');
  const t0 = Date.now();
  for (let i = 0; i < 10; i++) c.send({ cmd: 'set', feature: 'rollerRemap', enabled: i % 2 === 0 });
  await sleep(450);
  const n = c.states().length - 1;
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
  assert.deepStrictEqual(fs.readdirSync(path.dirname(t.b.flag)).sort(), ['hook-disabled', 'settings.json']);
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

test('easy exit: switched on from the app, the car switches off in P, the fake seat ends 200 counts back (Automatic, Medium); the app sees each state', async (t) => {
  await t.b.start();
  const c = t.client();
  await waitFor(() => c.states().length === 1, 'first state');
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  assert.deepStrictEqual(await c.reply(1), { ok: true, id: 1 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  const saved = JSON.parse(fs.readFileSync(t.b.settings, 'utf8'));
  assert.deepStrictEqual([saved.version, saved.easyExit], [3, { enabled: true, exitMode: 'automatic', moveBack: 'medium',
    saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true }]);
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  const before = t.b.car().seat.SLV;
  t.b.setCar({ cond: COND_ENDING });
  setTimeout(() => t.b.setCar({ cond: COND_RESIDING }), 240);
  await waitFor(() => c.last().easyExit.status === 'out', 'out', 10000);
  await sleep(300);
  const car = t.b.car();
  assert.ok(Math.abs(car.seat.SLV - (before - 200)) <= 10, 'fore-aft ' + before + ' -> ' + car.seat.SLV);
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
  await waitFor(() => c.states().length === 1, 'first state');
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
  assert.strictEqual(c.last().easyExit.rearBlock, true);
  await waitFor(() => t.b.car(), 'the fake car writes its state');
  t.b.setCar({ beltRL: 1 });
  await sleep(300);
  t.b.setCar({ cond: COND_ENDING });
  await sleep(240);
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

test('easy exit: "Return even if the seat was moved" is on by default; set off from the app, persisted; a bad ' +
  'value is refused', async (t) => {
  await t.b.start();
  const c = t.client();
  await waitFor(() => c.states().length === 1, 'first state');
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
  await waitFor(() => c.states().length === 1, 'first state');
  assert.deepStrictEqual(c.last().easyExit, { enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true });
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
  await waitFor(() => c.states().length === 1, 'first state');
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
  await sleep(1500);
  assert.deepStrictEqual(t.b.car().jobs, [], 'nothing moved after the restart');
  assert.strictEqual(c.last().easyExit.status, 'out');
  assert.ok(Math.abs(t.b.car().seat.SLV - out) <= 2, 'still out');
  t.b.setCar({ beltDR: 0 });
  await sleep(500);
  t.b.setCar({ beltDR: 1 });
  await waitFor(() => c.states().some((s) => s.easyExit.status === 'returning'), 'returning', 5000);
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready again', 10000);
  await sleep(300);
  assert.ok(Math.abs(t.b.car().seat.SLV - sat) <= 10, 'back: ' + sat + ' -> ' + t.b.car().seat.SLV);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(t.b.eeState, 'utf8')), { automatic: true }, 'the positions cleared');
});

test('easy exit: "save current position" from the app stores the fake seat\'s fore-aft and height (all four with ' +
  '"Save all axes"); the exit settings persist and the next exit goes there', async (t) => {
  await t.b.start();
  let c = t.client();
  await waitFor(() => c.states().length === 1, 'first state');
  assert.deepStrictEqual(c.last().easyExit, { enabled: false, status: 'off', detail: '', exitMode: 'automatic',
    moveBack: 'medium', saveAllAxes: false, exitPosition: null, rearBlock: true, returnIfMoved: true });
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
    rearBlock: true, returnIfMoved: true });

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

// Comfort's easy exit (ticket 08, D9) and the master switch: the Disabled reasons.
const COMFORT_ON = { exit: { driver: { SLV: 32898, SHV: 32754, LNV: 32471, SNV: 32710 }, passenger: null }, settings: { easyExit: true } };
const COMFORT_OFF = { exit: { driver: null, passenger: null }, settings: { easyExit: false } };

// Easy exit on and ready, the car standing in P with the driver buckled, then switched off: resolves once the seat
// is on its way out (exiting, at least 40 counts moved).
async function exitStarted(t, c) {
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
  await waitFor(() => t.b.car().motors.length === 0, 'the seat stops', 3000);
  await sleep(400);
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
  await waitFor(() => c.states().length === 1, 'first state');
  await waitFor(() => c.last().easyExit.status === 'comfort', 'comfort (no data file: Comfort\'s default is on)');
  t.b.comfort(COMFORT_ON);
  c.send({ cmd: 'set', id: 1, feature: 'easyExit', enabled: true });
  assert.deepStrictEqual(await c.reply(1), { ok: false, id: 1, error: 'Comfort\'s easy exit is on' });
  assert.strictEqual(c.last().easyExit.enabled, false);
  assert.deepStrictEqual(t.b.helperPids('start', t.b.carLog), [], 'no car helper');
  t.b.comfort('{"settings":');   // not JSON: counts as on (Comfort reads it so too)
  await sleep(300);
  assert.strictEqual(c.last().easyExit.status, 'comfort');
  t.b.comfort(COMFORT_OFF);
  await waitFor(() => c.last().easyExit.status === 'off', 'off once Comfort\'s is off');
  c.send({ cmd: 'set', id: 2, feature: 'easyExit', enabled: true });
  assert.deepStrictEqual(await c.reply(2), { ok: true, id: 2 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'ready');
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
  await waitFor(() => c.states().length === 1, 'first state');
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
  t.b.setCar({ beltDR: 0 });
  await sleep(500);
  t.b.setCar({ beltDR: 1 });
  await waitFor(() => c.last().easyExit.status === 'ready', 'returned', 10000);
  await sleep(300);
  assert.ok(Math.abs(t.b.car().seat.SLV - sat) <= 10, 'back where the driver sat: ' + sat + ' -> ' + t.b.car().seat.SLV);
});

test('easy exit: the master switch off while the seat moves stops it at once (master-off); on again, out with the ' +
  'sitting position kept', async (t) => {
  await t.b.start();
  const c = t.client();
  await waitFor(() => c.states().length === 1, 'first state');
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

async function main() {
  const only = process.argv[2];
  for (const tc of tests) {
    if (only && tc.name.indexOf(only) < 0) continue;
    const dir = tmpdir();
    const proc = fakeProc(dir, 'hook');
    const b = new Backend({ dir: dir, proc: proc });
    b.mode('ok');
    const clients = [];
    const t = { dir: dir, proc: proc, b: b, client: () => { const c = new Client(b.sock); clients.push(c); return c; }, c: (c) => c };
    let timer;
    try {
      await Promise.race([tc.fn(t), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('test timed out')), 15000); })]);
      console.log('ok   ' + tc.name);
      passed++;
    } catch (e) {
      console.log('FAIL ' + tc.name + '\n     ' + (e && e.stack || e).toString().split('\n').slice(0, 3).join('\n     '));
      console.log('     backend log:\n' + b.out.split('\n').slice(-15).map((l) => '       ' + l).join('\n'));
      failed++;
    } finally {
      clearTimeout(timer);
      clients.forEach((c) => c.c.destroy());
      if (b.p) {
        if (b.p.exitCode === null && b.p.signalCode === null) b.p.kill('SIGKILL');
        await b.exited;
      }
      b.helperPids('start').concat(b.helperPids('start', b.carLog)).forEach((pid) => { if (alive(pid)) process.kill(pid, 'SIGKILL'); });
      rmrf(dir);
    }
  }
  console.log((failed ? 'FAILED' : 'PASSED') + ': ' + passed + ' passed, ' + failed + ' failed (node ' + process.version + ')');
  process.exit(failed ? 1 : 0);
}

main();
