#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for scripts/promote.js: each test builds a fake origin (a bare repo with main and next, holding small copies
// of the version files, the changelog and the not-yet-tested list) and a clone of it, releases part versions on
// next as merged pull requests would, runs the real promote.js inside the clone, and looks at its output, the
// branches it made and its exit code.
// Plain node, no dependencies, needs git. Node 8.16.2 (the car's) or later:
//   node scripts/test/promote-test.js [<name filter>]
'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PROMOTE = path.join(__dirname, '..', 'promote.js');
const GIT_ENV = Object.assign({}, process.env, {
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir()
});
delete GIT_ENV.GITHUB_EVENT_PATH;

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

const CHANGELOG = 'changelogs/automations.md';
const CHANGELOG_HEAD = '# Automations changelog\n\nNewest first.\n\n';
const LIST = 'docs/not-yet-tested.md';
const LIST_HEAD = '# Not yet tested on the car\n\nWhat the current versions do.\n\n';
// A line on the list from before the gate: service 0.3.4 and app 0.3.2 are on main from the start.
const PRE_GATE = '- The hint shown while the seat is out (service 0.3.3, 0.3.4, app 0.3.2).';

// The version files (the first of each part's), the changelog and the list, at service 0.3.4, app 0.3.2, hook 0.1.0.
function fixture() {
  return {
    'changelogs/products.json': '{\n  "automations": {\n    "name": "Automations",\n' +
      '    "parts": ["service", "app", "hook"]\n  }\n}\n',
    [CHANGELOG]: CHANGELOG_HEAD + '## 2026-12-19\n\n### The hint\nParts: service 0.3.4, app 0.3.2\n' +
      'The hint.\n\n## 2026-12-18\n\n### A profile change\nParts: service 0.3.3\nA profile change.\n',
    [LIST]: LIST_HEAD,
    'tools/automations/component.json': '{\n  "id": "automations",\n  "kind": "tool",\n  "version": "0.3.4"\n}\n',
    'apps/automations/mgu-app.json': '{\n  "schema": 1,\n  "id": "luca_automations",\n  "version": "0.3.2"\n}\n',
    'mgu-repo.json': '{\n  "schema": 1,\n  "tools": [\n' +
      '    { "id": "automations-roller-hook", "path": "native/automations/prebuilt", "version": "0.1.0" }\n  ]\n}\n'
  };
}
const VERSION_FILE = {
  service: 'tools/automations/component.json',
  app: 'apps/automations/mgu-app.json',
  hook: 'mgu-repo.json'
};

function read(repo, f) { return fs.readFileSync(path.join(repo, f), 'utf8'); }
function write(repo, f, text) { mkdirp(path.dirname(path.join(repo, f))); fs.writeFileSync(path.join(repo, f), text); }
function commitAll(repo, msg) { git(repo, ['add', '-A']); git(repo, ['commit', '--quiet', '-m', msg]); }
function head(repo, rev) { return git(repo, ['rev-parse', rev || 'HEAD']).trim(); }

// A fake origin whose main and next hold the fixture, and a clone of it on next.
function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promote-test-'));
  const origin = path.join(dir, 'origin.git');
  git(dir, ['init', '--quiet', '--bare', origin]);
  git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const repo = path.join(dir, 'repo');
  git(dir, ['init', '--quiet', repo]);
  git(repo, ['checkout', '--quiet', '-b', 'main']);
  const files = fixture();
  Object.keys(files).forEach((f) => write(repo, f, files[f]));
  commitAll(repo, 'main');
  git(repo, ['remote', 'add', 'origin', origin]);
  git(repo, ['push', '--quiet', 'origin', 'main', 'main:next']);
  git(repo, ['fetch', '--quiet', 'origin']);
  git(repo, ['checkout', '--quiet', '-b', 'next', 'origin/next']);
  return { dir: dir, repo: repo };
}

