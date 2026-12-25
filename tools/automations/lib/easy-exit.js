// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: the easyExit feature module (the interface: lib/backend.js). The shell around easy exit's
// pure core (lib/easy-exit/core.js): it runs the car helper (lib/helper.js HelperRunner, its stdout piped), feeds
// the core every helper line, the helper's start and end, the settings and ticks, each with its wall-clock,
// monotonic and boot time (/proc/uptime), and carries out what the core says: lines to the helper, the state to persist, the status for
// the app, log lines, and when to tick next. The persisted state (opts.stateFile) is written atomically (temp file,
// fsync, rename) only when the core says so, deleted when it says null, and handed to the core at start, which
// restores Out from it without moving anything. While the master switch is on it also reads Comfort's easy exit
// setting (opts.comfortFile, every opts.comfortPollMs) and tells the core when it changes: while it is on,
// ours is Disabled, its car helper stopped, and switching ours on is refused.
//
// Two seats: the driver's settings stay at the top level of the section; the passenger's are nested
// in `passenger` (enabled off by default, exitMode, moveBack, saveAllAxes, exitPosition, rearBlock, returnIfMoved);
// shadow stays shared. A passenger part loaded without its own rearBlock or returnIfMoved takes the top-level value. Either seat can be on alone; the helper runs while either is on. The state for the app
// carries both seats' settings, status and detail; saveExitPosition takes a seat ("driver" by default, or
// "passenger"). State files from the current version load as the driver's with the passenger off; an invalid
// passenger part falls back safely to off. Writes never happen during a move of either seat.
//
// Shadow mode (easyExit.shadow, default false; lib/easy-exit/shadow.js): every line the core sends goes through one
// place here, sendLine: only sub lines and exact gateway calls to a seat that is on (or switched off while a move
// of its still ends) for a position read or either session reach the helper; motor jobs and STOPs of both seats
// are answered by pure virtual seats, everything else
// is blocked and logged. A seat switched off while a move of its still runs keeps passing its reads and session
// close until that move has ended; a seat that was never on blocks everything (nothing reaches 0x6E). Position
// answers get that seat's virtual offset added before the core sees them. saveExitPosition's patch is built from
// the settings as they are when the seat's answer comes, so a change made while it reads is not put back. The
// core's persisted state and both virtual offsets live together in easy-exit-shadow.json (never the real
// easy-exit.json). Both modes write the same decision log (easy-exit.log, lib/easy-exit/decision-log.js); live
// mode logs what it actually sent without letting logging delay or change the car helper. Shadow mode has its own
// state and its own core initialisation; switching modes re-initialises the core from the right file. A start or a
// switch into live mode deletes the shadow state file, so a later shadow mode starts clean. Node 8 compatible.
'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const HelperRunner = require('./helper').HelperRunner;
const settingsLib = require('./settings');
const core = require('./easy-exit/core');
const protocol = require('./easy-exit/protocol');
const shadowLib = require('./easy-exit/shadow');
const decisionLogLib = require('./easy-exit/decision-log');

const NAME = 'easyExit';
// Settings version 3 (easy exit added): a file from before reads as easy exit off.
const SINCE = 3;
// Settings version 4: a file from before reads shadow as off, whatever it holds.
const SHADOW_KEPT_SINCE = 4;
const STOP_WAIT_MS = 5000;   // the longest wait for a STOP to be answered (and confirmed) before the helper is stopped
const COMFORT_POLL_MS = 2000;
const UPTIME = '/proc/uptime';
const COMFORT_ON = 'Comfort\'s easy exit is on';

