// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit: the seat motion controller. Pure. Moves axes of the driver's seat to their targets, steered by position
// (never by time): it opens the extended session, reads the hall counters, runs the motor jobs (two axes at most at
// once: three stall the backrest), re-sends each job well inside the module's 3 s self-stop, reads the position
// between, and sends each axis' STOP (still `urgent` in the helper protocol, but sent one at a time through the
// gateway) early by the coast and the STOP's way through the gateway. Speed and coast are learned per axis and
// direction: the speed live from the reads during the move (a height motor runs 12-13 % slower with the engine off),
// the coast from where the last move of that axis and direction ended. Every move ends with a STOP on each axis it
// ran (or with no motor started), waits for position reads to confirm each stopped axis stands still (STOP again if
// it still moves), has a deadline for its motors and one for the whole move (every phase: a request answered
// "response pending" again and again), and closes the session. A fore-aft axis that stops making progress at its
// end stop is done; too little progress without standing still, or movement against the drive, is the
// seat switch (aborted, no further motor job); fore-aft driven forward by itself is logged as the module's own move
// after a front backrest fold (stopMovedByItself), and stops the same way. The car's own seat switch signal
// (0xb512 0x8017, decoded in signals.js) stops a move through seatSwitch(); the position checks here remain the fallback for the switches,
// directions and memory buttons never captured and for when the signal is absent.
// Node 8 compatible. Car numbers: the workspace's car-docs/seat-module.md.
//
// The gateway carries one request at a time and drops a request sent while one is unanswered (car-tested at visit
// 6), so link.js sends them one at a time; STOPs for two axes go out one after the other (~0.2 s each). Two axes
// are started so that their ends are staggerMs apart where that can be planned, and an axis whose STOP must wait
// behind another's is stopped early by that wait.
//
// API (ctx: the core's step context, { now, out, log(text) }; link: lib/easy-exit/link.js state):
//   start(link, ctx, targets, overrides, learned, only, seat) -> motion state
//       targets: { SLV: { by: -200 } | { to: 33000, noForward: true }, SHV: { to: 32500 }, ... }; noForward: the
//       axis is left alone where reaching the target would move it forward (plus). learned: what an earlier result
//       gave (its `learned`), or null. seat: 'driver' (default) or 'passenger' (its module unit and request tag)
//   onAnswer(m, link, ctx, answer) -> null | result     an answer tagged 'motion' (lib/easy-exit/link.js)
//   tick(m, link, ctx) -> null | result
//   abort(m, link, ctx, why)        stop now; the result follows as for any move (aborted), in every phase: also
//                                   after the move has failed or its motors have stopped
//   seatSwitch(m, link, ctx, why)   the seat switch: stop as abort() does, with switched set (no learning, no failure)
//   holdRearward(m, link, ctx)      no rearward fore-aft drive for the rest of the move (STOP if it runs)
//   wakeAt(m) -> ms | Infinity
//   ctx.mayRearward() is asked before every rearward fore-aft job: false holds the axis
//   only: { at: { axis: [counts...] }, counts } | null: after the first read, an axis further than counts from all
//       its values ends the move before any motor runs (result notAt)
// result: { ok, why, aborted, switched, notAt, held, from: { axis: counts }, pos: { axis: counts }, learned }
//   from: every target axis as read before the move (none if never read); pos: as read after it. aborted: stopped
//   on purpose (abort, in any phase; ok as well when the move had already finished its motors); switched: stopped because the seat moved by itself (the seat switch, or a fold: why says which); held: axes left short
//   because a rearward drive wasn't allowed; notAt: the axis that wasn't where `only` said.
'use strict';

const P = require('./protocol');
const linkLib = require('./link');

