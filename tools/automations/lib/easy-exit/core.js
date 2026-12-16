// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit's pure core: signal decoding (signals.js), the state machine (here) and the seat motion controller
// (motion.js), behind one interface. No clock, no timers, no I/O: every input carries its times, every effect is an
// output. The backend shell (lib/easy-exit.js) owns the helper process, the files and the timers, and feeds it.
// Node 8 compatible. Spec: the workspace's .scratch/easy-exit/spec.md ("Architecture", the state machine table).
//
//   init(opts) -> state                       opts: { motion: overrides of motion.js DEFAULTS,
//                                                    saved: what out.persist last gave (the shell's file) }
//   A saved state restores Out (spec: "start | saved state on disk | Out | none"): nothing moves until a new
//   return event. One that makes no sense is ignored.
//   step(state, input) -> { state, out }      the state passed in is not changed
//
// input: { kind, wall, mono, ... }  (wall: ms since the epoch; mono: monotonic ms, pauses while the unit sleeps)
//   { kind: 'helper', up: true | false }      the helper process started / is gone
//   { kind: 'line', line }                    a line the helper wrote (lib/easy-exit/protocol.js)
//   { kind: 'settings', settings, master }    the feature's settings section and the master switch
//   { kind: 'comfort', on }                   Comfort's easy exit setting (D9): on, ours is Disabled
//   { kind: 'tick' }                          time passed (the shell ticks at out.wakeAt)
//   { kind: 'save-position', id }             read where the seat is now, for "save current position as exit
//                                             position"; the answer comes as out.saved
// out: {
//   helper: [line]                            lines to the helper, in order
//   persist: undefined | object | null        the state to save (null: delete it); undefined: no change
//   status: { status, detail }                for the app: off, master-off, comfort, starting, ready, blocked,
//                                             exiting, out, returning, fault (detail: the reason; the shell adds
//                                             error: the helper keeps failing). comfort:
//                                             Comfort's easy exit is on, whether ours is switched on or not
//                                             (detail 'rear passenger': blocked, or out after a stopped exit;
//                                             'returns at the next standstill': out with the rearward rest held)
//   log: [text]
//   wakeAt: mono ms | null                    when the core wants a tick
//   saved: [{ id, ok, position: { SLV, SHV, LNV, SNV } | why }]   answers to save-position
// }
//
// settings (the feature's section, lib/easy-exit.js): { enabled, exitMode: 'automatic' | 'fixed',
//   moveBack: 'little' | 'medium' | 'max', exitPosition: { SLV, SHV[, LNV, SNV] } | null,
//   rearBlock: "Disabled with rear passengers", on unless false, returnIfMoved: "Return even if the seat was
//   moved", on unless false, ... }
//
// States (spec): disabled (ours off, the master switch off, or Comfort's easy exit on), idle, exiting, out,
// returning, fault. Interruptions (D13, D17, D21): a switch-on, losing
// standing, a rear buckle or the seat switch stop the exit (Out, the sitting position kept); the door opening or the
// seat switch stop the return; a rearward drive needs the car standing and no rear passenger, at every motor job,
// and a return holds it otherwise and finishes it at the next standstill. The seat switch is the car's own signal
// (0xb512 0x8017: fore-aft switch or memory 1 held): a press stops any running move at once as the seat switch
// (one abort, STOP, switched, nothing learned), also after a failed move's STOPs (no retry, no Fault count); the
// position-based checks in motion.js remain the fallback. A switch heard held when a move would start (the exit,
// the return or a retry) starts nothing: the state stays as it was (Out keeps the sitting position) until the
// switch is released and the next proper trigger comes. A press while the rest of a return waits (D17) cancels
// that rest like the driver's door opening, even while driving and as a held level: Out keeps the sitting
// position (Idle drops it with "Return even if the seat was moved" off) until the next return event. A press after
// a return's motors were confirmed stopped, while only the session is being closed, ends as a finished return
// (Idle, sitting position dropped) in both settings, without remembering it in `returned`. Memory 1 heard held
// (also first heard held) drops the remembered sitting position from the last return so the next exit takes the
// seat's real position; during an exit whose sitting position has not been read yet the drop waits until that exit
// ends, so the exit's own sitting position still uses it, and a press during a return never leaves it set.
// A failed move is tried again at once, where it could start now (a stop heard while it was failing ends it
// instead); three in a row put it into
// Fault until the next switch-on (D25). A rear-left belt heard buckled also blocks the exit until the next
// switch-on after the car was switched off (D32); the return's rearward check keeps to the belt's value now (D31).
// Persisted (D27, D15, D32): { automatic, rearBelt, sitting, out } when the exit finishes (or stops, or ends in
// Fault), and when a stopped return leaves the seat elsewhere (the new out position); { automatic, rearBelt } when
// the rear-left belt memory is set or cleared; { automatic } (or null on a manual) when the return finishes or the
// sitting position is dropped; { automatic: true } once, when gear P is first seen. Never during a move: a write
// asked for while one runs (or as a failed move's try again starts) waits until it has ended.
'use strict';

