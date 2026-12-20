// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit: the core's side of the helper link. Pure. Two layers:
//   - helper requests (sub, call) with ids, answered by `ok <id>` / `error <id>`;
//   - UDS requests to either seat module (driver 0x6D, passenger 0x6E) through one shared gateway queue: one at a
//     time (car-tested at visit 6: the gateway does not queue, a request sent while an earlier one is unanswered is
//     dropped silently), each answer matched by the request's unit, SID and echoed bytes; NRC 0x78 (response pending)
//     re-arms the wait. A STOP for either seat goes before everything else queued for both seats, and only cancels
//     queued motor jobs of its own seat and axis.
//     A STOP still carries `urgent` in the helper protocol (the helper, native and shadow, know it), but it is no
//     longer sent beside the request in flight: it waits for that answer (or a short bound) and goes out first,
//     before everything queued. A STOP that is not answered is sent again after a short time (as any request is), until it
//     is answered or an overall bound is reached. A request whose tag was dropped while it was active (a move's
//     deadline expired) stays as an orphan in the gateway until answered or timed out, so the next request is not
//     sent beside it and dropped by the gateway.
// Node 8 compatible.
//
// State: { up, nextId, calls: { id: { tag, u? } }, active: uds | null, queue: [uds], cancelled: [result],
//          cancelledAt, abandoned: [{ req, unit }] }, uds = { req, tag, unit, id, ids, deadline, urgent, sentAt,
//          retryAt, pending, requestedAt, issuedAt, queuedMs, otherAhead }
'use strict';

const P = require('./protocol');

const UDS_TIMEOUT_MS = 3000;     // car-docs/seat-module.md: default answer timeout
const PENDING_TIMEOUT_MS = 5000; // after NRC 0x78
// car-tested at visit 6: reads answer in 120-210 ms, motor jobs up to about 300 ms, STOPs 200-500 ms. 500 ms covers
// all normal answers, is well under 1 s, and is the wait for an in-flight request before a STOP goes out anyway
// (longer where the gateway answers slowly: stopWait).
const STOP_WAIT_MS = 500;
// An unanswered request is sent again after this long, or two round trips where the gateway answers slowly (retryWait).
// Not sooner: a repeat that crosses with the first one's answer is taken as a new request, and what is sent beside it
// is dropped. Every request may be repeated: reads, sessions and STOPs change nothing, a job only re-arms its motor.
const RETRY_MS = 700;
const RTT_MAX_MS = 1500;
// A STOP can legitimately take long to be answered (2.8 s once under a heavy load), so its overall bound is 4 s.
const STOP_TIMEOUT_MS = 4000;

function init() {
  return { up: false, nextId: 1, calls: {}, active: null, queue: [], cancelled: [], cancelledAt: null, abandoned: [],
    repeated: false, rtt: null };   // rtt: how long answers take lately: up at once, down slowly
}

function stopWait(st) { return Math.max(STOP_WAIT_MS, Math.round(1.5 * (st.rtt || 0))); }
function retryWait(st) { return Math.max(RETRY_MS, Math.round(2 * (st.rtt || 0))); }

// A helper request; returns its id. tag: who gets the answer ({ tag, ok, hex | why } from onLine).
function request(st, ctx, line, tag, u) {
  const id = st.nextId++;
  st.calls[id] = u ? { tag: tag, u: u } : { tag: tag };
  ctx.out.helper.push(line(id));
  return id;
}
function sub(st, ctx, args, tag) { return request(st, ctx, (id) => P.subLine(id, args), tag); }

function isJobReq(req) { return req[0] === 0x2e && req[4] !== 0; }
function axisOf(req) { return P.AXES[req[3]]; }

// Sends a physical call for u. The deadline is the first attempt's overall bound; a resend only re-arms the retry.
function sendAttempt(st, ctx, u) {
  if (u.deadline === null) u.deadline = ctx.now + (u.urgent ? STOP_TIMEOUT_MS : UDS_TIMEOUT_MS);
  u.id = request(st, ctx, (id) => P.callLine(id, P.GATEWAY_CALL, P.udsRequest(u.unit, u.req), u.urgent), 'uds', u);
  u.ids.push(u.id);
  u.retryAt = ctx.now + retryWait(st);
}

function issue(st, ctx, u) {
  st.active = u;
  u.sentAt = ctx.now;
  u.issuedAt = ctx.now;
  u.queuedMs = Math.max(0, u.issuedAt - (u.requestedAt === undefined ? u.issuedAt : u.requestedAt));
  u.deferAt = null;
  sendAttempt(st, ctx, u);
}

