#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Raises a part's version to origin/main's plus one step, in every place the version lives, or checks that the
// branch's versions are ahead of main's. How and when to use it: docs/releasing.md.
//
//   scripts/bump.js service|app|hook [patch|minor] [--no-fetch]
//   scripts/bump.js --check [--no-fetch]
//
// Runs in the git repo of the current folder. Plain Node, no dependencies, Node 8.16.2 or later.
// Tests: scripts/test/bump-test.js.
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const MAIN = 'origin/main';

// Where each part's version lives. `files` are JSON files with one "version" key each (`within`: only the text from
// that marker on, for mgu-repo.json's hook entry). `lines` are version texts the script owns outright. `readme` gets
// its "Unreleased" marker replaced. `shipped(read)` lists what the Store installs from the part: a change there needs
// a new version (read(path) gives a file's text on the side being looked at, or null).
const PARTS = {
  service: {
    files: [{ path: 'tools/automations/component.json' }],
    lines: [],
    readme: { path: 'tools/automations/README.md', marker: '**Unreleased**', token: (v) => '**' + v + '**' },
    shipped(read) {
      const dir = 'tools/automations/';
      const comp = parse(read(dir + 'component.json'));
      const list = [dir + 'component.json'];
      if (comp) ['files', 'units', 'dropins'].forEach((k) => (comp[k] || []).forEach((e) => { if (e.from) list.push(dir + e.from); }));
      return list;
    }
  },
  app: {
    files: [
      { path: 'apps/automations/mgu-app.json' },
      { path: 'apps/automations/package/package.json' },
      { path: 'apps/automations/package/npm-shrinkwrap.json' },
      { path: 'apps/automations/package/rhmiData/application.json' }
    ],
    lines: [{ path: 'apps/automations/README.md', re: /(luca_automations@)(\d+\.\d+\.\d+)(\.src\.tgz)/g }],
    readme: { path: 'apps/automations/README.md', marker: 'Unreleased:', token: (v) => v + ':' },
    shipped(read) {
      const dir = 'apps/automations/';
      const app = parse(read(dir + 'mgu-app.json'));
      const list = [dir + 'mgu-app.json'];
      if (app) {
        if (app.tree) list.push(dir + app.tree + '/');
        (app.modules || []).forEach((m) => list.push(dir + m));
      }
      return list;
    },
    reminder: 'The app changed version: does it now need something new from the service? If so, raise ' +
      '"requires" in mgu-repo.json (docs/releasing.md, "When requires changes"). It is now: '
  },
  hook: {
    files: [{ path: 'mgu-repo.json', within: '"id": "automations-roller-hook"' }],
    lines: [],
    readme: { path: 'native/automations/README.md', marker: '**Unreleased**', token: (v) => '**' + v + '**' },
    shipped(read) {
      const repo = parse(read('mgu-repo.json'));
      const hook = repo && (repo.tools || []).filter((t) => t.id === 'automations-roller-hook')[0];
      const lib = hook && hook.preload && hook.preload.library;
      return lib ? [hook.path + '/' + lib] : ['native/automations/prebuilt/'];
    }
  }
};

function parse(text) { try { return text === null ? null : JSON.parse(text); } catch (e) { return null; } }

function die(msg) { process.stderr.write('bump.js: ' + msg + '\n'); process.exit(2); }

function git(args, opts) {
  const r = childProcess.spawnSync('git', args, { cwd: ROOT || process.cwd(), encoding: 'utf8' });
  if (r.error) die('git: ' + r.error.message);
  if (r.status !== 0) {
    if (opts && opts.allowFail) return null;
    die('git ' + args.join(' ') + ' failed: ' + (r.stderr || '').trim());
  }
  return r.stdout;
}

let ROOT = null;

// ---- versions

function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v || '');
  return m ? [+m[1], +m[2], +m[3]] : null;
}
function compare(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
function step(v, kind) {
  const x = parseVersion(v);
  return kind === 'minor' ? x[0] + '.' + (x[1] + 1) + '.0' : x[0] + '.' + x[1] + '.' + (x[2] + 1);
}

// The "version" key of a version file's text: { version, start, end } (start/end of the value), or null.
function findVersion(text, spec) {
  if (text === null) return null;
  let from = 0;
  if (spec.within) {
    from = text.indexOf(spec.within);
    if (from < 0) return null;
  }
  const re = /("version"\s*:\s*")([^"]*)"/g;
  re.lastIndex = from;
  const m = re.exec(text);
  if (!m) return null;
  return { version: m[2], start: m.index + m[1].length, end: m.index + m[1].length + m[2].length };
}

