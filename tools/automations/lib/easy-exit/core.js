// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit's pure core: signal decoding (signals.js), two seat state machines (here; driver and passenger share
// the code) and the seat motion controllers (motion.js), behind one interface. No clock, no timers, no I/O: every
// input carries its times, every effect is an output. The backend shell (lib/easy-exit.js) owns the helper process,
// the files and the timers, and feeds it. Node 8 compatible. Spec: the workspace's .scratch/easy-exit/spec.md.
//
//   init(opts) -> state                       opts: { motion: overrides of motion.js DEFAULTS,
//                                                    saved: what out.persist last gave (the shell's file) }
//   A saved state restores Out (spec: "start | saved state on disk | Out | none"): nothing moves until a new
//   return event. One that makes no sense is ignored.
//   step(state, input) -> { state, out }      the state passed in is not changed
//
// The driver's seat state stays at the top level of `state`; the passenger's is `state.passenger`. The saved state
// keeps the driver's keys at the top level and the passenger's in a nested `passenger` object (D27, D34-D37).
//
// input: { kind, wall, mono, ... }  (wall: ms since the epoch; mono: monotonic ms, pauses while the unit sleeps)
//   { kind: 'helper', up: true | false }      the helper process started / is gone
//   { kind: 'line', line }                    a line the helper wrote (lib/easy-exit/protocol.js)
//   { kind: 'settings', settings, master }    the feature's settings section and the master switch
//   { kind: 'comfort', on }                   Comfort's easy exit setting (D9): on, ours is Disabled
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
//   passenger: { enabled, exitMode, moveBack, saveAllAxes, exitPosition }, rearBlock, returnIfMoved, ... }
//
// States (spec): disabled (seat off, the master switch off, or Comfort's easy exit on), idle, exiting, out,
// returning, fault, per seat. Interruptions (D13, D17, D21): a switch-on, losing
// standing, a rear buckle or the seat switch stop the exit (Out, the sitting position kept); the door opening or the
// seat switch stop the return; a rearward drive needs the car standing and no rear passenger, at every motor job,
// and a return holds it otherwise and finishes it at the next standstill. Each seat's own switch is the car's own
// signal (0xb512 0x8017 driver, 0xb512 0x8015 passenger: any switch byte 0-3 or byte 9 held): a press stops that
// seat's running move at once as the seat switch (one abort, STOP, switched, nothing learned), also after a failed
// move's STOPs (no retry, no Fault count); the position-based checks in motion.js remain the fallback. One seat's
// switch never stops, blocks or cancels anything of the other seat. A switch heard held when a move of that seat
// would start (the exit, the return, a retry, the passenger's waiting exit too) starts nothing: the state stays as
// it was (Out keeps the sitting position) until the switch is released and the next proper trigger comes. A press
// while the rest of a return waits (D17) cancels that rest like that seat's door opening, even while driving and
// as a held level: Out keeps the sitting position (Idle drops it with "Return even if the seat was moved" off)
// until the next return event. A press after a return's motors were confirmed stopped, while only the session is
// being closed, ends as a finished return (Idle, sitting position dropped) in both settings, without remembering it
// in `returned`. The driver's memory button 1 or 2 heard held (0xb512 0x8017 byte 9; also first heard held) drops
// the remembered sitting position from the last return so the next exit takes the seat's real position; during an
// exit whose sitting position has not been read yet the drop waits until that exit ends, so the exit's own sitting
// position still uses it, and a press during a return never leaves it set. The passenger's byte 9 is only a press
// (it stops the passenger seat) and never drops a remembered sitting position. Ticket 18 (D38): a change of the
// active driver profile number (0x100b 0x8004) between the start of the exit and the end of the return cancels the
// return and forgets the driver's sitting position, whatever "Return even if the seat was moved" says; the number
// heard when the exit starts is saved with the sitting position, the cancellation stays if the number changes back,
// and the passenger seat is untouched. A change while a move of the driver's seat runs stops it (no retry, no Fault
// count) and drops the sitting position once it has ended; a change with no move running drops it at once (Disabled
// and Fault keep their phase: enable() and the switch-on fault clearing pick Idle when nothing is remembered). A
// change also drops the last return remembered for drift. Numbers other than 0-6 and 10 (14 default, 15 none) are
// not known and change nothing. A sleep, wake or helper restart forgets the number heard (null) until it is heard
// again: an unheard number is not a change.
// A failed move is tried again
// at once, where it could start now (a stop heard while it was failing ends it instead); three in a row put it into
// Fault until the next switch-on (D25). A rear-left belt (driver) or rear-right belt (passenger) heard buckled also
// blocks the exit in front of it until the next switch-on after the car was switched off (D32, D36); the return's
// rearward check keeps to the belt's value now (D31). The passenger seat exits when its belt is heard buckled ->
// unbuckled while occupied (exactly 3) and standing, waits for standing if it was not, returns only on a new buckle
// with its door shut, and never exits on a switch-off or returns on a switch-on (D34-D36). The belt is also checked
// by its level at the moment a move would start or stop (review fix-17): a waiting exit is dropped by exactly 1,
// unknown keeps waiting, and an exit starts only with exactly 0; a running exit stops on exactly 1 and a running
// return on exactly 0, also through unknown (no edge); retries need exactly 0 (exit) or 1 (return). A new unbuckling
// after a buckle stopped an exit is a new exit trigger once standing (first sitting kept); a new buckle after an
// unbuckling stopped a return continues the return only with the door shut (else stays Out); unknown keeps a
// stopped return's exit waiting unless a new buckle came after the unbuckling; unbuckling cancels the D17 waiting
// rearward rest and exits once standing. An Automatic exit relative to an existing sitting position never drives
// forward (`noForward`). A return from restored Out, a switch-on or a helper restart with the belt already buckled
// still needs a new buckle edge (D43: also a wake after the driver buckled and switched on).
// Ticket 20 (D39-D42): the driver's buckle or a non-remote switch-on with the driver's door not shut is remembered
// (`doorWait`, status detail "returns when the door shuts"), and the return starts when the door is heard shut, if
// the driver is still heard buckled or the car on and no remote start is heard active; a switch-off, a sleep, a
// helper restart, the driver's seat switch or memory button held, a driver profile change (D38), easy exit Disabled
// or leaving Out forget it
// (D40; not set by a door stop during a return, D21). The remote-start value survives a wake (the car does not send
// it again) and only a heard "active" is a remote start (D39). A wall clock jump within WAKE_SETTLE_MS of a wake
// is the clock being corrected, not a second sleep (D42). The driver's belt 0 -> unknown -> 1 within 30 s is a
// buckle (D41, signals.js).
// Ticket 22 (D44): Out with no other detail while that seat's belt is heard 1, its door shut and the car standing
// (the driver's also with the car on) publishes detail "buckle again": nothing new will return the seat (D43), and
// unbuckling and buckling will. Only what is published: no write, no move; a tick drops it when gear P goes stale.
// Persisted (D27, D15, D32, D38): { automatic, rearBelt, sitting, out, profile, passenger: { rearBelt, sitting, out } }
// when a seat's exit finishes (or stops, or ends in Fault), and when a stopped return leaves the seat elsewhere (the
// new out position); profile (driver only, with sitting) is the known driver profile number heard when the exit
// started, absent when none was heard or it is unknown, and an older file without it restores null;
// { automatic, rearBelt } / { automatic, passenger: { rearBelt } } when a seat's rear belt memory changes;
// { automatic } (or null on a manual) when a return finishes or the sitting position is dropped; { automatic: true }
// once, when gear P is first seen. Never during a move of either seat: a write asked for while one runs waits until
// it has ended.
'use strict';