const P = require('./protocol');
const signals = require('./signals');
const linkLib = require('./link');
const motion = require('./motion');

// The exit position (spec D3, D12, D16, D20). Automatic: fore-aft only, back by the level's counts (rearward is
// minus). Fixed: the saved position (settings.exitPosition), fore-aft never forward.
const MOVE_BACK = { little: 100, medium: 200, max: 250 };
const DEFAULT_MOVE_BACK = 'medium';
// A wake from a sleep: the wall clock moved this much further than the monotonic one, which pauses while the head
// unit sleeps (workspace car-docs/head-unit.md, "Clocks across a sleep"). A wall clock set by hand or by the car
// looks the same; it only makes the readings stale, the safe side.
const WAKE_JUMP_MS = 1000;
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

// The saved state: { automatic: true } once gear P has been seen (D15), { rearBelt: true } while the rear-left belt is
// remembered (D32), plus { sitting, out } while Out. An older file without rearBelt reads as not remembered.
function restored(saved) {
  const r = { automatic: false, rearBelt: false, sitting: null, out: null };
  if (!saved || typeof saved !== 'object') return r;
  r.automatic = saved.automatic === true;
  r.rearBelt = saved.rearBelt === true;
  if (validPosition(saved.sitting) && saved.sitting.SLV !== undefined) {
    r.sitting = saved.sitting;
    r.out = validPosition(saved.out) ? saved.out : null;
  }
  return r;
}

// Asks for the state to be written: at the end of the step, or once the move that runs then has ended (D27).
function save(s) { s.savePending = true; }

function toSave(s) {
  const v = {};
  if (s.automatic) v.automatic = true;
  if (s.rearBelt) v.rearBelt = true;
  if (s.sitting) { v.sitting = s.sitting; v.out = s.out; }
  return Object.keys(v).length ? v : null;
}

function init(opts) {
  const o = opts || {};
  const saved = restored(o.saved);
  return {
    opts: { motion: o.motion || null },
    phase: 'disabled',
    settings: { enabled: false },
    master: true,
    comfort: false,       // Comfort's easy exit is on (D9)
    link: linkLib.init(),
    subsLeft: null,       // subscriptions not yet answered; null before the helper is up
    subError: '',
    car: signals.init(),
    clockGap: null,       // wall - mono at the last input: a jump in it is a sleep
    motion: null,
    moving: null,         // what the running move is: 'exit' | 'return'
    resume: false,        // Out with the rearward rest of a return left for the next standstill (D17)
    exitTargets: null,    // where the running exit goes (a try again goes to the same place)
    failures: 0,          // failed moves in a row (D25)
    faultWhy: '',
    learned: {},          // speed and coast per axis and direction (lib/easy-exit/motion.js); kept while running
    sitting: saved.sitting,  // where the driver sat, kept from the exit until the return
    returned: null,          // the last return that finished: { sitting: the true sitting position it returned to,
                             // pos: where the seat really stopped }; not persisted
    returnedDrop: false,     // memory 1 was heard held during an exit: its `returned` is dropped once that exit ends
    out: saved.out,          // where the exit left the seat
    blocked: '',             // why the last switch-off moved nothing or its exit stopped (the rear passenger
                             // block), until the next switch-off, a switch-on or the return
    rearBelt: saved.rearBelt, // the rear-left belt was heard buckled (D32): blocks the exit until the next switch-on
                              // after the car was switched off; persisted
    automatic: saved.automatic,       // gear P has ever been seen: an automatic (D15)
    automaticSaved: saved.automatic,  // ... and that is on disk
    savePending: false,               // a write asked for, held until no move runs (D27)
  };
}