const DEFAULTS = {
  tolerance: 3,        // counts: a target this close needs no move
  resendMs: 500,       // the job again (the module stops by itself 3.0 s after the last one)
  moduleStopMs: 3000,  // the module's own stop after the last job: a resend never waits so long (a slow gateway)
  unmeasuredMargin: 1.1, // a STOP planned before any read of the move assumes the axis this much faster: short
                       // rather than past (unmeasured speeds differ by up to 7 %: engine off, the passenger's seat)
  startMs: 100,        // a motor starts this long after its job (30-200 ms measured)
  settleMs: 300,       // after a STOP's answer, before the first position read that confirms it stopped (the coast
                       // is ~0.1 s)
  confirmMs: 200,      // between the two position reads that confirm an axis stands still after its STOP
  stillCounts: 1,      // more counts than this between those reads: it still moves, STOP again
  coastCounts: 6,      // after a STOP (4-14 measured), until learned
  rttMs: 220,          // a UDS round trip until measured (190-300 measured)
  // counts/s by axis, [plus, minus], engine on (car-docs/seat-module.md), until learned. Seat tilt: not measured.
  rates: { SLV: [45.5, 51.3], SHV: [73.7, 90.0], LNV: [62.9, 69.2], SNV: [60, 66] },
  minRate: 30,         // for the deadline
  deadlineSlackMs: 3000,
  // the whole move's deadline, across every phase (each request may be held up by NRC 0x78 again and again):
  openMs: 10000,       // from the start to the first read (the session and the read: 3 s each, unanswered)
  endMs: 15000,        // from the motor deadline to the session's close (the STOPs, the final read, the close)
  maxStops: 3,         // STOP attempts per axis before giving up (the module's own 3 s stop is the last resort)
  maxMotors: 2,        // three at once stall the backrest
  staggerMs: 600,      // how far apart two axes running together are planned to end
  startGraceMs: 400,   // after an axis' first job, before its speed and progress count
  speedWindowMs: 300,  // the least time a live speed is measured over
  stallMs: 600,        // no progress of stallCounts in this long, while driven: stalled (fore-aft: the end stop)
  stallCounts: 10,     // 0: never stalled
  minProgress: 0.3,    // less than this share of the expected progress for the time the motor has run: too little
                       // (not the end stop if the seat did not stand still; a slow motor still clears 0.3)
  switchCounts: 4,     // an axis moving this far in a way we don't drive it: the seat switch (or the module's own
                       // move: a fold, a memory recall); 0: never
};

function cfg(m) { return Object.assign({}, DEFAULTS, m.cfg || {}); }
function key(axis, dir) { return axis + (dir === P.PLUS ? '+' : '-'); }

// What a request is: 'session' | 'read' | 'job' | 'stop', and its axis.
function kindOf(req) {
  if (req[0] === 0x10) return 'session';
  if (req[0] === 0x22) return 'read';
  return req[4] === 0 ? 'stop' : 'job';
}
function axisOf(req) { return P.AXES[req[3]]; }

function start(link, ctx, targets, overrides, learned, only, seat) {
  const seatName = seat === 'passenger' ? 'passenger' : 'driver';
  const m = { cfg: overrides || null, only: only || null, learned: JSON.parse(JSON.stringify(learned || {})), phase: 'session', axes: {},
    seen: {}, seat: seatName, unit: P.SEAT_UNIT[seatName], tag: 'motion:' + seatName,
    order: P.AXES.filter((a) => targets[a]), startedAt: ctx.now, deadline: null, endBy: null, failed: null, rtt: null,
    busy: null, last: null, settleUntil: null };
  m.order.forEach((a) => {
    const t = targets[a];
    m.axes[a] = { by: t.by, to: t.to, noForward: !!t.noForward, from: null, pos: null, dir: 0, st: 'wait',
      startAt: null, firstJobAt: null, lastJobAt: null, stopAt: null, stopSentAt: null, stops: 0, endStop: false,
      confirmAt: null, confirmPos: null, confirmNextAt: null, best: undefined, reversed: 0, hist: [] };
  });
  m.endBy = ctx.now + cfg(m).openMs;
  send(m, link, ctx, P.SESSION_EXTENDED);
  return m;
}

// A request that is not a STOP: one at a time.
function send(m, link, ctx, req) {
  const kind = kindOf(req);
  // q: how long it waits behind STOPs in the gateway, not part of the round trip measured from it
  m.busy = { kind: kind, axis: kind === 'job' ? axisOf(req) : null, sentAt: ctx.now, q: ownQueueWait(m, ctx.now) };
  m.last = kind;
  linkLib.uds(link, ctx, req, m.tag, false, m.unit);
}

function result(m) {
  const r = { ok: !m.failed, why: m.failed || '', aborted: !!m.aborted, switched: !!m.switched, notAt: m.notAt || null, from: {}, pos: {}, held: [],
    learned: m.learned };
  m.order.forEach((a) => {
    const x = m.axes[a];
    if (x.from !== null) r.from[a] = x.from;
    if (x.pos !== null) r.pos[a] = x.pos;
    if (x.held) r.held.push(a);
  });
  return r;
}

function rtt(m) { return m.rtt === null ? cfg(m).rttMs : m.rtt; }
function learnedOf(m, axis, dir) { return m.learned[key(axis, dir)] || {}; }
function coast(m, x, axis) {
  const l = learnedOf(m, axis, x.dir);
  return l.coast !== undefined ? l.coast : cfg(m).coastCounts;
}
function plannedRate(m, axis, dir) {
  const l = learnedOf(m, axis, dir);
  return l.rate || cfg(m).rates[axis][dir === P.PLUS ? 0 : 1];
}

