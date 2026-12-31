// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit's pure core: signal decoding (signals.js), two seat state machines (here; driver and passenger share
// the code) and the seat motion controllers (motion.js), behind one interface. No clock, no timers, no I/O: every
// input carries its times, every effect is an output. The backend shell (lib/easy-exit.js) owns the helper process,
// the files and the timers, and feeds it. Node 8 compatible. Wire facts: docs/automations-protocol.md.
//
//   init(opts) -> state                       opts: { motion: overrides of motion.js DEFAULTS,
//                                                    saved: what out.persist last gave (the shell's file) }
//   A saved state restores Out without moving anything; one that makes no sense is ignored.
//   step(state, input) -> { state, out }      the state passed in is not changed
//
// The driver's seat state stays at the top level of `state`; the passenger's is `state.passenger`. The saved state
// keeps the driver's keys at the top level and the passenger's in a nested `passenger` object.
//
// input: { kind, wall, mono, boot, ... }  (wall: ms since the epoch; mono: monotonic ms, pauses while the unit
//   sleeps; boot: ms since boot, counting sleeps (/proc/uptime), or undefined where it can't be read)
//   { kind: 'helper', up: true | false }      the helper process started / is gone
//   { kind: 'line', line }                    a line the helper wrote (lib/easy-exit/protocol.js)
//   { kind: 'settings', settings, master }    the feature's settings section and the master switch
//   { kind: 'comfort', on }                   Comfort's easy exit setting: on, ours is Disabled
//   { kind: 'tick' }                          time passed (the shell ticks at out.wakeAt)
//   { kind: 'save-position', id, seat }       read where a seat is now, for "save current position as exit
//                                             position"; the answer comes as out.saved
// out: {
//   helper: [lines]                           lines to the helper, in order
//   persist: undefined | object | null        the state to save (null: delete it); undefined: no change
//   status: { status, detail }                the driver's status for the app
//   passengerStatus: { status, detail }       the passenger's status
//   log: [text]
//   wakeAt: mono ms | null                    when the core wants a tick
//   saved: [{ id, seat, ok, position: { SLV, SHV, LNV, SNV } | why }]   answers to save-position
// }
//
// settings (the feature's section, lib/easy-exit.js): { enabled, exitMode, moveBack, saveAllAxes, exitPosition,
//   rearBlock, passenger: { enabled, exitMode, moveBack, saveAllAxes, exitPosition, rearBlock }, ... }: the top-level
//   rearBlock is the driver's, the passenger's is its own
//
// States, per seat: disabled, idle, exiting, out, returning, fault.
//
// Where each part is:
//   step, the order of checks in one step         step; guard (each step), wakeCheck (sleep and wall-clock step)
//   inputs                                        onHelper, onLine, onSettings, onComfort, onTick, onSavePosition
//   car events (signals.js edges)                 onEdge: switch-off exit, switch-on stops, faults cleared,
//                                                 rear belt memories cleared
//   the exit                                      driverExit, startExit, exitTargets (Fixed / Automatic, MOVE_BACK),
//                                                 rearBlock, rearBlocked, rearBlockedNow, rearCheck
//   the driver's exit on unbuckling, door open    gettingOutCheck, moduleHoldsExit, buckledDuringExit
//   the return                                    onReturnEvent, startReturn, doorWaitCheck, forgetDoorWait, resume,
//                                                 cancelResume, mayRearward
//   a return waiting for the seat module          returnOrWait, moduleWaitCheck (MODULE_WAIT_MS), forgetModuleWait
//   the passenger's triggers                      onPassengerUnbuckled, onPassengerBuckled, passengerBeltLevel,
//                                                 passengerCheck, clearPassengerWait
//   the seat switch and memory buttons            seatSwitchCheck, memoryHeld
//   a backrest fold during a move                 foldCheck
//   a driver profile change                       profileCheck
//   the position read while Out, and a return     armOutCheck (the driver's, back on), armAdjust (a seat adjusted
//   event held for its answer                     with its switch: SWITCH_SETTLE_MS, MEMORY_SETTLE_MS), sendOutCheck,
//                                                 adjustReadAt, outCheckAnswer (MOVED_COUNTS), forgetOut,
//                                                 forgetHeldEvent
//   a move's end                                  moveDone (sitting kept across trips: SITTING_TOLERANCE),
//                                                 movedOut, dropSitting, mayExitAgain, mayReturnAgain, fault
//   status for the app                            status, outHint
//   the saved state                               save, toSave (written only once no move runs), restored, init
//   motion and the gateway                        motion.js, link.js; frames in protocol.js
//
// The saved state's keys and when the file is written: docs/automations-protocol.md, "Saved state".
'use strict';

const P = require('./protocol');
const signals = require('./signals');
const linkLib = require('./link');
const motion = require('./motion');

const SEATS = ['driver', 'passenger'];
// The exit position. Automatic: fore-aft only, back by the level's counts (rearward
// is minus). Fixed: the saved position (settings.exitPosition), fore-aft never forward.
const MOVE_BACK = { little: 100, medium: 200, max: 250 };
const DEFAULT_MOVE_BACK = 'medium';
// A wake from a sleep: the boot clock (/proc/uptime, which counts the sleep) moved this much further than the
// monotonic one, which pauses while the head unit sleeps (workspace car-docs/head-unit.md, "Clocks across a sleep").
// The car steps the wall clock by whole seconds, also with no sleep, so a step of the wall clock alone is no sleep.
// Without the boot clock, the wall clock against the monotonic one tells a sleep (a step then drops the readings too,
// the safe side). A step of the wall clock this large is logged.
const WAKE_JUMP_MS = 1000;
const DOOR_WAIT = 'returns when the door shuts';
const BUCKLE_AGAIN = 'buckle again';   // Out, and unbuckling and buckling is the way back
// An axis further than this from where the exit left it, at a position read while Out, has been moved: the seat
// switch, a memory recall or someone else
const MOVED_COUNTS = 10;
// A seat's switch let go while Out: its position is read this long after, once the motor has coasted (~0.1 s). After
// a memory button the seat module drives the seat by itself after the tap, so its read waits longer, for the drive to
// have begun; either read also waits while the module still moves the seat (MODULE_WAIT_MS at most).
const SWITCH_SETTLE_MS = 500;
const MEMORY_SETTLE_MS = 2000;
// The seat stays exactly where a move left it (car-tested at visit 6: 9 of 10 moves began at exactly the count the
// one before ended at; the other was a memory recall, 5 counts away), but a return may stop a few counts off its
// target (the coast). This much difference between the return's final read and the next exit's first read is read
// noise only, so the seat is untouched; a larger change is the driver moving the seat.
const SITTING_TOLERANCE = 2;
const MAX_FAILURES = 3;   // failed moves in a row before Fault
// The longest a return event waits for the seat module to stop moving the seat by itself (its drive after a
// backrest fold or raise takes about 8 s); still moving then, the event is dropped.
const MODULE_WAIT_MS = 20000;
const REAR_PASSENGER = 'rear passenger';

function validPosition(p) {
  return !!p && typeof p === 'object' && P.AXES.every((a) => p[a] === undefined ||
    (typeof p[a] === 'number' && p[a] % 1 === 0 && p[a] >= 8192 && p[a] <= 57344));
}

// One seat's machine state. Driver: the top level of the state; passenger: state.passenger.
function freshSeat(sitting, out, rearBelt, profile) {
  return {
    phase: 'disabled',
    motion: null,
    moving: null,         // what the running move is: 'exit' | 'return'
    resume: false,        // Out with the rearward rest of a return left for the next standstill
    exitTargets: null,    // where the running exit goes (a try again goes to the same place)
    failures: 0,          // failed moves in a row
    faultWhy: '',
    learned: {},          // speed and coast per axis and direction (lib/easy-exit/motion.js); kept while running
    sitting: sitting || null,  // where the person sat, kept from the exit until the return
    profile: profile === undefined ? null : profile, // driver: the profile number saved with sitting
    profileDrop: false,   // driver: a profile change was heard during a move of this seat; drop sitting at its end
    returned: null,       // the last return that finished: { sitting, pos }; not persisted
    returnedDrop: false,  // memory 1 or 2 was heard during an exit: its `returned` is dropped once that exit ends
    out: out || null,     // where the exit left the seat
    blocked: '',          // why the last switch-off / unbuckling moved nothing or its exit stopped
    rearBelt: rearBelt === true, // the rear belt behind this seat was heard buckled; persisted
    pendingExit: false,   // passenger: an exit is wanted (unbuckled while not standing, or a return stopped by
                          // unbuckling); started only when the belt is heard as exactly 0 and the car stands
    buckleEdge: false,    // passenger: a buckled edge was heard (a new buckle); unbuckled or consumed clears it,
                          // unknown keeps it so a stopped move knows a new buckle came after the unbuckling
    doorWait: false,      // driver: a return event came with the door not shut; returns when it shuts.
                          // Not persisted
    moduleWait: null,     // { since }: a return event came while the seat module moved this seat by itself; returns
                          // once it has stopped, given up after MODULE_WAIT_MS. Not persisted
    // a position read while Out, and a return event held for its answer; not persisted. outCheck: { id, why: 'start'
    // (the driver's Out back after easy exit was off or a start) | 'switch' (a press while Out), sent, wait (sent
    // only once the switch is let go and has settled), releasedAt, memory (a memory button was pressed) }
    outCheck: null,
    outCheckSeq: 0,
    outCheckEvent: null
  };
}

// The saved state: { automatic: true } once gear P has been seen, { rearBelt: true } while the driver's rear-left
// belt is remembered, plus { sitting, out, profile } while Out (profile only with a valid driver sitting
// position and a known number); passenger: { rearBelt, sitting, out } nested. An older file without rearBelt reads as
// not remembered; an older file without profile reads as null; a missing or invalid passenger part restores nothing.
function restored(saved) {
  const r = { automatic: false, rearBelt: false, sitting: null, out: null, profile: null,
    passenger: { rearBelt: false, sitting: null, out: null } };
  if (!saved || typeof saved !== 'object') return r;
  r.automatic = saved.automatic === true;
  r.rearBelt = saved.rearBelt === true;
  if (validPosition(saved.sitting) && saved.sitting.SLV !== undefined) {
    r.sitting = saved.sitting;
    r.out = validPosition(saved.out) ? saved.out : null;
    r.profile = signals.knownProfile(saved.profile) ? saved.profile : null;
  }
  const p = saved.passenger;
  if (p && typeof p === 'object' && !Array.isArray(p)) {
    r.passenger.rearBelt = p.rearBelt === true;
    // only a complete, valid passenger part restores: sitting and out together (or neither)
    if (validPosition(p.sitting) && p.sitting.SLV !== undefined && validPosition(p.out)) {
      r.passenger.sitting = p.sitting;
      r.passenger.out = p.out;
    }
  }
  return r;
}