function enabled(s) { return s.settings.enabled === true && s.master && !s.comfort; }
function linkReady(s) { return s.link.up && s.subsLeft === 0; }

function status(s) {
  if (s.comfort && s.master) return { status: 'comfort', detail: '' };
  if (!s.settings.enabled) return { status: 'off', detail: '' };
  if (!s.master) return { status: 'master-off', detail: '' };
  if (!linkReady(s) && s.phase === 'idle') return { status: 'starting', detail: s.subError };
  if (s.phase === 'fault') return { status: 'fault', detail: s.faultWhy };
  if (s.blocked && s.phase === 'idle') return { status: 'blocked', detail: s.blocked };
  if (s.blocked && s.phase === 'out') return { status: 'out', detail: s.blocked };
  // disabled while switched on: a stopped move ending (enable), out where it stops
  const map = { idle: 'ready', exiting: 'exiting', out: 'out', returning: 'returning', disabled: 'out' };
  return { status: map[s.phase], detail: s.phase === 'out' && s.resume ? 'returns at the next standstill' : '' };
}

function step(prev, input) {
  const s = JSON.parse(JSON.stringify(prev));
  const out = { helper: [], persist: undefined, status: null, log: [], wakeAt: null, saved: [] };
  const ctx = { now: input.mono, wall: input.wall, out: out, log: (t) => out.log.push(t) };
  // asked before every rearward motor job (motion.js): the car as heard at that moment
  ctx.mayRearward = () => mayRearward(s, ctx);
  wakeCheck(s, ctx);
  guard(s, ctx);

  if (input.kind === 'settings') onSettings(s, ctx, input);
  else if (input.kind === 'comfort') onComfort(s, ctx, input.on === true);
  else if (input.kind === 'helper') onHelper(s, ctx, input.up);
  else if (input.kind === 'line') onLine(s, ctx, input.line);
  else if (input.kind === 'tick') onTick(s, ctx);
  else if (input.kind === 'save-position') onSavePosition(s, ctx, input.id);
  guard(s, ctx);
  enable(s, ctx);
  resume(s, ctx);

  // D27: written only once no move runs (a failed move's try again starts in the step that asked for the write)
  if (s.automatic && !s.automaticSaved) s.savePending = true;
  if (s.savePending && !s.motion) {
    out.persist = toSave(s);
    s.savePending = false;
    s.automaticSaved = !!(out.persist && out.persist.automatic);
  }
  out.status = status(s);
  let w = Math.min(linkLib.wakeAt(s.link), s.motion ? motion.wakeAt(s.motion) : Infinity);
  // while a move runs, a tick when the gear heard last goes stale: standing is lost then without an event
  const stale = signals.staleAt(s.car, s.automatic);
  if (s.motion && stale > input.mono) w = Math.min(w, stale);
  out.wakeAt = w === Infinity ? null : w;
  return { state: s, out: out };
}

// Out with the rearward rest of a return left (D17): it runs at the next standstill (and the rear-left seat free),
// the driver's door shut. The driver's door opening or a seat switch press cancels the rest (onEdge/guard), until
// the next return event.
function resume(s, ctx) {
  if (s.phase !== 'out') s.resume = false;
  if (!s.resume || s.motion || !linkReady(s) || !mayRearward(s, ctx) || !signals.doorShut(s.car)) return;
  s.resume = false;
  ctx.log('standing again: the rest of the return');
  startReturn(s, ctx);
}

// A rearward fore-aft drive is allowed only while the car stands and, with "Disabled with rear passengers" on, the
// rear-left belt isn't heard buckled now (spec D30, D31: "no rearward move unless standing and not rear-blocked").
// The remembered belt blocks only the exit (D32), not a rearward return. The return holds a rearward drive
// otherwise, and finishes it when both hold again.
function mayRearward(s, ctx) {
  return isStanding(s, ctx) && !rearBlockedNow(s);
}

function isStanding(s, ctx) { return signals.standing(s.car, ctx.now, s.automatic); }