// The axis' speed now (counts/s): measured over the reads of this move once it has run long enough, else learned.
function liveRate(m, x, now) {
  const c = cfg(m);
  const h = x.hist.filter((e) => e.t >= x.firstJobAt + c.startGraceMs);
  if (h.length >= 2) {
    const a = h[0];
    const b = h[h.length - 1];
    if (b.t - a.t >= c.speedWindowMs && Math.abs(b.pos - a.pos) > 0) return Math.abs(b.pos - a.pos) / (b.t - a.t) * 1000;
  }
  return null;
}
function rateOf(m, axis, now) {
  const x = m.axes[axis];
  return liveRate(m, x, now) || plannedRate(m, axis, x.dir);
}

// Counts still to go in the direction of travel.
function remaining(x) { return x.dir === P.PLUS ? x.to - x.pos : x.pos - x.to; }
// Progress from one position to another along dir (positive with the drive, negative against it).
function progress(dir, from, to) { return dir === P.PLUS ? to - from : from - to; }

function running(m) { return m.order.filter((a) => m.axes[a].st === 'run'); }
function motorsOn(m) {
  return m.order.filter((a) => m.axes[a].st === 'run' || m.axes[a].st === 'stopping' || m.axes[a].st === 'confirm');
}
function confirming(m) { return m.order.filter((a) => m.axes[a].st === 'confirm'); }

// A rearward fore-aft job, the one drive that may push the driver from the pedals.
function rearward(axis, dir) { return axis === 'SLV' && dir === P.MINUS; }

function sendJob(m, link, ctx, axis) {
  const x = m.axes[axis];
  // never a motor job after a stop was asked for (abort, failure, seat switch), nor for an axis that is stopping
  if (m.aborted || m.failed || m.switched || (x.st !== 'wait' && x.st !== 'run')) return;
  if (rearward(axis, x.dir) && ctx.mayRearward && !ctx.mayRearward()) {
    // asked before every rearward job (the standing check repeats during every rearward move)
    hold(m, link, ctx, axis);
    return;
  }
  if (m.aborted || m.failed || m.switched) return;
  const first = x.st === 'wait';
  if (first) {
    x.st = 'run';
    x.firstJobAt = ctx.now;
    ctx.log('move ' + axis + ' ' + x.from + ' -> ' + x.to);
  }
  x.lastJobAt = ctx.now;
  send(m, link, ctx, P.motorJob(axis, x.dir));
  if (first) planFromJob(m, ctx, axis);
}

// A first job: when its STOP must leave, from the job itself (the job and the STOP take the same way through the
// gateway), where the reads that would plan it come back too late: with a slow gateway a short move would end
// before the read after its job returns.
function planFromJob(m, ctx, axis) {
  const c = cfg(m);
  const x = m.axes[axis];
  const r = rtt(m);
  // the job queues behind STOPs still in the gateway (and the other seat's traffic); the read after it comes back
  // two round trips after that
  const q = ownQueueWait(m, ctx.now) + (ctx.queueExtra ? ctx.queueExtra(ctx.now, false) : 0);
  const at = ctx.now + q + c.startMs + (remaining(x) - coast(m, x, axis)) / (plannedRate(m, axis, x.dir) * c.unmeasuredMargin) * 1000;
  if (at < ctx.now + q + 2 * r + 50) x.stopAt = Math.max(ctx.now, Math.round(at - queueWait(m, ctx, at)));
}

// The STOP: urgent in the helper protocol, but link.js sends it one at a time (waiting for the answer in flight)
// and resends it itself when unanswered; motion waits for the answer, confirms it stopped with position reads and
// stops again if the seat still moves.
function sendStop(m, link, ctx, axis) {
  const x = m.axes[axis];
  x.st = 'stopping';
  x.stops++;
  x.stopAt = null;
  x.stopSentAt = ctx.now;
  x.confirmAt = null;
  x.confirmPos = null;
  x.confirmNextAt = null;
  linkLib.uds(link, ctx, P.motorStop(axis), m.tag, true, m.unit);
}

// The axis is left where it is, unfinished (the car doesn't stand, or a rear passenger): STOP it if it runs. The
// result names it.
function hold(m, link, ctx, axis) {
  const x = m.axes[axis];
  if (x.held) return;
  x.held = true;
  ctx.log('move ' + axis + ': no rearward drive now (not standing, or a rear passenger)');
  if (x.st === 'run') sendStop(m, link, ctx, axis);
  else if (x.st === 'wait') x.st = 'done';
}

// Holds every rearward fore-aft drive (running or still to come), now and for the rest of the move.
function holdRearward(m, link, ctx) {
  if (m.phase === 'close' || m.phase === 'settle' || m.phase === 'final') return;
  m.noRearward = true;
  m.order.forEach((a) => {
    const x = m.axes[a];
    if (rearward(a, x.dir) && (x.st === 'run' || x.st === 'wait')) hold(m, link, ctx, a);
  });
  if (m.phase === 'run') pump(m, link, ctx);
}