const P = require('./protocol');
const signals = require('./signals');
const linkLib = require('./link');
const motion = require('./motion');

const SEATS = ['driver', 'passenger'];
// The exit position (spec D3, D12, D16, D20, D37). Automatic: fore-aft only, back by the level's counts (rearward
// is minus). Fixed: the saved position (settings.exitPosition), fore-aft never forward.
const MOVE_BACK = { little: 100, medium: 200, max: 250 };
const DEFAULT_MOVE_BACK = 'medium';
// A wake from a sleep: the wall clock moved this much further than the monotonic one, which pauses while the head
// unit sleeps (workspace car-docs/head-unit.md, "Clocks across a sleep"). A wall clock set by hand or by the car
// looks the same; it only makes the readings stale, the safe side.
const WAKE_JUMP_MS = 1000;
// D42: a jump this soon (monotonic ms) after a wake is the clock being corrected (seen 0.34 s and 2.3 s after it,
// visit 8), not another sleep: the readings heard since the wake are kept. Only a jump of at most
// CORRECTION_MAX_MS either way (the car's were about 1 s): a longer one is a sleep however soon it comes.
const WAKE_SETTLE_MS = 5000;
const CORRECTION_MAX_MS = 60000;
const DOOR_WAIT = 'returns when the door shuts';
const BUCKLE_AGAIN = 'buckle again';   // D44: Out, and unbuckling and buckling is the way back
// An axis further than this from both where the exit left it and where the driver sat has been moved while out
// (D14, D22): the seat switch, a memory recall or someone else. The fold returns exactly (car-docs/vehicle-signals.md)
const MOVED_COUNTS = 10;
// The seat stays exactly where a move left it (car-tested at visit 6: 9 of 10 moves began at exactly the count the
// one before ended at; the other was a memory recall, 5 counts away), but a return may stop a few counts off its
// target (the coast). This much difference between the return's final read and the next exit's first read is read
// noise only, so the seat is untouched; a larger change is the driver moving the seat.
const SITTING_TOLERANCE = 2;
const MAX_FAILURES = 3;   // failed moves in a row before Fault (D25)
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
    resume: false,        // Out with the rearward rest of a return left for the next standstill (D17)
    exitTargets: null,    // where the running exit goes (a try again goes to the same place)
    failures: 0,          // failed moves in a row (D25)
    faultWhy: '',
    learned: {},          // speed and coast per axis and direction (lib/easy-exit/motion.js); kept while running
    sitting: sitting || null,  // where the person sat, kept from the exit until the return
    profile: profile === undefined ? null : profile, // driver: the profile number saved with sitting (ticket 18)
    profileDrop: false,   // driver: a profile change was heard during a move of this seat; drop sitting at its end
    returned: null,       // the last return that finished: { sitting, pos }; not persisted
    returnedDrop: false,  // memory 1 or 2 was heard during an exit: its `returned` is dropped once that exit ends
    out: out || null,     // where the exit left the seat
    blocked: '',          // why the last switch-off / unbuckling moved nothing or its exit stopped
    rearBelt: rearBelt === true, // the rear belt behind this seat was heard buckled (D32, D36); persisted
    pendingExit: false,   // passenger: an exit is wanted (unbuckled while not standing, or a return stopped by
                          // unbuckling); started only when the belt is heard as exactly 0 and the car stands
    buckleEdge: false,    // passenger: a buckled edge was heard (a new buckle); unbuckled or consumed clears it,
                          // unknown keeps it so a stopped move knows a new buckle came after the unbuckling
    doorWait: false       // driver: a return event came with the door not shut; returns when it shuts (D40).
                          // Not persisted
  };
}