// The car's seat switch signal (0xb512 0x8017: fore-aft switch or memory 1 held): during a move it stops at once as
// the seat switch (D13, D21), in every phase, also after a failed move's STOPs (motion.seatSwitch sets aborted and
// switched: no retry, no Fault count, nothing learned; the core's outcome is the same as the position-detected
// seat switch). While Out waits for the rest of a return (D17) a press cancels the rest like the driver's door
// opening, also while driving: the sitting position is kept, or dropped (Idle) with "Return even if the seat was
// moved" off, until the next return event. The held level counts too, also when first heard held.
function seatSwitchCheck(s, ctx) {
  if (!signals.seatHeld(s.car)) return;
  if (s.motion) {
    if (s.motion.aborted) return;
    ctx.log('the seat switch: stop');
    motion.seatSwitch(s.motion, s.link, ctx, 'seat switch');
    return;
  }
  if (!s.resume || s.phase !== 'out') return;
  s.resume = false;
  if (!returnIfMoved(s)) {
    ctx.log('the seat switch during the return, "return even if the seat was moved" off: stays');
    dropSitting(s, ctx);
  } else {
    ctx.log('the seat switch: the rest of the return waits for the next return event');
  }
}

// Ticket 16: memory 1 moves the seat without easy exit, so the last return's remembered sitting position is stale.
// Drop it; during an exit that has not read its sitting position yet the drop waits for the exit's end (moveDone),
// where the old memory still applies to that exit (the press came after its first read).
function memory1Held(s, ctx) {
  if (!s.returned) return;
  if (s.motion && s.moving === 'exit' && !s.sitting) {
    s.returnedDrop = true;
    return;
  }
  ctx.log('memory 1 pressed: the remembered sitting position is dropped');
  s.returned = null;
  s.returnedDrop = false;
}

// The standing check while a move runs (D13, D17): the exit stops when the car no longer stands; the return goes
// on, but never rearward (motion.js holds the rearward fore-aft drive and STOPs it if it runs).
function guard(s, ctx) {
  seatSwitchCheck(s, ctx);
  if (!s.motion || mayRearward(s, ctx)) return;
  if (s.phase === 'exiting') {
    if (isStanding(s, ctx)) return;   // the rear passenger: rearCheck stops the exit
    if (!s.motion.aborted) ctx.log('not standing during the exit: stop');
    motion.abort(s.motion, s.link, ctx, 'not standing');
  } else if (s.phase === 'returning') {
    motion.holdRearward(s.motion, s.link, ctx);
  }
}

// D7: after a sleep every reading is stale until it is heard again; the monotonic clock paused across it, so a gear
// P from before a long sleep would otherwise look fresh.
function wakeCheck(s, ctx) {
  const gap = ctx.wall - ctx.now;
  if (s.clockGap !== null && Math.abs(gap - s.clockGap) > WAKE_JUMP_MS) {
    ctx.log('woke from a sleep (the wall clock jumped ' + Math.round((gap - s.clockGap) / 1000) + ' s): every reading is stale');
    s.car = signals.init();
  }
  s.clockGap = gap;
}

function onSettings(s, ctx, input) {
  s.settings = Object.assign({}, input.settings);
  s.master = input.master !== false;
  enable(s, ctx);
}

// D9: while Comfort's easy exit is on, ours is Disabled (a move stops; the sitting position is kept).
function onComfort(s, ctx, on) {
  if (on === s.comfort) return;
  s.comfort = on;
  ctx.log('Comfort\'s easy exit ' + (on ? 'on: ours is disabled' : 'off'));
  enable(s, ctx);
}

// The Disabled rows of the state machine table. Back on while the stopped move's STOP is still unanswered, it
// stays Disabled until the move has ended (moveDone keeps the sitting position), then comes back (step runs this
// after every input).
function enable(s, ctx) {
  if (enabled(s) && s.phase === 'disabled') {
    if (s.motion) return;
    s.phase = s.sitting ? 'out' : 'idle';
    s.failures = 0;
    s.faultWhy = '';
  } else if (!enabled(s) && s.phase !== 'disabled') {
    // any -> Disabled: stop if moving; keep the sitting and out positions
    if (s.motion) motion.abort(s.motion, s.link, ctx, 'disabled');
    s.phase = 'disabled';
  }
}