function stopAll(m, link, ctx) {
  m.order.forEach((a) => {
    const x = m.axes[a];
    if (x.st === 'run') sendStop(m, link, ctx, a);
    else if (x.st === 'wait') x.st = 'done';
  });
}

function fail(m, link, ctx, why) {
  if (!m.failed) m.failed = why;
  stopAll(m, link, ctx);
}

// How long a STOP sent now waits in the gateway behind this move's STOPs still in it.
function ownQueueWait(m, now) {
  const r = rtt(m);
  return m.order.reduce((w, a) => {
    const x = m.axes[a];
    return x.st === 'stopping' && x.stopSentAt !== null ? Math.max(w, x.stopSentAt + r - now) : w;
  }, 0);
}

// ... plus the other seat's traffic when it shares the gateway with us (zero when only one seat moves).
function queueWait(m, ctx, now) {
  return ownQueueWait(m, now) + (ctx.queueExtra ? ctx.queueExtra(now, true) : 0);
}

// After a position read: for each running axis, when its STOP must leave. Now, or at a tick before the next read
// would come back, or later.
function plan(m, link, ctx) {
  const c = cfg(m);
  const r = rtt(m);
  // the axis nearest its end first: its STOP leaves first
  const order = running(m).map((a) => {
    const x = m.axes[a];
    const v = rateOf(m, a, ctx.now);
    return { a: a, x: x, v: v, at: ctx.now + (remaining(x) - coast(m, x, a)) / v * 1000 - r };
  }).sort((p, q) => p.at - q.at);
  order.forEach((o) => {
    const at = o.at - queueWait(m, ctx, Math.max(ctx.now, o.at));
    if (at <= ctx.now) sendStop(m, link, ctx, o.a);
    else if ((ctx.otherMoving && ctx.otherMoving()) || at < ctx.now + 2 * r + 50) o.x.stopAt = Math.round(at);
    else o.x.stopAt = null;   // with both seats sharing the gateway the next read may come later: always planned
  });
}

// A fore-aft axis that stopped making progress at the end of its rails (standing still) is done; another axis
// standing still is stalled (a fault). Too little progress without standing still, or movement against the drive,
// is the seat switch: abort, STOP, no further motor job.
function stalled(m, link, ctx, axis) {
  const c = cfg(m);
  const x = m.axes[axis];
  if (!c.stallCounts || ctx.now - x.firstJobAt < c.startGraceMs + c.stallMs) return false;
  const windowAt = ctx.now - c.stallMs;
  const then = x.hist.filter((e) => e.t <= windowAt && e.t >= x.firstJobAt);
  if (!then.length) return false;
  const was = then[then.length - 1].pos;
  const v = plannedRate(m, axis, x.dir);
  const got = progress(x.dir, was, x.pos);
  const windowMs = ctx.now - then[then.length - 1].t;
  let tooLittle = got < c.stallCounts || (v > 0 && got < v * windowMs / 1000 * c.minProgress);
  if (!tooLittle) {
    const base = x.hist.filter((e) => e.t >= x.firstJobAt + c.startGraceMs)[0];
    if (base && ctx.now - base.t >= c.stallMs) {
      const cumMs = ctx.now - base.t;
      if (progress(x.dir, base.pos, x.pos) < v * cumMs / 1000 * c.minProgress) tooLittle = true;
    }
  }
  if (!tooLittle) return false;
  const recent = x.hist.filter((e) => e.t >= windowAt);
  const all = [then[then.length - 1]].concat(recent.length ? recent : [{ t: ctx.now, pos: x.pos }]);
  let lo = Infinity, hi = -Infinity;
  all.forEach((e) => { lo = Math.min(lo, e.pos); hi = Math.max(hi, e.pos); });
  const stationary = hi - lo <= c.stillCounts && x.reversed <= c.stillCounts;
  if (stationary && axis === 'SLV') {
    ctx.log('move SLV: no progress at ' + x.pos + ': the end stop');
    x.endStop = true;
    sendStop(m, link, ctx, axis);
    return true;
  }
  if (stationary && axis !== 'SLV') {
    fail(m, link, ctx, 'stalled: ' + axis + ' at ' + x.pos + ', target ' + x.to);
    return true;
  }
  // It has only just stopped, without ever going back: it may be reaching the end of its rails. The next reads tell:
  // it stands still (the end stop, above) or runs on after a tap.
  const prev = x.hist[x.hist.length - 2];
  if (prev && Math.abs(x.pos - prev.pos) <= c.stillCounts && x.reversed <= c.stillCounts) return false;
  ctx.log('move: ' + axis + ' too little progress (' + got + ' counts in ' + Math.round(windowMs) + ' ms at ' +
    x.pos + '): the seat switch: stop');
  m.switched = true;
  abort(m, link, ctx, 'seat switch');
  return true;
}

