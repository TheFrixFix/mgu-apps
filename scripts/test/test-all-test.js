#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for scripts/test-all.js, run as a command: each test copies it into a temporary repo whose four suites are
// stand-ins (they pass, fail, hang or sleep as FAKE_<SUITE> says, and print their arguments and worker count), with
// a fake `docker` first on PATH that runs a container's command on this machine and records each call. Plain node,
// no dependencies, Node 8.16.2 or later:
//   node scripts/test/test-all-test.js
'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RUNNER = path.join(__dirname, '..', 'test-all.js');
const SUITES = {
  core: 'tools/automations/test/easy-exit/core-test.js',
  random: 'tools/automations/test/easy-exit/random-test.js',
  process: 'tools/automations/test/test.js',
  app: 'apps/automations/tools/test.js'
};

const roots = [];   // the temporary repos, removed at the end
let passed = 0;
const failures = [];
const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

function rmrf(p) {
  if (!fs.existsSync(p)) return;
  if (fs.lstatSync(p).isDirectory()) { fs.readdirSync(p).forEach((f) => rmrf(path.join(p, f))); fs.rmdirSync(p); }
  else fs.unlinkSync(p);
}
function mkdirp(p) { if (!fs.existsSync(p)) { mkdirp(path.dirname(p)); fs.mkdirSync(p); } }
function write(file, text, mode) { mkdirp(path.dirname(file)); fs.writeFileSync(file, text); if (mode) fs.chmodSync(file, mode); }

// A stand-in suite. FAKE_<SUITE>: pass (default), fail, hang (with a child that hangs too, its pid written to
// $FAKE_DIR/pids), or sleep:<ms> then pass. FAKE_DIR/events gets "<suite> start|end <ms>" for overlap checks.
function standIn(name) {
  return "'use strict';\n" +
    "const fs = require('fs'), path = require('path'), cp = require('child_process');\n" +
    'const name = ' + JSON.stringify(name) + ';\n' +
    "const mode = process.env['FAKE_' + name.toUpperCase()] || 'pass';\n" +
    "const ev = (what) => fs.appendFileSync(path.join(process.env.FAKE_DIR, 'events'), name + ' ' + what + ' ' + Date.now() + '\\n');\n" +
    "ev('start');\n" +
    "console.log('args: ' + JSON.stringify(process.argv.slice(2)));\n" +
    "console.log('jobs: ' + (process.env.AUTOMATIONS_TEST_JOBS || '-'));\n" +
    "console.log('cwd: ' + process.cwd());\n" +
    "function pass() { ev('end'); console.log('PASSED: 3 passed, 0 failed (node ' + process.version + ')'); }\n" +
    "if (mode === 'pass') pass();\n" +
    "else if (mode === 'fail') { ev('end'); console.log('FAILED: 2 passed, 1 failed: the ' + name + ' test [boom] (node ' + process.version + ')'); process.exit(1); }\n" +
    "else if (mode === 'hang') {\n" +
    "  const c = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });\n" +
    "  fs.appendFileSync(path.join(process.env.FAKE_DIR, 'pids'), process.pid + '\\n' + c.pid + '\\n');\n" +
    "  console.log('ok   the last test before the hang'); setInterval(() => {}, 1000);\n" +
    "} else if (/^sleep:/.test(mode)) setTimeout(pass, +mode.slice(6));\n" +
    "else if (mode === 'killed') { console.log('ok   the last test before the kill'); process.kill(process.pid, 'SIGKILL'); }\n";
}