function seatOf(s, seat) { return seat === 'passenger' ? s.passenger : s; }
function seatUnit(seat) { return P.SEAT_UNIT[seat] || P.DRIVER_SEAT; }
function seatSettings(s, seat) {
  if (seat === 'driver') return s.settings || {};
  const p = s.settings && s.settings.passenger;
  return p && typeof p === 'object' ? p : { enabled: false };
}
function anyMotion(s) { return SEATS.some((seat) => !!seatOf(s, seat).motion); }
function passengerEnabled(s) { return !!(s.settings && s.settings.passenger && s.settings.passenger.enabled === true); }
function logSeat(seat, ctx, text) { ctx.log(seat === 'passenger' ? 'passenger: ' + text : text); }

// Asks for the state to be written: at the end of the step, or once the move that runs then has ended.
function save(s) { s.savePending = true; }

function toSave(s) {
  const v = {};
  if (s.automatic) v.automatic = true;
  if (s.rearBelt) v.rearBelt = true;
  if (s.sitting) { v.sitting = s.sitting; v.out = s.out; if (s.profile !== null) v.profile = s.profile; }
  const p = s.passenger;
  const pv = {};
  if (p.rearBelt) pv.rearBelt = true;
  if (p.sitting) { pv.sitting = p.sitting; pv.out = p.out; }
  if (Object.keys(pv).length) v.passenger = pv;
  return Object.keys(v).length ? v : null;
}

function init(opts) {
  const o = opts || {};
  const saved = restored(o.saved);
  const s = Object.assign({
    opts: { motion: o.motion || null },
    settings: { enabled: false, passenger: { enabled: false } },
    master: true,
    comfort: false,       // Comfort's easy exit is on
    link: linkLib.init(),
    subsLeft: null,       // subscriptions not yet answered; null before the helper is up
    subError: '',
    car: signals.init(),
    clockGap: null,       // wall - mono at the last input: a step of the wall clock (a sleep without bootGap)
    bootGap: null,        // boot - mono at the last input (null: no boot clock): a gain in it is a sleep
    automatic: saved.automatic,       // gear P has ever been seen: an automatic
    automaticSaved: saved.automatic,  // ... and that is on disk
    lastProfile: null,                // the last known driver profile number heard; not persisted
    gettingOut: freshGettingOut(),
    exitOnUnbuckling: false,          // the driver's exit began at gettingOutCheck, not at a switch-off
    exitBuckle: null,                 // the driver's buckle that stopped such an exit: returns once it has ended
    savePending: false                // a write asked for, held until no move runs
  }, freshSeat(saved.sitting, saved.out, saved.rearBelt, saved.profile));
  s.passenger = freshSeat(saved.passenger.sitting, saved.passenger.out, saved.passenger.rearBelt);
  return s;
}

// The driver getting out without switching off (gettingOutCheck), not persisted: whether it holds as heard now, since
// when its exit waits for the seat module (null: it doesn't), and whether it is used up, as at first, until something
// is heard to end it: a start or a wake into it moves nothing. Holding and not used up, its exit waits.
function freshGettingOut() { return { holds: false, waitSince: null, used: true }; }

function enabled(s, seat) { return seatSettings(s, seat).enabled === true && s.master && !s.comfort; }
function linkReady(s) { return s.link.up && s.subsLeft === 0; }

function status(s, seat, now) {
  const d = seatOf(s, seat);
  if (s.comfort && s.master) return { status: 'comfort', detail: '' };
  if (!seatSettings(s, seat).enabled) return { status: 'off', detail: '' };
  if (!s.master) return { status: 'master-off', detail: '' };
  if (!linkReady(s) && d.phase === 'idle') return { status: 'starting', detail: s.subError };
  if (d.phase === 'fault') return { status: 'fault', detail: d.faultWhy };
  if (d.blocked && d.phase === 'idle') return { status: 'blocked', detail: d.blocked };
  if (d.doorWait && d.phase === 'out') return { status: 'out', detail: DOOR_WAIT };
  if (d.blocked && d.phase === 'out') return { status: 'out', detail: d.blocked };
  if (d.phase === 'out' && d.resume) return { status: 'out', detail: 'returns at the next standstill' };
  if (outHint(s, seat, now)) return { status: 'out', detail: BUCKLE_AGAIN };
  // disabled while switched on: a stopped move ending (enable), where it stops
  const map = { idle: 'ready', exiting: 'exiting', out: 'out', returning: 'returning', disabled: 'out' };
  return { status: map[d.phase], detail: '' };
}

// Out with no other detail and nothing new to return it (our service restarted, or the unit
// woke, after the buckle or switch-on): the seat's own belt heard as exactly 1, its own door heard shut, standing
// and for the driver the car on (a remote start doesn't hide it); the passenger's has no car-on
// condition. Called after the other details are ruled out. A level: it changes only what is published.
function outHint(s, seat, now) {
  const d = seatOf(s, seat);
  if (d.phase !== 'out' || d.doorWait || d.moduleWait || d.blocked || d.resume || d.outCheck) return false;
  const belt = seat === 'passenger' ? s.car.beltPS : s.car.beltDR;
  if (belt !== 1 || !signals.doorShut(s.car, seat) || !signals.standing(s.car, now, s.automatic)) return false;
  return seat === 'passenger' || signals.switchedOn(s.car);
}

// The context handed to motion.js for one seat: shared clock and output, and the seat's own rearward check and
// share of the gateway's other-seat traffic.
function seatCtx(s, seat, ctx) {
  const unit = seatUnit(seat);
  const other = seat === 'passenger' ? 'driver' : 'passenger';
  return {
    now: ctx.now, wall: ctx.wall, out: ctx.out, log: ctx.log,
    mayRearward: () => mayRearward(s, ctx, seat),
    queueExtra: (at, urgent) => linkLib.otherWait(s.link, ctx.now, at, unit, !!urgent),
    otherMoving: () => { const od = seatOf(s, other); return !!(od.motion && !od.motion.aborted); },
    shared: ctx.shared,
    stopSoon: ctx.stopSoon
  };
}

// The other seat's earliest planned STOP (a running axis' stopAt) when it is within a round trip from now: link
// holds back this seat's non-urgent request then so it cannot block that STOP in the gateway.
function stopSoonFor(s, unit, now) {
  const otherUnit = unit === P.PASSENGER_SEAT ? P.DRIVER_SEAT : P.PASSENGER_SEAT;
  const seat = otherUnit === P.PASSENGER_SEAT ? 'passenger' : 'driver';
  const d = seatOf(s, seat);
  const m = d.motion;
  if (!m || m.phase !== 'run' || m.aborted) return 0;
  let t = null;
  Object.keys(m.axes).forEach((a) => {
    const x = m.axes[a];
    if (x && x.st === 'run' && x.stopAt !== null && x.stopAt !== undefined) t = t === null ? x.stopAt : Math.min(t, x.stopAt);
  });
  if (t === null) return 0;
  const win = Math.max(200, s.link.rtt || 0);
  if (t > now + win) return 0;
  return t < now ? now : t;
}

function step(prev, input) {
  const s = JSON.parse(JSON.stringify(prev));
  const out = { helper: [], persist: undefined, status: null, passengerStatus: null, log: [], wakeAt: null, saved: [] };
  const ctx = { now: input.mono, wall: input.wall, boot: input.boot, out: out, log: (t) => out.log.push(t) };
  ctx.stopSoon = (unit, now) => stopSoonFor(s, unit, now === undefined ? ctx.now : now);
  // both seats share the gateway while the passenger seat is on, or while a passenger move switched off just now
  // is still ending (one queue until it has ended); with the passenger never on, the driver's requests go out in
  // their own order at once (no pump)
  ctx.shared = passengerEnabled(s) || !!(s.passenger && s.passenger.motion);
  wakeCheck(s, ctx);
  guard(s, ctx);

  if (input.kind === 'settings') onSettings(s, ctx, input);
  else if (input.kind === 'comfort') onComfort(s, ctx, input.on === true);
  else if (input.kind === 'helper') onHelper(s, ctx, input.up);
  else if (input.kind === 'line') onLine(s, ctx, input.line);
  else if (input.kind === 'tick') onTick(s, ctx);
  else if (input.kind === 'save-position') onSavePosition(s, ctx, input.id, input.seat || 'driver');
  guard(s, ctx);
  SEATS.forEach((seat) => enable(s, seat, ctx));
  SEATS.forEach((seat) => sendOutCheck(s, seat, ctx));
  SEATS.forEach((seat) => resume(s, seat, ctx));
  doorWaitCheck(s, ctx);
  SEATS.forEach((seat) => moduleWaitCheck(s, seat, ctx));
  gettingOutCheck(s, ctx);
  passengerCheck(s, ctx);
  linkLib.pump(s.link, ctx);

  // Written only once no move runs (a failed move's try again starts in the step that asked for the write)
  if (s.automatic && !s.automaticSaved) s.savePending = true;
  if (s.savePending && !anyMotion(s)) {
    out.persist = toSave(s);
    s.savePending = false;
    s.automaticSaved = !!(out.persist && out.persist.automatic);
  }
  out.status = status(s, 'driver', ctx.now);
  out.passengerStatus = status(s, 'passenger', ctx.now);
  let w = linkLib.wakeAt(s.link);
  SEATS.forEach((seat) => {
    const d = seatOf(s, seat);
    if (d.motion) w = Math.min(w, motion.wakeAt(d.motion));
    if (d.moduleWait) {
      // when the seat module's quiet time ends, or the wait gives up
      const idle = signals.moduleIdleAt(s.car, seat);
      w = Math.min(w, d.moduleWait.since + MODULE_WAIT_MS);
      if (idle !== null && idle > input.mono) w = Math.min(w, idle);
    }
    const c = d.outCheck;
    if (c && c.wait && !c.sent && c.releasedAt !== null) {
      // when the read after the switch is due
      const at = adjustReadAt(s, seat, c);
      if (at > input.mono) w = Math.min(w, at);
    }
  });
  // while a move runs, the Out hint is shown or the exit on unbuckling waits, a tick when the gear heard last goes
  // stale: standing is lost then without an event
  const stale = signals.staleAt(s.car, s.automatic);
  const hint = out.status.detail === BUCKLE_AGAIN || out.passengerStatus.detail === BUCKLE_AGAIN;
  const waiting = s.gettingOut.holds && !s.gettingOut.used;
  if (waiting) {
    // when the seat module's quiet time ends, or the wait gives up
    const idle = signals.exitIdleAt(s.car);
    w = Math.min(w, s.gettingOut.waitSince + MODULE_WAIT_MS);
    if (idle !== null && idle > input.mono) w = Math.min(w, idle);
  }
  if ((anyMotion(s) || hint || waiting) && stale > input.mono) w = Math.min(w, stale);
  out.wakeAt = w === Infinity ? null : w;
  return { state: s, out: out };
}