// A STOP's answer is in: after the coast has settled, position reads confirm the axis stands still.
function confirmDue(m, now) {
  return confirming(m).some((a) => m.axes[a].confirmNextAt !== null && m.axes[a].confirmNextAt <= now);
}

// Confirmation samples from a position read: two reads confirmMs apart (the first after settleMs); if it still
// moves, STOP again.
function confirmPositions(m, link, ctx, positions) {
  const c = cfg(m);
  confirming(m).forEach((a) => {
    const x = m.axes[a];
    if (positions[a] === undefined || x.confirmNextAt === null || ctx.now < x.confirmNextAt) return;
    if (x.confirmPos === null) {
      x.confirmPos = positions[a];
      x.confirmNextAt = ctx.now + c.confirmMs;
      return;
    }
    if (Math.abs(positions[a] - x.confirmPos) <= c.stillCounts) {
      x.st = 'done';
      x.confirmPos = null;
      x.confirmNextAt = null;
      x.confirmAt = null;
      return;
    }
    ctx.log('move ' + a + ': still moving after STOP (' + x.confirmPos + ' -> ' + positions[a] + '): STOP again');
    x.confirmPos = null;
    x.confirmAt = null;
    x.confirmNextAt = null;
    if (x.stops < c.maxStops) sendStop(m, link, ctx, a);
    else {
      // the module answered every STOP and the seat still moves: the driver holds the seat switch the way we drove
      // (it overrides a STOP), or the module's own move after a fold. Not a failure: a try again would drive the seat
      // back against them.
      ctx.log('move ' + a + ': still moving at ' + positions[a] + ' after ' + x.stops + ' answered STOPs: ' +
        (m.byItself ? 'the seat moves by itself' : 'the seat switch'));
      x.st = 'done';
      m.switched = true;
      abort(m, link, ctx, 'seat switch');
    }
  });
}

// The next request, when none is in flight.
function pump(m, link, ctx) {
  if (m.busy || m.phase !== 'run') return null;
  const c = cfg(m);
  const r = rtt(m);
  const on = motorsOn(m);
  const run = running(m);
  // a STOP planned before the next read would come back: no read in its way through the gateway. With both seats
  // sharing the gateway a read can queue behind the other seat's request, so leave it a wider margin.
  const lead = ctx.shared ? 2 * r + 50 : r;
  const stopSoon = run.some((a) => m.axes[a].stopAt !== null && m.axes[a].stopAt < ctx.now + lead);
  // after a job a read, so the position is never older than two requests
  const readFirst = m.last === 'job' && run.length;
  // a running job the module would stop by itself (moduleStopMs after it) before another chance to resend it, a
  // request and its read away: resent before a new axis starts (with a slow gateway the axes then run one by one)
  // (also one whose planned STOP would land after that stop)
  const runsOut = (x) => x.lastJobAt + c.moduleStopMs - r / 2 - 100;
  const due = run.filter((a) => (m.axes[a].stopAt === null || m.axes[a].stopAt > runsOut(m.axes[a])) &&
    ctx.now - m.axes[a].lastJobAt >= c.moduleStopMs - 2 * r - 300)
    .sort((a, b) => m.axes[a].lastJobAt - m.axes[b].lastJobAt)[0];
  if (!m.failed && !m.aborted && !m.switched && due && !stopSoon && !readFirst) { sendJob(m, link, ctx, due); return null; }
  if (!m.failed && !m.aborted && on.length < c.maxMotors && !stopSoon && !readFirst) {
    const next = m.order.filter((a) => m.axes[a].st === 'wait')[0];
    if (next) {
      const x = m.axes[next];
      if (x.startAt === null) x.startAt = staggered(m, next, ctx.now);
      if (x.startAt <= ctx.now) { sendJob(m, link, ctx, next); return null; }
    }
  }
  // the job longest without a resend first
  const resend = run.filter((a) => m.axes[a].stopAt === null && ctx.now - m.axes[a].lastJobAt >= c.resendMs - r)
    .sort((a, b) => m.axes[a].lastJobAt - m.axes[b].lastJobAt)[0];
  if (resend && !stopSoon && !readFirst && !m.aborted && !m.failed) { sendJob(m, link, ctx, resend); return null; }
  if ((run.length || confirmDue(m, ctx.now)) && !stopSoon) { send(m, link, ctx, P.READ_POSITIONS); return null; }
  if (!on.length && !m.order.some((a) => m.axes[a].st === 'wait')) finish(m, link, ctx);
  return null;
}

