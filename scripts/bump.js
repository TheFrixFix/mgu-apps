#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Raises a part's version to the base's plus one step, in every place the version lives and on the Parts line of
// the branch's changelog entry, or checks that the branch's versions are ahead of the base's and its changelog names
// them. The base is origin/next, the branch every pull request goes to; while origin has no next it is origin/main,
// with a warning. How and when to use it: docs/releasing.md.
//
//   scripts/bump.js service|app|hook [patch|minor] [--no-fetch]
//   scripts/bump.js --check [--no-fetch]
//
// Runs in the git repo of the current folder. Plain Node, no dependencies, Node 8.16.2 or later.
// Tests: scripts/test/bump-test.js.
// Parts: PARTS (where each part's version lives), versions (findVersion, versionsOf, baseVersion), setVersion,
// changelog entries (products, entries, isBranchEntry, fillChangelog), bump, check (checkChangelogs, check), main
// (the command line; pickBase with fetchRef and hasRef). promote.js requires it for where the versions live and how
// changelogs read (the exports).
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const NEXT = 'origin/next';
const MAIN = 'origin/main';

// The ref this branch is compared with: NEXT, or MAIN while origin has no next (pickBase).
let BASE = NEXT;

// Which product each part belongs to; a product's changelog is changelogs/<product>.md.
const PRODUCTS = 'changelogs/products.json';