// ---- files on either side

function readWork(p) { const f = path.join(ROOT, p); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; }
function readAt(ref, p) { return git(['show', ref + ':' + p], { allowFail: true }); }
function writeWork(p, text) { fs.writeFileSync(path.join(ROOT, p), text); }

// Every version text of a part in the working tree: [{ where, version }].
function versionsOf(name) {
  const part = PARTS[name];
  const out = [];
  part.files.forEach((spec) => {
    const v = findVersion(readWork(spec.path), spec);
    out.push({ where: spec.path, version: v ? v.version : null });
  });
  part.lines.forEach((spec) => {
    const text = readWork(spec.path) || '';
    spec.re.lastIndex = 0;
    let m;
    while ((m = spec.re.exec(text))) out.push({ where: spec.path + ' (' + m[0] + ')', version: m[2] });
  });
  return out;
}
function mainVersion(name) {
  const spec = PARTS[name].files[0];
  const v = findVersion(readAt(MAIN, spec.path), spec);
  if (!v || !parseVersion(v.version)) die(spec.path + ' on ' + MAIN + ' has no version');
  return v.version;
}

// ---- bump

function setVersion(name, target) {
  const part = PARTS[name];
  part.files.forEach((spec) => {
    const text = readWork(spec.path);
    const v = findVersion(text, spec);
    if (!v) die(spec.path + ' has no "version"');
    if (v.version !== target) writeWork(spec.path, text.slice(0, v.start) + target + text.slice(v.end));
  });
  part.lines.forEach((spec) => {
    const text = readWork(spec.path);
    if (text === null) return;
    const next = text.replace(spec.re, (all, a, v, b) => a + target + b);
    if (next !== text) writeWork(spec.path, next);
  });
}

// Every occurrence of `needle` in `text`, as start offsets.
function occurrences(text, needle) {
  const out = [];
  if (!needle) return out;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) out.push(i);
  return out;
}

// The README's new text (null if none): "Unreleased" becomes the target, and as many previous-version labels as the
// branch added beyond main's file are relabelled, on lines main lacks; if more such lines exist, it stops (die).
function relabelReadme(name, previous, target, base) {
  const r = PARTS[name].readme;
  let text = readWork(r.path);
  if (text === null) return null;
  text = text.split(r.marker).join(r.token(target));
  if (previous === target) return text;
  const old = r.token(previous);
  const atBase = (base ? readAt(base, r.path) : null) || '';
  const extra = occurrences(text, old).length - occurrences(atBase, old).length;
  if (extra <= 0) return text;
  const mainLines = {};
  atBase.split('\n').forEach((l) => { mainLines[l] = true; });
  const lineAt = (i) => {
    const end = text.indexOf('\n', i);
    return text.slice(text.lastIndexOf('\n', i) + 1, end < 0 ? text.length : end);
  };
  const ours = occurrences(text, old).filter((i) => !mainLines[lineAt(i)]);
  if (ours.length > extra) {
    die(r.path + ': ' + ours.length + ' lines with ' + old + ' differ from ' + MAIN + "'s, but the branch adds only " +
      extra + ', so which is new is unclear; nothing was changed. Set the new entry to ' + r.marker +
      ' and run this again:\n' + ours.map((i) => '  ' + lineAt(i)).join('\n'));
  }
  for (let i = ours.length - 1; i >= 0; i--) {
    text = text.slice(0, ours[i]) + r.token(target) + text.slice(ours[i] + old.length);
  }
  return text;
}

