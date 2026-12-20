#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Runs every suite at once, on the car's Node (8.16.2) in Docker by default, and prints a table of suite, result,
// seconds and log, then one last line that is enough alone (for a run cut with tail -1):
//   node scripts/test-all.js [--mac] [--serial] [--only <suite>[,<suite>...]] [-- <arguments for the one suite>]
//
//   --mac      the Mac's Node instead of Docker: a quick loop while writing, not a result
//   --serial   the suites one after another, and the process suite one test at a time (AUTOMATIONS_TEST_JOBS=1), to
//              rule load in or out when a test flakes. Core and random run in virtual time, so load can't fail them,
//              and random keeps its workers (on one worker it would take several minutes on Node 8)
//   --only     these suites only (core, random, process, app); with one suite its output also streams here
//   -- ...     arguments for the one suite --only names: a name substring for core and process, [--quick] [runs]
//              [first seed] for random
//
// Docker: one `docker run --rm` of node:8.16.2-slim for each suite, its folder mounted read-only, each with its own
// cap (SUITES below; AUTOMATIONS_TEST_CAP_<SUITE> overrides one, in seconds). No container is left behind,
// interrupted or not. AUTOMATIONS_TEST_JOBS (the worker count) and AUTOMATIONS_TEST_KEEP (a folder for what a failed
// process test leaves; mounted writable) go to the process suite only. The first line says where it runs: Node's
// version and the architecture (a Mac's colima runs the image as arm64; the car is x86_64).
// Each suite's whole output is in its log, in a new folder under $TMPDIR. On macOS the run holds off idle sleep
// (caffeinate -i) while it lasts. Exit 0 when every suite passed, else 1 (130 on SIGINT,
// 143 on SIGTERM). A suite still running BACKSTOP_S past its cap (a stuck daemon) has its container removed.
// Plain node, no dependencies; the runner itself runs on any Node from 8 (the suites run where it says).
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IMAGE = 'node:8.16.2-slim';
// Each suite: its folder (from the repo root), its script, and its cap in seconds: about twice its time on Node 8
// with all four at once, and room for random beside another busy container, and for a serial process suite.
const SUITES = {
  core: { dir: 'tools/automations', script: 'test/easy-exit/core-test.js', cap: 60 },
  random: { dir: 'tools/automations', script: 'test/easy-exit/random-test.js', cap: 300 },
  process: { dir: 'tools/automations', script: 'test/test.js', cap: 400 },
  app: { dir: 'apps/automations', script: 'tools/test.js', cap: 60 }
};
const ROOT = path.join(__dirname, '..');
// The variables only the process suite gets (the worker count, and where a failed test's files are kept).
const PROCESS_ONLY = ['AUTOMATIONS_TEST_JOBS', 'AUTOMATIONS_TEST_KEEP'];
// How long past a cap the runner itself removes a container whose own timeout didn't end it (a stuck daemon), and
// how long the preflight may take (it may pull the image).
const BACKSTOP_S = 30;
const PREFLIGHT_S = 600;

function usage(msg) {
  console.error('test-all: ' + msg);
  console.error('  usage: node scripts/test-all.js [--mac] [--serial] [--only <suite>[,<suite>...]] [-- <arguments>]');
  console.error('  suites: ' + Object.keys(SUITES).join(', '));
  process.exit(2);
}

function parseArgs(argv) {
  const o = { mac: false, serial: false, only: Object.keys(SUITES), pass: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { o.pass = argv.slice(i + 1); break; }
    if (a === '--mac') o.mac = true;
    else if (a === '--serial') o.serial = true;
    else if (a === '--only') {
      if (i + 1 >= argv.length) usage('--only needs a suite');
      o.only = argv[++i].split(',').filter((s) => s);
      o.only.forEach((s) => { if (!SUITES[s]) usage('no suite "' + s + '"'); });
      if (!o.only.length) usage('--only needs a suite');
    } else usage('unknown argument ' + a);
  }
  if (o.pass.length && o.only.length !== 1) usage('arguments after -- need --only with one suite');
  return o;
}

function cap(name) {
  const v = process.env['AUTOMATIONS_TEST_CAP_' + name.toUpperCase()];
  if (v === undefined || v === '') return SUITES[name].cap;
  if (!/^\d+$/.test(v) || +v < 1) usage('AUTOMATIONS_TEST_CAP_' + name.toUpperCase() + ' must be whole seconds: ' + v);
  return +v;
}

