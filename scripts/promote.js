#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Promotes a commit of next to stable (main): prepare checks the gate and makes the promotion's branch and pull
// request text; --check is the pull request's required check.
//
//   scripts/promote.js prepare [<commit>] [--no-fetch]
//       <commit> defaults to origin/next. Checks the gate, makes the local branch release/stable-YYYY-MM-DD (.2, .3
//       for a later one that day) at the commit, and prints the pull request's title and body. Pushes nothing.
//   scripts/promote.js --check [--head <commit>] [--body <file>] [--no-fetch]
//       Fails unless the head is a commit on origin/next with origin/main as its ancestor, no part version it
//       promotes has a line in docs/not-yet-tested.md, every other line there is from before the gate (main's own
//       list names its versions) and listed in the body under "On stable before the gate", and the body's gate
//       table has a "seen on the car" cell filled in for every promoted part version. In a GitHub Action the head
//       and body default to the pull request's ($GITHUB_EVENT_PATH), else to HEAD and no body.
//
// A promoted part version is one above origin/main's, up to the head's, that a changelog entry names on its Parts
// line (and the head's own version of each part). Runs in the git repo of the current folder. Plain Node, no
// dependencies, Node 8.16.2 or later; it reads the parts and changelogs as bump.js does.
// Tests: scripts/test/promote-test.js.
// Parts: git helpers (git, readAt, resolve, exists, isAncestor), the promotion (versionAt, promotion; key names a
// part version as "service 0.4.4"), the list (listLines, versionsIn, partName, gate), the body (bodyText,
// listedPreGate, gateCells, isPlaceholder), prepare and check (headProblems, today, prepare, check), main (the
// command line).
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const bump = require('./bump.js');

const MAIN = 'origin/main';
const NEXT = 'origin/next';
const LIST = 'docs/not-yet-tested.md';
const PRE_GATE = 'On stable before the gate';

let ROOT = null;

function die(msg) { process.stderr.write('promote.js: ' + msg + '\n'); process.exit(2); }

// ---- git helpers

function run(args) { return childProcess.spawnSync('git', args, { cwd: ROOT || process.cwd(), encoding: 'utf8' }); }
function git(args, opts) {
  const r = run(args);
  if (r.error) die('git: ' + r.error.message);
  if (r.status !== 0) {
    if (opts && opts.allowFail) return null;
    die('git ' + args.join(' ') + ' failed: ' + (r.stderr || '').trim());
  }
  return r.stdout;
}
function readAt(ref, p) { return git(['show', ref + ':' + p], { allowFail: true }); }
function resolve(rev) {
  const sha = git(['rev-parse', '--verify', '--quiet', rev + '^{commit}'], { allowFail: true });
  if (!sha) die(rev + ' is not a commit here' + (rev.indexOf('origin/') === 0 ? ' (fetch it first)' : ''));
  return sha.trim();
}
function exists(ref) { return !!git(['rev-parse', '--verify', '--quiet', ref], { allowFail: true }); }
function isAncestor(a, b) {
  const r = run(['merge-base', '--is-ancestor', a, b]);
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  return die('git merge-base --is-ancestor ' + a + ' ' + b + ' failed: ' + (r.stderr || '').trim());
}

// ---- the promotion

function parse(text) { try { return text === null ? null : JSON.parse(text); } catch (e) { return null; } }
function key(p) { return p.name + ' ' + p.version; }

function versionAt(ref, name) {
  const spec = bump.PARTS[name].files[0];
  const v = bump.findVersion(readAt(ref, spec.path), spec);
  return v && bump.parseVersion(v.version) ? v.version : null;
}

