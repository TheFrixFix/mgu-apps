// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit: the seat motion controller. Pure. Moves one axis of the driver's seat to a target, steered by position
// (never by time): it opens the extended session, reads the hall counters, runs the motor job, re-sends it well
// inside the module's 3 s self-stop, reads the position between, and sends the STOP (urgent: it jumps every queue)
// early by the coast and one round trip of travel. Every move ends with a STOP (or with no motor started), has a
// deadline, and closes the session. Node 8 compatible.
//
// Ticket 02 drives fore-aft only; the interface takes a map of axes so more can follow (ticket 05: two at once,
// speeds and coast learned per axis and direction).
//
// State (the core's `motion`, null while none runs):
//   { axis, by, to, phase, dir, from, pos, startedAt, deadline, lastJobAt, settleUntil, failed, stops, rtt, sentAt }
// API (ctx: the core's step context, { now, out, log(text) }; link: lib/easy-exit/link.js state):
//   start(link, ctx, targets) -> motion state   targets: { SLV: { by: -100 } } or { SLV: { to: 33000 } }
//   onAnswer(m, link, ctx, answer) -> null | result     an answer tagged 'motion' (lib/easy-exit/link.js)
//   tick(m, link, ctx) -> null | result
//   abort(m, link, ctx, why)        stop now; the result follows as for any move
//   wakeAt(m) -> ms | Infinity
// result: { ok, why, from: { SLV }, pos: { SLV } } (from/pos may lack the axis if it was never read)
'use strict';

const P = require('./protocol');
const linkLib = require('./link');

const DEFAULTS = {
  tolerance: 3,        // counts: a target this close needs no move
  resendMs: 500,       // the job again (the module stops by itself 3.0 s after the last one)
  settleMs: 300,       // after the STOP's answer, before the final read (the coast is ~0.1 s)
  coastCounts: 6,      // after a STOP (4-14 measured)
  rttMs: 220,          // a UDS round trip until measured (190-300 measured)
  // counts/s by axis, [plus, minus] (engine on; car-docs/seat-module.md). Ticket 05 learns them.
  rates: { SLV: [45.5, 51.3], SHV: [73.7, 90.0], LNV: [62.9, 69.2], SNV: [60, 66] },
  minRate: 40,         // for the deadline
  deadlineSlackMs: 2000,
  maxStops: 3,         // STOP attempts before giving up (the module's own 3 s stop is the last resort)
};

function cfg(m) { return Object.assign({}, DEFAULTS, m.cfg || {}); }
// What a request is: 'session' | 'read' | 'job' | 'stop'.
function kindOf(req) {
  if (req[0] === 0x10) return 'session';
  if (req[0] === 0x22) return 'read';
  return req[4] === 0 ? 'stop' : 'job';
}
function send(m, link, ctx, req, urgent) {
  m.sentAt = ctx.now;
  m.expect = kindOf(req);
  linkLib.uds(link, ctx, req, 'motion', urgent);
}

function start(link, ctx, targets, overrides) {
  const axes = Object.keys(targets);
  if (axes.length !== 1) throw new Error('motion: one axis at a time (for now)');
  const axis = axes[0];
  const m = { cfg: overrides || null, expect: null, axis: axis, by: targets[axis].by, to: targets[axis].to, phase: 'session', dir: 0,
    from: null, pos: null, startedAt: ctx.now, deadline: null, lastJobAt: null, settleUntil: null, failed: null,
    stops: 0, rtt: null, sentAt: null };
  send(m, link, ctx, P.SESSION_EXTENDED);
  return m;
}

function result(m) {
  const r = { ok: !m.failed, why: m.failed || '', from: {}, pos: {} };
  if (m.from !== null) r.from[m.axis] = m.from;
  if (m.pos !== null) r.pos[m.axis] = m.pos;
  return r;
}

function job(m, link, ctx) { m.lastJobAt = ctx.now; m.phase = 'job'; send(m, link, ctx, P.motorJob(m.axis, m.dir)); }
function read(m, link, ctx, phase) { m.phase = phase; send(m, link, ctx, P.READ_POSITIONS); }
function stop(m, link, ctx) { m.stops++; m.phase = 'stopping'; send(m, link, ctx, P.motorStop(m.axis), true); }
function close(m, link, ctx) { m.phase = 'close'; send(m, link, ctx, P.SESSION_DEFAULT); }

function rate(m) { return cfg(m).rates[m.axis][m.dir === P.PLUS ? 0 : 1]; }