// The saved state: { automatic: true } once gear P has been seen (D15), { rearBelt: true } while the driver's rear-left
// belt is remembered (D32), plus { sitting, out, profile } while Out (profile, D38, only with a valid driver sitting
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

// Asks for the state to be written: at the end of the step, or once the move that runs then has ended (D27).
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
    comfort: false,       // Comfort's easy exit is on (D9)
    link: linkLib.init(),
    subsLeft: null,       // subscriptions not yet answered; null before the helper is up
    subError: '',
    car: signals.init(),
    clockGap: null,       // wall - mono at the last input: a jump in it is a sleep
    wokeAt: null,         // mono of the last wake (D42)
    automatic: saved.automatic,       // gear P has ever been seen: an automatic (D15)
    automaticSaved: saved.automatic,  // ... and that is on disk
    lastProfile: null,                // the last known driver profile number heard (ticket 18); not persisted
    savePending: false                // a write asked for, held until no move runs (D27)
  }, freshSeat(saved.sitting, saved.out, saved.rearBelt, saved.profile));
  s.passenger = freshSeat(saved.passenger.sitting, saved.passenger.out, saved.passenger.rearBelt);
  return s;
}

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

// D44 (ticket 22): Out with no other detail and nothing new to return it (D43: our service restarted, or the unit
// woke, after the buckle or switch-on): the seat's own belt heard as exactly 1, its own door heard shut, standing
// (D7, D29), and for the driver the car on (a remote start doesn't hide it, D28); the passenger's has no car-on
// condition (D34, D35). Called after the other details are ruled out. A level: it changes only what is published.
function outHint(s, seat, now) {
  const d = seatOf(s, seat);
  if (d.phase !== 'out' || d.doorWait || d.blocked || d.resume) return false;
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
  const ctx = { now: input.mono, wall: input.wall, out: out, log: (t) => out.log.push(t) };
  ctx.stopSoon = (unit, now) => stopSoonFor(s, unit, now === undefined ? ctx.now : now);
  // both seats share the gateway while the passenger seat is on, or while a passenger move switched off just now
  // is still ending (one queue until it has ended); with the passenger never on, the driver's link is the old one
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
  SEATS.forEach((seat) => resume(s, seat, ctx));
  doorWaitCheck(s, ctx);
  passengerCheck(s, ctx);
  linkLib.pump(s.link, ctx);

  // D27: written only once no move runs (a failed move's try again starts in the step that asked for the write)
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
  });
  // while a move runs, or the Out hint (D44) is shown, a tick when the gear heard last goes stale: standing is lost
  // then without an event
  const stale = signals.staleAt(s.car, s.automatic);
  const hint = out.status.detail === BUCKLE_AGAIN || out.passengerStatus.detail === BUCKLE_AGAIN;
  if ((anyMotion(s) || hint) && stale > input.mono) w = Math.min(w, stale);
  out.wakeAt = w === Infinity ? null : w;
  return { state: s, out: out };
}