// Out with the rearward rest of a return left: it runs at the next standstill (and the rear belt free), the
// seat's door shut. The door opening or that seat's seat switch press cancels the rest (onEdge/guard), until the
// next return event; it never starts while that seat's switch is held.
function resume(s, seat, ctx) {
  const d = seatOf(s, seat);
  if (d.phase !== 'out') d.resume = false;
  if (seat === 'passenger' && d.resume && signals.passengerUnbuckled(s.car)) {
    // Unbuckling cancels the waiting rest and is an unbuckling during the return: the exit waits for standing
    d.resume = false;
    d.pendingExit = true;
    logSeat('passenger', ctx, 'unbuckled during the return: the waiting rest is cancelled, exit once standing');
  }
  if (d.resume && signals.seatHeld(s.car, seat)) { cancelResume(s, seat, ctx); return; }
  if (seat === 'passenger' && d.resume && !signals.passengerBuckled(s.car)) return;   // only with the belt heard 1
  if (!d.resume || d.motion || !linkReady(s) || !mayRearward(s, ctx, seat) || !signals.doorShut(s.car, seat)) return;
  d.resume = false;
  logSeat(seat, ctx, 'standing again: the rest of the return');
  startReturn(s, seat, ctx);
}

// The driver's return event that came with the door not shut, returned when the door is heard shut: the driver
// still heard buckled or the car on; otherwise it is forgotten. Leaving
// Out (a return started by another event, Disabled) forgets it too; a held seat switch or memory button forgets it
// in seatSwitchCheck, before this runs.
function doorWaitCheck(s, ctx) {
  if (!s.doorWait) return;
  if (s.phase !== 'out' || s.motion) { s.doorWait = false; return; }
  if (!linkReady(s) || !signals.doorShut(s.car, 'driver')) return;
  s.doorWait = false;
  if (s.car.beltDR !== 1 && !signals.switchedOn(s.car)) {
    ctx.log('the driver\'s door shut, but the driver is no longer buckled and the car is off: no return');
    return;
  }
  if (signals.seatHeld(s.car, 'driver')) { ctx.log('the driver\'s door shut, the seat switch held: no return'); return; }
  returnOrWait(s, 'driver', ctx, 'the driver\'s door shut after the buckle or switch-on');
}

// A return event whose other conditions hold: the return starts now, or, while the seat module moves this seat by
// itself (its backrest folded, or its own position changed within its quiet time), it waits (moduleWaitCheck).
function returnOrWait(s, seat, ctx, what) {
  const d = seatOf(s, seat);
  if (signals.moduleBusy(s.car, seat, ctx.now)) {
    d.moduleWait = { since: ctx.now };
    logSeat(seat, ctx, what + ': waits for the seat module to stop moving the seat (' +
      (signals.folded(s.car, seat) ? 'the backrest is folded' : 'it moved by itself') + ')');
    return;
  }
  logSeat(seat, ctx, what + ': return');
  startReturn(s, seat, ctx);
}

// A return event waiting for the seat module: once the module has stopped moving the seat, the return starts if the
// event's conditions still hold as heard now (the driver: still buckled or the car on; the
// passenger: still buckled; that seat's door shut, else the driver's door wait; its switch not held); otherwise, or
// after MODULE_WAIT_MS, it is dropped and nothing moves. Leaving Out forgets it (forgetModuleWait for the rest).
function moduleWaitCheck(s, seat, ctx) {
  const d = seatOf(s, seat);
  if (!d.moduleWait) return;
  if (d.phase !== 'out' || d.motion) { d.moduleWait = null; return; }
  if (signals.moduleBusy(s.car, seat, ctx.now)) {
    if (ctx.now - d.moduleWait.since < MODULE_WAIT_MS) return;
    d.moduleWait = null;
    logSeat(seat, ctx, 'the seat module still moves the seat after the return waited ' + MODULE_WAIT_MS / 1000 + ' s: no return');
    return;
  }
  if (!linkReady(s)) return;
  d.moduleWait = null;
  const stopped = 'the seat module has stopped moving the seat';
  if (seat === 'driver' && s.car.beltDR !== 1 && !signals.switchedOn(s.car)) {
    ctx.log(stopped + ', but the driver is no longer buckled and the car is off: no return');
    return;
  }
  if (seat === 'passenger' && !signals.passengerBuckled(s.car)) {
    logSeat(seat, ctx, stopped + ', but the passenger is no longer buckled: no return');
    return;
  }
  if (signals.seatHeld(s.car, seat)) { logSeat(seat, ctx, stopped + ', the seat switch held: no return'); return; }
  if (!signals.doorShut(s.car, seat)) {
    if (seat === 'passenger') { logSeat(seat, ctx, stopped + ', the passenger door not shut: no return'); return; }
    s.doorWait = true;
    ctx.log(stopped + ', the driver\'s door not shut: returns when it shuts');
    return;
  }
  logSeat(seat, ctx, stopped + ': return');
  startReturn(s, seat, ctx);
}

function forgetModuleWait(s, seat, ctx, why) {
  const d = seatOf(s, seat);
  if (!d.moduleWait) return;
  d.moduleWait = null;
  logSeat(seat, ctx, why + ': the return no longer waits for the seat module');
}

// Also drops a return event held for a stopped exit's end, one waiting for the seat module, and, unless keepHeld
// (a seat switch press, which the held read judges), one held for a position read.
function forgetDoorWait(s, ctx, why, keepHeld) {
  forgetModuleWait(s, 'driver', ctx, why);
  if (s.exitBuckle) {
    s.exitBuckle = null;
    ctx.log(why + ': the buckle during the exit is dropped');
  }
  if (!keepHeld) forgetHeldEvent(s, 'driver', ctx, why);
  if (!s.doorWait) return;
  s.doorWait = false;
  ctx.log(why + ': the return no longer waits for the driver\'s door');
}

// Drops a seat's return event held for its position read's answer (outCheckEvent).
function forgetHeldEvent(s, seat, ctx, why) {
  const d = seatOf(s, seat);
  if (!d.outCheckEvent) return;
  d.outCheckEvent = null;
  logSeat(seat, ctx, why + ': the return event held for the position read is dropped');
}

// A seat switch press while Out waits for the rest of a return cancels the rest like the seat's door opening, until
// the next return event (the press itself is judged by armAdjust's read).
function cancelResume(s, seat, ctx) {
  const d = seatOf(s, seat);
  if (!d.resume || d.phase !== 'out') return;
  d.resume = false;
  logSeat(seat, ctx, 'the seat switch: the rest of the return waits for the next return event');
}

// A rearward fore-aft drive is allowed only while the car stands and, with "Disabled with rear passengers" on, the
// rear belt behind this seat isn't heard buckled now. The remembered belt blocks only the exit, not a rearward
// return. The return holds a rearward
// drive otherwise, and finishes it when both hold again.
function mayRearward(s, ctx, seat) {
  return isStanding(s, ctx) && !rearBlockedNow(s, seat);
}

function isStanding(s, ctx) { return signals.standing(s.car, ctx.now, s.automatic); }

// Each seat's own switch signal (0xb512 0x8017 driver, 0xb512 0x8015 passenger: any switch byte 0-3 or byte 9
// held): during a move of that seat it stops at once as the seat switch, in every phase, also after a
// failed move's STOPs (motion.seatSwitch sets aborted and switched: no retry, no Fault count, nothing learned; the
// core's outcome is the same as the position-detected seat switch). While that seat is Out and waits for the rest
// of a return a press cancels the rest (cancelResume), also while driving. A press while that seat is Out with no
// move running is judged by a position read once it is let go (armAdjust); one held on since a move of the seat was
// running counts once that move has ended. A return event held for that read stays held. The held level counts
// too, also first heard held. One seat's switch never stops, blocks or cancels anything of the other seat.
function seatSwitchCheck(s, ctx) {
  SEATS.forEach((seat) => {
    const d = seatOf(s, seat);
    if (!signals.seatHeld(s.car, seat)) return;
    const what = seat === 'driver' && signals.memoryPressed(s.car) ? 'memory ' + s.car.seatMemDR : 'the seat switch';
    if (seat === 'driver') forgetDoorWait(s, ctx, what, true);
    else forgetModuleWait(s, 'passenger', ctx, what);
    if (d.motion) {
      if (d.motion.aborted) return;
      logSeat(seat, ctx, 'the seat switch: stop');
      motion.seatSwitch(d.motion, s.link, seatCtx(s, seat, ctx), 'seat switch');
      return;
    }
    cancelResume(s, seat, ctx);
    if (d.phase === 'out') armAdjust(s, seat, ctx);
  });
}