// Counts still to go in the direction of travel.
function remaining(m) { return m.dir === P.PLUS ? m.to - m.pos : m.pos - m.to; }

function onAnswer(m, link, ctx, a) {
  const c = cfg(m);
  if (a.ok && m.sentAt !== null) {
    const rtt = ctx.now - m.sentAt;
    m.rtt = m.rtt === null ? rtt : Math.round(m.rtt * 0.7 + rtt * 0.3);
  }
  const positions = a.ok && a.uds[0] === 0x62 ? P.parsePositions(a.uds) : null;
  if (positions && positions[m.axis] === undefined) { a = { ok: false, why: 'no ' + m.axis + ' in the position read', req: a.req }; }
  else if (positions) m.pos = positions[m.axis];
  // An answer to an earlier request than the last one sent: a STOP went out beside it. A motor job answered after
  // the STOP may have reached the module after it: STOP again.
  if (a.req && kindOf(a.req) !== m.expect) {
    if (kindOf(a.req) === 'job' && m.dir && ['stopping', 'settle', 'final', 'close'].indexOf(m.phase) >= 0 &&
        m.stops < c.maxStops) stop(m, link, ctx);
    return null;
  }

  switch (m.phase) {
    case 'session':
      if (!a.ok) { m.failed = 'session: ' + a.why; return result(m); }
      read(m, link, ctx, 'read0');
      return null;
    case 'read0': {
      if (!a.ok) { m.failed = 'read: ' + a.why; close(m, link, ctx); return null; }
      m.from = m.pos;
      if (m.to === undefined || m.to === null) m.to = m.from + m.by;
      if (Math.abs(m.to - m.pos) <= c.tolerance) { close(m, link, ctx); return null; }
      m.dir = m.to > m.pos ? P.PLUS : P.MINUS;
      m.deadline = ctx.now + c.deadlineSlackMs + Math.abs(m.to - m.pos) / c.minRate * 1500;
      ctx.log('move ' + m.axis + ' ' + m.from + ' -> ' + m.to);
      job(m, link, ctx);
      return null;
    }
    case 'job':
    case 'driving': {
      if (!a.ok) { m.failed = (m.phase === 'job' ? 'motor job: ' : 'read: ') + a.why; stop(m, link, ctx); return null; }
      if (m.phase === 'job') { read(m, link, ctx, 'driving'); return null; }
      const rtt = m.rtt === null ? c.rttMs : m.rtt;
      const speed = rate(m);
      // stopping now leaves the seat `margin` counts on from here: one round trip of travel and the coast
      const margin = c.coastCounts + speed * rtt / 1000;
      const resend = ctx.now - m.lastJobAt >= c.resendMs - rtt;
      const gap = (resend ? 2 : 1) * rtt;   // until the next position read
      // stop now when stopping at the next read would land further off than stopping now
      if (remaining(m) - margin <= speed * gap / 2000) { stop(m, link, ctx); return null; }
      if (resend) job(m, link, ctx);
      else read(m, link, ctx, 'driving');
      return null;
    }
    case 'stopping':
      if (!a.ok) {
        if (m.stops < c.maxStops) { stop(m, link, ctx); return null; }
        m.failed = (m.failed ? m.failed + '; ' : '') + 'STOP: ' + a.why;
        return result(m);
      }
      m.phase = 'settle';
      m.settleUntil = ctx.now + c.settleMs;
      return null;
    case 'final':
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

function tick(m, link, ctx) {
  if (m.phase === 'settle' && ctx.now >= m.settleUntil) { m.settleUntil = null; read(m, link, ctx, 'final'); return null; }
  if ((m.phase === 'job' || m.phase === 'driving') && m.deadline !== null && ctx.now >= m.deadline) {
    m.failed = 'deadline: ' + m.axis + ' at ' + m.pos + ', target ' + m.to;
    stop(m, link, ctx);
  }
  return null;
}

function abort(m, link, ctx, why) {
  if (m.failed || m.phase === 'stopping' || m.phase === 'settle' || m.phase === 'final' || m.phase === 'close') return;
  m.failed = why;
  if (m.phase === 'session' || m.phase === 'read0') { m.phase = 'close-on-answer'; return; }
  stop(m, link, ctx);
}

function wakeAt(m) {
  if (m.phase === 'settle') return m.settleUntil;
  if ((m.phase === 'job' || m.phase === 'driving') && m.deadline !== null) return m.deadline;
  return Infinity;
}

module.exports = { start: start, onAnswer: onAnswer, tick: tick, abort: abort, wakeAt: wakeAt, DEFAULTS: DEFAULTS };