// Where each part's version lives. `files` are JSON files with one "version" key each (`within`: only the text from
// that marker on, for mgu-repo.json's hook entry). `lines` are version texts the script owns outright.
// `shipped(read)` lists what the Store installs from the part: a change there needs a new version (read(path) gives
// a file's text on the side being looked at, or null).
const PARTS = {
  service: {
    files: [{ path: 'tools/automations/component.json' }],
    lines: [],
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
function baseVersion(name) {
  const spec = PARTS[name].files[0];
  const v = findVersion(readAt(BASE, spec.path), spec);
  if (!v || !parseVersion(v.version)) die(spec.path + ' on ' + BASE + ' has no version');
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

// ---- changelog entries

// The products from the working tree's products.json: { product: { name, parts: [part names] } }.
function products() {
  const p = parse(readWork(PRODUCTS));
  if (!p || typeof p !== 'object') die(PRODUCTS + ' is missing or not JSON');
  return p;
}
function changelogOf(product) { return 'changelogs/' + product + '.md'; }
// What to do when no entry names a part.
function addEntryHint(name) { return 'add one under the date ("### <what changed>", then "Parts: ' + name + '")'; }
function productOf(name, prods) {
  return Object.keys(prods).filter((k) => (prods[k].parts || []).indexOf(name) >= 0)[0] || null;
}

// A changelog's text as { lines, entries }. An entry is a "### " heading; its first non-blank line after it should be
// "Parts: " and a comma list of part names, each followed by its version once one is set. Each entry is
// { heading, partsAt (that line's index, or -1), parts: [{ name, version or null }], bad: [unreadable items] }.
function entries(text) {
  const lines = (text || '').split('\n');
  const out = [];
  lines.forEach((line, i) => {
    if (line.indexOf('### ') !== 0) return;
    const e = { heading: line.slice(4).trim(), partsAt: -1, parts: [], bad: [] };
    let j = i + 1;
    while (j < lines.length && !lines[j].trim()) j++;
    const m = /^Parts:(.*)$/.exec(lines[j] || '');
    if (m) {
      e.partsAt = j;
      m[1].split(',').map((s) => s.trim()).filter(Boolean).forEach((item) => {
        const p = /^([a-z][a-z0-9-]*)(?:\s+(\S+))?$/.exec(item);
        if (!p || (p[2] && !parseVersion(p[2]))) e.bad.push(item);
        else e.parts.push({ name: p[1], version: p[2] || null });
      });
    }
    out.push(e);
  });
  return { lines: lines, entries: out };
}
function partsLine(parts) { return 'Parts: ' + parts.map((p) => p.name + (p.version ? ' ' + p.version : '')).join(', '); }

// What tells the base's entries in its copy of a changelog: { headings: set, partsLines: { Parts line: heading } }.
function baseEntries(file) {
  const doc = entries(readAt(BASE, file));
  const out = { headings: {}, partsLines: {} };
  doc.entries.forEach((e) => {
    out.headings[e.heading] = true;
    if (e.partsAt >= 0) out.partsLines[doc.lines[e.partsAt]] = e.heading;
  });
  return out;
}
// Whether an entry of the working tree's changelog `doc` is one of the base's: the base has its heading, or it has
// the base's Parts line where the base's heading for that line is gone (the branch retitled the base's entry).
function isOnBase(e, doc, onBase) {
  if (onBase.headings[e.heading]) return true;
  const was = e.partsAt >= 0 ? onBase.partsLines[doc.lines[e.partsAt]] : undefined;
  return was !== undefined && !doc.entries.some((x) => x.heading === was);
}

// Whether an entry's mention of a part is this branch's release: the entry isn't the base's (isOnBase), and the
// version is unset or not below the base's (an older version is history, even in an entry the base lacks).
function isBranchEntry(e, p, basesOwn, fromBase) {
  return !basesOwn && (!p.version || compare(p.version, fromBase) >= 0);
}

// The part's changelog with the target set on each of the branch's entries naming it: { file, text, headings }.
function fillChangelog(name, target, fromBase) {
  const prods = products();
  const product = productOf(name, prods);
  if (!product) die(name + ' is in no product of ' + PRODUCTS);
  const file = changelogOf(product);
  const text = readWork(file);
  if (text === null) die(file + ' is missing');
  const onBase = baseEntries(file);
  const doc = entries(text);
  const headings = [];
  doc.entries.forEach((e) => {
    const basesOwn = isOnBase(e, doc, onBase);
    const mine = e.parts.filter((p) => p.name === name && isBranchEntry(e, p, basesOwn, fromBase));
    if (!mine.length) return;
    mine.forEach((p) => { p.version = target; });
    doc.lines[e.partsAt] = partsLine(e.parts);
    headings.push(e.heading);
  });
  return { file: file, text: doc.lines.join('\n'), headings: headings };
}

function bump(name, kind) {
  const fromBase = baseVersion(name);
  const target = step(fromBase, kind);
  const previous = versionsOf(name)[0].version;
  const log = fillChangelog(name, target, fromBase); // stops here, before any write, if the changelog is missing
  setVersion(name, target);
  if (log.text !== readWork(log.file)) writeWork(log.file, log.text);
  if (previous === target) console.log(name + ': already ' + target + ' (' + BASE + ' has ' + fromBase + ')');
  else console.log(name + ': ' + previous + ' -> ' + target + ' (' + BASE + ' has ' + fromBase + ')');
  if (log.headings.length) console.log('  ' + log.file + ': ' + name + ' ' + target + ' on ' + log.headings.join(', '));
  else {
    console.log('  note: no entry in ' + log.file + ' names ' + name + ': ' + addEntryHint(name) + ' and run this again');
  }
  const base = (git(['merge-base', 'HEAD', BASE], { allowFail: true }) || '').trim();
  if (base && git(['rev-list', '--count', 'HEAD..' + BASE]).trim() !== '0') {
    console.log('  note: ' + BASE + ' has commits this branch lacks; rebase onto it and run this again before the PR');
  }
  if (PARTS[name].reminder) {
    const repo = parse(readWork('mgu-repo.json'));
    const app = repo && (repo.components || []).filter((c) => c.kind === 'app')[0];
    console.log('  ' + PARTS[name].reminder + JSON.stringify(app ? app.requires || {} : {}) + '.');
  }
  console.log('  next: scripts/bump.js --check');
}

// ---- check

// The files changed on this branch (since it left the base), working tree included.
function changedFiles() {
  const base = (git(['merge-base', 'HEAD', BASE], { allowFail: true }) || '').trim();
  if (!base) die('no common history with ' + BASE);
  const tracked = git(['diff', '--name-only', base, '--']).split('\n');
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n');
  return tracked.concat(untracked).filter(Boolean);
}

function touches(files, shipped) {
  return files.filter((f) => shipped.some((s) => (s.slice(-1) === '/' ? f.indexOf(s) === 0 : f === s)));
}

// Checks the changelog of every product in `prods` against the part versions in `current` ({ part: version } of
// the working tree) and `fromBase` (the base's); adds to `problems`. Returns the entries' parts by product:
// { product: [{ name, version }] }.
function checkChangelogs(prods, current, fromBase, problems) {
  const named = {};
  Object.keys(PARTS).forEach((name) => {
    if (!productOf(name, prods)) problems.push(name + ': in no product of ' + PRODUCTS);
  });
  Object.keys(prods).forEach((product) => {
    const own = prods[product].parts || [];
    own.filter((n) => !PARTS[n]).forEach((n) => {
      problems.push(PRODUCTS + ': ' + product + ' names ' + n + ', not a part bump.js knows');
    });
    const file = changelogOf(product);
    const text = readWork(file);
    named[product] = [];
    if (text === null) { problems.push(file + ': missing (' + PRODUCTS + ' lists ' + product + ')'); return; }
    const onBase = baseEntries(file);
    const doc = entries(text);
    doc.entries.forEach((e) => {
      const at = file + ': "' + e.heading + '"';
      if (e.partsAt < 0) { problems.push(at + ' has no Parts: line right under its heading'); return; }
      const basesOwn = isOnBase(e, doc, onBase);
      e.bad.forEach((b) => problems.push(at + ': "' + b + '" on its Parts line is not "<part>" or "<part> <x.y.z>"'));
      e.parts.forEach((p) => {
        named[product].push(p);
        if (own.indexOf(p.name) < 0) {
          problems.push(at + ' names ' + p.name + ', which is not a part of ' + product + ' (' + PRODUCTS + ')');
        } else if (!current[p.name]) {
          return; // the part's own line already says its version files have no version
        } else if (!p.version && basesOwn) {
          problems.push(at + ' names ' + p.name + ' without a version, under a heading ' + BASE + "'s changelog " +
            'already has: give the entry a heading of its own, then run scripts/bump.js ' + p.name);
        } else if (!p.version) {
          problems.push(at + ' names ' + p.name + ' without a version: run scripts/bump.js ' + p.name);
        } else if (compare(p.version, current[p.name]) > 0) {
          problems.push(at + ' names ' + p.name + ' ' + p.version + ', above its version files\' ' + current[p.name]);
        } else if (isBranchEntry(e, p, basesOwn, fromBase[p.name]) && p.version !== current[p.name]) {
          problems.push(at + ' names ' + p.name + ' ' + p.version + ', but its version files have ' + current[p.name] +
            ': run scripts/bump.js ' + p.name);
        }
      });
    });
  });
  return named;
}

function check() {
  const changed = changedFiles();
  const problems = [];
  const current = {}, fromBases = {};
  Object.keys(PARTS).forEach((name) => {
    const v = versionsOf(name)[0].version;
    if (parseVersion(v)) current[name] = v;
    fromBases[name] = baseVersion(name);
  });
  const prods = products();
  const named = checkChangelogs(prods, current, fromBases, problems);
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
    const fromBase = fromBases[name];
    const shipped = part.shipped(readWork).concat(part.shipped((p) => readAt(BASE, p)));
    const hits = touches(changed, shipped);
    if (!hits.length) { console.log(name + ': unchanged (' + mine + ', ' + BASE + ' ' + fromBase + ')'); return; }
    if (parseVersion(mine) && compare(mine, fromBase) <= 0) {
      problems.push(name + ': changed (' + hits.slice(0, 3).join(', ') + (hits.length > 3 ? ', ...' : '') + '), but ' +
        mine + ' is not above ' + BASE + "'s " + fromBase + ': run scripts/bump.js ' + name +
        ' (after a git rebase ' + BASE + ' if it moved)');
      return;
    }
    const product = productOf(name, prods);
    if (product && !(named[product] || []).some((p) => p.name === name && p.version === mine)) {
      problems.push(name + ': changed, but no entry in ' + changelogOf(product) + ' names ' + name + ' ' + mine +
        ': ' + addEntryHint(name) + ' and run scripts/bump.js ' + name);
      return;
    }
    console.log(name + ': changed, ' + mine + ' > ' + BASE + ' ' + fromBase + ': ok');
  });
  problems.forEach((p) => console.log('FAIL ' + p));
  if (problems.length) {
    console.log('bump.js --check: FAILED: ' + problems.length + ' problem(s)');
    process.exit(1);
  }
  console.log('bump.js --check: passed');
}

// ---- main

// Fetches origin's branch into `ref` (origin/<branch>); false if origin has no such branch, stops on any other error.
function fetchRef(ref) {
  const branch = ref.replace(/^origin\//, '');
  const args = ['fetch', '--quiet', 'origin', '+refs/heads/' + branch + ':refs/remotes/' + ref];
  const env = Object.assign({}, process.env, { LC_ALL: 'C' }); // git's message in English, to match it
  const r = childProcess.spawnSync('git', args, { cwd: ROOT, env: env, encoding: 'utf8' });
  if (r.error) die('git: ' + r.error.message);
  if (r.status === 0) return true;
  if (/couldn't find remote ref/i.test(r.stderr || '')) return false;
  die('git ' + args.join(' ') + ' failed: ' + (r.stderr || '').trim());
}
function hasRef(ref) { return git(['rev-parse', '--verify', '--quiet', ref + '^{commit}'], { allowFail: true }) !== null; }

// The base: NEXT once origin has it, else MAIN with a warning on stderr. With `fetch`, refreshes the one it picks
// (a next origin no longer has is no base, even if a stale remote-tracking ref is left).
function pickBase(fetch) {
  if (fetch ? fetchRef(NEXT) : hasRef(NEXT)) return NEXT;
  if (fetch && !fetchRef(MAIN)) die('origin has neither next nor main');
  process.stderr.write('bump.js: warning: origin has no next branch' + (fetch ? '' : ' (not fetched)') +
    '; comparing with ' + MAIN + ' instead\n');
  return MAIN;
}

function main(argv) {
  const args = argv.filter((a) => a !== '--no-fetch');
  const fetch = args.length === argv.length;
  const usage = 'usage: scripts/bump.js service|app|hook [patch|minor] [--no-fetch], or scripts/bump.js --check [--no-fetch]';
  const isCheck = args[0] === '--check';
  if (!isCheck && !PARTS[args[0]]) die(usage);
  if (isCheck ? args.length !== 1 : args.length > 2 || (args[1] && args[1] !== 'patch' && args[1] !== 'minor')) die(usage);
  ROOT = (git(['rev-parse', '--show-toplevel']) || '').trim();
  BASE = pickBase(fetch);
  if (isCheck) check();
  else bump(args[0], args[1] || 'patch');
}

// Run as a script; required (by promote.js), it gives where the versions live and how changelogs read.
if (require.main === module) main(process.argv.slice(2));
else module.exports = { PARTS: PARTS, PRODUCTS: PRODUCTS, findVersion: findVersion, entries: entries,
  parseVersion: parseVersion, compare: compare, changelogOf: changelogOf };