// The fake docker: `run` runs the command after the image here, in the host folder mounted at -w, with only PATH,
// FAKE_* and the -e variables in its environment, and `timeout -k <s> <cap>` done by hand (exit 124); its process
// group is killed by `rm -f <name>`. Every call is a JSON line in $FAKE_DIR/docker.log. FAKE_DOCKER_DOWN fails all.
const FAKE_DOCKER = "#!/usr/bin/env node\n'use strict';\n" +
  "const fs = require('fs'), path = require('path'), cp = require('child_process');\n" +
  "const dir = process.env.FAKE_DIR, args = process.argv.slice(2);\n" +
  "fs.appendFileSync(path.join(dir, 'docker.log'), JSON.stringify(args) + '\\n');\n" +
  "if (process.env.FAKE_DOCKER_DOWN) { console.error('Cannot connect to the Docker daemon at unix:///fake.sock'); process.exit(1); }\n" +
  "const pidfile = (n) => path.join(dir, 'container-' + n + '.pid');\n" +
  "if (args[0] === 'rm') { args.slice(1).filter((a) => a[0] !== '-').forEach((n) => {\n" +
  "  try { process.kill(-(+fs.readFileSync(pidfile(n), 'utf8')), 'SIGKILL'); } catch (e) {}\n" +
  "  try { fs.unlinkSync(pidfile(n)); } catch (e) {} }); process.exit(0); }\n" +
  "if (args[0] !== 'run') { console.error('fake docker: ' + args[0] + '?'); process.exit(2); }\n" +
  "let i = 1, name = null, work = null; const env = { PATH: process.env.PATH }, mounts = {};\n" +
  "Object.keys(process.env).forEach((k) => { if (/^FAKE_/.test(k)) env[k] = process.env[k]; });\n" +
  "for (; i < args.length && args[i][0] === '-'; i++) {\n" +
  "  const a = args[i];\n" +
  "  if (a === '--rm' || a === '--init' || a === '-i' || a === '-t') continue;\n" +
  "  const v = args[++i];\n" +
  "  if (a === '--name') name = v;\n" +
  "  else if (a === '-w') work = v;\n" +
  "  else if (a === '-v') { const p = v.split(':'); mounts[p[1]] = p[0]; }\n" +
  "  else if (a === '-e') { const eq = v.indexOf('='); if (eq > 0) env[v.slice(0, eq)] = v.slice(eq + 1); else if (process.env[v] !== undefined) env[v] = process.env[v]; }\n" +
  "  else { console.error('fake docker: flag ' + a + '?'); process.exit(2); }\n" +
  "}\n" +
  "i++;\n" +
  "let cmd = args.slice(i), cap = 0;\n" +
  "if (cmd[0] === 'timeout') { cmd = cmd.slice(1); if (cmd[0] === '-k') cmd = cmd.slice(2); cap = +cmd[0]; cmd = cmd.slice(1); }\n" +
  "if (cmd[0] === 'node') cmd[0] = process.execPath;\n" +
  "const child = cp.spawn(cmd[0], cmd.slice(1), { cwd: work ? mounts[work] : process.cwd(), env: env, stdio: 'inherit', detached: true });\n" +
  "if (name) fs.writeFileSync(pidfile(name), String(child.pid));\n" +
  "let timedOut = false;\n" +
  "const t = cap ? setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch (e) {} }, cap * 1000) : null;\n" +
  "child.on('exit', (code, sig) => { clearTimeout(t); if (name) try { fs.unlinkSync(pidfile(name)); } catch (e) {}\n" +
  "  process.exit(timedOut ? 124 : code === null ? 137 : code); });\n";

// A temporary repo with the runner and the stand-ins, and a bin folder with the fake docker.
function repo() {
  // realpath: the runner sees its own folder through /private on macOS
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'test-all-')));
  roots.push(root);
  write(path.join(root, 'scripts', 'test-all.js'), fs.readFileSync(RUNNER, 'utf8'));
  Object.keys(SUITES).forEach((s) => write(path.join(root, SUITES[s]), standIn(s)));
  write(path.join(root, 'bin', 'docker'), FAKE_DOCKER, 0o755);
  mkdirp(path.join(root, 'fake'));
  return root;
}

// Runs the runner in a repo; env adds to a clean environment. Resolves { code, out, lines, root }.
function run(root, args, env, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    const e = { PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH, FAKE_DIR: path.join(root, 'fake'),
      TMPDIR: path.join(root, 'tmp') };
    mkdirp(e.TMPDIR);
    Object.keys(env || {}).forEach((k) => { e[k] = env[k]; });
    const child = childProcess.spawn(process.execPath, [path.join(root, 'scripts', 'test-all.js')].concat(args),
      { cwd: root, env: e });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    if (opts.onStart) opts.onStart(child);
    child.on('close', (code) => {
      resolve({ code: code, out: out, lines: out.split('\n').filter((l) => l), root: root });
    });
  });
}
function last(r) { return r.lines[r.lines.length - 1]; }
function events(root) {
  const f = path.join(root, 'fake', 'events');
  if (!fs.existsSync(f)) return {};
  const ev = {};
  fs.readFileSync(f, 'utf8').split('\n').filter((l) => l).forEach((l) => {
    const p = l.split(' ');
    ev[p[0]] = ev[p[0]] || {};
    ev[p[0]][p[1]] = +p[2];
  });
  return ev;
}
function dockerCalls(root) {
  const f = path.join(root, 'fake', 'docker.log');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter((l) => l).map((l) => JSON.parse(l)) : [];
}
// The table row of a suite: [suite, result, seconds, log].
function row(r, suite) {
  const l = r.lines.filter((x) => new RegExp('^' + suite + ' +(passed|FAILED|TIMED OUT|skipped)').test(x))[0];
  assert.ok(l, 'no table row for ' + suite + ' in:\n' + r.out);
  const m = /^(\S+) +(passed|FAILED|TIMED OUT) +([\d.]+) +(.+)$/.exec(l);
  assert.ok(m, 'a row in an unexpected shape: ' + l);
  return { suite: m[1], result: m[2], seconds: +m[3], log: m[4] };
}