function onHelper(s, ctx, up) {
  if (up) {
    s.link = linkLib.init();
    s.link.up = true;
    s.subsLeft = P.SUBS.filter((sub) => !sub[2]).length;
    s.subError = '';
    s.car = signals.init();
    P.SUBS.forEach((sub) => linkLib.sub(s.link, ctx, sub[1], 'sub:' + sub[0]));
    return;
  }
  s.subsLeft = null;
  answers(s, ctx, linkLib.down(s.link, ctx));
  s.car = signals.init();
}

function onLine(s, ctx, line) {
  const msg = P.parseLine(line);
  if (!msg) return;
  if (msg.type === 'ev') {
    const edges = signals.onEvent(s.car, msg, ctx.now);
    if (s.car.gear === signals.GEAR_P && !s.automatic) { s.automatic = true; ctx.log('gear P seen: an automatic'); }
    // D32: only a belts message heard as exactly 1 sets the memory, whatever the car's condition (it can only keep
    // the seat still; a belt after the switch-off or during a remote start is remembered but cleared at the next
    // switch-on after the off state).
    if (msg.key === P.EV.belt && signals.rearLeftBuckled(s.car) && !s.rearBelt) {
      s.rearBelt = true;
      ctx.log('the rear-left belt was heard buckled: remembered until the next switch-on');
      save(s);
    }
    if (msg.key === P.EV.seat && s.car.seatMem1 === true) memory1Held(s, ctx);
    guard(s, ctx);
    edges.forEach((e) => onEdge(s, ctx, e));
    rearCheck(s, ctx);
  }
  answers(s, ctx, linkLib.onLine(s.link, ctx, msg));
}

// D26: a rear-left belt buckled during the exit stops it at once (any try of it, also one already failing); the
// sitting position is kept (moveDone).
function rearCheck(s, ctx) {
  if (!s.motion || s.moving !== 'exit' || s.phase !== 'exiting' || s.motion.aborted || !rearBlocked(s)) return;
  ctx.log('the rear-left belt buckled during the exit: stop');
  s.blocked = REAR_PASSENGER;
  motion.abort(s.motion, s.link, ctx, 'rear passenger');
}

// "Save current position as exit position": one position read, not while the seat moves.
function onSavePosition(s, ctx, id) {
  let why = '';
  if (!enabled(s)) why = 'easy exit is off';
  else if (!linkReady(s)) why = 'the car helper is not ready';
  else if (s.motion) why = 'the seat is moving';
  if (why) { ctx.out.saved.push({ id: id, ok: false, why: why }); return; }
  linkLib.uds(s.link, ctx, P.READ_POSITIONS, 'save:' + id);
}

function onTick(s, ctx) {
  answers(s, ctx, linkLib.tick(s.link, ctx));
  if (s.motion) {
    const r = motion.tick(s.motion, s.link, ctx);
    if (r) moveDone(s, ctx, r);
  }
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
        ctx.log('subscribe ' + name + ': ' + a.why + ' (optional: the seat switch falls back to the positions)');
      } else {
        s.subError = 'subscribe ' + name + ': ' + a.why;
        ctx.log(s.subError);
      }
    } else if (a.tag.indexOf('save:') === 0) {
      const id = a.tag.slice(5);
      const pos = a.ok && a.uds[0] === 0x62 ? P.parsePositions(a.uds) : null;
      if (pos && P.AXES.every((x) => pos[x] !== undefined)) ctx.out.saved.push({ id: id, ok: true, position: pos });
      else if (pos) ctx.out.saved.push({ id: id, ok: false, why: 'the seat module did not report every axis' });
      else ctx.out.saved.push({ id: id, ok: false, why: 'the seat module did not answer: ' + (a.why || 'not a position') });
    } else if (a.tag === 'motion' && s.motion) {
      const r = motion.onAnswer(s.motion, s.link, ctx, a);
      if (r) moveDone(s, ctx, r);
    }
  });
}