// A seat's front backrest heard folded (the Check Control message, sent only while the car is on) during any move
// of that seat: it stops as the seat switch does (motion.seatSwitch), whatever "Disabled with rear passengers" says,
// as the seat module then drives the seat itself. The other seat is untouched.
function foldCheck(s, ctx) {
  SEATS.forEach((seat) => {
    const d = seatOf(s, seat);
    if (!d.motion || d.motion.aborted || !signals.folded(s.car, seat)) return;
    logSeat(seat, ctx, 'the backrest folded: stop');
    motion.seatSwitch(d.motion, s.link, seatCtx(s, seat, ctx), 'backrest folded', true);
  });
}

// Memory 1 or 2 moves the driver's seat without easy exit, so the last return's remembered sitting
// position is stale. Drop it; during an exit that has not read its sitting position yet the drop waits for the
// exit's end (moveDone), where the old memory still applies to that exit (the press came after its first read).
// The passenger's byte 9 is only a press (it stops the passenger seat) and never reaches this.
function memoryHeld(s, ctx) {
  if (!s.returned) return;
  if (s.motion && s.moving === 'exit' && !s.sitting) {
    s.returnedDrop = true;
    return;
  }
  ctx.log('memory ' + s.car.seatMemDR + ' pressed: the remembered sitting position is dropped');
  s.returned = null;
  s.returnedDrop = false;
}

// A change of the active driver profile number cancels the return and drops the driver's sitting
// position; the passenger seat is untouched. The number saved at
// the exit's start is compared with the known number heard now: no saved number (or the same) behaves as before.
// A change during a move of the driver's seat aborts it (unless already aborted, as by the door opening: the drop
// still happens at its end); otherwise it drops the sitting position at once and saves. A change also drops the last
// returned position remembered for drift. Numbers other than 0-6 and 10 are not known and change nothing.
function profileCheck(s, ctx) {
  const v = s.car.profile;
  if (!signals.knownProfile(v)) return;
  if (s.lastProfile !== null && v !== s.lastProfile && s.returned) {
    ctx.log('profile changed: the remembered sitting position is dropped');
    s.returned = null;
    s.returnedDrop = false;
  }
  s.lastProfile = v;
  if (s.profile === null || v === s.profile) return;
  ctx.log('driver profile changed (' + s.profile + ' -> ' + v +
    '): the return is cancelled, the sitting position is dropped');
  if (s.motion) {
    if (!s.motion.aborted) motion.abort(s.motion, s.link, seatCtx(s, 'driver', ctx), 'profile changed');
    s.profileDrop = true;
  } else {
    forgetDoorWait(s, ctx, 'the profile change');
    s.resume = false;
    s.sitting = null;
    s.out = null;
    s.profile = null;
    if (s.phase === 'out') s.phase = 'idle';
    save(s);
  }
}

// The driver's Out coming back (Disabled -> Out, a start included) waits for one position read before a return.
function armOutCheck(s, ctx) {
  s.outCheckSeq++;
  s.outCheck = { id: s.outCheckSeq, why: 'start', sent: false, wait: false, releasedAt: null, memory: false };
  s.outCheckEvent = null;
  ctx.log('out again after easy exit was off or a start: the seat\'s position is read before a return');
}

// A seat's switch (or the driver's memory button) held while that seat is Out with no move running: one position read
// once it is let go and has settled tells whether it moved the seat (outCheckAnswer). Held again before the answer,
// the wait starts over and an answer already on its way is not used. A pending out position check (armOutCheck) is
// read the same way and keeps its own outcome.
function armAdjust(s, seat, ctx) {
  const d = seatOf(s, seat);
  const c = d.outCheck;
  const memory = seat === 'driver' && signals.memoryPressed(s.car);
  if (c && c.wait && !c.sent && c.releasedAt === null) { if (memory) c.memory = true; return; }   // still held
  if (!c) {
    logSeat(seat, ctx, (memory ? 'memory ' + s.car.seatMemDR : 'the seat switch') +
      ' while out: the seat\'s position is read once it is let go');
  }
  d.outCheckSeq++;
  d.outCheck = { id: d.outCheckSeq, why: c ? c.why : 'switch', sent: false, wait: true, releasedAt: null,
    memory: memory || !!(c && c.memory) };
}

function clearOutCheck(d) {
  d.outCheck = null;
  d.outCheckEvent = null;
}

// When the read after a switch let go at c.releasedAt may go out: once it has settled, and the seat module no longer
// moves the seat by itself (MODULE_WAIT_MS after the release at most).
function adjustReadAt(s, seat, c) {
  const at = c.releasedAt + (c.memory ? MEMORY_SETTLE_MS : SWITCH_SETTLE_MS);
  const idle = signals.moduleIdleAt(s.car, seat);
  if (idle === null || idle <= at) return at;
  return Math.min(idle, c.releasedAt + MODULE_WAIT_MS);
}

// The read goes out once the helper is up and its subscriptions are answered, and after a switch once it is let go
// and adjustReadAt has come; a check whose Out has ended (a profile change, Disabled, a return) is dropped.
function sendOutCheck(s, seat, ctx) {
  const d = seatOf(s, seat);
  const c = d.outCheck;
  if (c && d.phase !== 'out') { clearOutCheck(d); return; }
  if (!c || c.sent) return;
  if (c.wait) {
    if (signals.seatHeld(s.car, seat)) { c.releasedAt = null; return; }
    if (c.releasedAt === null) c.releasedAt = ctx.now;
    if (ctx.now < adjustReadAt(s, seat, c)) return;
  }
  if (d.motion || !linkReady(s)) return;
  c.sent = true;
  linkLib.uds(s.link, ctx, P.READ_POSITIONS, 'check:' + seat + ':' + c.id, false, seatUnit(seat));
}

// The read's answer, compared with the out position on each of its axes; an answer to an earlier read changes nothing.
// The out position check ('start'): within MOVED_COUNTS keeps Out, elsewhere or a failed read forgets it. After the
// seat switch ('switch'): some axis further than MOVED_COUNTS makes the seat Idle where it is; within, a failed read
// or an unknown out position keeps Out. Out kept, a held return event is handled now.
function outCheckAnswer(s, ctx, seat, id, a) {
  const d = seatOf(s, seat);
  const c = d.outCheck;
  if (!c || c.id !== id) return;
  if (d.phase !== 'out' || !d.sitting) { clearOutCheck(d); return; }
  const pos = a.ok && a.uds && a.uds[0] === 0x62 ? P.parsePositions(a.uds) : null;
  const axes = d.out ? P.AXES.filter((x) => d.out[x] !== undefined) : [];
  const missing = pos ? axes.filter((x) => pos[x] === undefined) : [];
  const moved = pos && !missing.length ? axes.filter((x) => Math.abs(pos[x] - d.out[x]) > MOVED_COUNTS) : [];
  const where = moved.map((x) => x + ' ' + pos[x] + ', out ' + d.out[x]).join('; ');
  const e = d.outCheckEvent;
  if (c.why === 'start') {
    if (!pos) { forgetOut(s, ctx, 'the out position check failed (' + (a.why || 'not a position') + ')'); return; }
    if (!axes.length) { forgetOut(s, ctx, 'the out position is not known'); return; }
    if (missing.length) { forgetOut(s, ctx, 'the out position check failed (no ' + missing.join(', ') + ' reported)'); return; }
    if (moved.length) { forgetOut(s, ctx, 'the seat is not at its out position (' + where + ')'); return; }
    clearOutCheck(d);
    ctx.log('the seat is still at its out position: Out kept');
    if (e) onReturnEvent(s, ctx, 'driver', e);
    return;
  }
  clearOutCheck(d);
  if (moved.length) {
    logSeat(seat, ctx, 'the seat is away from its out position (' + where + ')' + (e ? ', the held return event: no return' : ''));
    logSeat(seat, ctx, 'the seat was adjusted while out: ready');
    d.returned = null;
    d.returnedDrop = false;
    d.resume = false;
    dropSitting(s, seat, ctx);
    return;
  }
  let kept = 'the seat is still at its out position after the seat switch';
  if (!pos) kept = 'the position read after the seat switch failed (' + (a.why || 'not a position') + ')';
  else if (!axes.length) kept = 'the out position is not known after the seat switch';
  else if (missing.length) kept = 'the position read after the seat switch failed (no ' + missing.join(', ') + ' reported)';
  logSeat(seat, ctx, kept + ': Out kept');
  if (e) onReturnEvent(s, ctx, seat, e);
}

// Forgets the driver's sitting position, profile and remembered return; the seat stays where it is, Idle.
function forgetOut(s, ctx, why) {
  clearOutCheck(s);
  ctx.log(why + ': the sitting position is forgotten, the seat stays');
  s.returned = null;
  s.returnedDrop = false;
  s.resume = false;
  dropSitting(s, 'driver', ctx);
}

// The standing check while a move runs: the exit stops when the car no longer stands; the return goes
// on, but never rearward (motion.js holds the rearward fore-aft drive and STOPs it if it runs).
function guard(s, ctx) {
  seatSwitchCheck(s, ctx);
  foldCheck(s, ctx);
  SEATS.forEach((seat) => {
    const d = seatOf(s, seat);
    if (!d.motion || mayRearward(s, ctx, seat)) return;
    if (d.phase === 'exiting') {
      if (isStanding(s, ctx)) return;   // the rear passenger: rearCheck stops the exit
      if (!d.motion.aborted) logSeat(seat, ctx, 'not standing during the exit: stop');
      motion.abort(d.motion, s.link, seatCtx(s, seat, ctx), 'not standing');
    } else if (d.phase === 'returning') {
      motion.holdRearward(d.motion, s.link, seatCtx(s, seat, ctx));
    }
  });
}