// When an axis may start beside the one running: so that the two end staggerMs (a slow gateway: a round trip) apart, where they would end closer.
function staggered(m, axis, now) {
  const c = cfg(m);
  const x = m.axes[axis];
  const other = running(m)[0];
  if (!other) return now;
  const o = m.axes[other];
  const endOther = now + Math.max(0, remaining(o)) / rateOf(m, other, now) * 1000;
  const endThis = now + Math.abs(x.to - x.pos) / plannedRate(m, axis, x.dir) * 1000;
  // the gateway carries one request at a time: two STOPs less than a round trip apart queue, so a slow gateway
  // staggers further
  const gap = c.staggerMs && Math.max(c.staggerMs, rtt(m) + 300);   // 0: never staggered
  if (Math.abs(endThis - endOther) >= gap) return now;
  return now + Math.round(endOther + gap - endThis);
}

function finish(m, link, ctx) {
  if (m.phase !== 'run') return;
  learn(m, ctx);
  close(m, link, ctx);
}

function close(m, link, ctx) { m.phase = 'close'; send(m, link, ctx, P.SESSION_DEFAULT); }

// Learns from where each planned STOP left its axis: the coast, corrected by how far it missed, and the speed.
function learn(m, ctx) {
  m.order.forEach((a) => {
    const x = m.axes[a];
    if (!x.dir || x.firstJobAt === null || x.endStop || x.held || m.switched || x.pos === null) return;
    const k = key(a, x.dir);
    const l = Object.assign({}, m.learned[k]);
    const v = liveRate(m, x, ctx.now);
    if (v) l.rate = l.rate ? Math.round((l.rate * 0.5 + v * 0.5) * 10) / 10 : Math.round(v * 10) / 10;
    if (!m.failed) {
      const over = x.dir === P.PLUS ? x.pos - x.to : x.to - x.pos;   // > 0: past the target
      const c0 = l.coast !== undefined ? l.coast : cfg(m).coastCounts;
      l.coast = Math.max(0, Math.min(30, Math.round((c0 + over * 0.5) * 10) / 10));
    }
    m.learned[k] = l;
  });
}

// The seat switch from positions, the fallback for switches, directions and memory buttons the car's
// own 0xb512 0x8017 signal was never captured for (core.js handles the signal itself): motion we didn't command, in
// the position reads: an axis we don't drive (yet) leaving where it was, or a driven axis going back against its
// drive. A short tap can also leave too little progress for the time the motor has run; stalled() catches that, and
// only calls it the end stop when the seat really stood still (never moved against the drive). By positions alone a
// switch pressed the way we drive an axis can't be told from our own drive (the signal covers the fore-aft switch).
function switched(m, positions) {
  const c = cfg(m);
  if (!c.switchCounts) return null;
  return P.AXES.filter((a) => {
    if (positions[a] === undefined || m.seen[a] === undefined) return false;
    const x = m.axes[a];
    if (!x || !x.dir || x.st === 'wait') return Math.abs(positions[a] - m.seen[a]) > c.switchCounts;
    if (x.best === undefined || progress(x.dir, x.best, positions[a]) > 0) x.best = positions[a];
    const back = -progress(x.dir, x.best, positions[a]);
    if (back > 0) x.reversed = Math.max(x.reversed, back);
    return back >= c.switchCounts;
  })[0] || null;
}

// An axis switched() found moving by itself: stop as the seat switch. Fore-aft going forward when we don't drive it
// forward is the module's own move after a front backrest fold (or a forward switch press whose signal wasn't heard):
// logged as that, with its own why.
function stopMovedByItself(m, link, ctx, axis, pos) {
  const x = m.axes[axis];
  const from = x && x.dir && x.st !== 'wait' ? x.best : m.seen[axis];
  m.switched = true;
  if (axis === 'SLV' && pos > from) {
    m.byItself = true;
    ctx.log('move: SLV ' + from + ' -> ' + pos + ': the seat moved by itself (a backrest fold?): stop');
    abort(m, link, ctx, 'the seat moved by itself');
    return;
  }
  ctx.log('move: ' + axis + ' moved by itself (' + m.seen[axis] + ' -> ' + pos + '): the seat switch: stop');
  abort(m, link, ctx, 'seat switch');
}

function onPositions(m, ctx, positions) {
  m.order.forEach((a) => {
    if (positions[a] === undefined) return;
    const x = m.axes[a];
    x.pos = positions[a];
    if (x.st === 'run') {
      x.hist.push({ t: ctx.now, pos: x.pos });
      if (x.hist.length > 40) x.hist.shift();
    }
  });
}