// What promoting `rev` to main brings: { fromMain, atHead ({ part: version }), promoted: [{ name, version }] in part
// order, entries: [{ product, name, text }] (each changelog entry naming a promoted version, as written) }.
function promotion(rev) {
  const fromMain = {}, atHead = {};
  const names = Object.keys(bump.PARTS);
  names.forEach((n) => {
    const file = bump.PARTS[n].files[0].path;
    fromMain[n] = readAt(MAIN, file) === null ? '0.0.0' : versionAt(MAIN, n); // a part new on next: all promoted
    atHead[n] = versionAt(rev, n);
    if (!fromMain[n]) die(file + ' on ' + MAIN + ' has no version');
    if (!atHead[n]) die(bump.PARTS[n].files[0].path + ' at ' + rev + ' has no version');
  });
  const inRange = (p) => atHead[p.name] && p.version && bump.compare(p.version, fromMain[p.name]) > 0 &&
    bump.compare(p.version, atHead[p.name]) <= 0;
  const found = {};
  const entries = [];
  const prods = parse(readAt(rev, bump.PRODUCTS));
  if (!prods || typeof prods !== 'object') die(bump.PRODUCTS + ' at ' + rev + ' is missing or not JSON');
  Object.keys(prods).forEach((product) => {
    const doc = bump.entries(readAt(rev, bump.changelogOf(product)));
    const starts = [];
    doc.lines.forEach((l, i) => { if (l.indexOf('### ') === 0) starts.push(i); });
    doc.entries.forEach((e, k) => {
      const mine = e.parts.filter((p) => fromMain[p.name] && inRange(p));
      if (!mine.length) return;
      mine.forEach((p) => { found[key(p)] = p; });
      let end = starts[k] + 1;
      while (end < doc.lines.length && !/^#{1,3} /.test(doc.lines[end])) end++;
      entries.push({ product: product, name: prods[product].name || product,
        text: doc.lines.slice(starts[k], end).join('\n').trim() });
    });
  });
  names.forEach((n) => {
    const p = { name: n, version: atHead[n] };
    if (bump.compare(p.version, fromMain[n]) > 0) found[key(p)] = p;
  });
  const promoted = Object.keys(found).map((k) => found[k]).sort((a, b) =>
    names.indexOf(a.name) - names.indexOf(b.name) || bump.compare(a.version, b.version));
  return { fromMain: fromMain, atHead: atHead, promoted: promoted, entries: entries };
}

// ---- the not-yet-tested list

function itemText(line) { return line.replace(/^\s*[-*]\s+/, '').trim(); }

// The list's items at `rev`: [{ text, versions: [{ name, version }], unknown: [names that are no part] }].
function listLines(rev) {
  return (readAt(rev, LIST) || '').split('\n').filter((l) => /^[-*] /.test(l)).map((l) => {
    const v = versionsIn(l);
    return { text: itemText(l), versions: v.versions, unknown: v.unknown };
  });
}
// The part versions a line names in parentheses: "(service 0.3.0, 0.3.1)", "(service 0.4.7, roller hook 0.2.0)".
// A version without a name belongs to the part named before it; a name's last word is the part.
function versionsIn(line) {
  const out = { versions: [], unknown: [] };
  const groups = /\(([^()]*)\)/g;
  let g;
  while ((g = groups.exec(line))) {
    let current = null;
    g[1].split(',').forEach((item) => {
      const m = /^(?:(.*\S)\s+)?(\d+\.\d+\.\d+)$/.exec(item.trim());
      if (!m) return;
      if (m[1]) {
        current = partName(m[1]);
        if (!bump.PARTS[current]) { out.unknown.push(m[1]); current = null; }
      }
      if (current) out.versions.push({ name: current, version: m[2] });
    });
  }
  return out;
}
// The part a name stands for: its last word ("roller hook" is the hook).
function partName(name) { const w = name.toLowerCase().split(/\s+/); return w[w.length - 1]; }

// The list's lines against the promotion `p`: { problems, preGate: [line texts that may stay] }. A line may stay
// on stable only if main's own list names every version it names: main's list holds only lines from before the
// gate, and such a line may be narrowed on next. `listed` (a set of line texts, or null to skip it) is the body's
// "On stable before the gate", which must name each such line.
function gate(rev, p, listed) {
  const problems = [];
  const preGate = [];
  const promoted = {};
  p.promoted.forEach((v) => { promoted[key(v)] = true; });
  const onMainsList = {};
  listLines(MAIN).forEach((l) => l.versions.forEach((v) => { onMainsList[key(v)] = true; }));
  listLines(rev).forEach((l) => {
    const at = LIST + ': "' + l.text + '"';
    if (l.unknown.length) problems.push(at + ' names ' + l.unknown.join(', ') + ', not a part');
    if (!l.versions.length) { problems.push(at + ' names no part version, as "(service 0.4.4)"'); return; }
    const blocking = l.versions.filter((v) => promoted[key(v)]);
    if (blocking.length) {
      problems.push(at + ' is still not seen on the car, and this promotion would put ' +
        blocking.map(key).join(', ') + ' on stable: wait for its car check, or revert it on next');
      return;
    }
    const onMain = l.versions.every((v) => bump.compare(v.version, p.fromMain[v.name]) <= 0);
    if (!onMain) {
      problems.push(at + ' names ' + l.versions.map(key).join(', ') + ', which neither ' + MAIN +
        ' nor this promotion has');
      return;
    }
    const late = l.versions.filter((v) => !onMainsList[key(v)]);
    if (late.length) {
      problems.push(at + ' names ' + late.map(key).join(', ') + ', which ' + MAIN + ' has without a line on ' +
        'its own list: only a line from before the gate may stay on stable; see it working on the car first');
      return;
    }
    preGate.push(l.text);
    if (listed && !listed[l.text]) {
      problems.push(at + ' is from before the gate, but the body does not list it under "' + PRE_GATE + '"');
    }
  });
  return { problems: problems, preGate: preGate };
}

// ---- the pull request body

function bodyText(rev, p, preGate) {
  const out = [];
  const moves = Object.keys(p.atHead).filter((n) => p.atHead[n] !== p.fromMain[n])
    .map((n) => n + ' ' + p.fromMain[n] + ' -> ' + p.atHead[n]);
  out.push('Promotes `next` at ' + rev.slice(0, 7) + ' to stable (`main`)' +
    (moves.length ? ': ' + moves.join(', ') + '.' : ', with no part version changed.'));
  out.push('Merge it as a merge commit, the only method `main` allows; `scripts/promote.js --check` checks the gate below.');
  const byProduct = {};
  p.entries.forEach((e) => { (byProduct[e.name] = byProduct[e.name] || []).push(e.text); });
  Object.keys(byProduct).forEach((name) => {
    out.push('', '## Changelog: ' + name, '');
    out.push(byProduct[name].join('\n\n'));
  });
  out.push('', '## Gate', '');
  if (p.promoted.length) {
    out.push('Each promoted part version, and where it was seen working on the car: a visit and its part, a log read, ' +
      'or the driver saying it worked (`docs/releasing.md`).');
    out.push('`scripts/promote.js --check` fails while a cell is empty.', '');
    out.push('| Part version | Seen on the car |', '|---|---|');
    p.promoted.forEach((v) => out.push('| ' + key(v) + ' | |'));
  } else {
    out.push('No part version is promoted, so there is no row to fill in.');
  }
  if (preGate.length) {
    out.push('', '## ' + PRE_GATE, '');
    out.push('These lines of `' + LIST + '` name only versions that were on `main` before the gate existed; ' +
      'they stay on the list until a car check clears them.', '');
    preGate.forEach((l) => out.push('- ' + l));
  }
  out.push('', '## Merge Danger', '');
  out.push('- **Door:** one-way for the versions above: the Store never steps a component down, so a problem found ' +
    'after the merge is fixed by a new version through `next`.');
  out.push('  Whatever they save for the first time is in their changelog entries above.');
  out.push('- **Blast Radius:** every car on stable (a source following `main`, or added with no channel) is offered ' +
    'these versions; at worst, a behaviour seen working on one car fails on another.');
  out.push('', 'Merging offers the update in the car\'s Store right away.');
  return out.join('\n') + '\n';
}

// The items of the body's "On stable before the gate" section, as a set of line texts.
function listedPreGate(body) {
  const set = {};
  let inside = false;
  body.split('\n').forEach((l) => {
    const h = /^#{1,6}\s+(.*?)\s*$/.exec(l);
    if (h) { inside = h[1].toLowerCase() === PRE_GATE.toLowerCase(); return; }
    if (inside && /^\s*[-*] /.test(l)) set[itemText(l)] = true;
  });
  return set;
}
// The gate table's cells: { "service 0.4.4": "seen on the car" text }.
function gateCells(body) {
  const cells = {};
  body.split('\n').forEach((l) => {
    const m = /^\s*\|\s*([a-z][a-z ]*?)\s+(\d+\.\d+\.\d+)\s*\|(.*)\|\s*$/i.exec(l);
    if (m) cells[partName(m[1]) + ' ' + m[2]] = m[3].trim();
  });
  return cells;
}

// Whether a gate cell says nothing: empty, punctuation only, or a to-do word.
function isPlaceholder(cell) { return !/[a-z0-9]/i.test(cell) || /^(tbd|todo|tba|n\/?a|none|no|pending)\.?$/i.test(cell); }

// ---- prepare and check

// What is wrong with promoting `sha` (named `rev`) by where it is: not on next, main not behind it, or main itself.
function headProblems(rev, sha) {
  const problems = [];
  if (!isAncestor(sha, NEXT)) {
    problems.push(rev + ' is not a commit on ' + NEXT + ': a promotion is cut from next (scripts/promote.js prepare), ' +
      'and every other pull request goes to next');
  }
  if (!isAncestor(MAIN, sha)) {
    problems.push(MAIN + ' is not an ancestor of ' + rev + ': wait for the sync of main into next, then prepare again');
  } else if (resolve(MAIN) === sha) {
    problems.push(rev + ' is ' + MAIN + ' itself: nothing to promote');
  }
  return problems;
}

function today() {
  const d = new Date();
  const two = (n) => (n < 10 ? '0' : '') + n;
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
}

function prepare(rev) {
  const sha = resolve(rev);
  const p = promotion(sha);
  const g = gate(sha, p, null);
  const problems = headProblems(rev, sha).concat(g.problems);
  if (problems.length) {
    problems.forEach((x) => console.log('FAIL ' + x));
    console.log('promote.js prepare: FAILED: ' + problems.length + ' problem(s); no branch made');
    process.exit(1);
  }
  const date = today();
  // A name is taken by a branch here or on origin, or by a promotion merged into main (its branch since deleted).
  const merged = git(['log', '--first-parent', '--merges', '--format=%s', MAIN]).split('\n');
  const taken = (name) => ['refs/heads/', 'refs/remotes/origin/'].some((r) => exists(r + name)) ||
    merged.some((s) => new RegExp('(^|[\\s/])' + name.replace(/\./g, '\\.') + '(\\s|$)').test(s));
  let suffix = '';
  for (let n = 2; taken('release/stable-' + date + suffix); n++) suffix = '.' + n;
  const branch = 'release/stable-' + date + suffix;
  git(['branch', branch, sha]);
  console.log('Branch: ' + branch + ' at ' + sha.slice(0, 7) + ' (local; nothing pushed)');
  console.log('Promotes: ' + (p.promoted.map(key).join(', ') || 'no part version'));
  console.log('Next, when asked: git push -u origin ' + branch + ', then gh pr create --base main --head ' + branch +
    ' with the title and body below, and fill in the gate table.');
  console.log('Title: Promote to stable: ' + date + suffix);
  console.log('');
  console.log('Body:');
  process.stdout.write(bodyText(sha, p, g.preGate));
}

function check(opts) {
  const event = process.env.GITHUB_EVENT_PATH ? parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : null;
  const pr = event && event.pull_request;
  const rev = opts.head || (pr && pr.head && pr.head.sha) || 'HEAD';
  let body = '';
  if (opts.body) body = fs.readFileSync(opts.body, 'utf8');
  else if (pr) body = pr.body || '';
  const sha = resolve(rev);
  const p = promotion(sha);
  const g = gate(sha, p, listedPreGate(body));
  const problems = headProblems(rev, sha).concat(g.problems);
  const cells = gateCells(body);
  p.promoted.forEach((v) => {
    const k = key(v);
    if (!(k in cells)) problems.push('the gate table has no row for ' + k);
    else if (isPlaceholder(cells[k])) problems.push('the gate table\'s "seen on the car" cell for ' + k + ' is empty');
  });
  console.log('Promotes: ' + (p.promoted.map(key).join(', ') || 'no part version') + ' (' + rev + ')');
  problems.forEach((x) => console.log('FAIL ' + x));
  if (problems.length) {
    console.log('promote.js --check: FAILED: ' + problems.length + ' problem(s)');
    process.exit(1);
  }
  console.log('promote.js --check: passed');
}

// ---- main

function main(argv) {
  const usage = 'usage: scripts/promote.js prepare [<commit>] [--no-fetch], or ' +
    'scripts/promote.js --check [--head <commit>] [--body <file>] [--no-fetch]';
  const args = argv.filter((a) => a !== '--no-fetch');
  const fetch = args.length === argv.length;
  const opts = {};
  if (args[0] === 'prepare') {
    if (args.length > 2 || (args[1] && args[1][0] === '-')) die(usage);
  } else if (args[0] === '--check') {
    for (let i = 1; i < args.length; i += 2) {
      if ((args[i] !== '--head' && args[i] !== '--body') || !args[i + 1]) die(usage);
      opts[args[i].slice(2)] = args[i + 1];
    }
  } else die(usage);
  ROOT = (git(['rev-parse', '--show-toplevel']) || '').trim();
  if (opts.body) opts.body = path.resolve(process.cwd(), opts.body);
  if (fetch) {
    const refs = ['+refs/heads/main:refs/remotes/origin/main', '+refs/heads/next:refs/remotes/origin/next'];
    if (args[0] === 'prepare') refs.push('+refs/heads/release/*:refs/remotes/origin/release/*');
    git(['fetch', '--quiet', 'origin'].concat(refs));
  }
  if (args[0] === 'prepare') prepare(args[1] || NEXT);
  else check(opts);
}

main(process.argv.slice(2));
