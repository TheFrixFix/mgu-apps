// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: the user's settings, one JSON file, written atomically (temp file, fsync, rename,
// fsync of the folder). Node 8 compatible.
'use strict';

const fs = require('fs');
const path = require('path');

// rollerRemap.acceleration: the roller's volume acceleration (native/roller-remap/src/accel.h), one of LEVELS.
// Settings version 2 (service 0.1.2, 2026-12-14): the levels were renamed. Version 1's 'low' (the level the user
// picked on the car at visit 5) is now 'medium', 'high' and version 1's 'medium' are gone, and a new, gentler
// 'low' was added.
const LEVELS = ['off', 'low', 'medium'];
const VERSION = 2;
// Medium: the curve the user picked on the car (visit 5, 2026-12-14, then called Low).
const DEFAULT_ACCELERATION = 'medium';
// rollerRemap off on a fresh install: the Automations app switches it (it opens since app 0.1.5). Service 0.1.1
// defaulted to on while the app could not open, so a version-1 file without "enabled" keeps it on (below).
const DEFAULT_ROLLER_ENABLED = false;
const DEFAULTS = { version: VERSION, master: { enabled: true }, rollerRemap: { enabled: DEFAULT_ROLLER_ENABLED, acceleration: DEFAULT_ACCELERATION } };
// Version 1 levels -> version 2: every level but off becomes medium, so the user keeps the feel they picked
// (version 1 low is version 2 medium) and high, which is gone, steps down to it.
const V1_LEVELS = { off: 'off', low: 'medium', medium: 'medium', high: 'medium' };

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
  const v1 = !(s.version >= VERSION);
  if (v1 && Object.prototype.hasOwnProperty.call(V1_LEVELS, s.rollerRemap.acceleration)) {
    s.rollerRemap.acceleration = V1_LEVELS[s.rollerRemap.acceleration];
  }
  // missing: the default, but a version-1 file was written by a service that defaulted to on (0.1.1), and an
  // update must not switch the user's remap off; otherwise only a real true is on
  if (s.rollerRemap.enabled === undefined) s.rollerRemap.enabled = v1 ? true : DEFAULT_ROLLER_ENABLED;
  else s.rollerRemap.enabled = s.rollerRemap.enabled === true;
  // files from before acceleration, or with a level this version doesn't know: the default
  if (LEVELS.indexOf(s.rollerRemap.acceleration) < 0) s.rollerRemap.acceleration = DEFAULT_ACCELERATION;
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

module.exports = { load: load, save: save, writeFlag: writeFlag, removeFlag: removeFlag, mkdirp: mkdirp, DEFAULTS: DEFAULTS,
  LEVELS: LEVELS, VERSION: VERSION, DEFAULT_ACCELERATION: DEFAULT_ACCELERATION, DEFAULT_ROLLER_ENABLED: DEFAULT_ROLLER_ENABLED };