function bump(name, kind) {
  const fromMain = mainVersion(name);
  const target = step(fromMain, kind);
  const previous = versionsOf(name)[0].version;
  const base = (git(['merge-base', 'HEAD', MAIN], { allowFail: true }) || '').trim() || null;
  relabelReadme(name, previous, target, base); // stops here, before any write, if the labels are unclear
  setVersion(name, target); // may change the README too (the app's build line)
  const readmeText = relabelReadme(name, previous, target, base);
  const readme = readmeText !== null && readmeText !== readWork(PARTS[name].readme.path);
  if (readme) writeWork(PARTS[name].readme.path, readmeText);
  if (previous === target) console.log(name + ': already ' + target + ' (' + MAIN + ' has ' + fromMain + ')');
  else console.log(name + ': ' + previous + ' -> ' + target + ' (' + MAIN + ' has ' + fromMain + ')');
  if (readme) console.log('  ' + PARTS[name].readme.path + ': version labels set to ' + target);
  const head = (git(['rev-parse', 'HEAD'], { allowFail: true }) || '').trim();
  if (base && head && git(['rev-list', '--count', 'HEAD..' + MAIN]).trim() !== '0') {
    console.log('  note: ' + MAIN + ' has commits this branch lacks; rebase onto it and run this again before the PR');
  }
  if (PARTS[name].reminder) {
    const repo = parse(readWork('mgu-repo.json'));
    const app = repo && (repo.components || []).filter((c) => c.kind === 'app')[0];
    console.log('  ' + PARTS[name].reminder + JSON.stringify(app ? app.requires || {} : {}) + '.');
  }
  console.log('  next: scripts/bump.js --check');
}

// ---- check

// The files changed on this branch (since it left main), working tree included.
function changedFiles() {
  const base = (git(['merge-base', 'HEAD', MAIN], { allowFail: true }) || '').trim();
  if (!base) die('no common history with ' + MAIN);
  const tracked = git(['diff', '--name-only', base, '--']).split('\n');
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n');
  return tracked.concat(untracked).filter(Boolean);
}

function touches(files, shipped) {
  return files.filter((f) => shipped.some((s) => (s.slice(-1) === '/' ? f.indexOf(s) === 0 : f === s)));
}

function check() {
  const changed = changedFiles();
  const problems = [];
  Object.keys(PARTS).forEach((name) => {
    const part = PARTS[name];
    const versions = versionsOf(name);
    const mine = versions[0].version;
    const missing = versions.filter((v) => !parseVersion(v.version));
    const differ = versions.filter((v) => v.version !== mine);
    if (missing.length) problems.push(name + ': no version in ' + missing.map((v) => v.where).join(', '));
    else if (differ.length) {
      problems.push(name + ': the version files disagree: ' + versions.map((v) => v.where + ' ' + v.version).join(', ') +
        ' (scripts/bump.js ' + name + ' sets them all)');
    }
    const fromMain = mainVersion(name);
    const shipped = part.shipped(readWork).concat(part.shipped((p) => readAt(MAIN, p)));
    const hits = touches(changed, shipped);
    if (!hits.length) { console.log(name + ': unchanged (' + mine + ', ' + MAIN + ' ' + fromMain + ')'); return; }
    if (parseVersion(mine) && compare(mine, fromMain) <= 0) {
      problems.push(name + ': changed (' + hits.slice(0, 3).join(', ') + (hits.length > 3 ? ', ...' : '') + '), but ' +
        mine + ' is not above ' + MAIN + "'s " + fromMain + ': run scripts/bump.js ' + name +
        ' (after a git rebase ' + MAIN + ' if main moved)');
      return;
    }
    const readme = readWork(part.readme.path);
    if (readme !== null && readme.indexOf(part.readme.marker) >= 0) {
      problems.push(name + ': ' + part.readme.path + ' still says ' + part.readme.marker + ': run scripts/bump.js ' + name);
      return;
    }
    console.log(name + ': changed, ' + mine + ' > ' + MAIN + ' ' + fromMain + ': ok');
  });
  problems.forEach((p) => console.log('FAIL ' + p));
  if (problems.length) {
    console.log('bump.js --check: FAILED: ' + problems.length + ' problem(s)');
    process.exit(1);
  }
  console.log('bump.js --check: passed');
}

// ---- main

function main(argv) {
  const args = argv.filter((a) => a !== '--no-fetch');
  const fetch = args.length === argv.length;
  const usage = 'usage: scripts/bump.js service|app|hook [patch|minor] [--no-fetch], or scripts/bump.js --check [--no-fetch]';
  const isCheck = args[0] === '--check';
  if (!isCheck && !PARTS[args[0]]) die(usage);
  if (isCheck ? args.length !== 1 : args.length > 2 || (args[1] && args[1] !== 'patch' && args[1] !== 'minor')) die(usage);
  ROOT = (git(['rev-parse', '--show-toplevel']) || '').trim();
  if (fetch) git(['fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
  if (isCheck) check();
  else bump(args[0], args[1] || 'patch');
}

main(process.argv.slice(2));