// A non-urgent request from one seat is held back while the other seat has a STOP planned within a round trip:
// issuing it now would occupy the gateway and make that STOP wait one request longer (a systematic overshoot
// while both seats move). ctx.stopSoon(unit, now) returns the other seat's planned STOP time (or 0); urgents
// always pass. A deferred request is woken at its deferAt by wakeAt().
function canIssue(ctx, u) {
  if (u.urgent || !ctx.stopSoon) return true;
  const t = ctx.stopSoon(u.unit, ctx.now);
  if (!t) { u.deferAt = null; return true; }
  u.deferAt = t;
  return false;
}

function nextIssue(st, ctx) {
  if (st.active || !st.queue.length) return;
  const u = st.queue[0];
  if (!canIssue(ctx, u)) return;
  st.queue.shift();
  issue(st, ctx, u);
}

function insertStop(st, u) {
  // STOPs go first, in arrival order; everything else keeps its queue order behind them
  let i = 0;
  while (i < st.queue.length && st.queue[i].urgent) i++;
  st.queue.splice(i, 0, u);
}

// A UDS request (array of bytes) to a seat module (unit: P.DRIVER_SEAT | P.PASSENGER_SEAT, default driver); the
// answer comes back from onLine/tick as { tag, ok: true, uds } or { tag, ok: false, why }.
function uds(st, ctx, req, tag, urgent, unit) {
  const seatUnit = unit === undefined ? P.DRIVER_SEAT : unit;
  const u = { req: req, tag: tag, unit: seatUnit, id: null, ids: [], deadline: null, urgent: !!urgent, sentAt: null,
    retryAt: null, pending: false, requestedAt: ctx.now, issuedAt: null, queuedMs: 0, otherAhead: false, deferAt: null };
  const ahead = (st.active ? [st.active] : []).concat(u.urgent ? st.queue.filter((q) => q.urgent) : st.queue);
  u.otherAhead = ahead.some((q) => q.unit !== seatUnit);
  if (u.urgent) {
    // No motor job may be issued once a stop was asked for, also not one already queued (for that seat and axis; the
    // stops of a whole move are for every running axis). Any queued job for it is failed back to its owner.
    const axis = axisOf(req);
    const kept = [];
    st.queue.forEach((q) => {
      if (isJobReq(q.req) && q.unit === seatUnit && axisOf(q.req) === axis) {
        q.ids.forEach((id) => { delete st.calls[id]; });
        st.cancelled.push({ tag: q.tag, req: q.req, ok: false, why: 'not sent: STOP asked' });
        st.cancelledAt = ctx.now;
      } else kept.push(q);
    });
    st.queue = kept;
    if (!isShared(ctx)) {
      if (!st.active) issue(st, ctx, u);
      else insertStop(st, u);
      return;
    }
    insertStop(st, u);
    if (!st.active) nextIssue(st, ctx);
    return;
  }
  const axis = isJobReq(req) ? axisOf(req) : null;
  const stopForAxis = (x) => x.urgent && x.unit === seatUnit && axisOf(x.req) === axis;
  if (axis && ((st.active && stopForAxis(st.active)) || st.queue.some(stopForAxis))) {
    // a job for an axis whose STOP was already asked for: never issue it
    st.cancelled.push({ tag: tag, req: req, ok: false, why: 'not sent: STOP asked' });
    st.cancelledAt = ctx.now;
    return;
  }
  if (!isShared(ctx)) {
    if (!st.active) issue(st, ctx, u);
    else st.queue.push(u);
    return;
  }
  if (!st.active && !st.queue.length && canIssue(ctx, u)) issue(st, ctx, u);
  else st.queue.push(u);
}

function finish(st, ctx, u, result, results) {
  if (st.active !== u) return;
  st.active = null;
  if (result.ok && !u.pending) {
    // a repeated request was lost once or the gateway is slow: two in a row (or the very first) say slow
    const repeated = u.ids.length > 1;
    const took = Math.min(RTT_MAX_MS, ctx.now - u.sentAt);
    if (!repeated || st.rtt === null || st.repeated) {
      st.rtt = st.rtt === null ? took : Math.max(took, Math.round(st.rtt * 0.7 + took * 0.3));
    }
    st.repeated = repeated;
  }
  u.ids.forEach((id) => { delete st.calls[id]; });
  st.abandoned = [];
  // An orphan (its tag was dropped, e.g. a move's deadline expired) still occupies the gateway until answered or
  // timed out, but its result goes nowhere (and the next request waits for that).
  if (!u.orphan) {
    result.tag = u.tag;
    result.req = u.req;
    if (u.otherAhead) { result.otherAhead = true; result.queuedMs = u.queuedMs; }
    // With both seats on, the exact time the request waited before it was sent belongs to neither round trip:
    // motion subtracts it from its rtt estimate (without it a request deferred behind the other seat's STOP looks slow).
    if (isShared(ctx)) { result.queuedMs = u.queuedMs || 0; if (result.queuedMs > 0) result.otherAhead = true; }
    results.push(result);
  }
  // With a shared gateway (both seats on) the next queued request goes out in pump(), after the core has processed
  // these answers (a STOP it answers with goes ahead of them). With the passenger off the old immediate order is
  // kept exactly.
  if (!isShared(ctx) && st.queue.length) issue(st, ctx, st.queue.shift());
}