function onAnswer(m, link, ctx, a) {
  const c = cfg(m);
  const kind = a.req ? kindOf(a.req) : null;
  if (kind === 'stop') return onStopAnswer(m, link, ctx, a);
  if (!m.busy || kind !== m.busy.kind || (kind === 'job' && axisOf(a.req) !== m.busy.axis)) {
    // a job answered after its axis' STOP may have reached the module after it: STOP again
    if (kind === 'job') {
      const x = m.axes[axisOf(a.req)];
      if (x && (x.st === 'stopping' || x.st === 'confirm' || x.st === 'done') && x.stops < c.maxStops) {
        sendStop(m, link, ctx, axisOf(a.req));
      }
    }
    return null;
  }
  if (kind === 'job' && a.ok) {
    // a job answered after its axis' STOP was: it may have reached the module after it: STOP again
    const x = m.axes[axisOf(a.req)];
    if (x && (x.st === 'confirm' || x.st === 'done') && x.dir && x.stops < c.maxStops) sendStop(m, link, ctx, axisOf(a.req));
  }
  if (a.ok) {
    const waited = (ctx.shared && a.queuedMs !== undefined) ? a.queuedMs : (a.otherAhead ? (a.queuedMs || 0) : (m.busy.q || 0));
    const took = Math.max(1, ctx.now - m.busy.sentAt - waited);
    m.rtt = m.rtt === null ? took : Math.round(m.rtt * 0.7 + took * 0.3);
  }
  m.busy = null;
  let positions = a.ok && a.uds[0] === 0x62 ? P.parsePositions(a.uds) : null;
  if (positions) {
    const missing = m.order.filter((x) => positions[x] === undefined);
    if (missing.length) { a = { ok: false, why: 'no ' + missing.join(', ') + ' in the position read' }; positions = null; }
  }

  switch (m.phase) {
    case 'session':
      if (!a.ok) { m.failed = 'session: ' + a.why; return result(m); }
      m.phase = 'read0';
      send(m, link, ctx, P.READ_POSITIONS);
      return null;
    case 'read0':
      if (!a.ok) { m.failed = 'read: ' + a.why; close(m, link, ctx); return null; }
      onPositions(m, ctx, positions);
      m.seen = Object.assign({}, positions);
      begin(m, link, ctx);
      return null;
    case 'run':
      if (!a.ok) {
        // a request given up on or never sent because a STOP went ahead of it: the STOP is what matters
        if (a.why === 'no answer (STOP waiting)' || a.why === 'not sent: STOP asked') return pump(m, link, ctx);
        fail(m, link, ctx, (kind === 'job' ? 'motor job: ' : 'read: ') + a.why);
        return pump(m, link, ctx);
      }
      if (positions) {
        onPositions(m, ctx, positions);
        const sw = m.aborted ? null : switched(m, positions);
        if (sw) {
          stopMovedByItself(m, link, ctx, sw, positions[sw]);
          return null;
        }
        running(m).forEach((x) => { if (m.axes[x].st === 'run') stalled(m, link, ctx, x); });
        confirmPositions(m, link, ctx, positions);
        if (!m.failed) plan(m, link, ctx);
      }
      return pump(m, link, ctx);
    case 'final':
      if (positions) onPositions(m, ctx, positions);
      learn(m, ctx);
      close(m, link, ctx);
      return null;
    case 'close':
      return result(m);
    case 'close-on-answer':   // aborted before any motor job
      close(m, link, ctx);
      return null;
    default:
      return null;
  }
}

// After the first read: the targets, which axes move and the deadline.
function begin(m, link, ctx) {
  const c = cfg(m);
  let worst = 0;
  const moved = m.only && Object.keys(m.only.at).filter((a) => m.axes[a] && m.axes[a].pos !== null &&
    m.only.at[a].every((v) => Math.abs(m.axes[a].pos - v) > m.only.counts))[0];
  if (moved) {
    ctx.log('move: ' + moved + ' at ' + m.axes[moved].pos + ', not at ' + m.only.at[moved].join(' or ') + ': not moved');
    m.order.forEach((a) => { m.axes[a].from = m.axes[a].pos; m.axes[a].st = 'done'; });
    m.notAt = moved;
    m.endBy = ctx.now + c.endMs;
    close(m, link, ctx);
    return;
  }
  m.order.forEach((a) => {
    const x = m.axes[a];
    x.from = x.pos;
    if (x.to === undefined || x.to === null) x.to = x.from + x.by;
    if (Math.abs(x.to - x.pos) <= c.tolerance) { x.st = 'done'; return; }
    x.dir = x.to > x.pos ? P.PLUS : P.MINUS;
    x.best = x.from;
    if (x.noForward && x.dir === P.PLUS) {
      ctx.log('move ' + a + ': ' + x.to + ' is forward of ' + x.pos + ': left where it is');
      x.st = 'done';
      x.dir = 0;
      return;
    }
    worst += Math.abs(x.to - x.pos) / c.minRate * 1000;
  });
  if (!m.order.some((a) => m.axes[a].st === 'wait')) { m.endBy = ctx.now + c.endMs; close(m, link, ctx); return; }
  m.deadline = ctx.now + c.deadlineSlackMs + worst;
  m.endBy = m.deadline + c.endMs;
  m.phase = 'run';
  pump(m, link, ctx);
}