// --- tests ---

test('--mac: all four suites pass: exit 0, a row each with its log, and a last line that names them', () => {
  const root = repo();
  return run(root, ['--mac']).then((r) => {
    assert.strictEqual(r.code, 0, r.out);
    Object.keys(SUITES).forEach((s) => {
      const x = row(r, s);
      assert.strictEqual(x.result, 'passed');
      assert.ok(/PASSED: 3 passed/.test(fs.readFileSync(x.log, 'utf8')), 'log of ' + s);
    });
    assert.ok(/^test-all: PASSED: core, random, process, app \(node v\d+\.\d+\.\d+, \w+, at once, [\d.]+ s\)$/.test(last(r)), last(r));
    assert.strictEqual(dockerCalls(root).length, 0, '--mac must not call docker');
  });
});

test('a failing suite: the others still run, exit 1, and the last line names it with its FAILED line', () => {
  const root = repo();
  return run(root, ['--mac'], { FAKE_PROCESS: 'fail' }).then((r) => {
    assert.strictEqual(r.code, 1, r.out);
    assert.strictEqual(row(r, 'process').result, 'FAILED');
    ['core', 'random', 'app'].forEach((s) => assert.strictEqual(row(r, s).result, 'passed'));
    assert.ok(/^test-all: FAILED: process failed \(exit 1\): FAILED: 2 passed, 1 failed: the process test \[boom\]/.test(last(r)), last(r));
    assert.ok(r.out.indexOf('  FAILED: 2 passed, 1 failed: the process test') >= 0, 'the failed log\'s tail is printed:\n' + r.out);
  });
});

test('the suites run at once; --serial runs them one after another, the process suite with one worker', () => {
  const env = { FAKE_CORE: 'sleep:600', FAKE_RANDOM: 'sleep:600', FAKE_PROCESS: 'sleep:600', FAKE_APP: 'sleep:600' };
  const overlaps = (ev) => {
    const n = Object.keys(ev);
    let any = false;
    n.forEach((a) => n.forEach((b) => { if (a < b && ev[a].start < ev[b].end && ev[b].start < ev[a].end) any = true; }));
    return any;
  };
  const a = repo();
  return run(a, ['--mac'], env).then((r) => {
    assert.strictEqual(r.code, 0, r.out);
    const ev = events(a);
    assert.strictEqual(Object.keys(ev).length, 4);
    assert.ok(overlaps(ev), 'at once, yet no two suites overlapped: ' + JSON.stringify(ev));
    const b = repo();
    return run(b, ['--mac', '--serial'], env).then((s) => {
      assert.strictEqual(s.code, 0, s.out);
      assert.ok(!overlaps(events(b)), '--serial, yet suites overlapped: ' + JSON.stringify(events(b)));
      assert.ok(/serial/.test(last(s)), last(s));
      const jobs = (suite) => /^jobs: (.*)$/m.exec(fs.readFileSync(row(s, suite).log, 'utf8'))[1];
      assert.strictEqual(jobs('process'), '1');
      assert.strictEqual(jobs('random'), '-', 'random keeps its own workers under --serial');
    });
  });
});

test('--mac: AUTOMATIONS_TEST_JOBS and AUTOMATIONS_TEST_KEEP reach the process suite only', () => {
  const root = repo();
  return run(root, ['--mac'], { AUTOMATIONS_TEST_JOBS: '1', AUTOMATIONS_TEST_KEEP: path.join(root, 'keep') }).then((r) => {
    assert.strictEqual(r.code, 0, r.out);
    const jobs = (suite) => /^jobs: (.*)$/m.exec(fs.readFileSync(row(r, suite).log, 'utf8'))[1];
    assert.strictEqual(jobs('process'), '1');
    ['core', 'random', 'app'].forEach((s) => assert.strictEqual(jobs(s), '-', s));
  });
});