// Out with the rearward rest of a return left (D17): it runs at the next standstill (and the rear belt free), the
// seat's door shut. The door opening or that seat's seat switch press cancels the rest (onEdge/guard), until the
// next return event; it never starts while that seat's switch is held.
function resume(s, seat, ctx) {
  const d = seatOf(s, seat);
  if (d.phase !== 'out') d.resume = false;
  if (seat === 'passenger' && d.resume && signals.passengerUnbuckled(s.car)) {
    // D: unbuckling cancels the waiting rest and is an unbuckling during the return: the exit waits for standing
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

// D40: the driver's return event that came with the door not shut, returned when the door is heard shut: the driver
// still heard buckled or the car on, and no remote start heard active (D28); otherwise it is forgotten. Leaving
// Out (a return started by another event, Disabled) forgets it too; a held seat switch or memory button forgets it
// in seatSwitchCheck, before this runs.
function doorWaitCheck(s, ctx) {
  if (!s.doorWait) return;
  if (s.phase !== 'out' || s.motion) { s.doorWait = false; return; }
  if (!linkReady(s) || !signals.doorShut(s.car, 'driver')) return;
  s.doorWait = false;
  if (s.car.remoteStart === true) { ctx.log('the driver\'s door shut during a remote start: no return'); return; }
  if (s.car.beltDR !== 1 && !signals.switchedOn(s.car)) {
    ctx.log('the driver\'s door shut, but the driver is no longer buckled and the car is off: no return');
    return;
  }
  if (signals.seatHeld(s.car, 'driver')) { ctx.log('the driver\'s door shut, the seat switch held: no return'); return; }
  ctx.log('the driver\'s door shut after the buckle or switch-on: return');
  startReturn(s, 'driver', ctx);
}

function forgetDoorWait(s, ctx, why) {
  if (!s.doorWait) return;
  s.doorWait = false;
  ctx.log(why + ': the return no longer waits for the driver\'s door');
}

// A seat switch press while Out waits for the rest of a return (D17) cancels the rest like the seat's door opening:
// Out keeps the sitting position, or drops it (Idle) with "Return even if the seat was moved" off, until the next
// return event.
function cancelResume(s, seat, ctx) {
  const d = seatOf(s, seat);
  if (!d.resume || d.phase !== 'out') return;
  d.resume = false;
  if (!returnIfMoved(s)) {
    logSeat(seat, ctx, 'the seat switch during the return, "return even if the seat was moved" off: stays');
    dropSitting(s, seat, ctx);
  } else {
    logSeat(seat, ctx, 'the seat switch: the rest of the return waits for the next return event');
  }
}

// A rearward fore-aft drive is allowed only while the car stands and, with "Disabled with rear passengers" on, the
// rear belt behind this seat isn't heard buckled now (spec D30, D31, D36: "no rearward move unless standing and not
// rear-blocked"). The remembered belt blocks only the exit (D32), not a rearward return. The return holds a rearward
// drive otherwise, and finishes it when both hold again.
function mayRearward(s, ctx, seat) {
  return isStanding(s, ctx) && !rearBlockedNow(s, seat);
}

function isStanding(s, ctx) { return signals.standing(s.car, ctx.now, s.automatic); }

// Each seat's own switch signal (0xb512 0x8017 driver, 0xb512 0x8015 passenger: any switch byte 0-3 or byte 9
// held; D13, D21): during a move of that seat it stops at once as the seat switch, in every phase, also after a
// failed move's STOPs (motion.seatSwitch sets aborted and switched: no retry, no Fault count, nothing learned; the
// core's outcome is the same as the position-detected seat switch). While that seat is Out and waits for the rest
// of a return (D17) a press cancels the rest (cancelResume), also while driving: the sitting position is kept, or
// dropped (Idle) with "Return even if the seat was moved" off, until the next return event. The held level counts
// too, also first heard held. One seat's switch never stops, blocks or cancels anything of the other seat.
function seatSwitchCheck(s, ctx) {
  SEATS.forEach((seat) => {
    if (!signals.seatHeld(s.car, seat)) return;
    const d = seatOf(s, seat);
    if (seat === 'driver') forgetDoorWait(s, ctx, signals.memoryPressed(s.car) ? 'memory ' + s.car.seatMemDR : 'the seat switch');
    if (d.motion) {
      if (d.motion.aborted) return;
      logSeat(seat, ctx, 'the seat switch: stop');
      motion.seatSwitch(d.motion, s.link, seatCtx(s, seat, ctx), 'seat switch');
      return;
    }
    cancelResume(s, seat, ctx);
  });
}

// Ticket 16: memory 1 or 2 moves the driver's seat without easy exit, so the last return's remembered sitting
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

// Ticket 18 (D38): a change of the active driver profile number cancels the return and drops the driver's sitting
// position, whatever "Return even if the seat was moved" says; the passenger seat is untouched. The number saved at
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

// The standing check while a move runs (D13, D17): the exit stops when the car no longer stands; the return goes
// on, but never rearward (motion.js holds the rearward fore-aft drive and STOPs it if it runs).
function guard(s, ctx) {
  seatSwitchCheck(s, ctx);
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

// D7: after a sleep every reading is stale until it is heard again; the monotonic clock paused across it, so a gear
// P from before a long sleep would otherwise look fresh.
// D39: the remote-start value is kept (the car sends it only on subscribe and on change; a remote start that wakes
// the unit is a change). D42: a jump within WAKE_SETTLE_MS of a wake is the clock being corrected: the readings heard
// since the wake are kept. A wake forgets the driver's remembered return trigger (D40).
function wakeCheck(s, ctx) {
  const gap = ctx.wall - ctx.now;
  if (s.clockGap !== null && Math.abs(gap - s.clockGap) > WAKE_JUMP_MS) {
    const jump = Math.round((gap - s.clockGap) / 1000);
    if (s.wokeAt !== null && ctx.now - s.wokeAt <= WAKE_SETTLE_MS && Math.abs(gap - s.clockGap) <= CORRECTION_MAX_MS) {
      ctx.log('the wall clock jumped ' + jump + ' s right after the wake (corrected): the readings are kept');
    } else {
      ctx.log('woke from a sleep (the wall clock jumped ' + jump + ' s): every reading is stale');
      const remote = s.car.remoteStart;
      s.car = signals.init();
      s.car.remoteStart = remote;
      s.wokeAt = ctx.now;
      clearPassengerWait(s, ctx, 'woke from a sleep');
      forgetDoorWait(s, ctx, 'woke from a sleep');
    }
  }
  s.clockGap = gap;
}

function clearPassengerWait(s, ctx, why) {
  const p = s.passenger;
  const had = p.pendingExit;
  p.pendingExit = false;
  p.buckleEdge = false;
  if (had) logSeat('passenger', ctx, why + ': the passenger seat is not waiting to move');
}

function onSettings(s, ctx, input) {
  s.settings = Object.assign({}, input.settings);
  s.master = input.master !== false;
  SEATS.forEach((seat) => enable(s, seat, ctx));
}

// D9: while Comfort's easy exit is on, ours is Disabled (a move stops; the sitting position is kept).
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
  } else if (!enabled(s, seat) && d.phase !== 'disabled') {
    // any -> Disabled: stop if moving; keep the sitting and out positions
    if (d.motion) motion.abort(d.motion, s.link, seatCtx(s, seat, ctx), 'disabled');
    d.phase = 'disabled';
    if (seat === 'driver') forgetDoorWait(s, ctx, 'disabled');
    if (seat === 'passenger') clearPassengerWait(s, ctx, 'disabled');
  }
}

function onHelper(s, ctx, up) {
  if (up) {
    s.link = linkLib.init();
    s.link.up = true;
    s.subsLeft = P.SUBS.filter((sub) => !sub[2]).length;
    s.subError = '';
    s.car = signals.init();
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
    // D32, D36: only a belts message heard as exactly 1 sets the memory, whatever the car's condition (it can only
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
    // by level too: the belt may go through unknown (no edge) and still be heard as exactly 0 or 1
    passengerBeltLevel(s, ctx);
    SEATS.forEach((seat) => rearCheck(s, seat, ctx));
  }
  answers(s, ctx, linkLib.onLine(s.link, ctx, msg));
}

// D26, D36: a rear-left belt buckled during the driver's exit, or rear-right during the passenger's, stops that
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
        ctx.log('subscribe ' + name + ': ' + a.why + (name === 'profile'
          ? ' (optional: a profile change is not seen)' : ' (optional: the seat switch falls back to the positions)'));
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
  if (e.type === 'switched-off') forgetDoorWait(s, ctx, 'switched off');
  // D32, D36: the rear belt memories clear at a switch-on after the car was off, and at nothing else. A service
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
    // Fault -> Idle, or Out (D25): this switch-on only clears it; the return waits for the next event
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
    // Exiting -> Out (D13): stop; the sitting position is kept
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
      // Returning -> Out (D21): stop until the next return event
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
    if (seat === 'driver') { onReturnEvent(s, ctx, 'driver', e); return; }
    onPassengerBuckled(s, ctx);
    return;
  }
  if (e.type === 'unbuckled') {
    if (e.seat === 'passenger') onPassengerUnbuckled(s, ctx);
    return;
  }
  if (e.type !== 'switched-off') return;
  if (s.phase !== 'idle' || !linkReady(s) || s.motion) return;
  if (!signals.standing(s.car, ctx.now, s.automatic)) { ctx.log('switched off, not standing: no exit'); return; }
  if (rearBlocked(s, 'driver')) {
    s.blocked = REAR_PASSENGER;
    ctx.log('switched off while standing, the rear-left belt ' +
      (signals.rearLeftBuckled(s.car) ? 'buckled' : 'was buckled during the drive') + ': blocked, no exit');
    return;
  }
  const targets = exitTargets(s, 'driver');
  if (!targets) { ctx.log('switched off while standing: Fixed, but no exit position saved: no exit'); return; }
  if (signals.seatHeld(s.car, 'driver')) {
    ctx.log('switched off while standing, the seat switch held: no exit');
    return;
  }
  ctx.log('switched off while standing: exit');
  s.phase = 'exiting';
  s.exitTargets = targets;
  s.profile = signals.knownProfile(s.car.profile) ? s.car.profile : null;
  startExit(s, 'driver', ctx);
}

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

