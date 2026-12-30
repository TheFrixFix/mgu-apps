// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: the user's settings, one JSON file, written atomically (temp file, fsync, rename,
// fsync of the folder). Node 8 compatible.
'use strict';

const fs = require('fs');
const path = require('path');

// The file: { version, master: { enabled }, <feature name>: <its section>, ... }. Each feature module reads its own
// section (loadSettings, lib/backend.js); this file owns only the version and the master switch.
// Settings version 2 (service 0.1.2, 2026-12-14): the roller's acceleration levels were renamed (gone since version 5).
// Settings version 3: easy exit added (lib/easy-exit.js); a file from before reads as easy exit off.
// Settings version 4 (service 0.4.8): easy exit's shadow mode off by default; a file from before reads it as off.
// Settings version 5 (service 0.5.0): the roller's acceleration and double steps replaced by one step mode; a file from before starts on the default.
const VERSION = 5;

// A feature's parseSet checks (lib/backend.js): why msg[key] is refused, or '' (absent counts as fine).
function notOneOf(msg, key, list) {
  return msg[key] === undefined || list.indexOf(msg[key]) >= 0 ? '' : key + ' must be one of ' + list.join(', ');
}
function notBoolean(msg, key) {
  return msg[key] === undefined || typeof msg[key] === 'boolean' ? '' : key + ' must be true or false';
}

function fresh(features) {
  const s = { version: VERSION, master: { enabled: true } };
  features.forEach((f) => { s[f.name] = f.loadSettings(undefined, VERSION); });
  return s;
}

function mkdirp(dir) {
  if (fs.existsSync(dir)) return;
  mkdirp(path.dirname(dir));
  fs.mkdirSync(dir, 0o755);
}

// Unknown fields are kept, so an older version (rollback) does not drop a newer one's settings. Each feature
// gets its section as found (anything, or undefined), the file's version and note(text), which logs a change its
// migration made, and returns the section normalized.
function load(file, log, features) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') log('settings: cannot read ' + file + ': ' + e.message + '; using defaults');
    return fresh(features);
  }
  let s;
  try {
    s = JSON.parse(raw);
  } catch (e) {
    log('settings: ' + file + ' is not JSON (' + e.message + '); using defaults');
    return fresh(features);
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) s = {};
  const fileVersion = s.version;
  const note = (text) => log('settings: ' + (fileVersion === undefined ? 'unversioned' : 'version ' + fileVersion) +
    ' file: ' + text);
  features.forEach((f) => { s[f.name] = f.loadSettings(s[f.name], fileVersion, note); });
  // files from before the master switch have no master: on
  if (!s.master || typeof s.master !== 'object') s.master = {};
  s.master.enabled = s.master.enabled !== false;
  s.version = VERSION;
  return s;
}

function save(file, settings) {
  mkdirp(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid;
  const fd = fs.openSync(tmp, 'w', 0o644);
  try {
    fs.writeSync(fd, JSON.stringify(settings, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dfd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch (e) { /* best effort */ }
}

// The boot guard's flag: present = leave the hook out at the next boot. Written atomically and synced.
function writeFlag(file) {
  mkdirp(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid;
  const fd = fs.openSync(tmp, 'w', 0o644);
  try {
    fs.writeSync(fd, 'master switch off; the boot guard leaves the HMI hook out\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  syncDir(path.dirname(file));
}

function removeFlag(file) {
  try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; return; }
  syncDir(path.dirname(file));
}

function syncDir(dir) {
  try {
    const dfd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch (e) { /* best effort */ }
}

module.exports = { notOneOf: notOneOf, notBoolean: notBoolean, load: load, save: save, writeFlag: writeFlag, removeFlag: removeFlag, mkdirp: mkdirp, VERSION: VERSION };