function isShared(ctx) { return !!(ctx && ctx.shared); }

// An answer to a request given up on when a STOP went out anyway: not the STOP's answer (the gateway may have
// dropped the STOP while that request was in it). Consume it and send the STOP again now.
function abandonedAnswer(st, ctx, u, r) {
  for (let i = 0; i < st.abandoned.length; i++) {
    const ab = st.abandoned[i];
    if (r.unit !== ab.unit) continue;
    const m = P.matchAnswer(ab.req, r.uds);
    if (!m || m === 'pending') continue;
    st.abandoned.splice(i, 1);
    if (u && u.urgent) sendAttempt(st, ctx, u);
    return true;
  }
  return false;
}

// A parsed helper line -> the answers it completes.
function onLine(st, ctx, msg) {
  const results = collectCancelled(st);
  if (msg.type === 'ok' || msg.type === 'error') {
    const c = st.calls[msg.id];
    if (!c) return results;
    delete st.calls[msg.id];
    if (c.tag !== 'uds') {
      results.push(msg.type === 'ok' ? { tag: c.tag, ok: true, hex: msg.hex } : { tag: c.tag, ok: false, why: msg.text });
      return results;
    }
    // a gateway call: ok only says the helper sent it; an error means it never went out
    if (c.u && c.u === st.active && msg.type === 'error') finish(st, ctx, c.u, { ok: false, why: 'helper: ' + msg.text }, results);
    return results;
  }
  if (msg.type === 'ev' && msg.key === P.EV.gateway) {
    const r = P.parseUdsReply(msg.hex);
    if (!r) return results;
    if (r.refused !== undefined) {
      const u = st.active;
      if (u) finish(st, ctx, u, { ok: false, why: 'gateway refused (0x' + P.hexN(r.refused, 2) + ')' }, results);
      return results;
    }
    const u = st.active;
    if (!u) {
      abandonedAnswer(st, ctx, null, r);
      return results;
    }
    if (u.orphan) {
      if (r.unit !== u.unit || !P.matchAnswer(u.req, r.uds)) return results;
      const om = P.matchAnswer(u.req, r.uds);
      if (om === 'pending') { u.deadline = Math.min(ctx.now + PENDING_TIMEOUT_MS, u.orphanUntil); return results; }
      finish(st, ctx, u, { ok: false, why: 'orphaned' }, results);
      return results;
    }
    if (r.unit !== u.unit) {
      // not the active request's answer: never take one seat's answer for the other's
      abandonedAnswer(st, ctx, u, r);
      return results;
    }
    const m = P.matchAnswer(u.req, r.uds);
    if (m === 'pending') {
      u.deadline = ctx.now + PENDING_TIMEOUT_MS;
      u.pending = true;
      u.retryAt = null;
      return results;
    }
    if (!m) { abandonedAnswer(st, ctx, u, r); return results; }
    if (abandonedAnswer(st, ctx, u, r)) return results;
    if (m === 'ok') finish(st, ctx, u, { ok: true, uds: r.uds }, results);
    else finish(st, ctx, u, { ok: false, why: 'negative answer 0x' + P.hexN(r.uds[2], 2) }, results);
    return results;
  }
  return results;
}

function collectCancelled(st) {
  if (!st.cancelled.length) return [];
  const results = st.cancelled.splice(0);
  st.cancelledAt = null;
  return results;
}

