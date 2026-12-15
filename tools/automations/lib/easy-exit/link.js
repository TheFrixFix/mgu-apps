// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit: the core's side of the helper link. Pure. Two layers:
//   - helper requests (sub, call) with ids, answered by `ok <id>` / `error <id>`;
//   - UDS requests to the driver's seat module through the gateway: one at a time (the gateway carries one at a
//     time), each answered by a gateway event matched by unit, SID and echoed bytes; NRC 0x78 (response pending)
//     re-arms the wait. An urgent request (a STOP) goes out at once, beside the one in flight, and the helper sends
//     it before anything it still holds.
// Node 8 compatible.
//
// State: { up, nextId, calls: { id: { tag } }, active: [uds], queue: [uds] }, uds = { req, tag, id, deadline, urgent }
'use strict';

const P = require('./protocol');

const UDS_TIMEOUT_MS = 3000;     // car-docs/seat-module.md: default answer timeout
const PENDING_TIMEOUT_MS = 5000; // after NRC 0x78

function init() { return { up: false, nextId: 1, calls: {}, active: [], queue: [] }; }

// A helper request; returns its id. tag: who gets the answer ({ tag, ok, hex | why } from onLine).
function request(st, ctx, line, tag) {
  const id = st.nextId++;
  st.calls[id] = { tag: tag };
  ctx.out.helper.push(line(id));
  return id;
}
function sub(st, ctx, args, tag) { return request(st, ctx, (id) => P.subLine(id, args), tag); }

// A UDS request (array of bytes) to the driver's seat; the answer comes back from onLine/tick as
// { tag, ok: true, uds } or { tag, ok: false, why }.
function uds(st, ctx, req, tag, urgent) {
  const u = { req: req, tag: tag, id: null, deadline: null, urgent: !!urgent };
  if (urgent || !st.active.some((a) => !a.urgent)) issue(st, ctx, u);
  else st.queue.push(u);
}

function issue(st, ctx, u) {
  u.deadline = ctx.now + UDS_TIMEOUT_MS;
  u.id = request(st, ctx, (id) => P.callLine(id, P.GATEWAY_CALL, P.udsRequest(P.DRIVER_SEAT, u.req), u.urgent), 'uds');
  st.active.push(u);
}

function finish(st, ctx, u, result, results) {
  st.active.splice(st.active.indexOf(u), 1);
  result.tag = u.tag;
  result.req = u.req;
  results.push(result);
  if (!st.active.some((a) => !a.urgent) && st.queue.length) issue(st, ctx, st.queue.shift());
}

// A parsed helper line -> the answers it completes.
function onLine(st, ctx, msg) {
  const results = [];
  if (msg.type === 'ok' || msg.type === 'error') {
    const c = st.calls[msg.id];
    if (!c) return results;
    delete st.calls[msg.id];
    if (c.tag !== 'uds') {
      results.push(msg.type === 'ok' ? { tag: c.tag, ok: true, hex: msg.hex } : { tag: c.tag, ok: false, why: msg.text });
      return results;
    }
    // a gateway call: ok only says the helper sent it; an error means it never went out
    const u = st.active.filter((a) => a.id === msg.id)[0];
    if (u && msg.type === 'error') finish(st, ctx, u, { ok: false, why: 'helper: ' + msg.text }, results);
    return results;
  }
  if (msg.type === 'ev' && msg.key === P.EV.gateway) {
    const r = P.parseUdsReply(msg.hex);
    if (!r) return results;
    if (r.refused !== undefined) {
      const u = st.active[0];
      if (u) finish(st, ctx, u, { ok: false, why: 'gateway refused (0x' + P.hexN(r.refused, 2) + ')' }, results);
      return results;
    }
    if (r.unit !== P.DRIVER_SEAT) return results;
    for (let i = 0; i < st.active.length; i++) {
      const u = st.active[i];
      const m = P.matchAnswer(u.req, r.uds);
      if (!m) continue;
      if (m === 'pending') { u.deadline = ctx.now + PENDING_TIMEOUT_MS; return results; }
      if (m === 'ok') finish(st, ctx, u, { ok: true, uds: r.uds }, results);
      else finish(st, ctx, u, { ok: false, why: 'negative answer 0x' + P.hexN(r.uds[2], 2) }, results);
      return results;
    }
  }
  return results;
}

// Forgets every UDS request with this tag, sent or queued: no answer comes for them (a late one is ignored), and the
// next queued request goes out.
function drop(st, ctx, tag) {
  const gone = st.active.filter((u) => u.tag === tag);
  st.queue = st.queue.filter((u) => u.tag !== tag);
  st.active = st.active.filter((u) => u.tag !== tag);
  gone.forEach((u) => { delete st.calls[u.id]; });
  if (gone.length && !st.active.some((a) => !a.urgent) && st.queue.length) issue(st, ctx, st.queue.shift());
}

// Answers that never came.
function tick(st, ctx) {
  const results = [];
  st.active.filter((u) => u.deadline <= ctx.now).forEach((u) => finish(st, ctx, u, { ok: false, why: 'no answer' }, results));
  return results;
}

// The helper is gone: every request fails.
function down(st, ctx) {
  const results = [];
  st.up = false;
  Object.keys(st.calls).forEach((id) => {
    if (st.calls[id].tag !== 'uds') results.push({ tag: st.calls[id].tag, ok: false, why: 'helper gone' });
  });
  st.calls = {};
  st.active.concat(st.queue).forEach((u) => results.push({ tag: u.tag, req: u.req, ok: false, why: 'helper gone' }));
  st.active = [];
  st.queue = [];
  return results;
}

function wakeAt(st) {
  return st.active.reduce((m, u) => Math.min(m, u.deadline), Infinity);
}

module.exports = { init: init, sub: sub, uds: uds, drop: drop, onLine: onLine, tick: tick, down: down, wakeAt: wakeAt };