// The section:
//   enabled       bool, default off
//   exitMode      'automatic' (default: fore-aft back by moveBack) | 'fixed' (to exitPosition, fore-aft never forward)
//   moveBack      'little' | 'medium' (default) | 'max': 100, 200, 250 counts (lib/easy-exit/core.js MOVE_BACK)
//   saveAllAxes   bool, default off: "save current position" stores fore-aft and height, or all four axes
//   exitPosition  { SLV, SHV[, LNV, SNV] } (hall counts) | null: set only by saveExitPosition, from the seat
//   passenger     { enabled (default off), exitMode, moveBack, saveAllAxes, exitPosition, rearBlock, returnIfMoved }
//                 (the same for the passenger seat; its enabled also requires the file's version to be 3 or newer;
//                 its rearBlock and returnIfMoved, when missing, start from the top-level values as loaded)
//   rearBlock     bool, default on: the driver's "Disabled with rear passengers": the rear-left belt
//                 buckled skips the driver's exit, and a buckle during it stops it
//   returnIfMoved bool, default on: the driver's "Return even if the seat was moved": off, the seat moved while
//                 out (or by the seat switch during the return) stays where it was put; the driver's seat switch is
//                 the car's own 0xb512 0x8017 signal or the position fallback (lib/easy-exit/signals.js, motion.js)
//   shadow        bool, default off: true keeps every motor command away from the real car and logs what easy exit
//                 would do; only exactly true in a version-4 or newer file (missing, non-boolean, older or broken
//                 files mean false). Set only over the protocol, for watching a change on the car without motion
const EXIT_MODES = ['fixed', 'automatic'];
const MOVE_BACKS = Object.keys(core.MOVE_BACK);
const AXES = ['SLV', 'SHV', 'LNV', 'SNV'];
const SAVED_AXES = ['SLV', 'SHV'];
const SEATS = ['driver', 'passenger'];

function validPosition(p) {
  return !!p && typeof p === 'object' && !Array.isArray(p) && p.SLV !== undefined && Object.keys(p).every((a) =>
    AXES.indexOf(a) >= 0 && typeof p[a] === 'number' && p[a] % 1 === 0 && p[a] >= 8192 && p[a] <= 57344);
}

// The passenger's part: valid fields only; any invalid value falls back safely to the whole part off (the
// defaults), so a broken passenger part never turns the seat on. A missing rearBlock or returnIfMoved (and the
// fallback) takes top's, the section's top-level values as loaded.
function loadPassenger(raw, fileVersion, top) {
  const off = { enabled: false, exitMode: 'automatic', moveBack: core.DEFAULT_MOVE_BACK, saveAllAxes: false, exitPosition: null,
    rearBlock: top.rearBlock !== false, returnIfMoved: top.returnIfMoved !== false };
  if (raw === undefined) return off;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return off;
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') return off;
  if (raw.exitMode !== undefined && EXIT_MODES.indexOf(raw.exitMode) < 0) return off;
  if (raw.moveBack !== undefined && MOVE_BACKS.indexOf(raw.moveBack) < 0) return off;
  if (['saveAllAxes', 'rearBlock', 'returnIfMoved'].some((k) => raw[k] !== undefined && typeof raw[k] !== 'boolean')) return off;
  if (raw.exitPosition !== undefined && raw.exitPosition !== null && !validPosition(raw.exitPosition)) return off;
  return {
    enabled: fileVersion >= SINCE && raw.enabled === true,
    exitMode: raw.exitMode !== undefined ? raw.exitMode : 'automatic',
    moveBack: raw.moveBack !== undefined ? raw.moveBack : core.DEFAULT_MOVE_BACK,
    saveAllAxes: raw.saveAllAxes === true,
    exitPosition: raw.exitPosition ? raw.exitPosition : null,
    rearBlock: raw.rearBlock !== undefined ? raw.rearBlock : off.rearBlock,
    returnIfMoved: raw.returnIfMoved !== undefined ? raw.returnIfMoved : off.returnIfMoved
  };
}

// note(text), when given, logs that an older file's saved shadow true was read as off.
function loadSettings(raw, fileVersion, note) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const kept = fileVersion >= SHADOW_KEPT_SINCE;
  if (!kept && r.shadow === true && note) note('easy exit shadow mode turned off');
  r.shadow = kept && r.shadow === true;
  r.enabled = fileVersion >= SINCE && r.enabled === true;
  if (EXIT_MODES.indexOf(r.exitMode) < 0) r.exitMode = 'automatic';
  if (MOVE_BACKS.indexOf(r.moveBack) < 0) r.moveBack = core.DEFAULT_MOVE_BACK;
  r.saveAllAxes = r.saveAllAxes === true;
  r.rearBlock = r.rearBlock !== false;
  r.returnIfMoved = r.returnIfMoved !== false;
  if (!validPosition(r.exitPosition)) r.exitPosition = null;
  r.passenger = loadPassenger(r.passenger, fileVersion, r);
  return r;
}

const BOOLEANS = ['saveAllAxes', 'rearBlock', 'returnIfMoved', 'shadow'];
const PASSENGER_KEYS = ['enabled', 'exitMode', 'moveBack', 'saveAllAxes', 'rearBlock', 'returnIfMoved', 'exitPosition'];
const PASSENGER_BOOLEANS = ['enabled', 'saveAllAxes', 'rearBlock', 'returnIfMoved'];

