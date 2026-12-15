// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: the easyExit feature module (the interface: lib/backend.js). The shell around easy exit's
// pure core (lib/easy-exit/core.js): it runs the car helper (lib/helper.js HelperRunner, its stdout piped), feeds
// the core every helper line, the helper's start and end, the settings and ticks, each with its wall-clock and
// monotonic time, and carries out what the core says: lines to the helper, the state to persist, the status for
// the app, log lines, and when to tick next. The persisted state (opts.stateFile) is written atomically (temp file,
// fsync, rename) only when the core says so, deleted when it says null, and handed to the core at start, which
// restores Out from it without moving anything. While the master switch is on it also reads Comfort's easy exit
// setting (opts.comfortFile, every opts.comfortPollMs; spec D9) and tells the core when it changes: while it is on,
// ours is Disabled, its car helper stopped, and switching ours on is refused.
//
// Shadow mode (easyExit.shadow, default true; lib/easy-exit/shadow.js): every line the core sends goes through one
// place here, sendLine: only sub lines and exact gateway calls to the driver's seat for a position read or either
// session reach the helper; motor jobs and STOPs are answered by a pure virtual seat, everything else is blocked and
// logged. Position answers get the virtual offset added before the core sees them. The core's persisted state and
// the virtual offset live together in easy-exit-shadow.json (never the real easy-exit.json); the shadow log
// (easy-exit-shadow.log, lib/easy-exit/shadow-log.js) records what would happen. Shadow mode has its own state and
// its own core initialisation; switching modes re-initialises the core from the right file. Node 8 compatible.
'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const HelperRunner = require('./helper').HelperRunner;
const settingsLib = require('./settings');
const core = require('./easy-exit/core');
const protocol = require('./easy-exit/protocol');
const shadowLib = require('./easy-exit/shadow');
const shadowLogLib = require('./easy-exit/shadow-log');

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
//   shadow        bool, default ON: true keeps every motor command away from the real car and logs what easy exit
//                 would do; only exactly false lets motors run (missing, non-boolean, old or broken files mean true)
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
  r.shadow = r.shadow !== false;
  if (!validPosition(r.exitPosition)) r.exitPosition = null;
  return r;
}

const BOOLEANS = ['saveAllAxes', 'rearBlock', 'returnIfMoved', 'shadow'];

function parseSet(msg) {
  const why = settingsLib.notOneOf(msg, 'exitMode', EXIT_MODES) || settingsLib.notOneOf(msg, 'moveBack', MOVE_BACKS) ||
    BOOLEANS.map((k) => settingsLib.notBoolean(msg, k)).filter(Boolean)[0] ||
    (msg.exitPosition !== undefined ? 'exitPosition is saved from the seat (saveExitPosition), not set' : '');
  if (why) return { error: why };
  const patch = {};
  ['exitMode', 'moveBack'].concat(BOOLEANS).forEach((k) => { if (msg[k] !== undefined) patch[k] = msg[k]; });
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

// The shadow state file holds the core's saved state and the virtual offset together: { core, offset }.
function loadShadowState(file, log) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') log('easy exit: cannot read ' + file + ': ' + e.message);
    return { core: null, offset: null };
  }
  let d;
  try { d = JSON.parse(raw); } catch (e) {
    log('easy exit: ' + file + ' is not JSON; ignored');
    return { core: null, offset: null };
  }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { core: null, offset: null };
  return { core: d.core === undefined ? null : d.core, offset: d.offset && typeof d.offset === 'object' ? d.offset : null };
}

function monoNow() { const t = process.hrtime(); return t[0] * 1000 + Math.floor(t[1] / 1e6); }

