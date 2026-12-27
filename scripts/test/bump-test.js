#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for scripts/bump.js: each test builds a fake origin (a bare repo whose main and next hold small copies of the
// version files; main alone for the fallback tests) and clones of it, runs the real bump.js inside a clone, and
// looks at the files and the exit code.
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
// opts: world()'s options for this test.
function test(name, fn, opts) { tests.push({ name: name, fn: fn, opts: opts }); }

function rmrf(p) {
  if (!fs.existsSync(p)) return;
  if (fs.lstatSync(p).isDirectory()) { fs.readdirSync(p).forEach((f) => rmrf(path.join(p, f))); fs.rmdirSync(p); }
  else fs.unlinkSync(p);
}
function mkdirp(p) { if (!fs.existsSync(p)) { mkdirp(path.dirname(p)); fs.mkdirSync(p); } }

function git(cwd, args) {
  return childProcess.execFileSync('git', args, { cwd: cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// The changelog's start: its title, then the newest date section.
const CHANGELOG_HEAD = '# Automations changelog\n\nNewest first.\n\n';

// The version files, READMEs and changelog, shaped like the real ones, at service 0.3.4, app 0.3.2 and hook 0.1.0.
function fixture() {
  return {
    '.gitattributes': 'changelogs/*.md merge=union\n',
    'changelogs/products.json': '{\n  "automations": {\n    "name": "Automations",\n' +
      '    "parts": ["service", "app", "hook"]\n  }\n}\n',
    'changelogs/automations.md': CHANGELOG_HEAD + '## 2026-12-19\n\n### The hint\nParts: service 0.3.4, app 0.3.2\n' +
      'The hint.\n\n## 2026-12-18\n\n### A profile change\nParts: service 0.3.3\nA profile change.\n',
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
    'tools/automations/README.md': '# Automations backend\n\n## Section one\n\nOne.\n\n## Status\n\n' +
      '0.3.4 is tested off the car only.\n\nChanges: [changelogs/automations.md](../../changelogs/automations.md).\n',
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
    'apps/automations/README.md': '# Automations\n\n## Build\n\n```sh\n' +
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

// A fake origin whose main and next hold the fixture (main alone with opts.next false), and a helper to clone it on
// a new branch, started from origin/next when the clone has it.
function world(opts) {
  const withNext = !opts || opts.next !== false;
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
  git(seed, ['push', '--quiet', 'origin', 'main'].concat(withNext ? ['main:next'] : []));
  let n = 0;
  return {
    dir: dir,
    clone(branch) {
      const c = path.join(dir, 'clone' + (++n));
      git(dir, ['clone', '--quiet', origin, c]);
      const hasNext = git(c, ['branch', '-r', '--list', 'origin/next']).trim() !== '';
      git(c, ['checkout', '--quiet', '-b', branch].concat(hasNext ? ['origin/next'] : []));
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

const CHANGELOG = 'changelogs/automations.md';
// Adds an entry under a new date section at the changelog's top, as a branch does.
function addEntry(repo, title, parts, text) {
  edit(repo, CHANGELOG, CHANGELOG_HEAD,
    CHANGELOG_HEAD + '## 2026-12-26\n\n### ' + title + '\nParts: ' + parts + '\n' + (text || title + '.') + '\n\n');
}
// The Parts line of the changelog entry with this title.
function partsOf(repo, title) {
  const lines = read(repo, CHANGELOG).split('\n');
  const i = lines.indexOf('### ' + title);
  assert.ok(i >= 0, CHANGELOG + ' has "' + title + '": ' + lines.join('\n'));
  return lines[i + 1];
}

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

test('service: sets component.json to next\'s version plus a patch step', (w) => {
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

// ---- the changelog's Parts lines

test('changelog: bump fills in the branch\'s entry\'s Parts line, part by part', (w) => {
  const repo = w.clone('feat/parts');
  addEntry(repo, 'Something new', 'service, app');
  bumpOk(repo, ['service']);
  assert.strictEqual(partsOf(repo, 'Something new'), 'Parts: service 0.3.5, app');
  bumpOk(repo, ['app']);
  assert.strictEqual(partsOf(repo, 'Something new'), 'Parts: service 0.3.5, app 0.3.3');
  assert.strictEqual(partsOf(repo, 'The hint'), 'Parts: service 0.3.4, app 0.3.2');
});

test('changelog: bump without an entry naming the part sets the versions and says to add one', (w) => {
  const repo = w.clone('feat/no-entry');
  const before = read(repo, CHANGELOG);
  const out = bumpOk(repo, ['service']);
  assert.strictEqual(version(repo, 'tools/automations/component.json'), '0.3.5');
  assert.strictEqual(read(repo, CHANGELOG), before);
  assert.ok(out.indexOf('no entry') >= 0 && out.indexOf(CHANGELOG) >= 0, out);
});

test('idempotent: running bump twice stays at 0.3.5 in the files and the entry', (w) => {
  const repo = w.clone('feat/twice');
  addEntry(repo, 'Something new', 'service');
  bumpOk(repo, ['service']);
  bumpOk(repo, ['service']);
  assert.strictEqual(version(repo, 'tools/automations/component.json'), '0.3.5');
  assert.strictEqual(partsOf(repo, 'Something new'), 'Parts: service 0.3.5');
});

test('rebase: rerun after next moved sets this branch\'s entry only', (w) => {
  // Next moves underneath branch a: another clone adds an entry, bumps service and pushes straight to origin next
  // (as if that change had been merged there). Both entries sit at the changelog's top: the union merge keeps both.
  const a = w.clone('feat/a');
  addEntry(a, 'Branch a change', 'service');
  bumpOk(a, ['service']);
  commitAll(a, 'branch a change');

  const b = w.clone('feat/b');
  addEntry(b, 'Next change', 'service');
  bumpOk(b, ['service']);
  commitAll(b, 'next change');
  git(b, ['push', '--quiet', 'origin', 'HEAD:next']);

  git(a, ['fetch', '--quiet', 'origin']);
  rebase(a, 'origin/next');
  bumpOk(a, ['service']);
  assert.strictEqual(version(a, 'tools/automations/component.json'), '0.3.6');
  assert.strictEqual(partsOf(a, 'Branch a change'), 'Parts: service 0.3.6');
  assert.strictEqual(partsOf(a, 'Next change'), 'Parts: service 0.3.5');
});

test('an edited entry next already has keeps its versions beside the branch\'s new one', (w) => {
  const repo = w.clone('feat/reword');
  edit(repo, CHANGELOG, 'The hint.\n', 'The hint, reworded.\n');
  addEntry(repo, 'Something new', 'service');
  bumpOk(repo, ['service']);
  assert.strictEqual(partsOf(repo, 'The hint'), 'Parts: service 0.3.4, app 0.3.2');
  assert.strictEqual(partsOf(repo, 'Something new'), 'Parts: service 0.3.5');
});

test('an entry next already has keeps its versions when the branch edits its heading', (w) => {
  // Next's entry is known by its Parts line too, as long as that line is unchanged.
  const a = w.clone('feat/a');
  addEntry(a, 'Next change', 'service');
  bumpOk(a, ['service']);
  commitAll(a, 'next change');
  git(a, ['push', '--quiet', 'origin', 'HEAD:next']);

  const repo = w.clone('feat/retitle');
  edit(repo, CHANGELOG, '### Next change\n', '### Next change, retitled\n');
  addEntry(repo, 'Something new', 'service');
  bumpOk(repo, ['service']);
  assert.strictEqual(partsOf(repo, 'Next change, retitled'), 'Parts: service 0.3.5');
  assert.strictEqual(partsOf(repo, 'Something new'), 'Parts: service 0.3.6');
});

test('rebase: an edited entry of the version next took keeps its versions', (w) => {
  // The branch has not bumped yet; next takes 0.3.5 meanwhile, and after the rebase the branch rewords next's
  // 0.3.5 entry: only the branch's own entry becomes 0.3.6.
  const a = w.clone('feat/a');
  addEntry(a, 'Branch a change', 'service');
  commitAll(a, 'branch a change');

  const b = w.clone('feat/b');
  addEntry(b, 'Next change', 'service');
  bumpOk(b, ['service']);
  commitAll(b, 'next change');
  git(b, ['push', '--quiet', 'origin', 'HEAD:next']);

  git(a, ['fetch', '--quiet', 'origin']);
  rebase(a, 'origin/next');
  edit(a, CHANGELOG, 'Next change.\n', 'Next change, reworded.\n');
  bumpOk(a, ['service']);
  assert.strictEqual(partsOf(a, 'Branch a change'), 'Parts: service 0.3.6');
  assert.strictEqual(partsOf(a, 'Next change'), 'Parts: service 0.3.5');
});

test('an entry next lacks that names an older version than next\'s is history and keeps it', (w) => {
  // Its version is below next's, so it is not this branch's release.
  const repo = w.clone('feat/history');
  edit(repo, CHANGELOG, '## 2026-12-18\n\n', '## 2026-12-18\n\n### Moved\nParts: service 0.3.2\nMoved.\n\n');
  addEntry(repo, 'Something new', 'service');
  bumpOk(repo, ['service']);
  assert.strictEqual(partsOf(repo, 'Moved'), 'Parts: service 0.3.2');
  assert.strictEqual(partsOf(repo, 'Something new'), 'Parts: service 0.3.5');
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

test('--check passes after changing a service file, adding an entry and bumping', (w) => {
  const repo = w.clone('feat/bumped');
  write(repo, 'tools/automations/lib/a.js', read(repo, 'tools/automations/lib/a.js') + '// changed\n');
  addEntry(repo, 'Something new', 'service');
  bumpOk(repo, ['service']);
  const out = bumpOk(repo, ['--check']);
  assert.ok(out.indexOf('passed') >= 0, out);
});

test('--check fails when a changed part has no entry naming its new version', (w) => {
  const repo = w.clone('feat/no-entry-check');
  write(repo, 'tools/automations/lib/a.js', read(repo, 'tools/automations/lib/a.js') + '// changed\n');
  bumpOk(repo, ['service']);
  const r = bump(repo, ['--check']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(r.out.indexOf('FAIL service:') >= 0 && r.out.indexOf('service 0.3.5') >= 0, r.out);
});

test('--check fails on a Parts line naming a part without its version', (w) => {
  const repo = w.clone('feat/open-entry');
  write(repo, 'tools/automations/lib/a.js', read(repo, 'tools/automations/lib/a.js') + '// changed\n');
  addEntry(repo, 'Something new', 'service');
  bumpOk(repo, ['service']);
  addEntry(repo, 'Later', 'service');
  const r = bump(repo, ['--check']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(r.out.indexOf('"Later"') >= 0 && r.out.indexOf('without a version') >= 0, r.out);
});

test('--check fails on a Parts line naming a part outside its file\'s product', (w) => {
  const repo = w.clone('feat/other-product');
  write(repo, 'changelogs/products.json', '{\n  "automations": { "parts": ["service", "app"] },\n' +
    '  "roller": { "parts": ["hook"] }\n}\n');
  write(repo, 'changelogs/roller.md', '# Roller changelog\n');
  addEntry(repo, 'Hook in the wrong file', 'hook 0.1.0');
  const r = bump(repo, ['--check']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(r.out.indexOf('"Hook in the wrong file"') >= 0 && r.out.indexOf('not a part of automations') >= 0, r.out);
});

test('--check fails on a Parts version that does not match the part\'s version files', (w) => {
  // Above the files' version, and this branch's entry naming next's version while the files are past it.
  [{ parts: 'service 0.3.7', says: 'above' }, { parts: 'service 0.3.4', says: '0.3.5' }].forEach((c) => {
    const repo = w.clone('feat/mismatch-' + c.parts.replace(/\W/g, '-'));
    write(repo, 'tools/automations/lib/a.js', read(repo, 'tools/automations/lib/a.js') + '// changed\n');
    bumpOk(repo, ['service']);
    addEntry(repo, 'Something new', c.parts);
    const r = bump(repo, ['--check']);
    assert.strictEqual(r.code, 1, c.parts + ': ' + r.out);
    assert.ok(r.out.indexOf('"Something new"') >= 0 && r.out.indexOf(c.says) >= 0, c.parts + ': ' + r.out);
  });
});

test('--check fails on a new entry with a heading next already has, and says so', (w) => {
  const repo = w.clone('feat/same-heading');
  addEntry(repo, 'The hint', 'service');
  const r = bump(repo, ['--check']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(r.out.indexOf('"The hint"') >= 0 && r.out.indexOf('heading') >= 0, r.out);
});

test('--check fails on an entry without a Parts line', (w) => {
  const repo = w.clone('feat/no-parts');
  edit(repo, CHANGELOG, CHANGELOG_HEAD, CHANGELOG_HEAD + '## 2026-12-26\n\n### No parts\nJust text.\n\n');
  const r = bump(repo, ['--check']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(r.out.indexOf('"No parts"') >= 0 && r.out.indexOf('Parts:') >= 0, r.out);
});

test('--check fails when app version files disagree', (w) => {
  const repo = w.clone('feat/disagree');
  edit(repo, 'apps/automations/package/package.json', '"version": "0.3.2"', '"version": "0.3.9"');
  const r = bump(repo, ['--check']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(r.out.indexOf('disagree') >= 0, r.out);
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
  addEntry(b, 'Branch b change', 'service');
  bumpOk(b, ['service']);
  const outB = bumpOk(b, ['--check']);
  assert.ok(outB.indexOf('passed') >= 0, outB);
  commitAll(b, 'branch b');

  write(c, 'tools/automations/lib/a.js', read(c, 'tools/automations/lib/a.js') + '// branch c\n');
  addEntry(c, 'Branch c change', 'service');
  bumpOk(c, ['service']);
  const outC = bumpOk(c, ['--check']);
  assert.ok(outC.indexOf('passed') >= 0, outC);
  commitAll(c, 'branch c');

  git(b, ['push', '--quiet', 'origin', 'HEAD:next']);
  git(c, ['fetch', '--quiet', 'origin']);
  let r = bump(c, ['--check', '--no-fetch']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(r.out.indexOf("not above origin/next's 0.3.5") >= 0, r.out);

  rebase(c, 'origin/next');
  bumpOk(c, ['service']);
  assert.strictEqual(version(c, 'tools/automations/component.json'), '0.3.6');
  assert.strictEqual(partsOf(c, 'Branch c change'), 'Parts: service 0.3.6');
  assert.strictEqual(partsOf(c, 'Branch b change'), 'Parts: service 0.3.5');
  const out = bumpOk(c, ['--check', '--no-fetch']);
  assert.ok(out.indexOf('passed') >= 0, out);
});

test('two branches adding entries at the changelog\'s top: the union merge keeps both, no conflict', (w) => {
  // Neither touches a shipped file, so only the changelog differs; a plain rebase must go through on its own.
  const b = w.clone('feat/entry-b');
  const c = w.clone('feat/entry-c');
  addEntry(b, 'Branch b change', 'service 0.3.4');
  commitAll(b, 'branch b');
  git(b, ['push', '--quiet', 'origin', 'HEAD:next']);
  addEntry(c, 'Branch c change', 'app 0.3.2');
  commitAll(c, 'branch c');

  git(c, ['fetch', '--quiet', 'origin']);
  const r = childProcess.spawnSync('git', ['rebase', 'origin/next'], { cwd: c, env: GIT_ENV, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, 'git rebase without a conflict: ' + r.stdout + r.stderr);
  assert.strictEqual(partsOf(c, 'Branch b change'), 'Parts: service 0.3.4');
  assert.strictEqual(partsOf(c, 'Branch c change'), 'Parts: app 0.3.2');
  assert.strictEqual(read(c, CHANGELOG).indexOf('<<<<<<<'), -1, read(c, CHANGELOG));

  // Both added the same date heading: the merge keeps the lines both sides share once.
  const text = read(c, CHANGELOG);
  assert.strictEqual(text.split('## 2026-12-26\n').length - 1, 1, text);
  const out = bumpOk(c, ['--check', '--no-fetch']);
  assert.ok(out.indexOf('passed') >= 0, out);
});

// ---- the base: origin/next, or origin/main while origin has no next

// Pushes a service bump with an entry to origin's `branch` from a new clone, as a merged change.
function landServiceBump(w, branch) {
  const b = w.clone('feat/landed-' + branch);
  addEntry(b, 'Landed on ' + branch, 'service');
  bumpOk(b, ['service', '--no-fetch']);
  commitAll(b, 'landed');
  git(b, ['push', '--quiet', 'origin', 'HEAD:' + branch]);
}
const WARNING = 'warning: origin has no next branch';

test('base: compares with next, not main, and says nothing of a fallback', (w) => {
  landServiceBump(w, 'next'); // next 0.3.5, main still 0.3.4
  const repo = w.clone('feat/on-next');
  const out = bumpOk(repo, ['service']);
  assert.strictEqual(version(repo, 'tools/automations/component.json'), '0.3.6');
  assert.ok(out.indexOf('origin/next has 0.3.5') >= 0, out);
  assert.strictEqual(out.indexOf(WARNING), -1, out);
});

test('fallback: without next on origin, bump and --check compare with main and warn', (w) => {
  const repo = w.clone('feat/no-next');
  write(repo, 'tools/automations/lib/a.js', read(repo, 'tools/automations/lib/a.js') + '// changed\n');
  addEntry(repo, 'Something new', 'service');
  const out = bumpOk(repo, ['service']);
  assert.strictEqual(version(repo, 'tools/automations/component.json'), '0.3.5');
  assert.ok(out.indexOf(WARNING) >= 0 && out.indexOf('origin/main has 0.3.4') >= 0, out);
  const check = bumpOk(repo, ['--check']);
  assert.ok(check.indexOf(WARNING) >= 0 && check.indexOf('origin/main 0.3.4: ok') >= 0, check);
  const quiet = bumpOk(repo, ['--check', '--no-fetch']);
  assert.ok(quiet.indexOf(WARNING + ' (not fetched)') >= 0, quiet);
}, { next: false });

test('fallback: --check without next fails on a changed part as against main', (w) => {
  const repo = w.clone('feat/no-next-no-bump');
  write(repo, 'tools/automations/lib/a.js', read(repo, 'tools/automations/lib/a.js') + '// changed\n');
  const r = bump(repo, ['--check']);
  assert.strictEqual(r.code, 1, r.out);
  assert.ok(r.out.indexOf("not above origin/main's 0.3.4") >= 0, r.out);
}, { next: false });

test('base: a next made on origin after the clone is fetched and used', (w) => {
  const repo = w.clone('feat/before-next');
  landServiceBump(w, 'main');
  const seed = w.clone('feat/make-next');
  git(seed, ['push', '--quiet', 'origin', 'origin/main:refs/heads/next']);
  const out = bumpOk(repo, ['service']);
  assert.strictEqual(version(repo, 'tools/automations/component.json'), '0.3.6');
  assert.ok(out.indexOf('origin/next has 0.3.5') >= 0 && out.indexOf(WARNING) === -1, out);
}, { next: false });

test('base: a next deleted on origin is no base after a fetch, even if its old ref is left', (w) => {
  const repo = w.clone('feat/next-gone');
  landServiceBump(w, 'next'); // a stale origin/next in repo would give 0.3.6
  git(repo, ['fetch', '--quiet', 'origin']);
  git(w.clone('feat/delete-next'), ['push', '--quiet', 'origin', ':next']);
  const out = bumpOk(repo, ['service']);
  assert.strictEqual(version(repo, 'tools/automations/component.json'), '0.3.5');
  assert.ok(out.indexOf(WARNING) >= 0, out);
});

// ---- runner

function run() {
  const only = process.argv[2];
  tests.filter((t) => !only || t.name.indexOf(only) >= 0).forEach((t) => {
    const w = world(t.opts);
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