function passengerEnabled(sec) { return !!(sec && sec.passenger && sec.passenger.enabled === true); }

function parseSet(msg, current) {
  const why = settingsLib.notOneOf(msg, 'exitMode', EXIT_MODES) || settingsLib.notOneOf(msg, 'moveBack', MOVE_BACKS) ||
    BOOLEANS.map((k) => settingsLib.notBoolean(msg, k)).filter(Boolean)[0] ||
    (msg.exitPosition !== undefined ? 'exitPosition is saved from the seat (saveExitPosition), not set' : '');
  if (why) return { error: why };
  const patch = {};
  ['exitMode', 'moveBack'].concat(BOOLEANS).forEach((k) => { if (msg[k] !== undefined) patch[k] = msg[k]; });
  if (msg.passenger !== undefined) {
    const p = msg.passenger;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { error: 'passenger must be an object' };
    const unknown = Object.keys(p).filter((k) => PASSENGER_KEYS.indexOf(k) < 0);
    if (unknown.length) return { error: 'passenger takes only ' + PASSENGER_KEYS.filter((k) => k !== 'exitPosition').join(', ') + ' (not ' + unknown.join(', ') + ')' };
    if (p.exitPosition !== undefined) return { error: 'passenger.exitPosition is saved from the seat (saveExitPosition), not set' };
    const pwhy = settingsLib.notBoolean(p, 'enabled') || settingsLib.notOneOf(p, 'exitMode', EXIT_MODES) ||
      settingsLib.notOneOf(p, 'moveBack', MOVE_BACKS) || PASSENGER_BOOLEANS.map((k) => settingsLib.notBoolean(p, k)).filter(Boolean)[0];
    if (pwhy) return { error: 'passenger.' + pwhy };
    const pPatch = {};
    ['exitMode', 'moveBack'].concat(PASSENGER_BOOLEANS).forEach((k) => { if (p[k] !== undefined) pPatch[k] = p[k]; });
    if (Object.keys(pPatch).length) {
      const cur = current && current.passenger ? current.passenger : loadPassenger(undefined, SINCE, current || {});
      patch.passenger = Object.assign({}, cur, pPatch);
    }
  }
  return { patch: patch };
}

// Comfort's easy exit setting (the README here,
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
// ms since boot, counting the unit's sleeps (the monotonic clock pauses across them): /proc/uptime's first number
function bootNow() {
  const s = parseFloat(fs.readFileSync(UPTIME, 'utf8'));
  if (!isFinite(s)) throw new Error('no number');
  return Math.round(s * 1000);
}