test('a suite past its cap: TIMED OUT with its last line, killed with its children, the others reported', () => {
  const root = repo();
  return run(root, ['--mac'], { FAKE_APP: 'hang', AUTOMATIONS_TEST_CAP_APP: '1' }).then((r) => {
    assert.strictEqual(r.code, 1, r.out);
    assert.strictEqual(row(r, 'app').result, 'TIMED OUT');
    assert.strictEqual(row(r, 'core').result, 'passed');
    assert.ok(/^test-all: FAILED: app TIMED OUT after 1 s; its last line: ok {3}the last test before the hang/.test(last(r)), last(r));
    const pids = fs.readFileSync(path.join(root, 'fake', 'pids'), 'utf8').split('\n').filter((l) => l).map(Number);
    assert.strictEqual(pids.length, 2);
    pids.forEach((p) => {
      let alive = true;
      try { process.kill(p, 0); } catch (e) { alive = false; }
      assert.ok(!alive, 'pid ' + p + ' outlived the cap');
    });
  });
});

test('--only runs the suites it names; arguments after -- go to the one suite and stream here', () => {
  const root = repo();
  return run(root, ['--mac', '--only', 'process', '--', 'easy exit']).then((r) => {
    assert.strictEqual(r.code, 0, r.out);
    assert.deepStrictEqual(Object.keys(events(root)), ['process']);
    assert.ok(r.out.indexOf('args: ["easy exit"]') >= 0, 'the argument reached the suite and its output streamed:\n' + r.out);
    assert.ok(/^test-all: PASSED: process \(/.test(last(r)), last(r));
    return run(repo(), ['--mac', '--only', 'core,app']).then((t) => {
      assert.strictEqual(t.code, 0, t.out);
      assert.ok(/^test-all: PASSED: core, app \(/.test(last(t)), last(t));
    });
  });
});

test('bad arguments: exit 2 and a usage line, no suite run', () => {
  const cases = [['--only', 'nope'], ['--', 'x'], ['--only', 'core,app', '--', 'x'], ['--fast'],
    ['--only']];
  return cases.reduce((p, args) => p.then(() => {
    const root = repo();
    return run(root, ['--mac'].concat(args)).then((r) => {
      assert.strictEqual(r.code, 2, args.join(' ') + ':\n' + r.out);
      assert.ok(/usage: node scripts\/test-all\.js/.test(r.out), r.out);
      assert.deepStrictEqual(events(root), {}, args.join(' ') + ' ran a suite');
    });
  }), Promise.resolve());
});

test('Docker: one read-only container per suite with its cap, JOBS and KEEP to the process suite only, none left', () => {
  const root = repo();
  const keep = path.join(root, 'keep');
  return run(root, [], { AUTOMATIONS_TEST_JOBS: '3', AUTOMATIONS_TEST_KEEP: keep }).then((r) => {
    assert.strictEqual(r.code, 0, r.out);
    assert.ok(new RegExp('Node v\\d+\\.\\d+\\.\\d+ \\(' + process.arch + '\\), Docker \\(node:8\\.16\\.2-slim\\)').test(r.lines[0]), r.lines[0]);
    const calls = dockerCalls(root);
    const runs = calls.filter((c) => c[0] === 'run' && c.indexOf('--name') > 0);
    assert.strictEqual(runs.length, 4);
    const bySuite = {};
    runs.forEach((c) => { bySuite[/-(\w+)$/.exec(c[c.indexOf('--name') + 1])[1]] = c; });
    const caps = { core: '60', random: '300', process: '400', app: '60' };
    Object.keys(SUITES).forEach((s) => {
      const c = bySuite[s];
      assert.ok(c, 'no container for ' + s);
      const dir = path.dirname(path.join(root, SUITES[s])).replace(/\/(test\/easy-exit|test|tools)$/, '');
      assert.ok(c.indexOf(dir + ':/work:ro') > 0, s + ' mounts ' + dir + ' read-only: ' + c.join(' '));
      const t = c.indexOf('timeout');
      assert.deepStrictEqual(c.slice(t, t + 4), ['timeout', '-k', '5', caps[s]], s + ': ' + c.join(' '));
      assert.strictEqual(c.indexOf('AUTOMATIONS_TEST_JOBS=3') > 0, s === 'process', s + ': ' + c.join(' '));
      assert.strictEqual(c.indexOf(keep + ':/keep') > 0, s === 'process', s + ': ' + c.join(' '));
      assert.ok(calls.some((x) => x[0] === 'rm' && x[x.length - 1] === c[c.indexOf('--name') + 1]), s + ' not removed');
      assert.ok(/^jobs: /m.test(fs.readFileSync(row(r, s).log, 'utf8')));
    });
    assert.deepStrictEqual(fs.readdirSync(path.join(root, 'fake')).filter((f) => /^container-/.test(f)), []);
  });
});

test('Docker: a suite killed well before its cap (exit 137, as out of memory) is FAILED, not TIMED OUT', () => {
  const root = repo();
  return run(root, ['--only', 'core'], { FAKE_CORE: 'killed' }).then((r) => {
    assert.strictEqual(r.code, 1, r.out);
    assert.ok(/^test-all: FAILED: core failed \(exit 137\): ok {3}the last test before the kill/.test(last(r)), last(r));
  });
});

test('Docker: a suite past its cap is TIMED OUT', () => {
  const root = repo();
  return run(root, ['--only', 'random'], { FAKE_RANDOM: 'hang', AUTOMATIONS_TEST_CAP_RANDOM: '1' }).then((r) => {
    assert.strictEqual(r.code, 1, r.out);
    assert.ok(/^test-all: FAILED: random TIMED OUT after 1 s/.test(last(r)), last(r));
  });
});

test('Docker down: one line that says so, exit 1, no suite run', () => {
  const root = repo();
  return run(root, [], { FAKE_DOCKER_DOWN: '1' }).then((r) => {
    assert.strictEqual(r.code, 1, r.out);
    assert.ok(/^test-all: FAILED: docker didn't run node:8\.16\.2-slim .*Cannot connect to the Docker daemon/.test(last(r)), last(r));
    assert.deepStrictEqual(events(root), {});
  });
});

test('Docker: an interrupt removes every running container and exits 143 (SIGTERM)', () => {
  const root = repo();
  const env = { FAKE_CORE: 'hang', FAKE_PROCESS: 'hang' };
  return run(root, [], env, { onStart: (child) => {
    const t = setInterval(() => {
      const f = path.join(root, 'fake', 'pids');
      if (fs.existsSync(f) && fs.readFileSync(f, 'utf8').split('\n').filter((l) => l).length >= 4) {
        clearInterval(t);
        child.kill('SIGTERM');
      }
    }, 50);
  } }).then((r) => {
    assert.strictEqual(r.code, 143, r.out);
    const calls = dockerCalls(root);
    ['core', 'process'].forEach((s) => assert.ok(calls.some((c) => c[0] === 'rm' && c.some((a) => /^automations-test-\d+-(\w+)$/.test(a) && a.split('-').pop() === s)), s));
    assert.deepStrictEqual(fs.readdirSync(path.join(root, 'fake')).filter((f) => /^container-/.test(f)), []);
    fs.readFileSync(path.join(root, 'fake', 'pids'), 'utf8').split('\n').filter((l) => l).map(Number).forEach((p) => {
      let alive = true;
      try { process.kill(p, 0); } catch (e) { alive = false; }
      assert.ok(!alive, 'pid ' + p + ' outlived the interrupt');
    });
  });
});

test('the suite table is exported for other tools that run one suite', () => {
  const t = require(RUNNER);
  assert.deepStrictEqual(Object.keys(t.SUITES), ['core', 'random', 'process', 'app']);
  Object.keys(SUITES).forEach((s) => {
    const x = t.SUITES[s];
    assert.strictEqual(path.join(x.dir, x.script), SUITES[s]);
    assert.ok(x.cap > 0);
  });
  assert.strictEqual(t.IMAGE, 'node:8.16.2-slim');
});

// --- runner ---

function main() {
  const only = process.argv[2];
  let chain = Promise.resolve();
  tests.filter((t) => !only || t.name.indexOf(only) >= 0).forEach((t) => {
    chain = chain.then(() => t.fn()).then(() => { passed++; console.log('ok   ' + t.name); }, (e) => {
      failures.push(t.name + ' [' + String(e && e.message || e).split('\n')[0] + ']');
      console.log('FAIL ' + t.name + '\n' + (e && e.stack || e));
    });
  });
  chain.then(() => {
    const tail = ' (node ' + process.version + ')';
    console.log(failures.length
      ? 'FAILED: ' + passed + ' passed, ' + failures.length + ' failed: ' + failures.slice(0, 5).join('; ') +
        (failures.length > 5 ? ' and ' + (failures.length - 5) + ' more' : '') + tail
      : 'PASSED: ' + passed + ' passed, 0 failed' + tail);
    process.exitCode = failures.length ? 1 : 0;
    roots.forEach(rmrf);
  });
}
main();
