#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for scripts/bump.js: each test builds a fake origin (a bare repo whose main holds small copies of the
// version files) and clones of it, runs the real bump.js inside a clone, and looks at the files and the exit code.
// Plain node, no dependencies, needs git. Node 8.16.2 (the car's) or later:
//   node scripts/test/bump-test.js
//   docker run --rm -v "$PWD":/repo:ro -w /repo node:8.16.2 node scripts/test/bump-test.js   (the full image: it has git)
'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BUMP = path.join(__dirname, '..', 'bump.js');
const GIT_ENV = Object.assign({}, process.env, {
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir()
});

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

function git(cwd, args) {
  return childProcess.execFileSync('git', args, { cwd: cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// The version files and READMEs, shaped like the real ones, at service 0.3.4, app 0.3.2 and hook 0.1.0.
function fixture() {
  return {
    'tools/automations/component.json': '{\n  "id": "automations",\n  "kind": "tool",\n  "version": "0.3.4",\n' +
      '  "files": [\n    { "path": "automations.js", "from": "automations.js", "mode": "0644" },\n' +
      '    { "path": "lib/a.js", "from": "lib/a.js", "mode": "0644" },\n' +
      '    { "path": "lib/b.js", "from": "lib/b.js", "mode": "0644" }\n  ],\n' +
      '  "units": [\n    { "name": "automations.service", "from": "systemd/automations.service" }\n  ]\n}\n',
    'tools/automations/automations.js': '// the service\n',
    'tools/automations/lib/a.js': '// a\n',
    'tools/automations/lib/b.js': '// b\n',
    'tools/automations/systemd/automations.service': '[Unit]\n',
    'tools/automations/test/test.js': '// tests\n',
    'tools/automations/README.md': '# Automations backend\n\n## Versions\n\n**0.3.3** (ticket 18): a profile change.\n' +
      '**0.3.4** (ticket 22): the hint.\n\n## Section one\n\nOne.\n\nTwo.\n\nThree.\n\nFour.\n\n' +
      '## Section two\n\nFive.\n\nSix.\n\nSeven.\n\nEight.\n\n## Status\n\n0.3.4 is tested off the car only.\n',
    'apps/automations/mgu-app.json': '{\n  "schema": 1,\n  "id": "luca_automations",\n  "version": "0.3.2",\n' +
      '  "tree": "package",\n  "modules": [\n    "src/main.js"\n  ]\n}\n',
    'apps/automations/package/package.json': '{\n  "name": "luca_automations",\n  "version": "0.3.2",\n' +
      '  "engines": { "node": ">=8.7.0" }\n}\n',
    'apps/automations/package/npm-shrinkwrap.json': '{\n  "name": "luca_automations",\n  "version": "0.3.2",\n' +
      '  "lockfileVersion": 1,\n  "requires": true,\n  "dependencies": {}\n}\n',
    'apps/automations/package/rhmiData/application.json': '{\n  "schemaVersion": "1.3.0",\n  "application": {\n' +
      '    "name": "luca_automations",\n    "version": "0.3.2",\n    "defaultLanguage": "en_GB"\n  }\n}\n',
    'apps/automations/src/main.js': '// the app\n',
    'apps/automations/tools/test.js': '// app tests\n',
    'apps/automations/README.md': '# Automations\n\n**Status: 0.3.1: the door hint (shown with service 0.3.2; ' +
      'still needs only 0.3.0). 0.3.2: the buckle hint (shown with service 0.3.4).**\n\n## Build\n\n```sh\n' +
      'node tools/build.js                                  # dist/luca_automations@0.3.2.src.tgz\n```\n',
    'native/automations/prebuilt/libroller-remap-hook.so': 'ELF 0.1.0\n',
    'native/automations/README.md': '# Native code\n\n## Status\n\nThe hook was car-tested at visit 4.\n',
    'mgu-repo.json': '{\n  "schema": 1,\n  "components": [\n' +
      '    { "id": "luca_automations", "kind": "app", "path": "apps/automations", "build": "unit",\n' +
      '      "requires": { "automations": "0.3.0" }, "uninstallable": true },\n' +
      '    { "id": "automations", "kind": "tool", "path": "tools/automations" }\n  ],\n  "tools": [\n' +
      '    { "id": "automations-roller-hook", "path": "native/automations/prebuilt", "version": "0.1.0",\n' +
      '      "requires": { "automations": "0.1.0" }, "optional": true,\n' +
      '      "preload": { "library": "libroller-remap-hook.so", "unit": "hmi.service" } }\n  ]\n}\n'
  };
}

// A fake origin whose main holds the fixture, and a helper to clone it on a new branch.
function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bump-test-'));
  const origin = path.join(dir, 'origin.git');
  git(dir, ['init', '--quiet', '--bare', origin]);
  git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const seed = path.join(dir, 'seed');
  git(dir, ['init', '--quiet', seed]);
  git(seed, ['checkout', '--quiet', '-b', 'main']);
  const files = fixture();
  Object.keys(files).forEach((f) => write(seed, f, files[f]));
  commitAll(seed, 'main');
  git(seed, ['remote', 'add', 'origin', origin]);
  git(seed, ['push', '--quiet', 'origin', 'main']);
  let n = 0;
  return {
    dir: dir,
    clone(branch) {
      const c = path.join(dir, 'clone' + (++n));
      git(dir, ['clone', '--quiet', origin, c]);
      git(c, ['checkout', '--quiet', '-b', branch]);
      return c;
    }
  };
}

function read(repo, f) { return fs.readFileSync(path.join(repo, f), 'utf8'); }
function write(repo, f, text) { mkdirp(path.dirname(path.join(repo, f))); fs.writeFileSync(path.join(repo, f), text); }
function edit(repo, f, from, to) {
  const text = read(repo, f);
  assert.ok(text.indexOf(from) >= 0, f + ' has ' + JSON.stringify(from));
  write(repo, f, text.replace(from, to));
}
function commitAll(repo, msg) { git(repo, ['add', '-A']); git(repo, ['commit', '--quiet', '-m', msg]); }
function version(repo, f) { return JSON.parse(read(repo, f)).version; }

// Runs bump.js in the repo; returns { code, out } (stdout and stderr together).
function bump(repo, args) {
  const r = childProcess.spawnSync(process.execPath, [BUMP].concat(args), { cwd: repo, env: GIT_ENV, encoding: 'utf8' });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
function bumpOk(repo, args) {
  const r = bump(repo, args);
  assert.strictEqual(r.code, 0, 'bump.js ' + args.join(' ') + ' exits 0: ' + r.out);
  return r.out;
}

// Rebases `repo` onto `target`, keeping this branch's side (`--theirs` during a rebase) for any conflicted file.
function rebase(repo, target) {
  const env = Object.assign({}, GIT_ENV, { GIT_EDITOR: 'true' });
  function run(args) {
    return childProcess.spawnSync('git', args, { cwd: repo, env: env, encoding: 'utf8' });
  }
  let r = run(['rebase', target]);
  let guard = 0;
  while (r.status !== 0 && guard++ < 10) {
    const unmerged = run(['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean);
    if (!unmerged.length) throw new Error('git rebase ' + target + ' failed: ' + ((r.stderr || '') + (r.stdout || '')));
    unmerged.forEach((f) => {
      const co = run(['checkout', '--theirs', '--', f]);
      if (co.status !== 0) throw new Error('git checkout --theirs ' + f + ' failed: ' + ((co.stderr || '') + (co.stdout || '')));
    });
    run(['add', '-A']);
    r = run(['rebase', '--continue']);
  }
  if (r.status !== 0) throw new Error('git rebase ' + target + ' did not finish: ' + ((r.stderr || '') + (r.stdout || '')));
}

// ---- bump <part>

test('service: sets component.json to main\'s version plus a patch step', (w) => {
  const repo = w.clone('feat/x');
  bumpOk(repo, ['service']);
  assert.strictEqual(version(repo, 'tools/automations/component.json'), '0.3.5');
});

test('app: sets all four version files, build line and prints reminder', (w) => {
  const repo = w.clone('feat/app');
  const out = bumpOk(repo, ['app']);
  assert.strictEqual(version(repo, 'apps/automations/mgu-app.json'), '0.3.3');
  assert.strictEqual(version(repo, 'apps/automations/package/package.json'), '0.3.3');
  assert.strictEqual(version(repo, 'apps/automations/package/npm-shrinkwrap.json'), '0.3.3');
  assert.strictEqual(JSON.parse(read(repo, 'apps/automations/package/rhmiData/application.json')).application.version, '0.3.3');
  assert.ok(read(repo, 'apps/automations/README.md').indexOf('luca_automations@0.3.3.src.tgz') >= 0);
  assert.ok(out.indexOf('requires') >= 0, out);
});

test('hook: sets only the hook entry version in mgu-repo.json', (w) => {
  const repo = w.clone('feat/hook');
  const before = read(repo, 'mgu-repo.json');
  bumpOk(repo, ['hook']);
  const after = read(repo, 'mgu-repo.json');
  const expected = before.replace(
    '{ "id": "automations-roller-hook", "path": "native/automations/prebuilt", "version": "0.1.0",',
    '{ "id": "automations-roller-hook", "path": "native/automations/prebuilt", "version": "0.1.1",'
  );
  assert.notStrictEqual(expected, before);
  assert.strictEqual(after, expected);
});

test('minor: steps the middle number and zeroes the patch', (w) => {
  const repo = w.clone('feat/minor');
  bumpOk(repo, ['service', 'minor']);
  assert.strictEqual(version(repo, 'tools/automations/component.json'), '0.4.0');
});

test('README marker: Unreleased labels become the new version', (w) => {
  const repo = w.clone('feat/marker');
  const serviceReadme = 'tools/automations/README.md';
  edit(repo, serviceReadme, '## Versions\n\n', '## Versions\n\n**Unreleased** (ticket 23): something.\n');
  bumpOk(repo, ['service']);
  let text = read(repo, serviceReadme);
  assert.ok(text.indexOf('**0.3.5** (ticket 23): something.') >= 0, text);
  assert.strictEqual(text.indexOf('Unreleased'), -1, text);

  const appReadme = 'apps/automations/README.md';
  edit(repo, appReadme, '# Automations\n\n', '# Automations\n\nUnreleased: the next thing.\n\n');
  bumpOk(repo, ['app']);
  text = read(repo, appReadme);
  assert.ok(text.indexOf('0.3.3: the next thing.') >= 0, text);
  assert.strictEqual(text.indexOf('Unreleased'), -1, text);
});

test('idempotent: running bump twice stays at 0.3.5 with one label', (w) => {
  const repo = w.clone('feat/twice');
  const readme = 'tools/automations/README.md';
  edit(repo, readme, '## Versions\n\n', '## Versions\n\n**Unreleased** (ticket 23): something.\n');
  bumpOk(repo, ['service']);
  bumpOk(repo, ['service']);
  assert.strictEqual(version(repo, 'tools/automations/component.json'), '0.3.5');
  const text = read(repo, readme);
  assert.strictEqual(text.split('**0.3.5**').length - 1, 1, text);
});

test('rebase: rerun after main moved relabels this branch label only', (w) => {
  // Simulate main moving underneath branch A: another clone bumps service and its commit is pushed straight to
  // origin main (as if that change had been merged there).
  const readme = 'tools/automations/README.md';
  const a = w.clone('feat/a');
  write(a, readme, read(a, readme) + '**Unreleased** (ticket 23): branch a change.\n');
  bumpOk(a, ['service']);
  commitAll(a, 'branch a change');

  const b = w.clone('feat/b');
  edit(b, readme, '## Versions\n\n', '## Versions\n\n**Unreleased** (ticket 24): main change.\n');
  bumpOk(b, ['service']);
  commitAll(b, 'main change');
  git(b, ['push', '--quiet', 'origin', 'HEAD:main']);

  git(a, ['fetch', '--quiet', 'origin']);
  rebase(a, 'origin/main');
  bumpOk(a, ['service']);
  assert.strictEqual(version(a, 'tools/automations/component.json'), '0.3.6');
  const text = read(a, readme);
  assert.ok(text.indexOf('**0.3.6** (ticket 23): branch a change.') >= 0, text);
  assert.ok(text.indexOf('**0.3.5** (ticket 24): main change.') >= 0, text);
  assert.strictEqual(text.indexOf('**0.3.5** (ticket 23)'), -1, text);
});

test('rebase: the branch\'s label is relabelled even when it sits above main\'s', (w) => {
  // Main's new entry lands at the end of the README and this branch's near the top: the relabelling goes by
  // which lines main has, not by their order.
  const readme = 'tools/automations/README.md';
  const a = w.clone('feat/a');
  edit(a, readme, '## Versions\n\n', '## Versions\n\n**Unreleased** (ticket 23): branch a change.\n');
  bumpOk(a, ['service']);
  commitAll(a, 'branch a change');

  const b = w.clone('feat/b');
  write(b, readme, read(b, readme) + '**Unreleased** (ticket 24): main change.\n');
  bumpOk(b, ['service']);
  commitAll(b, 'main change');
  git(b, ['push', '--quiet', 'origin', 'HEAD:main']);

  git(a, ['fetch', '--quiet', 'origin']);
  rebase(a, 'origin/main');
  bumpOk(a, ['service']);
  const text = read(a, readme);
  assert.ok(text.indexOf('**0.3.6** (ticket 23): branch a change.') >= 0, text);
  assert.ok(text.indexOf('**0.3.5** (ticket 24): main change.') >= 0, text);
});

test('an edited entry main already has keeps its label beside a new Unreleased', (w) => {
  const readme = 'tools/automations/README.md';
  const repo = w.clone('feat/reword');
  edit(repo, readme, '**0.3.4** (ticket 22): the hint.', '**0.3.4** (ticket 22): the hint, reworded.');
  edit(repo, readme, '## Versions\n\n', '## Versions\n\n**Unreleased** (ticket 23): something.\n');
  bumpOk(repo, ['service']);
  const text = read(repo, readme);
  assert.ok(text.indexOf('**0.3.4** (ticket 22): the hint, reworded.') >= 0, text);
  assert.ok(text.indexOf('**0.3.5** (ticket 23): something.') >= 0, text);
  assert.strictEqual(text.split('**0.3.5**').length - 1, 1, text);
});

test('rebase: an edited entry of the version main took keeps its label beside a new Unreleased', (w) => {
  // The branch has not bumped yet; main takes 0.3.5 meanwhile, and after the rebase the branch rewords main's
  // 0.3.5 entry: only the Unreleased entry becomes 0.3.6.
  const readme = 'tools/automations/README.md';
  const a = w.clone('feat/a');
  edit(a, readme, '## Versions\n\n', '## Versions\n\n**Unreleased** (ticket 23): branch a change.\n');
  commitAll(a, 'branch a change');

  const b = w.clone('feat/b');
  write(b, readme, read(b, readme) + '**Unreleased** (ticket 24): main change.\n');
  bumpOk(b, ['service']);
  commitAll(b, 'main change');
  git(b, ['push', '--quiet', 'origin', 'HEAD:main']);

  git(a, ['fetch', '--quiet', 'origin']);
  rebase(a, 'origin/main');
  edit(a, readme, '**0.3.5** (ticket 24): main change.', '**0.3.5** (ticket 24): main change, reworded.');
  bumpOk(a, ['service']);
  const text = read(a, readme);
  assert.ok(text.indexOf('**0.3.6** (ticket 23): branch a change.') >= 0, text);
  assert.ok(text.indexOf('**0.3.5** (ticket 24): main change, reworded.') >= 0, text);
});

test('rebase: more changed entries with the old label than the branch added stops and changes nothing', (w) => {
  // The branch's own entry and its rewording of main's entry both carry 0.3.5: which one is new can't be told.
  const readme = 'tools/automations/README.md';
  const a = w.clone('feat/a');
  edit(a, readme, '## Versions\n\n', '## Versions\n\n**Unreleased** (ticket 23): branch a change.\n');
  bumpOk(a, ['service']);
  commitAll(a, 'branch a change');

  const b = w.clone('feat/b');
  write(b, readme, read(b, readme) + '**Unreleased** (ticket 24): main change.\n');
  bumpOk(b, ['service']);
  commitAll(b, 'main change');
  git(b, ['push', '--quiet', 'origin', 'HEAD:main']);

  git(a, ['fetch', '--quiet', 'origin']);
  rebase(a, 'origin/main');
  edit(a, readme, '**0.3.5** (ticket 24): main change.', '**0.3.5** (ticket 24): main change, reworded.');
  const before = read(a, readme);
  const r = bump(a, ['service']);
  assert.notStrictEqual(r.code, 0, r.out);
  assert.ok(r.out.indexOf('**0.3.5** (ticket 23): branch a change.') >= 0, r.out);
  assert.ok(r.out.indexOf('**0.3.5** (ticket 24): main change, reworded.') >= 0, r.out);
  assert.strictEqual(read(a, readme), before);
  assert.strictEqual(version(a, 'tools/automations/component.json'), '0.3.5');
});

// ---- check

test('--check passes on a fresh clone', (w) => {
  const repo = w.clone('feat/fresh');
  const out = bumpOk(repo, ['--check']);
  assert.ok(out.indexOf('passed') >= 0, out);
});

test('--check fails on a changed shipped file without a bump', (w) => {
  [
    { part: 'service', file: 'tools/automations/lib/a.js' },
    { part: 'app', file: 'apps/automations/src/main.js' },
    { part: 'hook', file: 'native/automations/prebuilt/libroller-remap-hook.so' }
  ].forEach((c) => {
    const repo = w.clone('feat/no-bump-' + c.part);
    write(repo, c.file, read(repo, c.file) + '// changed\n');
    const r = bump(repo, ['--check']);
    assert.strictEqual(r.code, 1, c.part + ': ' + r.out);
    assert.ok(r.out.indexOf('FAIL ' + c.part + ':') >= 0, c.part + ': ' + r.out);
  });
});

test('--check passes after changing a service file and bumping', (w) => {
  const repo = w.clone('feat/bumped');
  write(repo, 'tools/automations/lib/a.js', read(repo, 'tools/automations/lib/a.js') + '// changed\n');
  bumpOk(repo, ['service']);
  const out = bumpOk(repo, ['--check']);
  assert.ok(out.indexOf('passed') >= 0, out);
});

test('--check fails when app version files disagree', (w) => {
  const repo = w.clone('feat/disagree');
  edit(repo, 'apps/automations/package/package.json', '"version": "0.3.2"', '"version": "0.3.9"');
  const r = bump(repo, ['--check']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(r.out.indexOf('disagree') >= 0, r.out);
});

test('--check fails on leftover Unreleased marker after a bump', (w) => {
  const repo = w.clone('feat/marker-check');
  write(repo, 'tools/automations/lib/a.js', read(repo, 'tools/automations/lib/a.js') + '// changed\n');
  bumpOk(repo, ['service']);
  edit(repo, 'tools/automations/README.md', '## Versions\n\n', '## Versions\n\n**Unreleased** (ticket 23): later.\n');
  const r = bump(repo, ['--check']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(r.out.indexOf('Unreleased') >= 0, r.out);
});

test('--check passes when only an unshipped file changes', (w) => {
  const repo = w.clone('feat/unshipped');
  write(repo, 'tools/automations/test/test.js', read(repo, 'tools/automations/test/test.js') + '// changed\n');
  const out = bumpOk(repo, ['--check']);
  assert.ok(out.indexOf('passed') >= 0, out);
});

test('two branches bumping to the same version: one must rebase and bump again', (w) => {
  const b = w.clone('feat/two-b');
  const c = w.clone('feat/two-c');
  write(b, 'tools/automations/lib/a.js', read(b, 'tools/automations/lib/a.js') + '// branch b\n');
  bumpOk(b, ['service']);
  const outB = bumpOk(b, ['--check']);
  assert.ok(outB.indexOf('passed') >= 0, outB);
  commitAll(b, 'branch b');

  write(c, 'tools/automations/lib/a.js', read(c, 'tools/automations/lib/a.js') + '// branch c\n');
  bumpOk(c, ['service']);
  const outC = bumpOk(c, ['--check']);
  assert.ok(outC.indexOf('passed') >= 0, outC);
  commitAll(c, 'branch c');

  git(b, ['push', '--quiet', 'origin', 'HEAD:main']);
  git(c, ['fetch', '--quiet', 'origin']);
  let r = bump(c, ['--check', '--no-fetch']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(r.out.indexOf("not above origin/main's 0.3.5") >= 0, r.out);

  rebase(c, 'origin/main');
  bumpOk(c, ['service']);
  assert.strictEqual(version(c, 'tools/automations/component.json'), '0.3.6');
  const out = bumpOk(c, ['--check', '--no-fetch']);
  assert.ok(out.indexOf('passed') >= 0, out);
});

// ---- runner

function run() {
  const only = process.argv[2];
  tests.filter((t) => !only || t.name.indexOf(only) >= 0).forEach((t) => {
    const w = world();
    try {
      t.fn(w);
      passed++;
      console.log('ok   ' + t.name);
    } catch (e) {
      failures.push(t.name + ' [' + String(e && e.message || e).split('\n')[0] + ']');
      console.log('FAIL ' + t.name + '\n' + (e && e.stack || e));
    } finally {
      rmrf(w.dir);
    }
  });
  if (failures.length) {
    console.log('FAILED: ' + failures.length + ' of ' + (passed + failures.length) + ' (node ' + process.version + '): ' +
      failures.join('; '));
    process.exit(1);
  }
  console.log('PASSED: ' + passed + ' of ' + passed + ' (node ' + process.version + ')');
}

run();