// After a sleep every reading is stale until it is heard again; the monotonic clock paused across it, so a gear
// P from before a long sleep would otherwise look fresh. A sleep: the boot clock gained more than WAKE_JUMP_MS on the
// monotonic one since the last input; without a boot clock (on this input or the last), the wall clock gained or
// lost that much. A step of the wall clock alone is only logged.
// The remote-start value is kept (the car sends it only on subscribe and on change; a remote start that wakes
// the unit is a change). So is the last known driver profile number, to compare the first one after the wake with
// (signals.onEvent, signals.exitProfile). A wake forgets the driver's remembered return trigger.
function wakeCheck(s, ctx) {
  const gap = ctx.wall - ctx.now;
  const bootGap = typeof ctx.boot === 'number' && isFinite(ctx.boot) ? ctx.boot - ctx.now : null;
  const wallMoved = s.clockGap === null ? 0 : gap - s.clockGap;
  let slept = 0;
  if (bootGap !== null && s.bootGap !== null) {
    if (bootGap - s.bootGap > WAKE_JUMP_MS) slept = bootGap - s.bootGap;
    else if (Math.abs(wallMoved) > WAKE_JUMP_MS) {
      ctx.log('the wall clock stepped ' + Math.round(wallMoved / 1000) + ' s (no sleep): the readings are kept');
    }
  } else if (Math.abs(wallMoved) > WAKE_JUMP_MS) {
    slept = wallMoved;
  }
  if (slept !== 0) {
    ctx.log('woke from a sleep of ' + Math.round(slept / 1000) + ' s: every reading is stale');
    const remote = s.car.remoteStart;
    const profile = s.car.profileSure;
    s.car = signals.init();
    s.car.remoteStart = remote;
    s.car.profileSure = profile;
    s.gettingOut = freshGettingOut();
    clearPassengerWait(s, ctx, 'woke from a sleep');
    forgetDoorWait(s, ctx, 'woke from a sleep');
  }
  s.clockGap = gap;
  s.bootGap = bootGap;
}

function clearPassengerWait(s, ctx, why) {
  const p = s.passenger;
  const had = p.pendingExit;
  p.pendingExit = false;
  p.buckleEdge = false;
  if (had) logSeat('passenger', ctx, why + ': the passenger seat is not waiting to move');
  forgetModuleWait(s, 'passenger', ctx, why);
  forgetHeldEvent(s, 'passenger', ctx, why);
}

function onSettings(s, ctx, input) {
  s.settings = Object.assign({}, input.settings);
  s.master = input.master !== false;
  SEATS.forEach((seat) => enable(s, seat, ctx));
}

// While Comfort's easy exit is on, ours is Disabled (a move stops; the sitting position is kept).
function onComfort(s, ctx, on) {
  if (on === s.comfort) return;
  s.comfort = on;
  ctx.log('Comfort\'s easy exit ' + (on ? 'on: ours is disabled' : 'off'));
  SEATS.forEach((seat) => enable(s, seat, ctx));
}

// The Disabled rows of the state machine table. Back on while the stopped move's STOP is still unanswered, it
// stays Disabled until the move has ended (moveDone keeps the sitting position), then comes back (step runs this
// after every input).
function enable(s, seat, ctx) {
  const d = seatOf(s, seat);
  if (enabled(s, seat) && d.phase === 'disabled') {
    if (d.motion) return;
    d.phase = d.sitting ? 'out' : 'idle';
    d.failures = 0;
    d.faultWhy = '';
    if (seat === 'driver' && d.sitting) armOutCheck(s, ctx);
  } else if (!enabled(s, seat) && d.phase !== 'disabled') {
    // any -> Disabled: stop if moving; keep the sitting and out positions
    if (d.motion) motion.abort(d.motion, s.link, seatCtx(s, seat, ctx), 'disabled');
    d.phase = 'disabled';
    if (seat === 'driver') forgetDoorWait(s, ctx, 'disabled');
    if (seat === 'passenger') clearPassengerWait(s, ctx, 'disabled');
  }
}

function onHelper(s, ctx, up) {
  s.gettingOut = freshGettingOut();
  if (up) {
    s.link = linkLib.init();
    s.link.up = true;
    s.subsLeft = P.SUBS.filter((sub) => !sub[2]).length;
    s.subError = '';
    s.car = signals.init();
    // a read in flight went with the old link: read again
    SEATS.forEach((seat) => { const c = seatOf(s, seat).outCheck; if (c) c.sent = false; });
    clearPassengerWait(s, ctx, 'helper restarted');
    forgetDoorWait(s, ctx, 'helper restarted');
    P.SUBS.forEach((sub) => linkLib.sub(s.link, ctx, sub[1], 'sub:' + sub[0]));
    return;
  }
  s.subsLeft = null;
  answers(s, ctx, linkLib.down(s.link, ctx));
  s.car = signals.init();
  clearPassengerWait(s, ctx, 'helper gone');
  forgetDoorWait(s, ctx, 'helper gone');
}

function onLine(s, ctx, line) {
  const msg = P.parseLine(line);
  if (!msg) return;
  if (msg.type === 'ev') {
    const edges = signals.onEvent(s.car, msg, ctx.now);
    if (s.car.gear === signals.GEAR_P && !s.automatic) { s.automatic = true; ctx.log('gear P seen: an automatic'); }
    // Only a belts message heard as exactly 1 sets the memory, whatever the car's condition (it can only
    // keep the seat still; a belt after the switch-off or during a remote start is remembered but cleared at the
    // next switch-on after the off state).
    if (msg.key === P.EV.belt) {
      let saved = false;
      if (signals.rearLeftBuckled(s.car) && !s.rearBelt) {
        s.rearBelt = true;
        ctx.log('the rear-left belt was heard buckled: remembered until the next switch-on');
        saved = true;
      }
      if (signals.rearRightBuckled(s.car) && !s.passenger.rearBelt) {
        s.passenger.rearBelt = true;
        logSeat('passenger', ctx, 'the rear-right belt was heard buckled: remembered until the next switch-on');
        saved = true;
      }
      if (saved) save(s);
    }
    if (msg.key === P.EV.seat && signals.memoryPressed(s.car)) memoryHeld(s, ctx);
    if (msg.key === P.EV.profile) profileCheck(s, ctx);
    guard(s, ctx);
    edges.forEach((e) => onEdge(s, ctx, e));
    if (s.car.beltDR === 0) s.exitBuckle = null;   // unbuckled again before the stopped exit has ended: no return
    // by level too: the belt may go through unknown (no edge) and still be heard as exactly 0 or 1
    passengerBeltLevel(s, ctx);
    SEATS.forEach((seat) => rearCheck(s, seat, ctx));
  }
  answers(s, ctx, linkLib.onLine(s.link, ctx, msg));
}

// A rear-left belt buckled during the driver's exit, or rear-right during the passenger's, stops that
// seat at once (any try of it, also one already failing); the sitting position is kept (moveDone).
function rearCheck(s, seat, ctx) {
  const d = seatOf(s, seat);
  if (!d.motion || d.moving !== 'exit' || d.phase !== 'exiting' || d.motion.aborted || !rearBlocked(s, seat)) return;
  logSeat(seat, ctx, 'the ' + (seat === 'passenger' ? 'rear-right' : 'rear-left') +
    ' belt buckled during the exit: stop');
  d.blocked = REAR_PASSENGER;
  motion.abort(d.motion, s.link, seatCtx(s, seat, ctx), 'rear passenger');
}

// "Save current position as exit position": one position read of one seat, not while a seat moves.
function onSavePosition(s, ctx, id, seat) {
  let why = '';
  if (SEATS.indexOf(seat) < 0) why = 'unknown seat';
  else if (!enabled(s, seat)) why = 'easy exit is off';
  else if (!linkReady(s)) why = 'the car helper is not ready';
  else if (anyMotion(s)) why = 'the seat is moving';
  if (why) { ctx.out.saved.push({ id: id, seat: seat, ok: false, why: why }); return; }
  linkLib.uds(s.link, ctx, P.READ_POSITIONS, 'save:' + seat + ':' + id, false, seatUnit(seat));
}

function onTick(s, ctx) {
  answers(s, ctx, linkLib.tick(s.link, ctx));
  SEATS.forEach((seat) => {
    const d = seatOf(s, seat);
    if (!d.motion) return;
    const r = motion.tick(d.motion, s.link, seatCtx(s, seat, ctx));
    if (r) moveDone(s, d, seat, ctx, r);
  });
}

function answers(s, ctx, list) {
  list.forEach((a) => {
    if (a.tag.indexOf('sub:') === 0) {
      const name = a.tag.slice(4);
      const sub = P.SUBS.filter((x) => x[0] === name)[0];
      const optional = !!(sub && sub[2]);
      if (a.ok) {
        if (!optional) s.subsLeft = Math.max(0, s.subsLeft - 1);
      } else if (optional) {
        const lost = {
          profile: 'a profile change is not seen',
          checkControl: 'a backrest fold is not heard; a return still waits for the seat module\'s own moves',
          seat: 'the seat switch falls back to the positions, and a return does not wait for the seat module\'s own moves'
        };
        ctx.log('subscribe ' + name + ': ' + a.why + ' (optional: ' + (lost[name] || lost.seat) + ')');
      } else {
        s.subError = 'subscribe ' + name + ': ' + a.why;
        ctx.log(s.subError);
      }
    } else if (a.tag.indexOf('save:') === 0) {
      const parts = a.tag.slice(5).split(':');
      const seat = parts[0];
      const id = parts.slice(1).join(':');
      const pos = a.ok && a.uds[0] === 0x62 ? P.parsePositions(a.uds) : null;
      if (pos && P.AXES.every((x) => pos[x] !== undefined)) ctx.out.saved.push({ id: id, seat: seat, ok: true, position: pos });
      else if (pos) ctx.out.saved.push({ id: id, seat: seat, ok: false, why: 'the seat module did not report every axis' });
      else ctx.out.saved.push({ id: id, seat: seat, ok: false, why: 'the seat module did not answer: ' + (a.why || 'not a position') });
    } else if (a.tag.indexOf('check:') === 0) {
      const parts = a.tag.split(':');
      if (SEATS.indexOf(parts[1]) >= 0) outCheckAnswer(s, ctx, parts[1], Number(parts[2]), a);
    } else if (a.tag.indexOf('motion:') === 0) {
      const seat = a.tag.slice(7);
      if (SEATS.indexOf(seat) < 0) return;
      const d = seatOf(s, seat);
      if (!d.motion) return;
      const r = motion.onAnswer(d.motion, s.link, seatCtx(s, seat, ctx), a);
      if (r) moveDone(s, d, seat, ctx, r);
    }
  });
}