// opts: { helper (path), args, env, stateFile, shadowStateFile, shadowLogFile, comfortFile, comfortPollMs, timing,
//         log, clock: { wall(), mono() } (tests) }
function createEasyExit(opts) {
  const f = new EventEmitter();
  const log = opts.log || function () {};
  const clock = opts.clock || { wall: () => Date.now(), mono: monoNow };
  const helper = new HelperRunner({ cmd: opts.helper, args: opts.args || [], env: opts.env, log: log, timing: opts.timing,
    stdout: true });
  const realStateFile = opts.stateFile;
  const shadowStateFile = opts.shadowStateFile || path.join(path.dirname(opts.stateFile), 'easy-exit-shadow.json');
  const shadowLogFile = opts.shadowLogFile || path.join(path.dirname(opts.stateFile), 'easy-exit-shadow.log');
  let state = core.init(Object.assign({}, opts.core, { saved: null }));
  let initialized = false;
  let shadowMode = true;
  let shadowSt = null;
  let shadowLogger = null;
  let signalTracker = null;
  let logStarted = false;
  let coreWakeAt = null;
  let timer = null;
  let draining = false;
  let shadowMoving = false;
  let move = null;              // { kind, startLogged, startReal } while a shadow move runs
  let jobSeq = {};              // axis -> { dir, count } motor job sequence being summarised
  let lastRealPositions = null;
  let lastLoggedStatus = null;
  let status = { status: 'off', detail: '' };
  let section = { enabled: false, shadow: true };
  let master = false;
  let comfort = false;   // Comfort's easy exit is on, as last read
  let poll = null;
  let nextSave = 1;
  const saving = {};   // save-position id -> callback
  const idleWaiters = [];   // whenIdle's callbacks, called by feed once no move runs

  function clearTimer() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  function shadowEntry(text, now) {
    if (!shadowMode || !shadowLogger) return;
    try { shadowLogger.write(text); } catch (e) { /* a log line must never break easy exit */ }
  }

  function ensureShadowLog() {
    if (!shadowLogger) {
      shadowLogger = new shadowLogLib.ShadowLog({ file: shadowLogFile, now: clock.wall, log: log });
    }
    if (!signalTracker) signalTracker = new shadowLogLib.SignalTracker();
  }

  function shadowWriteFail(now, e) {
    log('easy exit: cannot write ' + shadowStateFile + ': ' + e.message);
    shadowEntry('shadow state write failed: ' + e.message, now);
  }

  function deleteShadowState() {
    try { fs.unlinkSync(shadowStateFile); } catch (e) {
      if (e.code !== 'ENOENT') log('easy exit: cannot delete ' + shadowStateFile + ': ' + e.message);
    }
  }

  function initCore(sec, now) {
    const shadow = sec.shadow !== false;
    let saved = null;
    let offset = null;
    if (shadow) {
      const d = loadShadowState(shadowStateFile, log);
      saved = d.core;
      offset = d.offset;
    } else {
      saved = loadState(realStateFile, log);
    }
    state = core.init(Object.assign({}, opts.core, { saved: saved }));
    shadowSt = shadow ? shadowLib.init({ offset: offset, now: now }) : null;
    if (state.sitting) log('easy exit: restored out (sitting at ' + JSON.stringify(state.sitting) + '); waits for a return event');
    lastLoggedStatus = null;
    lastRealPositions = null;
  }

  function posWithOffset(real, off) {
    if (!real || !off) return null;
    const p = {};
    protocol.AXES.forEach((a) => {
      if (real[a] !== undefined) p[a] = Math.max(0, Math.min(65535, real[a] + off[a]));
    });
    return p;
  }

  function realPositionOf(line) {
    const msg = protocol.parseLine(line);
    if (!msg || msg.type !== 'ev' || msg.key !== protocol.EV.gateway) return null;
    const r = protocol.parseUdsReply(msg.hex);
    if (!r || r.unit !== protocol.DRIVER_SEAT || !r.uds || r.uds.length < 3) return null;
    if (r.uds[0] !== 0x62 || r.uds[1] !== 0xd7 || r.uds[2] !== 0x02) return null;
    const pos = protocol.parsePositions(r.uds);
    return protocol.AXES.every((a) => pos[a] !== undefined) ? pos : null;
  }

  function dirName(axis, dir) {
    if (axis === 'SLV') return dir === protocol.PLUS ? 'forward' : 'rearward';
    return dir === protocol.PLUS ? 'plus' : 'minus';
  }

  function closeJobSeq(seq, axis, now) {
    if (seq && seq.count > 1) {
      shadowEntry('motor job ' + axis + ' ' + dirName(axis, seq.dir) + ' (' + (seq.dir === protocol.PLUS ? '+' : '-') +
        ') repeated ' + (seq.count - 1) + ' more time' + (seq.count > 2 ? 's' : '') + ' (' + seq.count + ' sends)', now);
    }
  }

  function logJob(res, now) {
    const ax = res.axis;
    const seq = jobSeq[ax];
    if (seq && seq.dir === res.dir) { seq.count++; return; }
    if (seq) closeJobSeq(seq, ax, now);
    const off = shadowLib.offsetAt(shadowSt, now);
    const virt = posWithOffset(lastRealPositions, off);
    shadowEntry('motor job ' + ax + ' ' + dirName(ax, res.dir) + ' (' + (res.dir === protocol.PLUS ? '+' : '-') + ') start' +
      (lastRealPositions ? ' real ' + lastRealPositions[ax] : '') + (virt ? ' virtual ' + virt[ax] : ''), now);
    jobSeq[ax] = { dir: res.dir, count: 1 };
  }

  function logStop(res, now) {
    const ax = res.axis;
    const seq = jobSeq[ax];
    const off = shadowLib.offsetAt(shadowSt, now);
    const virt = posWithOffset(lastRealPositions, off);
    let at = '';
    if (lastRealPositions) at += ' real ' + lastRealPositions[ax];
    if (virt) at += ' virtual ' + virt[ax];
    if (seq) {
      closeJobSeq(seq, ax, now);
      shadowEntry('motor job ' + ax + ' ' + dirName(ax, seq.dir) + ' (' + (seq.dir === protocol.PLUS ? '+' : '-') +
        ') STOP at' + at, now);
      delete jobSeq[ax];
    } else {
      shadowEntry('motor STOP ' + ax + ' at' + at, now);
    }
  }

  // The ONLY place a line goes to the helper. In shadow mode lib/easy-exit/shadow.js is the allowlist: pass lines go
  // on, job/stop lines are answered by the virtual seat, everything else is blocked, logged and answered with error.
  function sendLine(line, now) {
    if (shadowMode) {
      if (!shadowSt) {
        log('easy exit: shadow mode blocked a line before start: ' + line);
        return;
      }
      const res = shadowLib.send(shadowSt, line, now);
      if (!res.allow) {
        if (res.action === 'job') logJob(res, now);
        else if (res.action === 'stop') logStop(res, now);
        else {
          log('easy exit: shadow mode blocked an unknown line: ' + line + ' (' + res.why + ')');
          shadowEntry('blocked line: ' + line + ' (' + res.why + ')', now);
        }
        return;
      }
    }
    if (!helper.send(line)) log('easy exit: helper not running, dropped: ' + line);
  }

  function startMoveLog(kind, now) {
    shadowMoving = true;
    move = { kind: kind || state.moving || 'move', startLogged: false, startReal: null };
    if (shadowLogger) shadowLogger.setBuffering(true);
  }

  function finishMoveLog(now) {
    Object.keys(jobSeq).forEach((ax) => { closeJobSeq(jobSeq[ax], ax, now); delete jobSeq[ax]; });
    if (move) {
      if (!move.startLogged) shadowEntry('move ' + move.kind + ' start real position unknown', now);
      const real = move.startLogged ? lastRealPositions : null;
      const off = shadowSt ? shadowLib.offsetAt(shadowSt, now) : null;
      const virt = posWithOffset(real, off);
      shadowEntry('move ' + move.kind + ' end' + (real ? ' real position ' + JSON.stringify(real) +
        (virt ? ' virtual position ' + JSON.stringify(virt) : '') : ' real position unknown'), now);
    }
    if (shadowLogger) shadowLogger.setBuffering(false);
    shadowMoving = false;
    move = null;
  }

  function effectiveStatus() {
    if (comfort) return { status: 'comfort', detail: '' };
    if (!section.enabled) return { status: 'off', detail: '' };
    if (helper.failing) return { status: 'error', detail: helper.lastError };
    return status;
  }

  function logStatus(now) {
    const s = effectiveStatus();
    const key = s.status + (s.detail ? ': ' + s.detail : '');
    if (key === lastLoggedStatus) return;
    lastLoggedStatus = key;
    shadowEntry('status ' + key, now);
  }

  function persist(value, now) {
    try {
      if (shadowMode) {
        const off = shadowSt ? shadowLib.offsetAt(shadowSt, now) : { SLV: 0, SHV: 0, LNV: 0, SNV: 0 };
        settingsLib.save(shadowStateFile, { core: value, offset: off });
        return;
      }
      if (value === null) { try { fs.unlinkSync(realStateFile); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      else settingsLib.save(realStateFile, value);
    } catch (e) {
      if (shadowMode) shadowWriteFail(now, e);
      else log('easy exit: cannot write ' + realStateFile + ': ' + e.message);
    }
  }

  function nextWake() {
    let next = coreWakeAt;
    if (shadowMode && shadowSt) {
      const sw = shadowLib.wakeAt(shadowSt);
      if (sw !== null && (next === null || sw < next)) next = sw;
    }
    return next;
  }

  function schedule() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (draining) return;
    const next = nextWake();
    if (next === null) return;
    timer = setTimeout(() => {
      timer = null;
      drain();
    }, Math.max(0, next - clock.mono()));
  }

  // Delivers due shadow answers (ok / gateway event / error) and core ticks, until nothing is due.
  function drain() {
    if (draining) return;
    draining = true;
    try {
      for (let guard = 0; guard < 1000; guard++) {
        const now = clock.mono();
        let due = [];
        if (shadowMode && shadowSt) due = shadowLib.take(shadowSt, now);
        if (due.length) {
          due.forEach((line) => feed({ kind: 'line', line: line }));
          continue;
        }
        if (coreWakeAt !== null && coreWakeAt <= now) {
          coreWakeAt = null;
          feed({ kind: 'tick' });
          continue;
        }
        break;
      }
    } finally {
      draining = false;
      schedule();
    }
  }

  function feed(input) {
    const now = clock.mono();
    input.mono = now;
    input.wall = clock.wall();
    const wasShadowMoving = shadowMoving;
    const r = core.step(state, input);
    state = r.state;
    const out = r.out;
    const afterMoving = !!state.motion;
    const endingMove = shadowMode && wasShadowMoving && !afterMoving;
    if (shadowMode && shadowSt) {
      if (afterMoving && !wasShadowMoving) startMoveLog(state.moving, now);
      else if (endingMove && shadowLogger) shadowLogger.setBuffering(true);
    }
    out.helper.forEach((line) => sendLine(line, now));
    out.log.forEach((l) => {
      log('easy exit: ' + l);
      if (shadowMode) shadowEntry('core: ' + l, now);
    });
    if (out.persist !== undefined) persist(out.persist, now);
    out.saved.forEach((a) => {
      const cb = saving[a.id];
      delete saving[a.id];
      if (!cb) return;
      if (!a.ok) { cb(a.why); return; }
      const off = shadowMode && shadowSt ? shadowLib.offsetAt(shadowSt, now) : null;
      const pos = {};
      (section.saveAllAxes ? AXES : SAVED_AXES).forEach((x) => {
        pos[x] = off ? a.position[x] - off[x] : a.position[x];
      });
      log('easy exit: exit position saved: ' + JSON.stringify(pos));
      cb(null, { exitPosition: pos });
    });
    coreWakeAt = out.wakeAt;
    const was = JSON.stringify(status);
    status = out.status;
    if (status.status !== 'starting' && helper.phase === 'starting') helper.markActive();
    if (JSON.stringify(status) !== was) {
      if (shadowMode) logStatus(now);
      f.emit('change');
    }
    if (endingMove) finishMoveLog(now);
    schedule();
    if (idleWaiters.length && !state.motion) idleWaiters.splice(0).forEach((w) => w());
  }

  // Calls cb once no move runs (the core's STOP has been answered), or after STOP_WAIT_MS at most: the helper must
  // stay up to carry the STOP.
  function whenIdle(cb) {
    if (!state.motion || !helper.child) { cb(); return; }
    let done = false;
    const once = () => { if (!done) { done = true; clearTimeout(t); cb(); } };
    const t = setTimeout(() => { log('easy exit: the move did not end in time; stopping the helper anyway'); once(); }, STOP_WAIT_MS);
    idleWaiters.push(once);
  }

  helper.on('up', () => {
    const now = clock.mono();
    if (shadowMode && shadowSt) {
      if (state.motion) {
        // A helper restart mid-move: abandon the virtual move, restore the last saved core state and offset, and
        // bring the restarted helper up cleanly, so nothing waits on answers the old helper will never give.
        finishMoveLog(now);
        shadowEntry('helper restart during a move: abandoned, restored the last saved state', now);
        initCore(section, now);
        feed({ kind: 'helper', up: true });
        if (opts.comfortFile) feed({ kind: 'comfort', on: comfort });
        settings();
        f.emit('change');
        return;
      }
      shadowLib.helperDown(shadowSt, now);
    }
    feed({ kind: 'helper', up: true });
  });
  helper.on('down', () => {
    if (shadowMode && shadowSt) {
      const now = clock.mono();
      shadowLib.helperDown(shadowSt, now);
      shadowEntry('helper down', now);
    }
    feed({ kind: 'helper', up: false });
  });
  helper.on('out', (line) => {
    if (!shadowMode || !shadowSt) { feed({ kind: 'line', line: line }); return; }
    const now = clock.mono();
    if (signalTracker) signalTracker.update(line).forEach((s) => shadowEntry(s, now));
    const real = realPositionOf(line);
    if (real) {
      lastRealPositions = real;
      if (shadowMoving && move && !move.startLogged) {
        const off = shadowLib.offsetAt(shadowSt, now);
        const virt = posWithOffset(real, off);
        shadowEntry('move ' + move.kind + ' start real position ' + JSON.stringify(real) +
          (virt ? ' virtual position ' + JSON.stringify(virt) : ''), now);
        move.startLogged = true;
        move.startReal = real;
      }
    }
    const transformed = shadowLib.transformLine(shadowSt, line, now);
    feed({ kind: 'line', line: transformed });
  });
  helper.on('change', () => {
    if (shadowMode && shadowLogger) logStatus(clock.mono());
    f.emit('change');
  });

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
  // D9: switching ours on is refused while Comfort's easy exit is on (read afresh).
  // Shadow may be changed only while easy exit is already off and no move is running, and not together with
  // enabled: true in the same set.
  f.parseSet = (msg) => {
    if (msg.enabled === true) {
      checkComfort();
      if (comfort) return { error: COMFORT_ON };
    }
    const parsed = parseSet(msg);
    if (parsed.error) return parsed;
    if (msg.shadow !== undefined) {
      const current = section.shadow !== false;
      const changing = msg.shadow !== current;
      if (changing) {
        if (msg.enabled === true) return { error: 'shadow can be changed only while easy exit is off, not with enabled true' };
        if (section.enabled !== false || (state && state.motion)) {
          return { error: 'shadow can be changed only while easy exit is off and no move is running' };
        }
      }
    }
    return parsed;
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
      returnIfMoved: sec.returnIfMoved, shadow: sec.shadow !== false };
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
  f.apply = (sec, prev) => {
    const now = clock.mono();
    const wantShadow = sec.shadow !== false;
    const first = !initialized;
    const changed = !first && prev && ((prev.shadow !== false) !== wantShadow);
    section = sec;
    master = true;
    if (first || changed) {
      if (!first && changed) {
        clearTimer();
        coreWakeAt = null;
        if (shadowLogger) shadowLogger.setBuffering(false);
        shadowMoving = false;
        move = null;
        jobSeq = {};
      }
      if (changed && !wantShadow) deleteShadowState();
      shadowMode = wantShadow;
      initCore(sec, now);
      initialized = true;
      if (changed) {
        log('easy exit: shadow mode ' + (shadowMode ? 'on' : 'off'));
        if (shadowMode && shadowLogger) shadowEntry('shadow mode on', now);
      }
    }
    if (shadowMode && sec.enabled === true && !logStarted) {
      ensureShadowLog();
      shadowEntry('service start', now);
      logStarted = true;
    }
    let feedComfort = false;
    if (!poll && opts.comfortFile) {
      comfort = comfortEasyExitOn(opts.comfortFile);
      if (comfort) log('easy exit: Comfort\'s easy exit is on (' + opts.comfortFile + '): ours is disabled');
      poll = setInterval(checkComfort, opts.comfortPollMs || COMFORT_POLL_MS);
      feedComfort = true;
    }
    if ((first || changed) && opts.comfortFile) feedComfort = true;
    if (feedComfort) feed({ kind: 'comfort', on: comfort });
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
