// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: the easyExit feature module (the interface: lib/backend.js). The shell around easy exit's
// pure core (lib/easy-exit/core.js): it runs the car helper (lib/helper.js HelperRunner, its stdout piped), feeds
// the core every helper line, the helper's start and end, the settings and ticks, each with its wall-clock and
// monotonic time, and carries out what the core says: lines to the helper, the state to persist, the status for
// the app, log lines, and when to tick next. The persisted state (opts.stateFile) is written atomically (temp file,
// fsync, rename) only when the core says so, deleted when it says null, and handed to the core at start, which
// restores Out from it without moving anything. While the master switch is on it also reads Comfort's easy exit
// setting (opts.comfortFile, every opts.comfortPollMs; spec D9) and tells the core when it changes: while it is on,
// ours is Disabled, its car helper stopped, and switching ours on is refused. Node 8 compatible.
'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const HelperRunner = require('./helper').HelperRunner;
const settingsLib = require('./settings');
const core = require('./easy-exit/core');

const NAME = 'easyExit';
// Settings version 3 (easy exit added): a file from before reads as easy exit off.
const SINCE = 3;
const STOP_WAIT_MS = 3000;   // the longest wait for a STOP to be answered before the helper is stopped
const COMFORT_POLL_MS = 2000;
const COMFORT_ON = 'Comfort\'s easy exit is on';

// The section (spec "Settings and protocol"; D3, D12, D16, D20):
//   enabled       bool, default off
//   exitMode      'automatic' (default: fore-aft back by moveBack) | 'fixed' (to exitPosition, fore-aft never forward)
//   moveBack      'little' | 'medium' (default) | 'max': 100, 200, 250 counts (lib/easy-exit/core.js MOVE_BACK)
//   saveAllAxes   bool, default off: "save current position" stores fore-aft and height, or all four axes
//   exitPosition  { SLV, SHV[, LNV, SNV] } (hall counts) | null: set only by saveExitPosition, from the seat
//   rearBlock     bool, default on: "Disabled with rear passengers" (D18, D26): the rear-left belt buckled skips the
//                 exit, and a buckle during it stops it
//   returnIfMoved bool, default on: "Return even if the seat was moved" (D14, D22): off, a seat moved while out (or
//                 by the seat switch during the return) stays where it was put
const EXIT_MODES = ['fixed', 'automatic'];
const MOVE_BACKS = Object.keys(core.MOVE_BACK);
const AXES = ['SLV', 'SHV', 'LNV', 'SNV'];
const SAVED_AXES = ['SLV', 'SHV'];

function validPosition(p) {
  return !!p && typeof p === 'object' && !Array.isArray(p) && p.SLV !== undefined && Object.keys(p).every((a) =>
    AXES.indexOf(a) >= 0 && typeof p[a] === 'number' && p[a] % 1 === 0 && p[a] >= 8192 && p[a] <= 57344);
}

function loadSettings(raw, fileVersion) {
  const r = raw && typeof raw === 'object' ? raw : {};
  r.enabled = fileVersion >= SINCE && r.enabled === true;
  if (EXIT_MODES.indexOf(r.exitMode) < 0) r.exitMode = 'automatic';
  if (MOVE_BACKS.indexOf(r.moveBack) < 0) r.moveBack = core.DEFAULT_MOVE_BACK;
  r.saveAllAxes = r.saveAllAxes === true;
  r.rearBlock = r.rearBlock !== false;
  r.returnIfMoved = r.returnIfMoved !== false;
  if (!validPosition(r.exitPosition)) r.exitPosition = null;
  return r;
}

function parseSet(msg) {
  const patch = {};
  if (msg.exitMode !== undefined) {
    if (EXIT_MODES.indexOf(msg.exitMode) < 0) return { error: 'exitMode must be one of ' + EXIT_MODES.join(', ') };
    patch.exitMode = msg.exitMode;
  }
  if (msg.moveBack !== undefined) {
    if (MOVE_BACKS.indexOf(msg.moveBack) < 0) return { error: 'moveBack must be one of ' + MOVE_BACKS.join(', ') };
    patch.moveBack = msg.moveBack;
  }
  ['saveAllAxes', 'rearBlock', 'returnIfMoved'].forEach((k) => {
    if (msg[k] === undefined || patch.error) return;
    if (typeof msg[k] !== 'boolean') patch.error = k + ' must be true or false';
    else patch[k] = msg[k];
  });
  if (patch.error) return { error: patch.error };
  if (msg.exitPosition !== undefined) return { error: 'exitPosition is saved from the seat (saveExitPosition), not set' };
  return { patch: patch };
}