function onEdge(s, ctx, e) {
  if (e.type === 'switched-on' || e.type === 'switched-off') {
    s.blocked = '';
    if (e.type === 'switched-on') s.passenger.blocked = '';
  }
  if (e.type === 'switched-off') {
    forgetDoorWait(s, ctx, 'switched off');
    forgetModuleWait(s, 'passenger', ctx, 'switched off');
  }
  // The rear belt memories clear at a switch-on after the car was off, and at nothing else. A service
  // restart while the car is on hears its first condition as on (no edge), so it is no switch-on. Auto start/stop
  // keeps the condition driving and a remote start keeps it standby (no edge); the driver's switch-on clears them
  // even while the remote-start signal still reads active for a moment (visit 4).
  if (e.type === 'switched-on' && s.rearBelt) {
    s.rearBelt = false;
    ctx.log('switched on: the rear passenger memory is cleared');
    save(s);
  }
  if (e.type === 'switched-on' && s.passenger.rearBelt) {
    s.passenger.rearBelt = false;
    logSeat('passenger', ctx, 'switched on: the rear-right passenger memory is cleared');
    save(s);
  }
  let skipReturn = false;
  if (e.type === 'switched-on' && s.phase === 'fault') {
    // Fault -> Idle, or Out: this switch-on only clears it; the return waits for the next event
    ctx.log('switched on: the fault is cleared');
    s.phase = s.sitting ? 'out' : 'idle';
    s.failures = 0;
    s.faultWhy = '';
    skipReturn = true;
  }
  if (e.type === 'switched-on' && s.passenger.phase === 'fault') {
    logSeat('passenger', ctx, 'switched on: the fault is cleared');
    s.passenger.phase = s.passenger.sitting ? 'out' : 'idle';
    s.passenger.failures = 0;
    s.passenger.faultWhy = '';
  }
  if (e.type === 'switched-on' && s.phase === 'exiting' && s.motion) {
    // Exiting -> Out: stop; the sitting position is kept
    ctx.log('switched on during the exit: stop');
    motion.abort(s.motion, s.link, seatCtx(s, 'driver', ctx), 'switched on');
    skipReturn = true;
  }
  if (e.type === 'switched-on' && s.passenger.phase === 'exiting' && s.passenger.motion) {
    logSeat('passenger', ctx, 'switched on during the exit: stop');
    motion.abort(s.passenger.motion, s.link, seatCtx(s, 'passenger', ctx), 'switched on');
  }
  if (e.type === 'door-opened') {
    const seat = e.seat === 'passenger' ? 'passenger' : 'driver';
    const d = seatOf(s, seat);
    if (d.resume) {
      ctx.log(seat === 'driver' ? 'the driver\'s door opened: the rest of the return waits for the next return event'
        : 'passenger: the passenger\'s door opened: the rest of the return waits for the next return event');
      d.resume = false;
    }
    if (d.phase === 'returning' && d.motion) {
      // Returning -> Out: stop until the next return event
      logSeat(seat, ctx, (seat === 'driver' ? 'the driver\'s door opened during the return: stop'
        : 'the passenger\'s door opened during the return: stop'));
      motion.abort(d.motion, s.link, seatCtx(s, seat, ctx), 'door open');
      return;
    }
  }
  if (e.type === 'switched-on') {
    if (!skipReturn) onReturnEvent(s, ctx, 'driver', e);
    return;
  }
  if (e.type === 'buckled') {
    const seat = e.seat === 'passenger' ? 'passenger' : 'driver';
    if (seat === 'driver') {
      if (s.phase === 'exiting' && s.motion && s.exitOnUnbuckling) buckledDuringExit(s, ctx, e);
      else onReturnEvent(s, ctx, 'driver', e);
      return;
    }
    onPassengerBuckled(s, ctx);
    return;
  }
  if (e.type === 'unbuckled') {
    // the driver is leaving: a return event still waiting (for the door, the seat module, ...) is forgotten
    if (e.seat === 'passenger') onPassengerUnbuckled(s, ctx);
    else forgetDoorWait(s, ctx, 'the driver unbuckled');
    return;
  }
  if (e.type !== 'switched-off') return;
  if (s.phase !== 'idle' || !linkReady(s) || s.motion) return;
  if (!signals.standing(s.car, ctx.now, s.automatic)) { ctx.log('switched off, not standing: no exit'); return; }
  driverExit(s, ctx, 'switched off while standing', false);
}

// The driver buckling during the exit that unbuckling started: it stops, and the buckle is the return event once it
// has ended (moveDone). A switch-off's exit goes on: there a buckle means nothing until the seat is Out.
function buckledDuringExit(s, ctx, e) {
  if (!s.motion.aborted) ctx.log('the driver buckled during the exit: stop');
  s.exitBuckle = { type: e.type, late: !!e.late };
  motion.abort(s.motion, s.link, seatCtx(s, 'driver', ctx), 'driver buckled');
}

// The driver's exit at a trigger (what, for the log), the seat Idle and the car standing: it starts, unless a rear
// passenger blocks it, nothing is saved for Fixed or the seat switch is held. onUnbuckling: gettingOutCheck's, which
// also needs the seat not moved by the car itself (moduleHoldsExit).
function driverExit(s, ctx, what, onUnbuckling) {
  s.blocked = '';
  if (rearBlocked(s, 'driver')) {
    s.blocked = REAR_PASSENGER;
    ctx.log(what + ', the rear-left belt ' +
      (signals.rearLeftBuckled(s.car) ? 'buckled' : 'was buckled during the drive') + ': blocked, no exit');
    return;
  }
  const targets = exitTargets(s, 'driver');
  if (!targets) { ctx.log(what + ': Fixed, but no exit position saved: no exit'); return; }
  if (signals.seatHeld(s.car, 'driver')) { ctx.log(what + ', the seat switch held: no exit'); return; }
  if (onUnbuckling && moduleHoldsExit(s, ctx, what)) return;
  ctx.log(what + ': exit');
  s.phase = 'exiting';
  s.exitOnUnbuckling = onUnbuckling;
  s.exitTargets = targets;
  s.profile = signals.exitProfile(s.car);
  startExit(s, 'driver', ctx);
}

// Whether the driver's exit on unbuckling can't start now because of the seat module: skipped with the backrest heard
// folded, or MODULE_WAIT_MS after it began to wait; otherwise, while the module moves the seat or the driver profile
// has just changed, it waits (not used up: gettingOutCheck asks again).
function moduleHoldsExit(s, ctx, what) {
  const g = s.gettingOut;
  if (signals.folded(s.car, 'driver')) { ctx.log(what + ', the backrest is folded: no exit'); return true; }
  const idle = signals.exitIdleAt(s.car);
  if (idle === null || ctx.now >= idle) {
    if (g.waitSince === null || ctx.now - g.waitSince <= MODULE_WAIT_MS) return false;
    ctx.log(what + ', over ' + MODULE_WAIT_MS / 1000 + ' s after the exit began to wait for the seat module: no exit');
    return true;
  }
  if (g.waitSince === null) {
    g.waitSince = ctx.now;
    ctx.log(what + ': the exit waits for the seat module to stop moving the seat');
  }
  if (ctx.now - g.waitSince >= MODULE_WAIT_MS) {
    ctx.log(what + ', the seat module still moves the seat after the exit waited ' + MODULE_WAIT_MS / 1000 + ' s: no exit');
    return true;
  }
  g.used = false;
  return true;
}

// The driver's exit without a switch-off: once each time the driver is getting out (signals.gettingOut), at once, or
// when the seat module has stopped moving the seat. Used up whatever comes of it (blocked, Out already, Disabled) until
// it is heard to end. A wait that ends because a signal does is logged with its length and which one.
function gettingOutCheck(s, ctx) {
  const g = s.gettingOut;
  if (s.phase === 'disabled' && g.waitSince !== null) g.used = true;   // drops the wait, also while a signal is unheard
  const now = signals.gettingOut(s.car, ctx.now, s.automatic);
  if (!now.holds) {
    if (g.holds && !g.used) {
      // a switch-off may have ended it and started its own exit in this very step
      ctx.log('unbuckled with the door open for ' + seconds(ctx.now - g.waitSince) + ', waiting for the seat module' +
        (s.phase === 'exiting' ? ': the switch-off\'s exit runs (' : ': no exit (') + (now.why || 'no longer heard') + ')');
    }
    g.holds = false;
    if (now.why) {   // only unheard for a moment, it has not ended: the wait's time runs on
      g.waitSince = null;
      g.used = false;
    }
    return;
  }
  g.holds = true;
  if (s.phase === 'disabled') g.used = true;
  if (g.used) return;
  g.used = true;
  const what = 'unbuckled with the door open in P' + (g.waitSince !== null ? ' for ' + seconds(ctx.now - g.waitSince) : '');
  if (s.phase !== 'idle' || s.motion) { ctx.log(what + ', the seat ' + s.phase + ': no exit'); return; }
  if (!linkReady(s)) { ctx.log(what + ', not every signal heard yet: no exit'); return; }
  driverExit(s, ctx, what, true);
}

function seconds(ms) { return (ms / 1000).toFixed(1) + ' s'; }

// By the belt's value now (whether or not an edge was seen): a buckled passenger drops a waiting exit and stops a
// running exit; an unbuckled passenger stops a running return and cancels the waiting rearward rest, the exit
// wanted instead starts once the car stands. A value that is neither 0 nor 1 (unknown) changes nothing.
function passengerBeltLevel(s, ctx) {
  if (!enabled(s, 'passenger')) return;
  const d = s.passenger;
  if (signals.passengerBuckled(s.car)) {
    if (d.pendingExit) {
      d.pendingExit = false;
      logSeat('passenger', ctx, 'buckled again: the waiting exit is dropped');
    }
    if (d.phase === 'exiting' && d.motion && !d.motion.aborted) {
      logSeat('passenger', ctx, 'buckled during the exit: stop');
      motion.abort(d.motion, s.link, seatCtx(s, 'passenger', ctx), 'passenger buckled');
    }
  } else if (signals.passengerUnbuckled(s.car)) {
    d.buckleEdge = false;
    if (d.phase === 'returning' && d.motion) {
      if (!d.motion.aborted) {
        logSeat('passenger', ctx, 'unbuckled during the return: stop and exit again');
        motion.abort(d.motion, s.link, seatCtx(s, 'passenger', ctx), 'passenger unbuckled');
      }
      if (!d.pendingExit) {
        d.pendingExit = true;
        if (d.motion.aborted && !/passenger unbuckled/.test(d.motion.failed || '')) {
          logSeat('passenger', ctx, 'unbuckled during the return: exit once standing');
        }
      }
    } else if (d.phase === 'out' && d.resume) {
      d.resume = false;
      d.pendingExit = true;
      logSeat('passenger', ctx, 'unbuckled during the return: the waiting rest is cancelled, exit once standing');
    }
  }
}

