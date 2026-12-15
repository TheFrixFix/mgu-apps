// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: the easyExit feature module (the interface: lib/backend.js). The shell around easy exit's
// pure core (lib/easy-exit/core.js): it runs the car helper (lib/helper.js HelperRunner, its stdout piped), feeds
// the core every helper line, the helper's start and end, the settings and ticks, each with its wall-clock and
// monotonic time, and carries out what the core says: lines to the helper, the state to persist, the status for
// the app, log lines, and when to tick next. The persisted state (opts.stateFile) is written atomically (temp file,
// fsync, rename) only when the core says so, deleted when it says null, and handed to the core at start, which
// restores Out from it without moving anything. Node 8 compatible.
'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const HelperRunner = require('./helper').HelperRunner;
const settingsLib = require('./settings');
const core = require('./easy-exit/core');

const NAME = 'easyExit';
// Settings version 3 (easy exit added): a file from before reads as easy exit off.
const SINCE = 3;
const STOP_WAIT_MS = 3000;   // the longest wait for a STOP to be answered before the helper is stopped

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

// opts: { helper (path), args, env, stateFile, timing, log, clock: { wall(), mono() } (tests) }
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

  f.name = NAME;
  f.loadSettings = loadSettings;
  f.parseSet = parseSet;
  f.state = (sec) => {
    let s = status;
    if (!sec.enabled) s = { status: 'off', detail: '' };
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
    settings();
    if (sec.enabled) helper.start();
    else whenIdle(() => { if (!section.enabled) helper.stop(); });
  };
  f.stop = (cb) => {
    master = false;
    settings();
    whenIdle(() => helper.stop(cb));
  };
  return f;
}

module.exports = { createEasyExit: createEasyExit, loadSettings: loadSettings };