// Comfort's easy exit setting (the workspace's .scratch/easy-exit/notes/comfort-settings.md; the README here,
// "Comfort's easy exit"): `settings.easyExit` in its data file, one line of JSON written by temp file and rename.
// Comfort counts it as on unless it is exactly false, so a missing or unreadable file, or one that isn't JSON, is
// on too, as long as Comfort is installed (its folder exists). No folder: Comfort isn't installed, not on.
function comfortEasyExitOn(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    return e.code === 'ENOENT' ? fs.existsSync(path.dirname(file)) : true;
  }
  let d;
  try { d = JSON.parse(raw); } catch (e) { return true; }
  return !(d && typeof d === 'object' && d.settings && d.settings.easyExit === false);
}

// The state the core last asked to persist (lib/easy-exit/core.js init's `saved`), or null.
function loadState(file, log) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') log('easy exit: cannot read ' + file + ': ' + e.message);
    return null;
  }
  try { return JSON.parse(raw); } catch (e) { log('easy exit: ' + file + ' is not JSON; ignored'); return null; }
}

function monoNow() { const t = process.hrtime(); return t[0] * 1000 + Math.floor(t[1] / 1e6); }

// opts: { helper (path), args, env, stateFile, comfortFile, comfortPollMs, timing, log,
//         clock: { wall(), mono() } (tests) }
function createEasyExit(opts) {
  const f = new EventEmitter();
  const log = opts.log || function () {};
  const clock = opts.clock || { wall: () => Date.now(), mono: monoNow };
  const helper = new HelperRunner({ cmd: opts.helper, args: opts.args || [], env: opts.env, log: log, timing: opts.timing,
    stdout: true });
  const saved = loadState(opts.stateFile, log);
  let state = core.init(Object.assign({}, opts.core, { saved: saved }));
  if (saved && state.sitting) log('easy exit: restored out (sitting at ' + JSON.stringify(state.sitting) + '); waits for a return event');
  let status = { status: 'off', detail: '' };
  let timer = null;
  let section = { enabled: false };
  let master = false;
  let comfort = false;   // Comfort's easy exit is on, as last read
  let poll = null;
  let nextSave = 1;
  const saving = {};   // save-position id -> callback

  function feed(input) {
    input.wall = clock.wall();
    input.mono = clock.mono();
    const r = core.step(state, input);
    state = r.state;
    const out = r.out;
    out.helper.forEach((line) => { if (!helper.send(line)) log('easy exit: helper not running, dropped: ' + line); });
    out.log.forEach((l) => log('easy exit: ' + l));
    if (out.persist !== undefined) persist(out.persist);
    out.saved.forEach((a) => {
      const cb = saving[a.id];
      delete saving[a.id];
      if (!cb) return;
      if (!a.ok) { cb(a.why); return; }
      const pos = {};
      (section.saveAllAxes ? AXES : SAVED_AXES).forEach((x) => { pos[x] = a.position[x]; });
      log('easy exit: exit position saved: ' + JSON.stringify(pos));
      cb(null, { exitPosition: pos });
    });
    if (timer) { clearTimeout(timer); timer = null; }
    if (out.wakeAt !== null) timer = setTimeout(() => { timer = null; feed({ kind: 'tick' }); }, Math.max(0, out.wakeAt - input.mono));
    const was = JSON.stringify(status);
    status = out.status;
    if (status.status !== 'starting' && helper.phase === 'starting') helper.markActive();
    if (JSON.stringify(status) !== was) f.emit('change');
    if (idleWaiters.length && !state.motion) idleWaiters.splice(0).forEach((w) => w());
  }

  // Calls cb once no move runs (the core's STOP has been answered), or after STOP_WAIT_MS at most: the helper must
  // stay up to carry the STOP.
  const idleWaiters = [];
  function whenIdle(cb) {
    if (!state.motion || !helper.child) { cb(); return; }
    let done = false;
    const once = () => { if (!done) { done = true; clearTimeout(t); cb(); } };
    const t = setTimeout(() => { log('easy exit: the move did not end in time; stopping the helper anyway'); once(); }, STOP_WAIT_MS);
    idleWaiters.push(once);
  }

  function persist(value) {
    try {
      if (value === null) { try { fs.unlinkSync(opts.stateFile); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      else settingsLib.save(opts.stateFile, value);
    } catch (e) {
      log('easy exit: cannot write ' + opts.stateFile + ': ' + e.message);
    }
  }

  helper.on('up', () => feed({ kind: 'helper', up: true }));
  helper.on('down', () => feed({ kind: 'helper', up: false }));
  helper.on('out', (line) => feed({ kind: 'line', line: line }));
  helper.on('change', () => f.emit('change'));

  function settings() { feed({ kind: 'settings', settings: section, master: master }); }

  // The car helper runs while easy exit is on, the master switch is on and Comfort's easy exit is off; a move still
  // running gets its STOP answered first.
  function wanted() { return master && section.enabled === true && !comfort; }
  function sync() {
    if (wanted()) helper.start();
    else whenIdle(() => { if (!wanted()) helper.stop(); });
  }

  // Reads Comfort's setting; a change goes to the core, and starts or stops the helper.
  function checkComfort() {
    if (!opts.comfortFile) return;
    const on = comfortEasyExitOn(opts.comfortFile);
    if (on === comfort) return;
    comfort = on;
    log('easy exit: Comfort\'s easy exit ' + (on ? 'on (' + opts.comfortFile + '): ours is disabled' : 'off'));
    feed({ kind: 'comfort', on: on });
    sync();
    f.emit('change');
  }

  f.name = NAME;
  f.loadSettings = loadSettings;
  // D9: switching ours on is refused while Comfort's easy exit is on (read afresh)
  f.parseSet = (msg) => {
    if (msg.enabled === true) {
      checkComfort();
      if (comfort) return { error: COMFORT_ON };
    }
    return parseSet(msg);
  };
  // The status: the core's, except comfort and off (read here, also while the helper is stopped) and error: the car
  // helper keeps failing (lib/helper.js: three failed runs in a row before the car confirmed its subscriptions, or a
  // missing binary; detail its exit code and last stderr line), which the core can't see
  // (docs/automations-protocol.md, easyExit.status).
  f.state = (sec) => {
    let s = status;
    if (comfort) s = { status: 'comfort', detail: '' };
    else if (!sec.enabled) s = { status: 'off', detail: '' };
    else if (helper.failing) s = { status: 'error', detail: helper.lastError };
    return { enabled: sec.enabled, status: s.status, detail: s.detail, exitMode: sec.exitMode, moveBack: sec.moveBack,
      saveAllAxes: sec.saveAllAxes, exitPosition: sec.exitPosition, rearBlock: sec.rearBlock,
      returnIfMoved: sec.returnIfMoved };
  };
  // "Save current position as exit position" (lib/backend.js commands): reads the seat, then cb(null, patch) with
  // fore-aft and height, or all four axes with saveAllAxes; cb(why) when it can't.
  f.commands = {
    saveExitPosition: (sec, cb) => {
      if (!sec.enabled) { cb('easy exit is off'); return; }
      const id = String(nextSave++);
      saving[id] = cb;
      feed({ kind: 'save-position', id: id });
    },
  };
  f.apply = (sec) => {
    section = sec;
    master = true;
    if (!poll && opts.comfortFile) {
      comfort = comfortEasyExitOn(opts.comfortFile);
      if (comfort) log('easy exit: Comfort\'s easy exit is on (' + opts.comfortFile + '): ours is disabled');
      feed({ kind: 'comfort', on: comfort });
      poll = setInterval(checkComfort, opts.comfortPollMs || COMFORT_POLL_MS);
    }
    settings();
    sync();
  };
  // master off or shutdown: the helper stops once a running move's STOP is answered, unless the master switch is
  // on again by then
  f.stop = (cb) => {
    master = false;
    if (poll) { clearInterval(poll); poll = null; }
    settings();
    whenIdle(() => { if (wanted()) cb(); else helper.stop(cb); });
  };
  return f;
}

module.exports = { createEasyExit: createEasyExit, loadSettings: loadSettings, comfortEasyExitOn: comfortEasyExitOn };