// Passenger only: the belt heard buckled -> unbuckled. It drops a buckle held for a position read; while the seat is
// idle it waits for standing (checked in passengerCheck); passengerBeltLevel stops a running return and cancels a
// waiting rest.
function onPassengerUnbuckled(s, ctx) {
  const d = s.passenger;
  if (!enabled(s, 'passenger')) return;
  d.buckleEdge = false;
  forgetHeldEvent(s, 'passenger', ctx, 'the passenger unbuckled');
  passengerBeltLevel(s, ctx);
  if (d.phase === 'idle' && !d.motion && !d.sitting) {
    d.blocked = '';
    d.pendingExit = true;
    logSeat('passenger', ctx, 'passenger unbuckled');
  }
}

// Passenger only: a new buckle. It cancels a waiting exit and stops a running exit (passengerBeltLevel); while Out
// it returns on the new buckle with the door shut. A return still needs this new buckle.
function onPassengerBuckled(s, ctx) {
  const d = s.passenger;
  if (!enabled(s, 'passenger')) return;
  d.buckleEdge = true;
  passengerBeltLevel(s, ctx);
  if (d.phase === 'out' && !d.motion && d.sitting && signals.passengerBuckled(s.car)) {
    onReturnEvent(s, ctx, 'passenger', { type: 'buckled' });
  }
}

// Starts or drops the passenger's waiting exit once the car stands:
// belt heard exactly 0, occupied exactly 3 and not rear-right-blocked; an empty or blocked seat drops the wait.
// Belt heard exactly 1 drops it (also by level); unknown keeps waiting.
function passengerCheck(s, ctx) {
  const d = s.passenger;
  if (!enabled(s, 'passenger')) return;
  if (!d.pendingExit || d.motion) return;
  if (d.phase !== 'idle' && d.phase !== 'out') { d.pendingExit = false; return; }
  if (signals.passengerBuckled(s.car)) {
    d.pendingExit = false;
    logSeat('passenger', ctx, 'buckled again: the waiting exit is dropped');
    return;
  }
  if (!signals.passengerUnbuckled(s.car)) return;   // unknown: keep waiting
  if (!linkReady(s) || !isStanding(s, ctx)) return;
  d.pendingExit = false;
  if (!signals.passengerOccupied(s.car)) {
    logSeat('passenger', ctx, 'unbuckled, standing, but the seat is empty: no exit');
    return;
  }
  if (rearBlocked(s, 'passenger')) {
    d.blocked = REAR_PASSENGER;
    logSeat('passenger', ctx, 'standing, the rear-right belt ' +
      (signals.rearRightBuckled(s.car) ? 'buckled' : 'was buckled during the drive') + ': blocked, no exit');
    return;
  }
  const targets = exitTargets(s, 'passenger', d.sitting);
  if (!targets) {
    logSeat('passenger', ctx, 'standing: Fixed, but no exit position saved: no exit');
    return;
  }
  if (signals.seatHeld(s.car, 'passenger')) {
    logSeat('passenger', ctx, 'unbuckled while standing, the seat switch held: no exit');
    return;
  }
  logSeat('passenger', ctx, 'unbuckled while standing and occupied: exit');
  d.phase = 'exiting';
  d.exitTargets = targets;
  startExit(s, 'passenger', ctx);
}

function startExit(s, seat, ctx) {
  const d = seatOf(s, seat);
  d.motion = motion.start(s.link, seatCtx(s, seat, ctx), d.exitTargets, s.opts.motion, d.learned, seat);
  d.moving = 'exit';
}

// A seat's own on/off setting (rearBlock), on unless it says false. The passenger's comes from its
// part; a part without one uses the top-level (driver's) value.
function seatFlag(s, seat, key) {
  const own = seatSettings(s, seat)[key];
  return (typeof own === 'boolean' ? own : (s.settings || {})[key]) !== false;
}
// "Disabled with rear passengers", for this seat.
function rearBlock(s, seat) { return seatFlag(s, seat, 'rearBlock'); }
// ... and a rear passenger heard now: the rearward return and the running exit's stop use this.
function rearBlockedNow(s, seat) {
  return rearBlock(s, seat) && (seat === 'passenger' ? signals.rearRightBuckled(s.car) : signals.rearLeftBuckled(s.car));
}
// The exit's block: heard now, or remembered from during the drive.
function rearBlocked(s, seat) {
  return rearBlockedNow(s, seat) || (rearBlock(s, seat) && seatOf(s, seat).rearBelt);
}

// Where the seat's exit goes: { axis: { by } | { to, noForward } }, or null (Fixed, nothing saved). With an existing
// sitting position (the passenger exiting again after a return was interrupted), Automatic is relative to it.
function exitTargets(s, seat, baseSitting) {
  const sec = seatSettings(s, seat);
  if (sec.exitMode === 'fixed') {
    const p = sec.exitPosition;
    if (!validPosition(p) || !P.AXES.some((a) => p[a] !== undefined)) return null;
    const t = {};
    P.AXES.forEach((a) => { if (p[a] !== undefined) t[a] = { to: p[a], noForward: a === 'SLV' }; });
    return t;
  }
  const level = MOVE_BACK.hasOwnProperty(sec.moveBack) ? sec.moveBack : DEFAULT_MOVE_BACK;
  if (baseSitting && baseSitting.SLV !== undefined) {
    return { SLV: { to: baseSitting.SLV - MOVE_BACK[level], noForward: true } };   // E: never forward past the seat
  }
  return { SLV: { by: -MOVE_BACK[level] } };
}

// Out -> Returning: the driver's belt newly buckled (also through unknown) or a switch-on (a remote start is none: it
// keeps the condition at standby), the passenger's belt newly buckled only; with that seat's door
// shut at that moment. Only edges heard while Out count. The driver's event with the door not shut is remembered
// until the door shuts (doorWaitCheck); an event while a position read of the seat is pending, until its answer.
function onReturnEvent(s, ctx, seat, e) {
  const d = seatOf(s, seat);
  if (d.phase !== 'out' || !linkReady(s) || d.motion) return;
  if (seat === 'passenger' && !signals.passengerBuckled(s.car)) return;   // only while the belt is heard buckled
  const what = e.type === 'buckled' ? (seat === 'passenger' ? 'passenger buckled' : 'driver buckled' +
    (e.late ? ' (through unknown belt values)' : '')) : 'switched on';
  if (d.outCheck) {
    if (signals.seatHeld(s.car, seat)) { logSeat(seat, ctx, what + ', the seat switch held: no return'); return; }
    d.outCheckEvent = { type: e.type, late: !!e.late };
    logSeat(seat, ctx, what + ': waits for ' +
      (d.outCheck.why === 'start' ? 'the out position check' : 'the position read after the seat switch'));
    return;
  }
  if (!signals.doorShut(s.car, seat)) {
    if (seat === 'passenger') { logSeat(seat, ctx, what + ', the passenger door not shut: no return'); return; }
    if (signals.seatHeld(s.car, seat)) { ctx.log(what + ', the driver\'s door not shut, the seat switch held: no return'); return; }
    d.doorWait = true;
    ctx.log(what + ', the driver\'s door not shut: returns when it shuts');
    return;
  }
  if (signals.seatHeld(s.car, seat)) { logSeat(seat, ctx, what + ', the seat switch held: no return'); return; }
  returnOrWait(s, seat, ctx, what + ', door shut');
}

// The return to the sitting position, wherever the seat is now: a seat adjusted with its switch while Out has already
// left Out (outCheckAnswer), and a fold or a hand move never cancels the return.
function startReturn(s, seat, ctx) {
  const d = seatOf(s, seat);
  if (seat === 'passenger' && !signals.passengerBuckled(s.car)) return;   // never against the belt's value
  if (seat === 'passenger') d.buckleEdge = false;   // consumed by the return
  d.blocked = '';
  d.phase = 'returning';
  const targets = {};
  P.AXES.forEach((a) => { if (d.sitting[a] !== undefined) targets[a] = { to: d.sitting[a] }; });
  d.motion = motion.start(s.link, seatCtx(s, seat, ctx), targets, s.opts.motion, d.learned, seat);
  d.moving = 'return';
}

function dropSitting(s, seat, ctx) {
  const d = seatOf(s, seat);
  d.phase = 'idle';
  d.sitting = null;
  d.profile = null;
  d.profileDrop = false;
  d.out = null;
  d.pendingExit = false;
  d.buckleEdge = false;
  save(s);
}

// Where a stopped return left the seat becomes the out position (persisted when it changed), so that a position read
// while Out later compares with where we left it.
function movedOut(s, seat, ctx, pos) {
  const d = seatOf(s, seat);
  const out = Object.assign({}, d.out);
  let changed = false;
  Object.keys(pos).forEach((a) => {
    if (out[a] === undefined || Math.abs(out[a] - pos[a]) > MOVED_COUNTS) changed = true;
    out[a] = pos[a];
  });
  if (!changed) return;
  d.out = out;
  save(s);
}