// Merges a release into next, as a squashed pull request does: sets each part's version, adds a changelog entry
// naming them, and the list's lines; then pushes next. `parts`: { service: '0.3.5', ... }.
function release(repo, title, parts, listLines) {
  git(repo, ['checkout', '--quiet', 'next']);
  git(repo, ['merge', '--quiet', '--ff-only', 'origin/next']);
  Object.keys(parts).forEach((p) => {
    const f = VERSION_FILE[p];
    write(repo, f, read(repo, f).replace(/("version": ")[^"]*"/, '$1' + parts[p] + '"'));
  });
  const named = Object.keys(parts).map((p) => p + ' ' + parts[p]).join(', ');
  const log = read(repo, CHANGELOG);
  write(repo, CHANGELOG, log.replace(CHANGELOG_HEAD,
    CHANGELOG_HEAD + '## 2026-12-26\n\n### ' + title + '\nParts: ' + named + '\n' + title + ', in words for drivers.\n\n'));
  if (listLines && listLines.length) write(repo, LIST, read(repo, LIST) + listLines.join('\n') + '\n');
  commitAll(repo, title);
  git(repo, ['push', '--quiet', 'origin', 'next']);
  return head(repo);
}
// Takes lines off the list on next, as a docs pull request after a car check does.
function clearList(repo) {
  git(repo, ['checkout', '--quiet', 'next']);
  write(repo, LIST, LIST_HEAD);
  commitAll(repo, 'checked on the car');
  git(repo, ['push', '--quiet', 'origin', 'next']);
  return head(repo);
}
function addPreGateLine(repo) {
  git(repo, ['checkout', '--quiet', 'main']);
  write(repo, LIST, LIST_HEAD + PRE_GATE + '\n');
  commitAll(repo, 'a line from before the gate');
  git(repo, ['push', '--quiet', 'origin', 'main', 'main:next']);
  git(repo, ['fetch', '--quiet', 'origin']);
}

// Runs promote.js in the repo; returns { code, out } (stdout and stderr together).
function promote(repo, args, env) {
  const r = childProcess.spawnSync(process.execPath, [PROMOTE].concat(args),
    { cwd: repo, env: Object.assign({}, GIT_ENV, env || {}), encoding: 'utf8' });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
function promoteOk(repo, args, env) {
  const r = promote(repo, args, env);
  assert.strictEqual(r.code, 0, 'promote.js ' + args.join(' ') + ' exits 0: ' + r.out);
  return r.out;
}
function promoteFails(repo, args, expected, env) {
  const r = promote(repo, args, env);
  assert.strictEqual(r.code, 1, 'promote.js ' + args.join(' ') + ' exits 1: ' + r.out);
  expected.forEach((e) => assert.ok(r.out.indexOf(e) >= 0, 'output has ' + JSON.stringify(e) + ':\n' + r.out));
  return r.out;
}

function today() {
  const d = new Date();
  const two = (n) => (n < 10 ? '0' : '') + n;
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
}
// The pull request body prepare printed: everything after its "Body:" line.
function bodyOf(out) {
  const at = out.indexOf('\nBody:\n');
  assert.ok(at >= 0, 'prepare prints a body:\n' + out);
  return out.slice(at + '\nBody:\n'.length);
}
// The body with every gate row's "seen on the car" cell filled in.
function filled(body) {
  return body.replace(/^(\| (?:service|app|hook) \d+\.\d+\.\d+ \|)\s*\|$/mg, '$1 visit 9, part 3 |');
}
function writeBody(w, body) {
  const f = path.join(w.dir, 'body.md');
  fs.writeFileSync(f, body);
  return f;
}
function check(w, rev, body) {
  return ['--check', '--no-fetch', '--head', rev, '--body', writeBody(w, body)];
}

// ---- prepare

test('a clean promotion: prepare makes the branch at next and prints the body; --check passes once the gate is filled', (w) => {
  const at = release(w.repo, 'Seat returns faster', { service: '0.3.5', app: '0.3.3' });
  const out = promoteOk(w.repo, ['prepare', '--no-fetch']);
  const branch = 'release/stable-' + today();
  assert.strictEqual(head(w.repo, 'refs/heads/' + branch), at, out);
  assert.ok(out.indexOf('Title: Promote to stable: ' + today()) >= 0, out);
  const body = bodyOf(out);
  ['### Seat returns faster', 'Parts: service 0.3.5, app 0.3.3', 'Seat returns faster, in words for drivers.',
    '| service 0.3.5 | |', '| app 0.3.3 | |', '## Merge Danger', '**Door:**', '**Blast Radius:**'
  ].forEach((s) => assert.ok(body.indexOf(s) >= 0, 'body has ' + JSON.stringify(s) + ':\n' + body));
  assert.strictEqual(body.indexOf('### The hint'), -1, 'main\'s entries stay out:\n' + body);
  assert.strictEqual(body.indexOf('| hook '), -1, 'no row for a part not promoted:\n' + body);
  assert.strictEqual(body.indexOf('On stable before the gate'), -1, body);

  const ok = promoteOk(w.repo, check(w, branch, filled(body)));
  assert.ok(ok.indexOf('promote.js --check: passed') >= 0, ok);
});

test('a promoted version still on the list: prepare makes no branch, and --check fails naming the line', (w) => {
  const line = '- A faster return (service 0.3.5).';
  const at = release(w.repo, 'Seat returns faster', { service: '0.3.5' }, [line]);
  const out = promoteFails(w.repo, ['prepare', '--no-fetch'], ['A faster return (service 0.3.5)', 'service 0.3.5', 'no branch made']);
  assert.strictEqual(git(w.repo, ['branch', '--list', 'release/*']).trim(), '', out);

  const body = '| Part version | Seen on the car |\n|---|---|\n| service 0.3.5 | visit 9 |\n';
  promoteFails(w.repo, check(w, at, body), ['A faster return (service 0.3.5)', 'still not seen on the car']);

  // Once the car check takes the line off, the same release promotes.
  const cleared = clearList(w.repo);
  promoteOk(w.repo, check(w, cleared, body));
});

test('a line naming a version only on next, besides one on main, blocks: "(service 0.3.4, 0.3.5)" and "roller hook"', (w) => {
  const at = release(w.repo, 'Press mutes', { service: '0.3.5', hook: '0.2.0' },
    ['- The press muting (service 0.3.4, 0.3.5).', '- The hook\'s press (roller hook 0.2.0).']);
  const out = promoteFails(w.repo, ['prepare', '--no-fetch'], ['(service 0.3.4, 0.3.5)', '(roller hook 0.2.0)']);
  assert.ok(/would put service 0\.3\.5 on stable/.test(out), out);
  assert.ok(/would put hook 0\.2\.0 on stable/.test(out), out);
  assert.ok(head(w.repo, 'origin/next') === at);
});

test('a pre-gate line: prepare lists it under "On stable before the gate"; --check passes with it listed, fails without', (w) => {
  addPreGateLine(w.repo);
  const at = release(w.repo, 'Seat returns faster', { service: '0.3.5' });
  const body = bodyOf(promoteOk(w.repo, ['prepare', '--no-fetch']));
  assert.ok(body.indexOf('## On stable before the gate') >= 0, body);
  assert.ok(body.indexOf(PRE_GATE) >= 0, body);
  promoteOk(w.repo, check(w, at, filled(body)));

  const unlisted = filled(body).replace(PRE_GATE + '\n', '');
  assert.notStrictEqual(unlisted, filled(body));
  promoteFails(w.repo, check(w, at, unlisted), ['The hint shown while the seat is out', 'On stable before the gate']);
});

test('a line added on next for a version on main is no pre-gate line, even listed; a narrowed pre-gate line still is', (w) => {
  addPreGateLine(w.repo);
  release(w.repo, 'Seat returns faster', { service: '0.3.5' });
  const late = '- A profile change seen late (service 0.3.2).';
  git(w.repo, ['checkout', '--quiet', 'next']);
  write(w.repo, LIST, read(w.repo, LIST).replace(PRE_GATE, '- The hint shown while the seat is out (service 0.3.4).') +
    late + '\n');
  commitAll(w.repo, 'a narrowed line and a late one');
  git(w.repo, ['push', '--quiet', 'origin', 'next']);
  const at = head(w.repo);
  const listed = '| service 0.3.5 | visit 9 |\n\n## On stable before the gate\n\n' +
    '- The hint shown while the seat is out (service 0.3.4).\n' + late + '\n';
  const out = promoteFails(w.repo, check(w, at, listed), ['A profile change seen late (service 0.3.2)']);
  assert.strictEqual(out.indexOf('"The hint shown'), -1, 'the narrowed line passes:\n' + out);
  promoteFails(w.repo, ['prepare', '--no-fetch'], ['A profile change seen late (service 0.3.2)', 'no branch made']);
});

test('a placeholder in a gate cell counts as empty', (w) => {
  const at = release(w.repo, 'Seat returns faster', { service: '0.3.5' });
  ['-', 'TBD', '?', 'todo', '…'].forEach((cell) => {
    promoteFails(w.repo, check(w, at, '| service 0.3.5 | ' + cell + ' |\n'), ['cell for service 0.3.5 is empty']);
  });
});

test('a promotion merged on main, its branch gone, still counts toward the day\'s branch names', (w) => {
  const at = release(w.repo, 'First', { service: '0.3.5' });
  git(w.repo, ['checkout', '--quiet', 'main']);
  git(w.repo, ['merge', '--quiet', '--no-ff', '-m', 'Merge pull request #7 from x/release/stable-' + today(), at]);
  git(w.repo, ['push', '--quiet', 'origin', 'main']);
  git(w.repo, ['checkout', '--quiet', 'next']);
  git(w.repo, ['merge', '--quiet', '--ff-only', 'main']);
  git(w.repo, ['push', '--quiet', 'origin', 'next']);
  release(w.repo, 'Second', { service: '0.3.6' });
  const out = promoteOk(w.repo, ['prepare']);
  assert.ok(out.indexOf('Branch: release/stable-' + today() + '.2 ') >= 0, out);
});

test('a head not on next fails, as does a stray pull request from a feature branch', (w) => {
  release(w.repo, 'Seat returns faster', { service: '0.3.5' });
  git(w.repo, ['checkout', '--quiet', '-b', 'feat/stray', 'origin/next']);
  write(w.repo, 'tools/automations/component.json',
    read(w.repo, 'tools/automations/component.json').replace('0.3.5', '0.3.6'));
  commitAll(w.repo, 'stray');
  const body = '| service 0.3.5 | visit 9 |\n| service 0.3.6 | visit 9 |\n';
  promoteFails(w.repo, check(w, 'feat/stray', body), ['is not a commit on origin/next']);
  promoteFails(w.repo, ['prepare', 'feat/stray', '--no-fetch'], ['is not a commit on origin/next', 'no branch made']);
});

test('a head that main is not an ancestor of fails: main moved and next is not synced yet', (w) => {
  const at = release(w.repo, 'Seat returns faster', { service: '0.3.5' });
  git(w.repo, ['checkout', '--quiet', 'main']);
  write(w.repo, 'README.md', 'A commit on main only.\n');
  commitAll(w.repo, 'on main only');
  git(w.repo, ['push', '--quiet', 'origin', 'main']);
  git(w.repo, ['fetch', '--quiet', 'origin']);
  promoteFails(w.repo, check(w, at, '| service 0.3.5 | visit 9 |\n'), ['origin/main is not an ancestor']);
});

test('nothing to promote: next is main', (w) => {
  promoteFails(w.repo, ['prepare', '--no-fetch'], ['nothing to promote']);
});

test('an empty gate cell, or a missing row, fails --check', (w) => {
  const at = release(w.repo, 'Seat returns faster', { service: '0.3.5', app: '0.3.3' });
  const body = bodyOf(promoteOk(w.repo, ['prepare', '--no-fetch']));
  promoteFails(w.repo, check(w, at, body), ['cell for service 0.3.5 is empty', 'cell for app 0.3.3 is empty']);
  const half = body.replace('| service 0.3.5 | |', '| service 0.3.5 | log read 4 |');
  const out = promoteFails(w.repo, check(w, at, half), ['cell for app 0.3.3 is empty']);
  assert.strictEqual(out.indexOf('service 0.3.5 is empty'), -1, out);
  promoteFails(w.repo, check(w, at, filled(body).replace(/^\| app 0\.3\.3 .*\n/m, '')), ['no row for app 0.3.3']);
});

test('every version between main\'s and the head\'s gets a row: versions only on next are promoted too', (w) => {
  release(w.repo, 'First', { service: '0.3.5' });
  const at = release(w.repo, 'Second', { service: '0.3.6' });
  const body = bodyOf(promoteOk(w.repo, ['prepare', '--no-fetch']));
  ['### First', '### Second', '| service 0.3.5 | |', '| service 0.3.6 | |'].forEach((s) =>
    assert.ok(body.indexOf(s) >= 0, 'body has ' + JSON.stringify(s) + ':\n' + body));
  promoteFails(w.repo, check(w, at, filled(body).replace(/^\| service 0\.3\.5 .*\n/m, '')), ['no row for service 0.3.5']);
});

test('two promotions on one day: the second branch is release/stable-<date>.2, at the commit given', (w) => {
  const first = release(w.repo, 'First', { service: '0.3.5' });
  promoteOk(w.repo, ['prepare', '--no-fetch']);
  const second = release(w.repo, 'Second', { service: '0.3.6' });
  const out = promoteOk(w.repo, ['prepare', first, '--no-fetch']);
  assert.ok(out.indexOf('Title: Promote to stable: ' + today() + '.2') >= 0, out);
  assert.strictEqual(head(w.repo, 'refs/heads/release/stable-' + today()), first);
  assert.strictEqual(head(w.repo, 'refs/heads/release/stable-' + today() + '.2'), first);
  // A branch of that name on origin only (pushed from elsewhere) counts too.
  git(w.repo, ['push', '--quiet', 'origin', second + ':refs/heads/release/stable-' + today() + '.3']);
  const third = promoteOk(w.repo, ['prepare']);
  assert.ok(third.indexOf('Branch: release/stable-' + today() + '.4 at ' + second.slice(0, 7)) >= 0, third);
});

test('--check in a GitHub Action takes the head and body from the pull request event', (w) => {
  const at = release(w.repo, 'Seat returns faster', { service: '0.3.5' });
  const body = bodyOf(promoteOk(w.repo, ['prepare', '--no-fetch']));
  const event = path.join(w.dir, 'event.json');
  fs.writeFileSync(event, JSON.stringify({ pull_request: { head: { sha: at }, body: filled(body) } }));
  promoteOk(w.repo, ['--check', '--no-fetch'], { GITHUB_EVENT_PATH: event });
  fs.writeFileSync(event, JSON.stringify({ pull_request: { head: { sha: at }, body: null } }));
  promoteFails(w.repo, ['--check', '--no-fetch'], ['no row for service 0.3.5'], { GITHUB_EVENT_PATH: event });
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