// What runs where: Docker's preflight (pulls the image, checks the daemon) or this Node.
function where(o) {
  if (o.mac) return Promise.resolve({ ok: true, node: process.version, arch: process.arch, place: "this machine's Node" });
  return new Promise((resolve) => {
    childProcess.execFile('docker', ['run', '--rm', IMAGE, 'node', '-p', 'process.version + " " + process.arch'],
      { encoding: 'utf8', timeout: PREFLIGHT_S * 1000 }, (err, out, errOut) => {
        if (err) {
          const why = err.killed ? 'no answer in ' + PREFLIGHT_S + ' s'
            : String(errOut || err.message).split('\n').filter((l) => l)[0] || 'no output';
          resolve({ ok: false, why: "docker didn't run " + IMAGE + ' (is colima up? `colima start`): ' + why });
          return;
        }
        const p = out.trim().split(/\s+/);
        resolve({ ok: true, node: p[0], arch: p[1], place: 'Docker (' + IMAGE + ')' });
      });
  });
}

const running = {};   // name -> { container, child }: what an interrupt has to stop

// Runs one suite; resolves { name, result: 'passed'|'FAILED'|'TIMED OUT', code, seconds, log, summary }.
function runSuite(o, name, logDir, stream) {
  const s = SUITES[name];
  const c = cap(name);
  const args = [s.script].concat(o.pass);
  const env = {};
  if (name === 'process') {
    if (o.serial) env.AUTOMATIONS_TEST_JOBS = '1';
    else if (process.env.AUTOMATIONS_TEST_JOBS) env.AUTOMATIONS_TEST_JOBS = process.env.AUTOMATIONS_TEST_JOBS;
    if (process.env.AUTOMATIONS_TEST_KEEP) env.AUTOMATIONS_TEST_KEEP = path.resolve(process.env.AUTOMATIONS_TEST_KEEP);
  }
  const log = path.join(logDir, name + '.log');
  const fd = fs.openSync(log, 'w');
  const started = Date.now();
  let child, container = null, timer = null, timedOut = false;
  if (o.mac) {
    const childEnv = Object.assign({}, process.env);
    PROCESS_ONLY.forEach((k) => { delete childEnv[k]; });
    child = childProcess.spawn(process.execPath, args, { cwd: path.join(ROOT, s.dir),
      env: Object.assign(childEnv, env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    // the suite and its workers are one process group: TERM at the cap, KILL 5 s later
    timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGTERM'); } catch (e) { /* gone */ }
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* gone */ } }, 5000).unref();
    }, c * 1000);
  } else {
    container = 'automations-test-' + process.pid + '-' + name;
    const d = ['run', '--rm', '--init', '--name', container, '-v', path.join(ROOT, s.dir) + ':/work:ro', '-w', '/work'];
    if (env.AUTOMATIONS_TEST_JOBS) d.push('-e', 'AUTOMATIONS_TEST_JOBS=' + env.AUTOMATIONS_TEST_JOBS);
    if (env.AUTOMATIONS_TEST_KEEP) d.push('-v', env.AUTOMATIONS_TEST_KEEP + ':/keep', '-e', 'AUTOMATIONS_TEST_KEEP=/keep');
    // coreutils timeout in the container: TERM at the cap, KILL 5 s later; 124 (or 137) means the cap ran out
    child = childProcess.spawn('docker', d.concat([IMAGE, 'timeout', '-k', '5', String(c), 'node']).concat(args),
      { stdio: ['ignore', 'pipe', 'pipe'] });
    timer = setTimeout(() => { timedOut = true; removeContainer(container); }, (c + BACKSTOP_S) * 1000);
  }
  running[name] = { container: container, child: child, mac: o.mac };
  const onData = (d) => { fs.writeSync(fd, d); if (stream) process.stdout.write(d); };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  return new Promise((resolve) => {
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      delete running[name];
      fs.closeSync(fd);
      if (container) removeContainer(container);
      const seconds = (Date.now() - started) / 1000;
      const text = fs.readFileSync(log, 'utf8');
      const lines = text.split('\n').filter((l) => /\S/.test(l));
      const summary = lines.filter((l) => /^(PASSED|FAILED)/.test(l)).pop();
      // in Docker, 124 or 137 is the cap only once the cap has passed: before, 137 is a kill (out of memory)
      const capRanOut = timedOut || (!o.mac && (code === 124 || code === 137) && seconds >= c);
      const out = capRanOut ? 'TIMED OUT' : code === 0 ? 'passed' : 'FAILED';
      resolve({ name: name, result: out, code: code, cap: c, seconds: seconds, log: log,
        summary: summary, last: lines[lines.length - 1], lines: lines });
    };
    child.on('error', () => finish(127));
    child.on('close', (code) => finish(code === null ? 137 : code));
  });
}