function onEdge(s, ctx, e) {
  if (e.type === 'switched-on' || e.type === 'switched-off') s.blocked = '';
  // D32: the rear-left belt memory clears at a switch-on after the car was off, and at nothing else. A service
  // restart while the car is on hears its first condition as on (no edge), so it is no switch-on. Auto start/stop
  // keeps the condition driving and a remote start keeps it standby (no edge); the driver's switch-on clears it
  // even while the remote-start signal still reads active for a moment (visit 4).
  if (e.type === 'switched-on' && s.rearBelt) {
    s.rearBelt = false;
    ctx.log('switched on: the rear passenger memory is cleared');
    save(s);
  }
  if (e.type === 'switched-on' && s.phase === 'fault') {
    // Fault -> Idle, or Out (D25): this switch-on only clears it; the return waits for the next event
    ctx.log('switched on: the fault is cleared');
    s.phase = s.sitting ? 'out' : 'idle';
    s.failures = 0;
    s.faultWhy = '';
    return;
  }
  if (e.type === 'switched-on' && s.phase === 'exiting' && s.motion) {
    // Exiting -> Out (D13): stop; the sitting position is kept
    ctx.log('switched on during the exit: stop');
    motion.abort(s.motion, s.link, ctx, 'switched on');
    return;
  }
  if (e.type === 'door-opened' && s.resume) {
    ctx.log('the driver\'s door opened: the rest of the return waits for the next return event');
    s.resume = false;
  }
  if (e.type === 'door-opened' && s.phase === 'returning' && s.motion) {
    // Returning -> Out (D21): stop until the next return event
    ctx.log('the driver\'s door opened during the return: stop');
    motion.abort(s.motion, s.link, ctx, 'door open');
    return;
  }
  if (e.type === 'buckled' || e.type === 'switched-on') { onReturnEvent(s, ctx, e); return; }
  if (e.type !== 'switched-off') return;
  if (s.phase !== 'idle' || !linkReady(s) || s.motion) return;
  if (!signals.standing(s.car, ctx.now, s.automatic)) { ctx.log('switched off, not standing: no exit'); return; }
  if (rearBlocked(s)) {
    s.blocked = REAR_PASSENGER;
    ctx.log('switched off while standing, the rear-left belt ' +
      (signals.rearLeftBuckled(s.car) ? 'buckled' : 'was buckled during the drive') + ': blocked, no exit');
    return;
  }
  const targets = exitTargets(s.settings);
  if (!targets) { ctx.log('switched off while standing: Fixed, but no exit position saved: no exit'); return; }
  if (signals.seatHeld(s.car)) {
    ctx.log('switched off while standing, the seat switch held: no exit');
    return;
  }
  ctx.log('switched off while standing: exit');
  s.phase = 'exiting';
  s.exitTargets = targets;
  startExit(s, ctx);
}

function startExit(s, ctx) {
  s.motion = motion.start(s.link, ctx, s.exitTargets, s.opts.motion, s.learned);
  s.moving = 'exit';
}

// "Disabled with rear passengers" (D18, D26): on unless the setting says off.
function rearBlock(settings) { return settings.rearBlock !== false; }
// ... and a rear passenger heard now (D30): the rearward return and the running exit's stop use this.
function rearBlockedNow(s) { return rearBlock(s.settings) && signals.rearLeftBuckled(s.car); }
// The exit's block (D32): heard now, or remembered from during the drive.
function rearBlocked(s) { return rearBlockedNow(s) || (rearBlock(s.settings) && s.rearBelt); }

// Where the exit goes: { axis: { by } | { to, noForward } }, or null (Fixed, nothing saved).
function exitTargets(settings) {
  if (settings.exitMode === 'fixed') {
    const p = settings.exitPosition;
    if (!validPosition(p) || !P.AXES.some((a) => p[a] !== undefined)) return null;
    const t = {};
    P.AXES.forEach((a) => { if (p[a] !== undefined) t[a] = { to: p[a], noForward: a === 'SLV' }; });
    return t;
  }
  const level = MOVE_BACK.hasOwnProperty(settings.moveBack) ? settings.moveBack : DEFAULT_MOVE_BACK;
  return { SLV: { by: -MOVE_BACK[level] } };
}