// Forgets every UDS request with this tag, sent or queued: no answer comes for them (a late one is ignored), and the
// next queued request goes out.
function drop(st, ctx, tag) {
  const gone = [];
  if (st.active && st.active.tag === tag) {
    // the request is still in the gateway: keep it as an orphan (no result delivered, no resend) until its answer or
    // deadline, so nothing is sent beside it and dropped by the gateway (such as a failed move's try again, which
    // starts at once)
    const u = st.active;
    u.orphan = true;
    // its "response pending" answers keep it at most this long (a module that only answers pending must not hold
    // the gateway for ever)
    u.orphanUntil = Math.max(u.deadline, ctx.now + PENDING_TIMEOUT_MS);
    u.tag = null;
    u.retryAt = null;
    u.urgent = false;
    u.deferAt = null;
    u.ids.forEach((id) => { delete st.calls[id]; });
  }
  const kept = [];
  st.queue.forEach((u) => { if (u.tag === tag) gone.push(u); else kept.push(u); });
  st.queue = kept;
  gone.forEach((u) => { u.ids.forEach((id) => { delete st.calls[id]; }); });
  if (gone.length) st.abandoned = [];
  if (!isShared(ctx) && st.active === null && st.queue.length) issue(st, ctx, st.queue.shift());
}

// Answers that never came, STOP resends, and a STOP going out when the request in flight has waited too long.
function tick(st, ctx) {
  const results = collectCancelled(st);
  for (let guard = 0; guard < 10 && st.active; guard++) {
    const u = st.active;
    const waitingStop = !u.urgent && st.queue.some((q) => q.urgent);
    if (waitingStop && u.sentAt !== null && u.sentAt + stopWait(st) <= ctx.now) {
      // the request in flight was not answered soon: the STOP goes out anyway, before anything queued; keep
      // what was given up so its late answer is not taken for the STOP's
      const old = { req: u.req, unit: u.unit };
      finish(st, ctx, u, { ok: false, why: 'no answer (STOP waiting)' }, results);
      st.abandoned.push(old);
    } else if (u.deadline <= ctx.now) {
      finish(st, ctx, u, { ok: false, why: 'no answer' }, results);
    } else if (!waitingStop && !u.pending && u.retryAt !== null && u.retryAt <= ctx.now) {
      // not answered in time: send it again (it may have been dropped); the module may take long to answer it
      sendAttempt(st, ctx, u);
      break;
    } else break;
  }
  if (!isShared(ctx) && !st.active && st.queue.length) issue(st, ctx, st.queue.shift());
  return results;
}

// Issues the next queued request when none is in flight (and the other seat has no STOP due within a round trip).
function pump(st, ctx) {
  if (isShared(ctx)) nextIssue(st, ctx);
}

// The helper is gone: every request fails.
function down(st, ctx) {
  const results = collectCancelled(st);
  st.up = false;
  Object.keys(st.calls).forEach((id) => {
    if (st.calls[id].tag !== 'uds') results.push({ tag: st.calls[id].tag, ok: false, why: 'helper gone' });
  });
  st.calls = {};
  if (st.active) results.push({ tag: st.active.tag, req: st.active.req, ok: false, why: 'helper gone' });
  st.queue.forEach((u) => results.push({ tag: u.tag, req: u.req, ok: false, why: 'helper gone' }));
  st.active = null;
  st.queue = [];
  st.abandoned = [];
  return results;
}

// Estimates how long a request from `unit` sent at time `at` waits behind the other seat's traffic (the active
// request of the other seat, and its queued STOPs; a STOP jumps over non-urgent traffic). Zero when no other seat is
// active or queued, so the driver alone keeps its old timing exactly. Used by core/motion to plan STOPs.
function otherWait(st, now, at, unit, urgent) {
  let timeline = now;
  let hasOther = false;
  function dur(u) { return Math.max(200, st.rtt || 0); }
  if (st.active) {
    const a = st.active;
    if (a.unit !== unit) hasOther = true;
    let finish = a.sentAt + dur(a);
    if (urgent && !a.urgent) finish = Math.min(finish, a.sentAt + stopWait(st));
    timeline = Math.max(timeline, finish);
  }
  st.queue.forEach((q) => {
    if (urgent && !q.urgent) return;
    if (q.unit !== unit) hasOther = true;
    timeline = Math.max(timeline, now) + dur(q);
  });
  if (!hasOther) return 0;
  return Math.max(0, timeline - Math.max(at, now));
}

function wakeAt(st) {
  let w = st.cancelled.length ? st.cancelledAt : Infinity;
  if (st.active) {
    const u = st.active;
    w = Math.min(w, u.deadline);
    if (!u.urgent && u.sentAt !== null && st.queue.some((q) => q.urgent)) w = Math.min(w, u.sentAt + stopWait(st));
    else if (!u.pending && u.retryAt !== null) w = Math.min(w, u.retryAt);
  } else if (st.queue.length) {
    st.queue.forEach((q) => { if (typeof q.deferAt === 'number') w = Math.min(w, q.deferAt); });
  }
  return w;
}

module.exports = { init: init, sub: sub, uds: uds, drop: drop, onLine: onLine, tick: tick, pump: pump, down: down, otherWait: otherWait, wakeAt: wakeAt };