// Without waiting, so the other suites' output keeps flowing; an error means it's already gone.
function removeContainer(name) {
  childProcess.execFile('docker', ['rm', '-f', name], () => {});
}

// On an interrupt: every running container in one waited-for `docker rm -f`, every --mac suite's process group.
function stopAll() {
  const containers = [];
  Object.keys(running).forEach((n) => {
    const r = running[n];
    if (r.container) containers.push(r.container);
    else try { process.kill(-r.child.pid, 'SIGKILL'); } catch (e) { /* gone */ }
  });
  if (containers.length) {
    try { childProcess.execFileSync('docker', ['rm', '-f'].concat(containers), { stdio: 'ignore' }); } catch (e) { /* gone */ }
  }
}

function holdOffSleep() {
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/caffeinate')) return;
  const c = childProcess.spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore', detached: true });
  c.on('error', () => {});
  c.unref();
}

function pad(s, n) { s = String(s); while (s.length < n) s += ' '; return s; }
function padLeft(s, n) { s = String(s); while (s.length < n) s = ' ' + s; return s; }

function describe(r) {
  if (r.result === 'TIMED OUT') return r.name + ' TIMED OUT after ' + r.cap + ' s; its last line: ' + (r.last || 'none');
  return r.name + ' failed (exit ' + r.code + '): ' + (r.summary || r.last || 'no output');
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const started = Date.now();
  holdOffSleep();
  [['SIGINT', 130], ['SIGTERM', 143]].forEach((s) => process.on(s[0], () => {
    stopAll();
    console.log('test-all: interrupted (' + s[0] + '); stopped ' + (o.mac ? 'the suites' : 'their containers'));
    process.exit(s[1]);
  }));
  return where(o).then((w) => {
    if (!w.ok) { console.log('test-all: FAILED: ' + w.why); process.exitCode = 1; return; }
    const logDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'automations-test-'));
    const how = o.serial ? 'one after another, the process suite serial' : 'at once';
    console.log('test-all: ' + o.only.join(', ') + ' on Node ' + w.node + ' (' + w.arch + '), ' + w.place + ', ' +
      how + '; logs in ' + logDir);
    const stream = o.only.length === 1;
    const report = (r) => {
      console.log('test-all: ' + (r.result === 'passed' ? r.name + ' passed in ' + r.seconds.toFixed(1) + ' s' : describe(r)));
      if (r.result !== 'passed' && !stream) {
        console.log('--- the last 40 lines of ' + r.log + ':');
        r.lines.slice(-40).forEach((l) => console.log('  ' + l));
        console.log('---');
      }
      return r;
    };
    let all;
    if (o.serial) {
      const results = [];
      all = o.only.reduce((p, n) => p.then(() => runSuite(o, n, logDir, stream).then(report).then((r) => { results.push(r); })),
        Promise.resolve()).then(() => results);
    } else {
      all = Promise.all(o.only.map((n) => runSuite(o, n, logDir, stream).then(report)));
    }
    return all.then((results) => {
      console.log('');
      console.log(pad('suite', 9) + pad('result', 11) + padLeft('seconds', 7) + '  log');
      results.forEach((r) => console.log(pad(r.name, 9) + pad(r.result, 11) + padLeft(r.seconds.toFixed(1), 7) + '  ' + r.log));
      const failed = results.filter((r) => r.result !== 'passed');
      const total = ((Date.now() - started) / 1000).toFixed(1);
      if (failed.length) {
        console.log('test-all: FAILED: ' + failed.map(describe).join('; ') + ' (node ' + w.node + ', ' + w.arch + ')');
        process.exitCode = 1;
      } else {
        console.log('test-all: PASSED: ' + o.only.join(', ') + ' (node ' + w.node + ', ' + w.arch + ', ' +
          (o.serial ? 'serial' : 'at once') + ', ' + total + ' s)');
      }
    });
  });
}

module.exports = { SUITES: SUITES, IMAGE: IMAGE };
if (require.main === module) main();