// Out -> Returning (D5, D11): the driver's belt newly buckled, or a switch-on that isn't a remote start, with the
// driver's door shut at that moment. Only edges heard while Out count: the exit has finished.
function onReturnEvent(s, ctx, e) {
  if (s.phase !== 'out' || !linkReady(s) || s.motion) return;
  const what = e.type === 'buckled' ? 'driver buckled' : 'switched on';
  if (e.type === 'switched-on' && e.remote) { ctx.log(what + ' during a remote start: no return'); return; }
  if (!signals.doorShut(s.car)) { ctx.log(what + ', the driver\'s door not shut: no return'); return; }
  if (signals.seatHeld(s.car)) { ctx.log(what + ', the seat switch held: no return'); return; }
  ctx.log(what + ', door shut: return');
  startReturn(s, ctx);
}

// The return to the sitting position. With "Return even if the seat was moved" off (D14, D22), checked as it is
// about to start: an axis that is neither where the exit left it nor where the driver sat has been moved while
// out, and nothing moves. A fold returns to one of the two (car-docs/vehicle-signals.md: exactly back, or after
// an exit to the fore-aft position from before it; Comfort's bug 019), so it never cancels the return.
function startReturn(s, ctx, again) {
  s.blocked = '';
  s.phase = 'returning';
  const targets = {};
  let only = null;
  if (!returnIfMoved(s) && s.out && !again) {
    only = { at: {}, counts: MOVED_COUNTS };
    P.AXES.forEach((a) => { if (s.sitting[a] !== undefined && s.out[a] !== undefined) only.at[a] = [s.out[a], s.sitting[a]]; });
  }
  P.AXES.forEach((a) => { if (s.sitting[a] !== undefined) targets[a] = { to: s.sitting[a] }; });
  s.motion = motion.start(s.link, ctx, targets, s.opts.motion, s.learned, only);
  s.moving = 'return';
}

function returnIfMoved(s) { return s.settings.returnIfMoved !== false; }

function dropSitting(s, ctx) {
  s.phase = 'idle';
  s.sitting = null;
  s.out = null;
  save(s);
}

// Where a stopped return left the seat becomes the out position (persisted when it changed), so that "moved while
// out" (D14) later compares with where we left it.
function movedOut(s, ctx, pos) {
  const out = Object.assign({}, s.out);
  let changed = false;
  Object.keys(pos).forEach((a) => {
    if (out[a] === undefined || Math.abs(out[a] - pos[a]) > MOVED_COUNTS) changed = true;
    out[a] = pos[a];
  });
  if (!changed) return;
  s.out = out;
  save(s);
}

