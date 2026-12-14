// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: the user's settings, one JSON file, written atomically (temp file, fsync, rename,
// fsync of the folder). Node 8 compatible.
'use strict';

const fs = require('fs');
const path = require('path');

// rollerRemap.acceleration: the roller's volume acceleration (native/roller-remap/src/accel.h), one of LEVELS.
const LEVELS = ['off', 'low', 'medium', 'high'];
// Low: the level the user picked on the car (visit 5, 2026-12-14; Medium felt a little too sensitive).
const DEFAULT_ACCELERATION = 'low';
// rollerRemap on by default: TEMPORARY, while the Automations app can't open its page (the workspace's
// .scratch/steering-roller-remap/issues/12-app-stuck-loading.md), so a fresh install works without it.
// Back to off once the app can switch it. A saved false is still honoured.
const DEFAULT_ROLLER_ENABLED = true;
const DEFAULTS = { version: 1, master: { enabled: true }, rollerRemap: { enabled: DEFAULT_ROLLER_ENABLED, acceleration: DEFAULT_ACCELERATION } };

function mkdirp(dir) {
  if (fs.existsSync(dir)) return;
  mkdirp(path.dirname(dir));
  fs.mkdirSync(dir, 0o755);
}

// Unknown fields are kept, so an older version (rollback) does not drop a newer one's settings.
function load(file, log) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') log('settings: cannot read ' + file + ': ' + e.message + '; using defaults');
    return JSON.parse(JSON.stringify(DEFAULTS));
  }
  let s;
  try {
    s = JSON.parse(raw);
  } catch (e) {
    log('settings: ' + file + ' is not JSON (' + e.message + '); using defaults');
    return JSON.parse(JSON.stringify(DEFAULTS));
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) s = {};
  if (!s.rollerRemap || typeof s.rollerRemap !== 'object') s.rollerRemap = {};
  // missing (a file from before, or never set): the default; otherwise only a real true is on
  s.rollerRemap.enabled = s.rollerRemap.enabled === undefined ? DEFAULT_ROLLER_ENABLED : s.rollerRemap.enabled === true;
  // files from before acceleration, or with a level this version doesn't know: the default
  if (LEVELS.indexOf(s.rollerRemap.acceleration) < 0) s.rollerRemap.acceleration = DEFAULT_ACCELERATION;
  // files from before the master switch have no master: on
  if (!s.master || typeof s.master !== 'object') s.master = {};
  s.master.enabled = s.master.enabled !== false;
  s.version = 1;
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

module.exports = { load: load, save: save, writeFlag: writeFlag, removeFlag: removeFlag, mkdirp: mkdirp, DEFAULTS: DEFAULTS,
  LEVELS: LEVELS, DEFAULT_ACCELERATION: DEFAULT_ACCELERATION, DEFAULT_ROLLER_ENABLED: DEFAULT_ROLLER_ENABLED };