// Passenger only: the belt heard buckled -> unbuckled. While the seat is idle it waits for standing (checked in
// passengerCheck); passengerBeltLevel stops a running return and cancels a waiting rest.
function onPassengerUnbuckled(s, ctx) {
  const d = s.passenger;
  if (!enabled(s, 'passenger')) return;
  d.buckleEdge = false;
  passengerBeltLevel(s, ctx);
  if (d.phase === 'idle' && !d.motion && !d.sitting) {
    d.blocked = '';
    d.pendingExit = true;
    logSeat('passenger', ctx, 'passenger unbuckled');
  }
}

// Passenger only: a new buckle. It cancels a waiting exit and stops a running exit (passengerBeltLevel); while Out
// it returns on the new buckle with the door shut (D34). A return still needs this new buckle.
function onPassengerBuckled(s, ctx) {
  const d = s.passenger;
  if (!enabled(s, 'passenger')) return;
  d.buckleEdge = true;
  passengerBeltLevel(s, ctx);
  if (d.phase === 'out' && !d.motion && d.sitting && signals.passengerBuckled(s.car)) {
    onReturnEvent(s, ctx, 'passenger', { type: 'buckled' });
  }
}

// Starts or drops the passenger's waiting exit once the car stands (D35 and the assumed rules in the ticket):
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
  d.motion = motion.start(s.link, seatCtx(s, seat, ctx), d.exitTargets, s.opts.motion, d.learned, null, seat);
  d.moving = 'exit';
}