// A move that failed (not one stopped on purpose, nor a return that found the seat moved) counts towards Fault
// (D25): it is tried again at once, and three in a row put easy exit into Fault. A move that finishes starts the
// count over.
function moveDone(s, ctx, r) {
  const moving = s.moving;
  s.motion = null;
  s.moving = null;
  if (r.learned) s.learned = r.learned;
  ctx.log('move ' + (r.ok ? 'done' : (r.aborted ? 'stopped: ' : 'failed: ') + r.why) + ' at ' + JSON.stringify(r.pos));
  const failed = !r.ok && !r.aborted;
  if (r.ok && !r.held.length && !r.notAt) s.failures = 0;
  if (failed) s.failures++;
  if (moving === 'return') {
    if (s.phase !== 'returning') return;     // stopped (disabled): the sitting position is kept
    if (r.notAt) {
      // Out -> Idle (D14, D22): moved while out, "return even if the seat was moved" off
      ctx.log('the seat was moved while out, "return even if the seat was moved" off: stays');
      dropSitting(s, ctx);
    } else if (r.switched && r.ok && !r.held.length) {
      // The switch came after the motors were confirmed stopped, while only the session was being closed: the
      // return has finished, so it ends Idle with the sitting position dropped in both settings (Out would let the
      // next switch-on move the seat over the driver's own adjustment). It is not remembered for drift (the driver
      // has taken over).
      ctx.log('returned: the seat switch came after the motors stopped');
      dropSitting(s, ctx);
    } else if (r.switched) {
      // Returning -> Idle when "return even if the seat was moved" is off (D21, D22): the driver took over and the
      // seat stays where they put it; otherwise Out with the sitting position kept
      if (!returnIfMoved(s)) {
        ctx.log('the seat switch during the return, "return even if the seat was moved" off: stays');
        dropSitting(s, ctx);
      } else {
        s.phase = 'out';
        movedOut(s, ctx, r.pos);
      }
    } else if (r.ok && !r.held.length) {
      // Returning -> Idle: the sitting position is used up. Remember both it (the true sitting position) and where
      // the seat really stopped (a return that failed, was stopped or found the seat moved does not replace them).
      ctx.log('returned');
      s.returned = { sitting: Object.assign({}, s.sitting), pos: Object.assign({}, r.pos) };
      dropSitting(s, ctx);
    } else if (failed && (fault(s, ctx, r.why) || mayReturnAgain(s, ctx))) {
      movedOut(s, ctx, r.pos);
      if (s.phase === 'fault') return;
      ctx.log('the return failed (' + s.failures + ' in a row): again');
      startReturn(s, ctx, true);
    } else {
      // Returning -> Out: the door opened, the seat switch, or the car no longer stands with only rearward drives
      // left; the sitting position is kept, the out position is where the seat stopped
      s.phase = 'out';
      movedOut(s, ctx, r.pos);
      if (failed) ctx.log('the return failed, and may not start again now: out until the next return event');
      else if (r.held.length && !r.aborted) {
        // D17: the rest at the next standstill (with the door shut), without a new return event
        ctx.log('not standing (or a rear passenger): the rearward rest of the return waits for the next standstill');
        s.resume = true;
      }
    }
    return;
  }
  // the exit: the sitting position is where the first try found the seat, unless the seat is still where the last
  // finished return stopped (per axis: within read noise) and the return missed its true sitting position
  if (r.from.SLV !== undefined && !s.sitting) {
    const sitting = {};
    P.AXES.forEach((a) => {
      if (r.from[a] === undefined) return;
      const last = s.returned;
      if (last && last.sitting[a] !== undefined && last.pos[a] !== undefined &&
        Math.abs(r.from[a] - last.pos[a]) <= SITTING_TOLERANCE) sitting[a] = last.sitting[a];
      else sitting[a] = r.from[a];
    });
    s.sitting = sitting;
    // a try again goes to the same place, not again as far from wherever the seat stopped
    P.AXES.forEach((a) => {
      const t = s.exitTargets[a];
      if (t && t.by !== undefined && r.from[a] !== undefined) s.exitTargets[a] = { to: r.from[a] + t.by };
    });
  }
  // ticket 16: memory 1 heard during this exit, deferred so its own sitting position above still used `returned`
  if (s.returnedDrop) {
    s.returned = null;
    s.returnedDrop = false;
  }
  if (s.sitting && r.from.SLV !== undefined) s.out = Object.assign({}, s.out, r.pos);
  if (s.phase === 'exiting' && failed) {
    if (fault(s, ctx, r.why)) { if (s.sitting) save(s); return; }
    if (mayExitAgain(s, ctx)) {
      ctx.log('the exit failed (' + s.failures + ' in a row): again');
      startExit(s, ctx);
      return;
    }
  }
  if (s.phase !== 'exiting' && s.phase !== 'disabled') return;
  if (!s.sitting) {
    // nothing moved: the sitting position was never read
    if (s.phase === 'exiting') s.phase = 'idle';
    return;
  }
  if (s.phase === 'exiting') s.phase = 'out';
  save(s);
}

// A failed move is tried again only where it could start now (spec D13, D18, D21): the exit while the car stands,
// isn't switched on and no rear passenger is heard; the return with the driver's door shut (a rearward drive in it
// is held as in any return). A stop on purpose during the failed move has already ended it (motion.js abort).
function mayExitAgain(s, ctx) {
  return linkReady(s) && isStanding(s, ctx) && !signals.switchedOn(s.car) && !rearBlocked(s) && !signals.seatHeld(s.car);
}
function mayReturnAgain(s, ctx) { return linkReady(s) && signals.doorShut(s.car) && !signals.seatHeld(s.car); }

// Three failed moves in a row: Fault (D25), no automatic move until the next switch-on. -> whether it is.
function fault(s, ctx, why) {
  if (s.failures < MAX_FAILURES) return false;
  ctx.log('fault: ' + s.failures + ' failed moves in a row (' + why + '): no automatic move until the next switch-on');
  s.phase = 'fault';
  s.faultWhy = why;
  s.resume = false;
  return true;
}

module.exports = { init: init, step: step, MOVE_BACK: MOVE_BACK, DEFAULT_MOVE_BACK: DEFAULT_MOVE_BACK };