// A move that failed (not one stopped on purpose) counts towards Fault
// and it is tried again at once; three in a row put easy exit into Fault. A move that finishes starts the
// count over.
function moveDone(s, d, seat, ctx, r) {
  const moving = d.moving;
  const startedAt = d.motion.startedAt;
  d.motion = null;
  d.moving = null;
  if (r.learned) d.learned = r.learned;
  const exitBuckle = seat === 'driver' ? s.exitBuckle : null;
  if (exitBuckle) s.exitBuckle = null;
  logSeat(seat, ctx, 'move ' + (r.ok ? 'done' : (r.aborted ? 'stopped: ' : 'failed: ') + r.why) + ' at ' + JSON.stringify(r.pos));
  // a finished return's position changes were its own, not the seat module's: an exit on unbuckling needn't wait
  if (seat === 'driver' && moving === 'return' && r.ok) signals.forgetMovedSince(s.car, startedAt);
  const failed = !r.ok && !r.aborted;
  if (r.ok && !r.held.length) d.failures = 0;
  if (failed) d.failures++;
  // A driver profile change heard while this move ran ends it here: no retry, no movedOut, no
  // Fault count for the aborted move, the sitting position dropped (Disabled and Fault keep their phase)
  if (seat === 'driver' && d.profileDrop) {
    d.profileDrop = false;
    d.sitting = null;
    d.out = null;
    d.profile = null;
    d.resume = false;
    if (d.returnedDrop) {
      d.returned = null;
      d.returnedDrop = false;
    }
    if (d.phase === 'exiting' || d.phase === 'returning' || d.phase === 'out') d.phase = 'idle';
    save(s);
    ctx.log('stopped for the profile change: the sitting position is dropped');
    return;
  }
  if (moving === 'return') {
    if (d.phase !== 'returning') {
      // stopped (disabled): the sitting position is kept; the driver's out position is where the seat stopped, for
      // the out position check
      if (seat === 'driver') movedOut(s, seat, ctx, r.pos);
      return;
    }
    if (seat === 'passenger' && r.aborted && /passenger unbuckled/.test(r.why || '')) {
      // Stopped by the passenger unbuckling: decide from the belt heard now (A/B/D; the edge may have gone through
      // unknown). Keep the first sitting position.
      d.phase = 'out';
      movedOut(s, seat, ctx, r.pos);
      if (signals.passengerUnbuckled(s.car)) {
        d.pendingExit = true;
        logSeat('passenger', ctx, 'return stopped by unbuckling: exit again once standing');
      } else if (signals.passengerBuckled(s.car) && d.buckleEdge) {
        d.pendingExit = false;
        if (signals.doorShut(s.car, 'passenger') && linkReady(s)) {
          logSeat('passenger', ctx, 'buckled again during the return: return');
          startReturn(s, 'passenger', ctx);
        } else {
          logSeat('passenger', ctx, 'buckled again during the return, the passenger door not shut: stays');
        }
      } else if (signals.passengerBuckled(s.car)) {
        d.pendingExit = false;   // buckled, but not a new buckle edge: stay Out
      } else if (d.buckleEdge) {
        d.pendingExit = false;   // a new buckle came after the unbuckling, then the belt went unknown: stay Out
      } else {
        d.pendingExit = true;   // unknown: keep waiting until the belt is heard 0 or 1
      }
      return;
    }
    if (r.switched && r.ok && !r.held.length) {
      // The switch or fold came after the motors were confirmed stopped, while only the session was being closed: the
      // return has finished, Idle with the sitting position dropped. It is not remembered for drift (the driver has
      // taken over).
      logSeat(seat, ctx, 'returned: the ' + (r.folded ? 'backrest folded' : 'seat switch came') + ' after the motors stopped');
      dropSitting(s, seat, ctx);
    } else if (r.switched && r.folded) {
      // A fold after every axis got its STOP for reaching its target is a finished return (Idle, as above); before,
      // Out with the sitting position kept: the module puts the seat back when the backrest goes up, and the next
      // return event brings the person back.
      if (r.reached && !r.held.length) {
        logSeat(seat, ctx, 'the backrest folded after the return reached its target: returned');
        dropSitting(s, seat, ctx);
      } else {
        d.phase = 'out';
        movedOut(s, seat, ctx, r.pos);
      }
    } else if (r.switched) {
      // Returning -> Idle: the person took over with the seat switch, and the seat stays where they put it
      logSeat(seat, ctx, 'the seat switch during the return: ready');
      dropSitting(s, seat, ctx);
    } else if (r.ok && !r.held.length) {
      // Returning -> Idle: the sitting position is used up. Remember both it (the true sitting position) and where
      // the seat really stopped (a return that failed or was stopped does not replace them).
      logSeat(seat, ctx, 'returned');
      d.returned = { sitting: Object.assign({}, d.sitting), pos: Object.assign({}, r.pos) };
      dropSitting(s, seat, ctx);
    } else if (failed && (fault(s, seat, ctx, r.why) || mayReturnAgain(s, seat, ctx))) {
      movedOut(s, seat, ctx, r.pos);
      if (d.phase === 'fault') return;
      logSeat(seat, ctx, 'the return failed (' + d.failures + ' in a row): again');
      startReturn(s, seat, ctx);
    } else {
      // Returning -> Out: the door opened, or the car no longer stands with only rearward drives left; the sitting
      // position is kept, the out position is where the seat stopped
      d.phase = 'out';
      movedOut(s, seat, ctx, r.pos);
      if (failed) logSeat(seat, ctx, 'the return failed, and may not start again now: out until the next return event');
      else if (r.held.length && !r.aborted) {
        // The rest at the next standstill (with the door shut), without a new return event
        logSeat(seat, ctx, 'not standing (or a rear passenger): the rearward rest of the return waits for the next standstill');
        d.resume = true;
      }
    }
    return;
  }
  // the exit: the sitting position is where the first try found the seat, unless the seat is still where the last
  // finished return stopped (per axis: within read noise) and the return missed its true sitting position
  if (r.from.SLV !== undefined && !d.sitting) {
    const sitting = {};
    P.AXES.forEach((a) => {
      if (r.from[a] === undefined) return;
      const last = d.returned;
      if (last && last.sitting[a] !== undefined && last.pos[a] !== undefined &&
        Math.abs(r.from[a] - last.pos[a]) <= SITTING_TOLERANCE) sitting[a] = last.sitting[a];
      else sitting[a] = r.from[a];
    });
    d.sitting = sitting;
    // a try again goes to the same place, not again as far from wherever the seat stopped
    P.AXES.forEach((a) => {
      const t = d.exitTargets[a];
      if (t && t.by !== undefined && r.from[a] !== undefined) d.exitTargets[a] = { to: r.from[a] + t.by };
    });
  }
  // Memory 1 or 2 heard during this exit, deferred so its own sitting position above still used `returned`
  if (d.returnedDrop) {
    d.returned = null;
    d.returnedDrop = false;
  }
  if (d.sitting && r.from.SLV !== undefined) d.out = Object.assign({}, d.out, r.pos);
  if (seat === 'passenger' && d.phase === 'exiting' && r.aborted && /passenger buckled/.test(r.why || '') &&
    signals.passengerUnbuckled(s.car)) {
    // stopped by the passenger buckling, who unbuckled again before it ended: the exit runs again once standing
    // (same conditions as any exit), first sitting position kept
    d.pendingExit = true;
    logSeat('passenger', ctx, 'unbuckled again during the exit: exit again once standing');
  }
  if (d.phase === 'exiting' && failed) {
    if (fault(s, seat, ctx, r.why)) { if (d.sitting) save(s); return; }
    if (mayExitAgain(s, seat, ctx)) {
      logSeat(seat, ctx, 'the exit failed (' + d.failures + ' in a row): again');
      startExit(s, seat, ctx);
      return;
    }
  }
  if (d.phase !== 'exiting' && d.phase !== 'disabled') return;
  if (!d.sitting) {
    // nothing moved: the sitting position was never read (nor is the profile number kept without it)
    if (d.phase === 'exiting') d.phase = 'idle';
    d.profile = null;
    return;
  }
  if (d.phase === 'exiting') d.phase = 'out';
  save(s);
  // The passenger buckled while the exit ran, whatever ended it (that buckle, a switch-on, a rear buckle, a failure,
  // or it was just finishing): the new buckle returns the seat as it would while Out (onReturnEvent: the door shut).
  if (seat === 'passenger' && d.buckleEdge) onReturnEvent(s, ctx, 'passenger', { type: 'buckled' });
  // The driver's buckle during the exit on unbuckling (onLine drops it at an unbuckling), unless the driver moved the
  // seat meanwhile. The position changes heard since the exit began were its own, not the seat module's: no wait.
  if (exitBuckle && !r.switched) {
    signals.forgetMovedSince(s.car, startedAt);
    onReturnEvent(s, ctx, 'driver', exitBuckle);
  }
}

// A failed move is tried again only where it could start now: the driver's exit while the
// car stands, isn't switched on (the exit on unbuckling: the driver heard unbuckled; the car may be on), no rear
// passenger is heard and no driver seat switch is held; the passenger's
// while the car stands, no rear-right passenger is heard and no passenger seat switch is held (the car being on is
// fine for it); the return with its door shut and no seat switch of that seat held (a rearward drive in it is held
// as in any return).
function mayExitAgain(s, seat, ctx) {
  if (seat === 'passenger') return linkReady(s) && isStanding(s, ctx) && signals.passengerUnbuckled(s.car) && !rearBlocked(s, 'passenger') && !signals.seatHeld(s.car, 'passenger');
  const leaving = s.exitOnUnbuckling ? s.car.beltDR === 0 : !signals.switchedOn(s.car);
  return linkReady(s) && isStanding(s, ctx) && leaving && !rearBlocked(s, 'driver') && !signals.seatHeld(s.car, 'driver');
}
function mayReturnAgain(s, seat, ctx) {
  if (seat === 'passenger') return linkReady(s) && signals.passengerBuckled(s.car) && signals.doorShut(s.car, 'passenger') && !signals.seatHeld(s.car, 'passenger');
  return linkReady(s) && signals.doorShut(s.car, 'driver') && !signals.seatHeld(s.car, 'driver');
}

// Three failed moves in a row: Fault, no automatic move until the next switch-on. -> whether it is.
function fault(s, seat, ctx, why) {
  const d = seatOf(s, seat);
  if (d.failures < MAX_FAILURES) return false;
  logSeat(seat, ctx, 'fault: ' + d.failures + ' failed moves in a row (' + why + '): no automatic move until the next switch-on');
  d.phase = 'fault';
  d.faultWhy = why;
  d.resume = false;
  return true;
}

module.exports = { init: init, step: step, MOVE_BACK: MOVE_BACK, DEFAULT_MOVE_BACK: DEFAULT_MOVE_BACK };