function onStopAnswer(m, link, ctx, a) {
  const c = cfg(m);
  const axis = axisOf(a.req);
  const x = m.axes[axis];
  if (!x || x.st !== 'stopping') return null;
  if (!a.ok) {
    if (x.stops < c.maxStops) { sendStop(m, link, ctx, axis); return pump(m, link, ctx); }
    m.failed = (m.failed ? m.failed + '; ' : '') + 'STOP ' + axis + ': ' + a.why;
    x.st = 'done';
    stopAll(m, link, ctx);
    return pump(m, link, ctx);
  }
  x.st = 'confirm';
  x.confirmAt = ctx.now + c.settleMs;
  x.confirmPos = null;
  x.confirmNextAt = x.confirmAt;
  return pump(m, link, ctx);
}

function tick(m, link, ctx) {
  if (ctx.now >= m.endBy) return expire(m, link, ctx);
  if (m.phase !== 'run') return null;
  running(m).forEach((a) => { if (m.axes[a].stopAt !== null && ctx.now >= m.axes[a].stopAt) sendStop(m, link, ctx, a); });
  if (m.deadline !== null && ctx.now >= m.deadline && running(m).length) {
    fail(m, link, ctx, 'deadline: ' + running(m).map((a) => a + ' at ' + m.axes[a].pos + ', target ' + m.axes[a].to).join('; '));
  }
  return pump(m, link, ctx);
}

// The whole move's deadline has passed (a request never finished): the move ends now, failed. Its requests are
// forgotten (a late answer must not reach the next move); every motor not known stopped gets a STOP once more.
function expire(m, link, ctx) {
  const phase = m.phase;
  linkLib.drop(link, ctx, m.tag);
  m.failed = (m.failed ? m.failed + '; ' : '') + 'the move\'s deadline (' + phase + ')';
  m.order.forEach((a) => {
    const x = m.axes[a];
    if (x.st === 'run' || x.st === 'stopping' || x.st === 'confirm') {
      linkLib.uds(link, ctx, P.motorStop(a), m.tag + ':end', true, m.unit);
    }
    if (x.st === 'run' || x.st === 'stopping' || x.st === 'confirm' || x.st === 'wait') x.st = 'done';
  });
  m.phase = 'expired';
  m.busy = null;
  return result(m);
}

// The seat switch seen from the car's signal: stop at once as abort() does, with switched set, so nothing is
// learned from it and the core's result is the same as the position-detected seat switch (also after a failed
// move's STOPs: abort marks it aborted, so no retry and no Fault count).
function seatSwitch(m, link, ctx, why) {
  if (m.aborted) return;
  m.switched = true;
  abort(m, link, ctx, why || 'seat switch');
}

// A stop on purpose wins in every phase, also over a move that has already failed or is past its last STOP: the
// result says aborted, so it is never tried again. Motors still to stop get their STOP (a failed move has sent them).
function abort(m, link, ctx, why) {
  if (m.aborted) return;
  m.aborted = true;
  if (m.failed || m.phase === 'settle' || m.phase === 'final' || m.phase === 'close') {
    if (m.failed) m.failed += '; then stopped: ' + why;
    return;
  }
  m.failed = why;
  if (m.phase === 'session' || m.phase === 'read0') { m.phase = 'close-on-answer'; return; }
  stopAll(m, link, ctx);
  pump(m, link, ctx);
}

function wakeAt(m) {
  if (m.phase !== 'run') return m.endBy;
  let w = Math.min(m.endBy, m.deadline !== null && running(m).length ? m.deadline : Infinity);
  let blocked = Infinity;   // a STOP planned soon: nothing else goes out before it
  running(m).forEach((a) => { if (m.axes[a].stopAt !== null) blocked = Math.min(blocked, m.axes[a].stopAt); });
  w = Math.min(w, blocked);
  if (m.busy) return w;     // its answer moves things on
  const later = (t) => Math.max(t, blocked === Infinity ? t : blocked);
  m.order.forEach((a) => {
    const x = m.axes[a];
    if (x.st === 'wait' && x.startAt !== null) w = Math.min(w, later(x.startAt));
    if (x.st === 'run' && x.stopAt === null) w = Math.min(w, later(x.lastJobAt + cfg(m).resendMs - rtt(m)));
    if (x.st === 'confirm' && x.confirmNextAt !== null) w = Math.min(w, later(x.confirmNextAt));
  });
  return w;
}

module.exports = { start: start, onAnswer: onAnswer, tick: tick, abort: abort, seatSwitch: seatSwitch, holdRearward: holdRearward, wakeAt: wakeAt, DEFAULTS: DEFAULTS };