// opts: { helper (path), args, env, stateFile, shadowStateFile, logFile, version, comfortFile, comfortPollMs,
//         timing, log, clock: { wall(), mono(), boot() } (tests; boot may throw, or be left out) }
function createEasyExit(opts) {
  const f = new EventEmitter();
  const userLog = opts.log || function () {};
  function log(s) { try { userLog(s); } catch (e) { /* logging must never break easy exit */ } }
  const clock = opts.clock || { wall: () => Date.now(), mono: monoNow, boot: bootNow };
  // the boot clock is read with every input; where it can't be read at the start, never again (the core then tells a
  // sleep by the wall clock)
  let bootOk = false;
  if (clock.boot) {
    try { clock.boot(); bootOk = true; }
    catch (e) { log('easy exit: ' + UPTIME + ' can\'t be read (' + e.message + '): a sleep is told by the wall clock'); }
  }
  function bootRead() {
    if (!bootOk) return undefined;
    try { return clock.boot(); } catch (e) { return undefined; }
  }
  const helper = new HelperRunner({ cmd: opts.helper, args: opts.args || [], env: opts.env, log: log, timing: opts.timing,
    stdout: true });
  const realStateFile = opts.stateFile;
  const shadowStateFile = opts.shadowStateFile || path.join(path.dirname(opts.stateFile), 'easy-exit-shadow.json');
  const decisionLogFile = opts.logFile || path.join(path.dirname(opts.stateFile), 'easy-exit.log');
  const serviceVersion = opts.version || '';
  let state = core.init(Object.assign({}, opts.core, { saved: null }));
  let initialized = false;
  let shadowMode = false;
  let shadowSt = null;
  let decisionLog = null;
  let signalTracker = null;
  let logStarted = false;
  let helperUp = false;
  let coreWakeAt = null;
  let timer = null;
  let draining = false;
  const moveLog = { driver: null, passenger: null };   // seat -> { kind, startLogged, startReal }
  const jobSeq = {};           // "<seat>:<axis>" -> { dir, count, status }
  const lastRealPositions = { driver: null, passenger: null };
  let lastLoggedStatus = null;
  let lastLoggedPStatus = null;
  let status = { status: 'off', detail: '' };
  let pstatus = { status: 'off', detail: '' };
  let section = { enabled: false, shadow: false, passenger: { enabled: false } };
  let master = false;
  let comfort = false;   // Comfort's easy exit is on, as last read
  let poll = null;
  let nextSave = 1;
  const saving = {};   // save-position id -> { cb, seat, allAxes, sec }
  const idleWaiters = [];   // whenIdle's callbacks, called by feed once no move runs

  function clearTimer() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  function decisionEntry(text) {
    if (!decisionLog) return;
    try { decisionLog.write(text); } catch (e) { /* a log line must never break easy exit */ }
  }
  function seatEntry(seat, text) { return seat === 'passenger' ? 'passenger: ' + text : text; }

  function decisionBuffering(on) {
    if (!decisionLog) return;
    try { decisionLog.setBuffering(on); } catch (e) { /* a log line must never break easy exit */ }
  }

  function ensureDecisionLog() {
    if (!decisionLog) {
      try { decisionLog = new decisionLogLib.DecisionLog({ file: decisionLogFile, now: clock.wall, log: log }); }
      catch (e) { decisionLog = null; }
    }
    if (!signalTracker) {
      try { signalTracker = new decisionLogLib.SignalTracker(); }
      catch (e) { signalTracker = null; }
    }
  }

  function modeName() { return shadowMode ? 'shadow' : 'live'; }
  function serviceStartText() {
    return 'service start mode ' + modeName() + (serviceVersion ? ' version ' + serviceVersion : '');
  }

  function shadowWriteFail(now, e) {
    log('easy exit: cannot write ' + shadowStateFile + ': ' + e.message);
    decisionEntry('shadow state write failed: ' + e.message);
  }

  function deleteShadowState() {
    try { fs.unlinkSync(shadowStateFile); } catch (e) {
      if (e.code !== 'ENOENT') log('easy exit: cannot delete ' + shadowStateFile + ': ' + e.message);
    }
  }

  function initCore(sec, now) {
    const shadow = sec.shadow === true;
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
    shadowSt = shadow ? shadowLib.init({ offset: offset, now: now,
      seats: shadowSeats() }) : null;
    if (state.sitting) {
      log('easy exit: restored out (sitting at ' + JSON.stringify(state.sitting) + '); the seat\'s position is checked first');
    }
    if (state.passenger && state.passenger.sitting) {
      log('easy exit: restored passenger out (sitting at ' + JSON.stringify(state.passenger.sitting) + '); waits for a return event');
    }
    lastLoggedStatus = null;
    lastLoggedPStatus = null;
    lastRealPositions.driver = null;
    lastRealPositions.passenger = null;
  }

  // Shadow mode's seat allowlist: a seat that is on passes its reads and sessions at once. A seat that was switched
  // off while a move of its still runs keeps passing them until that move has ended (the move's confirming reads
  // and session close); a never-on seat stays blocked (nothing reaches its module).
  function shadowSeats() {
    const driverMoving = !!(state && state.motion);
    const passMoving = !!(state && state.passenger && state.passenger.motion);
    return { driver: section.enabled === true || driverMoving, passenger: passengerEnabled(section) || passMoving };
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
    if (!r || !r.uds || r.uds.length < 3) return null;
    const seat = r.unit === protocol.DRIVER_SEAT ? 'driver' : r.unit === protocol.PASSENGER_SEAT ? 'passenger' : null;
    if (!seat) return null;
    if (r.uds[0] !== 0x62 || r.uds[1] !== 0xd7 || r.uds[2] !== 0x02) return null;
    const pos = protocol.parsePositions(r.uds);
    return protocol.AXES.every((a) => pos[a] !== undefined) ? { seat: seat, pos: pos } : null;
  }

  function dirName(axis, dir) {
    if (axis === 'SLV') return dir === protocol.PLUS ? 'forward' : 'rearward';
    return dir === protocol.PLUS ? 'plus' : 'minus';
  }

  function closeJobSeq(seq, axis, seat) {
    if (seq && seq.count > 1) {
      decisionEntry(seatEntry(seat, 'motor job ' + axis + ' ' + dirName(axis, seq.dir) + ' (' + (seq.dir === protocol.PLUS ? '+' : '-') +
        ') ' + seq.status + ' repeated ' + (seq.count - 1) + ' more time' + (seq.count > 2 ? 's' : '') + ' (' +
        seq.count + ' sends)'));
    }
  }

  // The real position (and, in shadow mode, the virtual one) of one seat's axis for a motor or STOP entry.
  function axisPos(seat, axis, now) {
    let s = '';
    const realPos = lastRealPositions[seat];
    if (realPos) {
      s += ' real ' + realPos[axis];
      if (shadowMode && shadowSt) {
        try {
          const off = shadowLib.offsetAt(shadowSt, now, seat);
          const virt = posWithOffset(realPos, off);
          if (virt) s += ' virtual ' + virt[axis];
        } catch (e) { /* logging only */ }
      }
    }
    return s;
  }

  function logJob(res, statusText, now) {
    const seat = res.seat || 'driver';
    const ax = res.axis;
    const key = seat + ':' + ax;
    const seq = jobSeq[key];
    if (seq && seq.dir === res.dir && seq.status === statusText) { seq.count++; return; }
    if (seq) closeJobSeq(seq, ax, seat);
    decisionEntry(seatEntry(seat, 'motor job ' + ax + ' ' + dirName(ax, res.dir) + ' (' + (res.dir === protocol.PLUS ? '+' : '-') + ') ' +
      statusText + ' start' + axisPos(seat, ax, now)));
    jobSeq[key] = { dir: res.dir, count: 1, status: statusText, seat: seat };
  }

  function logStop(res, statusText, now) {
    const seat = res.seat || 'driver';
    const ax = res.axis;
    const key = seat + ':' + ax;
    const seq = jobSeq[key];
    const at = axisPos(seat, ax, now);
    if (seq) {
      closeJobSeq(seq, ax, seat);
      decisionEntry(seatEntry(seat, 'motor job ' + ax + ' ' + dirName(ax, seq.dir) + ' (' + (seq.dir === protocol.PLUS ? '+' : '-') + ') ' +
        statusText + ' STOP at' + at));
      delete jobSeq[key];
    } else {
      decisionEntry(seatEntry(seat, 'motor STOP ' + ax + ' ' + statusText + ' at' + at));
    }
  }

  // The ONLY place a line goes to the helper. In shadow mode lib/easy-exit/shadow.js is the allowlist: pass lines go
  // on, job/stop lines are answered by the virtual seat, everything else is blocked, logged and answered with error.
  // While the helper is down, motor jobs and STOPs are dropped, logged and not synthesised (like live mode). In live
  // mode the line goes to the helper before anything is logged.
  function sendLine(line, now) {
    if (shadowMode) {
      if (!shadowSt) {
        log('easy exit: shadow mode blocked a line before start: ' + line);
        return;
      }
      const res = shadowLib.send(shadowSt, line, now, !helperUp);
      if (!res.allow) {
        if (res.action === 'job') {
          if (res.dropped) {
            log('easy exit: helper not running, dropped: ' + line);
            logJob(res, 'not sent: helper down', now);
          } else logJob(res, 'would send', now);
        } else if (res.action === 'stop') {
          if (res.dropped) {
            log('easy exit: helper not running, dropped: ' + line);
            logStop(res, 'not sent: helper down', now);
          } else logStop(res, 'would send', now);
        } else {
          log('easy exit: shadow mode blocked an unknown line: ' + line + ' (' + res.why + ')');
          decisionEntry('blocked line: ' + line + ' (' + res.why + ')');
        }
        return;
      }
      if (!helper.send(line)) log('easy exit: helper not running, dropped: ' + line);
      return;
    }
    const sent = helper.send(line);
    if (!sent) log('easy exit: helper not running, dropped: ' + line);
    try {
      const c = shadowLib.classify(line);
      const statusText = sent ? 'sent' : 'not sent: helper down';
      if (!c.allow && c.kind === 'job') logJob(c, statusText, now);
      else if (!c.allow && c.kind === 'stop') logStop(c, statusText, now);
    } catch (e) { /* logging only */ }
  }

  function startMoveLog(seat, kind) {
    moveLog[seat] = { kind: kind || 'move', startLogged: false, startReal: null };
    decisionBuffering(true);
  }

  function finishMoveLog(seat, now) {
    Object.keys(jobSeq).forEach((key) => {
      if (key.indexOf(seat + ':') !== 0) return;
      const ax = key.slice(seat.length + 1);
      closeJobSeq(jobSeq[key], ax, seat);
      delete jobSeq[key];
    });
    const move = moveLog[seat];
    if (move) {
      if (!move.startLogged) decisionEntry(seatEntry(seat, 'move ' + move.kind + ' start real position unknown'));
      const realPos = lastRealPositions[seat];
      const real = move.startLogged ? realPos : null;
      let text = 'move ' + move.kind + ' end' + (real ? ' real position ' + JSON.stringify(real) : ' real position unknown');
      if (real && shadowMode && shadowSt) {
        try {
          const off = shadowLib.offsetAt(shadowSt, now, seat);
          const virt = posWithOffset(real, off);
          if (virt) text += ' virtual position ' + JSON.stringify(virt);
        } catch (e) { /* logging only */ }
      }
      decisionEntry(seatEntry(seat, text));
    }
    moveLog[seat] = null;
    decisionBuffering(!!(moveLog.driver || moveLog.passenger));
  }

  function anyStateMotion(st) {
    return !!(st && (st.motion || (st.passenger && st.passenger.motion)));
  }

  function effectiveStatus(seat) {
    if (comfort) return { status: 'comfort', detail: '' };
    const on = seat === 'passenger' ? passengerEnabled(section) : section.enabled === true;
    if (!on) return { status: 'off', detail: '' };
    if (helper.failing) return { status: 'error', detail: helper.lastError };
    return seat === 'passenger' ? pstatus : status;
  }

  function logStatus(seat) {
    const s = effectiveStatus(seat || 'driver');
    const key = s.status + (s.detail ? ': ' + s.detail : '');
    if (seat === 'passenger') {
      if (key === lastLoggedPStatus) return;
      lastLoggedPStatus = key;
      decisionEntry('passenger: status ' + key);
    } else {
      if (key === lastLoggedStatus) return;
      lastLoggedStatus = key;
      decisionEntry('status ' + key);
    }
  }

  function persist(value, now) {
    try {
      if (shadowMode) {
        if (shadowSt) {
          if (!value || !value.sitting) shadowLib.resetOffset(shadowSt, now, 'driver');
          if (!value || !value.passenger || !value.passenger.sitting) shadowLib.resetOffset(shadowSt, now, 'passenger');
        }
        const off = shadowSt ? shadowLib.offsetAt(shadowSt, now, 'driver') : { SLV: 0, SHV: 0, LNV: 0, SNV: 0 };
        if (shadowSt) {
          const pOff = shadowLib.offsetAt(shadowSt, now, 'passenger');
          const pOn = passengerEnabled(section);
          const pMoved = Object.keys(pOff).some((k) => pOff[k] !== 0);
          if (pOn || pMoved) off.passenger = pOff;
        }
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
    input.boot = bootRead();
    const beforeMoving = { driver: !!state.motion, passenger: !!(state.passenger && state.passenger.motion) };
    const r = core.step(state, input);
    state = r.state;
    if (shadowSt) shadowSt.seats = shadowSeats();
    const out = r.out;
    const afterMoving = { driver: !!state.motion, passenger: !!(state.passenger && state.passenger.motion) };
    const starting = SEATS.filter((seat) => afterMoving[seat] && !beforeMoving[seat]);
    const ending = SEATS.filter((seat) => beforeMoving[seat] && !afterMoving[seat]);
    if (starting.length) {
      starting.forEach((seat) => {
        const kind = seat === 'driver' ? state.moving : (state.passenger && state.passenger.moving);
        startMoveLog(seat, kind);
      });
    } else if (ending.length) decisionBuffering(true);
    out.helper.forEach((line) => sendLine(line, now));
    out.log.forEach((l) => {
      log('easy exit: ' + l);
      decisionEntry('core: ' + l);
    });
    if (out.persist !== undefined) persist(out.persist, now);
    out.saved.forEach((a) => {
      const entry = saving[a.id];
      delete saving[a.id];
      if (!entry) return;
      if (!a.ok) { entry.cb(a.why); return; }
      const off = shadowMode && shadowSt ? shadowLib.offsetAt(shadowSt, now, a.seat || entry.seat) : null;
      const pos = {};
      (entry.allAxes ? AXES : SAVED_AXES).forEach((x) => {
        pos[x] = off ? a.position[x] - off[x] : a.position[x];
      });
      const seat = a.seat || entry.seat;
      log('easy exit: ' + (seat === 'passenger' ? 'passenger exit position saved: ' : 'exit position saved: ') + JSON.stringify(pos));
      if (seat === 'passenger') {
        // F: build the patch from the settings as they are when the answer comes (not as they were when asked):
        // a change made while the seat was being read (e.g. switched off) must not be put back.
        const cur = section.passenger && typeof section.passenger === 'object' ? section.passenger : {};
        entry.cb(null, { passenger: Object.assign({}, cur, { exitPosition: pos }) });
      } else {
        entry.cb(null, { exitPosition: pos });
      }
    });
    coreWakeAt = out.wakeAt;
    const was = JSON.stringify([status, pstatus]);
    status = out.status;
    pstatus = out.passengerStatus || { status: 'off', detail: '' };
    if (status.status !== 'starting' && helper.phase === 'starting') helper.markActive();
    if (JSON.stringify([status, pstatus]) !== was) {
      logStatus('driver');
      logStatus('passenger');
      f.emit('change');
    }
    ending.forEach((seat) => finishMoveLog(seat, now));
    schedule();
    if (idleWaiters.length && !anyStateMotion(state)) idleWaiters.splice(0).forEach((w) => w());
  }

  // Calls cb once no move runs (either seat's STOP has been answered), or after STOP_WAIT_MS at most: the helper
  // must stay up to carry the STOP.
  function whenIdle(cb) {
    if (!anyStateMotion(state) || !helper.child) { cb(); return; }
    let done = false;
    const once = () => { if (!done) { done = true; clearTimeout(t); cb(); } };
    const t = setTimeout(() => { log('easy exit: the move did not end in time; stopping the helper anyway'); once(); }, STOP_WAIT_MS);
    idleWaiters.push(once);
  }

  helper.on('up', () => {
    const now = clock.mono();
    helperUp = true;
    if (shadowMode && shadowSt) shadowLib.helperDown(shadowSt, now);
    feed({ kind: 'helper', up: true });
  });
  helper.on('down', () => {
    const now = clock.mono();
    helperUp = false;
    if (shadowMode && shadowSt) shadowLib.helperDown(shadowSt, now);
    decisionEntry('helper down');
    feed({ kind: 'helper', up: false });
  });
  helper.on('out', (line) => {
    const now = clock.mono();
    if (signalTracker) {
      try { signalTracker.update(line).forEach((s) => decisionEntry(s)); } catch (e) { /* logging only */ }
    }
    const real = realPositionOf(line);
    if (real) {
      lastRealPositions[real.seat] = real.pos;
      const move = moveLog[real.seat];
      if (move && !move.startLogged) {
        let text = 'move ' + move.kind + ' start real position ' + JSON.stringify(real.pos);
        if (shadowMode && shadowSt) {
          try {
            const off = shadowLib.offsetAt(shadowSt, now, real.seat);
            const virt = posWithOffset(real.pos, off);
            if (virt) text += ' virtual position ' + JSON.stringify(virt);
          } catch (e) { /* logging only */ }
        }
        decisionEntry(seatEntry(real.seat, text));
        move.startLogged = true;
        move.startReal = real.pos;
      }
    }
    const outgoing = shadowMode && shadowSt ? shadowLib.transformLine(shadowSt, line, now) : line;
    feed({ kind: 'line', line: outgoing });
  });
  helper.on('change', () => {
    logStatus('driver');
    logStatus('passenger');
    f.emit('change');
  });

  function settings() { feed({ kind: 'settings', settings: section, master: master }); }

  // The car helper runs while either seat is on, the master switch is on and Comfort's easy exit is off; a move
  // still running gets its STOP answered first.
  function wanted() { return master && (section.enabled === true || passengerEnabled(section)) && !comfort; }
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
  // Switching ours on is refused while Comfort's easy exit is on (read afresh).
  // Shadow may be changed only while easy exit is already off for both seats and no move is running, and not
  // together with enabled or passenger.enabled true in the same set.
  f.parseSet = (msg) => {
    const wantsOn = msg.enabled === true || (msg.passenger && msg.passenger.enabled === true);
    if (wantsOn) {
      checkComfort();
      if (comfort) return { error: COMFORT_ON };
    }
    const parsed = parseSet(msg, section);
    if (parsed.error) return parsed;
    if (msg.shadow !== undefined) {
      const current = section.shadow === true;
      const changing = msg.shadow !== current;
      if (changing) {
        if (wantsOn) return { error: 'shadow can be changed only while easy exit is off, not with enabled true' };
        if (section.enabled !== false || passengerEnabled(section) || anyStateMotion(state)) {
          return { error: 'shadow can be changed only while easy exit is off (both seats) and no move is running' };
        }
      }
    }
    return parsed;
  };
  // The status: the core's, except comfort and off (read here, also while the helper is stopped) and error: the car
  // helper keeps failing (lib/helper.js: three failed runs in a row before the car confirmed its subscriptions, or a
  // missing binary; detail its exit code and last stderr line), which the core can't see
  // (docs/automations-protocol.md, easyExit.status). The passenger's part is nested.
  f.state = (sec) => {
    let s = status;
    if (comfort) s = { status: 'comfort', detail: '' };
    else if (!sec.enabled) s = { status: 'off', detail: '' };
    else if (helper.failing) s = { status: 'error', detail: helper.lastError };
    let ps = pstatus;
    const psec = sec.passenger || {};
    if (comfort) ps = { status: 'comfort', detail: '' };
    else if (psec.enabled !== true) ps = { status: 'off', detail: '' };
    else if (helper.failing) ps = { status: 'error', detail: helper.lastError };
    return { enabled: sec.enabled, status: s.status, detail: s.detail, exitMode: sec.exitMode, moveBack: sec.moveBack,
      saveAllAxes: sec.saveAllAxes, exitPosition: sec.exitPosition, rearBlock: sec.rearBlock,
      returnIfMoved: sec.returnIfMoved, shadow: sec.shadow === true,
      passenger: { enabled: psec.enabled === true, status: ps.status, detail: ps.detail,
        exitMode: psec.exitMode || 'automatic', moveBack: psec.moveBack || core.DEFAULT_MOVE_BACK,
        saveAllAxes: psec.saveAllAxes === true, exitPosition: psec.exitPosition || null,
        rearBlock: (typeof psec.rearBlock === 'boolean' ? psec.rearBlock : sec.rearBlock) !== false,
        returnIfMoved: (typeof psec.returnIfMoved === 'boolean' ? psec.returnIfMoved : sec.returnIfMoved) !== false } };
  };
  // "Save current position as exit position" (lib/backend.js commands): reads the seat (msg.seat: driver, the
  // default, or passenger), then cb(null, patch) with fore-aft and height, or all four axes with that seat's
  // saveAllAxes; cb(why) when it can't.
  f.commands = {
    saveExitPosition: (sec, cb, msg) => {
      const seat = msg && msg.seat !== undefined ? msg.seat : 'driver';
      if (SEATS.indexOf(seat) < 0) { cb('unknown seat'); return; }
      const p = seat === 'passenger' ? sec.passenger : sec;
      if (!p || p.enabled !== true) { cb(seat === 'passenger' ? 'passenger easy exit is off' : 'easy exit is off'); return; }
      const id = String(nextSave++);
      saving[id] = { cb: cb, seat: seat, allAxes: p.saveAllAxes === true };
      feed({ kind: 'save-position', id: id, seat: seat });
    },
  };
  f.apply = (sec, prev) => {
    const now = clock.mono();
    const wantShadow = sec.shadow === true;
    const first = !initialized;
    const changed = !first && prev && ((prev.shadow === true) !== wantShadow);
    section = sec;
    master = true;
    if (first || changed) {
      if (!first && changed) {
        clearTimer();
        coreWakeAt = null;
        decisionBuffering(false);
        moveLog.driver = null;
        moveLog.passenger = null;
        Object.keys(jobSeq).forEach((k) => { delete jobSeq[k]; });
      }
      if (!wantShadow) deleteShadowState();
      shadowMode = wantShadow;
      initCore(sec, now);
      initialized = true;
      if (changed) {
        log('easy exit: mode ' + modeName());
        ensureDecisionLog();
        decisionEntry('mode ' + modeName());
      }
    }
    if ((sec.enabled === true || passengerEnabled(sec)) && !logStarted) {
      ensureDecisionLog();
      decisionEntry(serviceStartText());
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
  // master off or shutdown: the helper stops once a running move's STOPs are answered, unless the master switch is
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