// "Disabled with rear passengers" (D18, D26, D36): on unless the setting says off.
function rearBlock(settings) { return settings.rearBlock !== false; }
// ... and a rear passenger heard now (D30, D36): the rearward return and the running exit's stop use this.
function rearBlockedNow(s, seat) {
  return rearBlock(s.settings) && (seat === 'passenger' ? signals.rearRightBuckled(s.car) : signals.rearLeftBuckled(s.car));
}
// The exit's block (D32, D36): heard now, or remembered from during the drive.
function rearBlocked(s, seat) {
  return rearBlockedNow(s, seat) || (rearBlock(s.settings) && seatOf(s, seat).rearBelt);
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

// Out -> Returning (D5, D11, D34): the driver's belt newly buckled (D41: also through unknown) or a non-remote
// switch-on (D39: only a heard "active" is remote), the passenger's belt newly buckled only; with that seat's door
// shut at that moment. Only edges heard while Out count. The driver's event with the door not shut is remembered
// until the door shuts (D40, doorWaitCheck).
function onReturnEvent(s, ctx, seat, e) {
  const d = seatOf(s, seat);
  if (d.phase !== 'out' || !linkReady(s) || d.motion) return;
  if (seat === 'passenger' && !signals.passengerBuckled(s.car)) return;   // only while the belt is heard buckled
  const what = e.type === 'buckled' ? (seat === 'passenger' ? 'passenger buckled' : 'driver buckled' +
    (e.late ? ' (through unknown belt values)' : '')) : 'switched on';
  if (seat === 'driver' && e.type === 'switched-on' && e.remote) { ctx.log(what + ' during a remote start: no return'); return; }
  if (!signals.doorShut(s.car, seat)) {
    if (seat === 'passenger') { logSeat(seat, ctx, what + ', the passenger door not shut: no return'); return; }
    if (signals.seatHeld(s.car, seat)) { ctx.log(what + ', the driver\'s door not shut, the seat switch held: no return'); return; }
    d.doorWait = true;
    ctx.log(what + ', the driver\'s door not shut: returns when it shuts');
    return;
  }
  if (signals.seatHeld(s.car, seat)) { logSeat(seat, ctx, what + ', the seat switch held: no return'); return; }
  logSeat(seat, ctx, what + ', door shut: return');
  startReturn(s, seat, ctx);
}

// The return to the sitting position. With "Return even if the seat was moved" off (D14, D22), checked as it is
// about to start: an axis that is neither where the exit left it nor where the driver sat has been moved while
// out, and nothing moves. A fold returns to one of the two (car-docs/vehicle-signals.md: exactly back, or after
// an exit to the fore-aft position from before it; Comfort's bug 019), so it never cancels the return.
function startReturn(s, seat, ctx, again) {
  const d = seatOf(s, seat);
  if (seat === 'passenger' && !signals.passengerBuckled(s.car)) return;   // never against the belt's value
  if (seat === 'passenger') d.buckleEdge = false;   // consumed by the return
  d.blocked = '';
  d.phase = 'returning';
  const targets = {};
  let only = null;
  if (!returnIfMoved(s) && d.out && !again) {
    only = { at: {}, counts: MOVED_COUNTS };
    P.AXES.forEach((a) => { if (d.sitting[a] !== undefined && d.out[a] !== undefined) only.at[a] = [d.out[a], d.sitting[a]]; });
  }
  P.AXES.forEach((a) => { if (d.sitting[a] !== undefined) targets[a] = { to: d.sitting[a] }; });
  d.motion = motion.start(s.link, seatCtx(s, seat, ctx), targets, s.opts.motion, d.learned, only, seat);
  d.moving = 'return';
}

function returnIfMoved(s) { return s.settings.returnIfMoved !== false; }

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

// Where a stopped return left the seat becomes the out position (persisted when it changed), so that "moved while
// out" (D14) later compares with where we left it.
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

// A move that failed (not one stopped on purpose, nor a return that found the seat moved) counts towards Fault
// (D25): it is tried again at once, and three in a row put easy exit into Fault. A move that finishes starts the
// count over.
function moveDone(s, d, seat, ctx, r) {
  const moving = d.moving;
  d.motion = null;
  d.moving = null;
  if (r.learned) d.learned = r.learned;
  logSeat(seat, ctx, 'move ' + (r.ok ? 'done' : (r.aborted ? 'stopped: ' : 'failed: ') + r.why) + ' at ' + JSON.stringify(r.pos));
  const failed = !r.ok && !r.aborted;
  if (r.ok && !r.held.length && !r.notAt) d.failures = 0;
  if (failed) d.failures++;
  // ticket 18 (D38): a driver profile change heard while this move ran ends it here: no retry, no movedOut, no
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
    if (d.phase !== 'returning') return;     // stopped (disabled): the sitting position is kept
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
          startReturn(s, 'passenger', ctx, true);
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
    if (r.notAt) {
      // Out -> Idle (D14, D22): moved while out, "return even if the seat was moved" off
      logSeat(seat, ctx, 'the seat was moved while out, "return even if the seat was moved" off: stays');
      dropSitting(s, seat, ctx);
    } else if (r.switched && r.ok && !r.held.length) {
      // The switch came after the motors were confirmed stopped, while only the session was being closed: the
      // return has finished, so it ends Idle with the sitting position dropped in both settings (Out would let the
      // next switch-on move the seat over the driver's own adjustment). It is not remembered for drift (the driver
      // has taken over).
      logSeat(seat, ctx, 'returned: the seat switch came after the motors stopped');
      dropSitting(s, seat, ctx);
    } else if (r.switched) {
      // Returning -> Idle when "return even if the seat was moved" is off (D21, D22): the driver took over and the
      // seat stays where they put it; otherwise Out with the sitting position kept
      if (!returnIfMoved(s)) {
        logSeat(seat, ctx, 'the seat switch during the return, "return even if the seat was moved" off: stays');
        dropSitting(s, seat, ctx);
      } else {
        d.phase = 'out';
        movedOut(s, seat, ctx, r.pos);
      }
    } else if (r.ok && !r.held.length) {
      // Returning -> Idle: the sitting position is used up. Remember both it (the true sitting position) and where
      // the seat really stopped (a return that failed, was stopped or found the seat moved does not replace them).
      logSeat(seat, ctx, 'returned');
      d.returned = { sitting: Object.assign({}, d.sitting), pos: Object.assign({}, r.pos) };
      dropSitting(s, seat, ctx);
    } else if (failed && (fault(s, seat, ctx, r.why) || mayReturnAgain(s, seat, ctx))) {
      movedOut(s, seat, ctx, r.pos);
      if (d.phase === 'fault') return;
      logSeat(seat, ctx, 'the return failed (' + d.failures + ' in a row): again');
      startReturn(s, seat, ctx, true);
    } else {
      // Returning -> Out: the door opened, the seat switch, or the car no longer stands with only rearward drives
      // left; the sitting position is kept, the out position is where the seat stopped
      d.phase = 'out';
      movedOut(s, seat, ctx, r.pos);
      if (failed) logSeat(seat, ctx, 'the return failed, and may not start again now: out until the next return event');
      else if (r.held.length && !r.aborted) {
        // D17: the rest at the next standstill (with the door shut), without a new return event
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
  // ticket 16: memory 1 or 2 heard during this exit, deferred so its own sitting position above still used `returned`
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
}

// A failed move is tried again only where it could start now (spec D13, D18, D21, D35): the driver's exit while the
// car stands, isn't switched on, no rear passenger is heard and no driver seat switch is held; the passenger's
// while the car stands, no rear-right passenger is heard and no passenger seat switch is held (the car being on is
// fine for it); the return with its door shut and no seat switch of that seat held (a rearward drive in it is held
// as in any return).
function mayExitAgain(s, seat, ctx) {
  if (seat === 'passenger') return linkReady(s) && isStanding(s, ctx) && signals.passengerUnbuckled(s.car) && !rearBlocked(s, 'passenger') && !signals.seatHeld(s.car, 'passenger');
  return linkReady(s) && isStanding(s, ctx) && !signals.switchedOn(s.car) && !rearBlocked(s, 'driver') && !signals.seatHeld(s.car, 'driver');
}
function mayReturnAgain(s, seat, ctx) {
  if (seat === 'passenger') return linkReady(s) && signals.passengerBuckled(s.car) && signals.doorShut(s.car, 'passenger') && !signals.seatHeld(s.car, 'passenger');
  return linkReady(s) && signals.doorShut(s.car, 'driver') && !signals.seatHeld(s.car, 'driver');
}

// Three failed moves in a row: Fault (D25), no automatic move until the next switch-on. -> whether it is.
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
