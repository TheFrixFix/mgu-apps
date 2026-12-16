// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit shadow mode: the cut-off between the core (core.js) and the car helper, and a virtual seat. Pure: no
// clock, timers or I/O; times are passed in, and wakeAt() says when the shell should wake it.
//
// The core never knows about shadow mode. In shadow mode every line it sends goes through send() here:
//   - sub lines and gateway calls to a seat allowed by st.seats (driver 0x6D, passenger 0x6E) that decode exactly
//     to the position read (22 d7 02), or the extended (10 03) or default (10 01) session, pass to the real
//     helper; the shell sets st.seats true for a seat that is on or whose switched-off move is still ending, and
//     false for an off seat (so a never-on 0x6E is never sent);
//   - motor jobs and STOPs of either seat (exact 2e d7 08 <axis> <dir> <pwm> gateway calls, the STOP's optional
//     "urgent") never reach the helper: each seat's virtual offset changes, and send() queues the helper's answers
//     in the real wire format for that seat (ok <id> 00000001, then its gateway event 0x8001 about 200 ms later);
//   - anything else never reaches the helper, and is answered with error <id> ... when the line has an id.
// Position reads from the real helper pass through transform() with that seat's virtual offset added, so real seat
// movement (the seat switch, a memory recall) still shows through. Every other helper line passes through unchanged.
//
// Each virtual seat is an offset per axis from the real seat, moved at the per-axis, per-direction speeds motion.js
// and sim-car.js use, with their action/answer/start/coast timings and the module's own 3 s stop after the last
// job. No end stops or obstructions are known. The offset and motors are plain numbers with explicit times.
// Node 8 compatible.
'use strict';

const P = require('./protocol');
const motion = require('./motion');

const DEFAULTS = {
  ackMs: 5,             // helper's ok to a gateway call
  udsMs: 200,           // a UDS request's round trip
  actMs: 100,           // when the module acts on a request, after it was sent
  startMs: 100,         // a motor starts this long after the job is acted on
  coastCounts: 6,       // counts a motor runs on after a STOP
  watchdogMs: 3000,     // the module stops a motor this long after its last job (acted on)
  rates: motion.DEFAULTS.rates,
};

// What a core line decodes to. The allowlist is positive: only exact canonical gateway calls to the driver's seat
// carrying one of three requests pass; exact motor jobs/STOPs are answered by the virtual seat; the rest is blocked.
const SEATS = ['driver', 'passenger'];
const ALLOWED = {};
function addRequest(seat, req, kind, axis, dir) {
  const unit = P.SEAT_UNIT[seat];
  ALLOWED[P.udsRequest(unit, req).toLowerCase()] = { kind: kind, req: req, axis: axis, dir: dir, seat: seat, unit: unit };
}
SEATS.forEach((seat) => {
  addRequest(seat, P.SESSION_EXTENDED, 'session');
  addRequest(seat, P.SESSION_DEFAULT, 'session');
  addRequest(seat, P.READ_POSITIONS, 'read');
  P.AXES.forEach((axis) => {
    addRequest(seat, P.motorJob(axis, P.PLUS), 'job', axis, P.PLUS);
    addRequest(seat, P.motorJob(axis, P.MINUS), 'job', axis, P.MINUS);
    addRequest(seat, P.motorStop(axis), 'stop', axis, 0);
  });
});

function isNumToken(tok) {
  return /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(tok);
}
function num(tok, max) {
  if (!isNumToken(tok)) return null;
  const v = tok.slice(0, 2) === '0x' || tok.slice(0, 2) === '0X' ? parseInt(tok.slice(2), 16) : parseInt(tok, 10);
  if (!isFinite(v) || v > max) return null;
  return v;
}

function idOf(line) {
  const m = /^\s*(?:sub|call)\s+(\d+)(?:\s|$)/.exec(String(line));
  return m ? +m[1] : null;
}

// A canonical line: single spaces, no leading or trailing whitespace (so odd spacing or trailing bytes never pass).
function tokens(line) {
  if (typeof line !== 'string' || line.length === 0) return null;
  if (line !== line.trim()) return null;
  if (/[\t\r\n]/.test(line)) return null;
  if (/ {2,}/.test(line)) return null;
  return line.split(' ');
}

function unknown(id, why) {
  return { allow: false, kind: 'unknown', id: id, why: why };
}

// Classifies one core -> helper line. Returns:
//   { allow: true, kind: 'sub' | 'session' | 'read', id, req? }
//   { allow: false, kind: 'job' | 'stop', id, axis, dir }
//   { allow: false, kind: 'unknown', id: number | null, why }
function classify(line) {
  const w = tokens(line);
  if (!w) return unknown(idOf(line), 'malformed line');
  if (w[0] === 'sub') {
    if (!/^\d+$/.test(w[1] || '')) return unknown(null, 'malformed sub: no id');
    const id = +w[1];
    if (w.length < 7) return unknown(id, 'malformed sub: too few fields');
    const limits = [0xffff, 0xffff, 0xff, 0xffff];
    for (let i = 0; i < 4; i++) {
      if (num(w[2 + i], limits[i]) === null) return unknown(id, 'malformed sub: bad number');
    }
    for (let i = 6; i < w.length; i++) {
      if (num(w[i], 0xffff) === null) return unknown(id, 'malformed sub: bad event');
    }
    return { allow: true, kind: 'sub', id: id };
  }
  if (w[0] === 'call') {
    if (!/^\d+$/.test(w[1] || '')) return unknown(null, 'malformed call: no id');
    const id = +w[1];
    if (w.length !== 7 && !(w.length === 8 && w[7] === 'urgent')) return unknown(id, 'malformed call: wrong field count');
    const svc = num(w[2], 0xffff), inst = num(w[3], 0xffff), method = num(w[4], 0xffff), major = num(w[5], 0xff);
    if (svc === null || inst === null || method === null || major === null) return unknown(id, 'malformed call: bad number');
    if (svc !== 0xf8a6 || inst !== 128 || method !== 1 || major !== 1) return unknown(id, 'not the diagnostic gateway');
    if (!/^[0-9a-fA-F]+$/.test(w[6]) || w[6].length % 2 !== 0) return unknown(id, 'malformed call: bad payload');
    const info = ALLOWED[w[6].toLowerCase()];
    if (!info) return unknown(id, 'not a seat request allowed in shadow mode');
    const urgent = w.length === 8;
    if (urgent && info.kind !== 'stop') return unknown(id, 'urgent is not allowed for this request');
    if (info.kind === 'job' || info.kind === 'stop') {
      return { allow: false, kind: info.kind, id: id, axis: info.axis, dir: info.dir, seat: info.seat, unit: info.unit };
    }
    return { allow: true, kind: info.kind, id: id, req: info.req, seat: info.seat, unit: info.unit };
  }
  return unknown(idOf(line), 'unknown line');
}

function rate(st, axis, dir) { return st.cfg.rates[axis][dir === P.PLUS ? 0 : 1]; }

function initAxes(off, now) {
  const axes = {};
  P.AXES.forEach((a) => {
    const v = off[a];
    axes[a] = { offset: typeof v === 'number' && isFinite(v) ? v : 0, t: now, motor: null };
  });
  return axes;
}

function init(opts) {
  const o = opts || {};
  const now = typeof o.now === 'number' ? o.now : 0;
  const off = o.offset && typeof o.offset === 'object' ? o.offset : {};
  const pOff = off.passenger && typeof off.passenger === 'object' ? off.passenger : {};
  const enabled = o.seats && typeof o.seats === 'object' ? o.seats : {};
  return {
    cfg: Object.assign({}, DEFAULTS, o.cfg || {}),
    axes: { driver: initAxes(off, now), passenger: initAxes(pOff, now) },
    seats: {
      driver: o.seats ? enabled.driver === true : true,
      passenger: o.seats ? enabled.passenger === true : true,
    },
    actions: [],   // { at, seq, type: 'job' | 'stop', seat, axis, dir }
    outputs: [],   // { at, seq, line }
    nextSeq: 1,
  };
}

function pushSorted(list, item) {
  list.push(item);
  list.sort((a, b) => a.at - b.at || a.seq - b.seq);
}

function pushOutput(st, at, line) {
  pushSorted(st.outputs, { at: at, seq: st.nextSeq++, line: line });
}

function pushAction(st, at, type, seat, axis, dir) {
  pushSorted(st.actions, { at: at, seq: st.nextSeq++, type: type, seat: seat, axis: axis, dir: dir });
}

function integrateAxes(st, t) {
  SEATS.forEach((seat) => {
    P.AXES.forEach((a) => {
      const ax = st.axes[seat][a];
      if (t > ax.t) {
        if (ax.motor) {
          const from = Math.max(ax.t, ax.motor.from);
          const to = Math.min(t, ax.motor.until);
          if (to > from) {
            const d = (to - from) / 1000 * rate(st, a, ax.motor.dir);
            ax.offset += ax.motor.dir === P.PLUS ? d : -d;
          }
        }
        ax.t = t;
      }
      if (ax.motor && ax.t >= ax.motor.until) ax.motor = null;
    });
  });
}

function applyAction(st, a) {
  const ax = st.axes[a.seat] && st.axes[a.seat][a.axis];
  if (!ax) return;
  if (a.type === 'job') {
    if (ax.motor && ax.motor.dir === a.dir) {
      ax.motor.until = a.at + st.cfg.watchdogMs;
    } else {
      ax.motor = { dir: a.dir, from: a.at + st.cfg.startMs, until: a.at + st.cfg.watchdogMs };
    }
  } else if (a.type === 'stop') {
    if (!ax.motor) return;
    const m = ax.motor;
    const coastMs = m.from > a.at ? 0 : st.cfg.coastCounts / rate(st, a.axis, m.dir) * 1000;
    m.until = Math.min(m.until, Math.max(a.at, m.from) + coastMs);
  }
}

function advance(st, now) {
  let i = 0;
  while (i < st.actions.length && st.actions[i].at <= now) {
    const a = st.actions[i];
    integrateAxes(st, Math.max(a.at, 0));
    applyAction(st, a);
    i++;
  }
  if (i) st.actions.splice(0, i);
  integrateAxes(st, now);
}

function gatewayEventHex(uds, unit) {
  const b = [0xf0, 0xf2, 0x71, 1, 0x0f, 0x0b, unit === undefined ? P.DRIVER_SEAT : unit, 0, uds.length].concat(uds);
  return P.hexN(b.length, 8) + P.hexOf(b) + '000c00000000';
}

// One core -> helper line at time now. Pass lines must go to the real helper; job/stop lines must not, and have
// their helper answers queued (unless the shell says the helper is down: then they are dropped, like helper.send
// failing in real mode, with no answer and no virtual movement); unknown lines must not, are logged by the shell,
// and get error <id> ... queued.
function send(st, line, now, down) {
  advance(st, now);
  const c = classify(line);
  if (c.allow) {
    if (c.kind !== 'sub' && st.seats && st.seats[c.seat] !== true) {
      if (c.id !== null) pushOutput(st, now, 'error ' + c.id + ' shadow mode: blocked (seat disabled)');
      return { action: 'unknown', allow: false, id: c.id, seat: c.seat, why: 'seat disabled' };
    }
    return { action: c.kind, allow: true, id: c.id, req: c.req, seat: c.seat };
  }
  if (c.kind === 'job' || c.kind === 'stop') {
    if (down) return { action: c.kind, allow: false, id: c.id, seat: c.seat, axis: c.axis, dir: c.dir, dropped: true };
    pushAction(st, now + st.cfg.actMs, c.kind, c.seat, c.axis, c.dir);
    pushOutput(st, now + st.cfg.ackMs, 'ok ' + c.id + ' 00000001');
    pushOutput(st, now + st.cfg.udsMs, 'ev ' + P.EV.gateway + ' ' + gatewayEventHex([0x6e, 0xd7, 0x08], c.unit));
    return { action: c.kind, allow: false, id: c.id, seat: c.seat, axis: c.axis, dir: c.dir };
  }
  if (c.id !== null) pushOutput(st, now, 'error ' + c.id + ' shadow mode: blocked (' + c.why + ')');
  return { action: 'unknown', allow: false, id: c.id, why: c.why };
}

// The due synthesized lines (ok / gateway event / error) at time now, in order.
function take(st, now) {
  advance(st, now);
  const due = [];
  const left = [];
  st.outputs.forEach((o) => { if (o.at <= now) due.push(o); else left.push(o); });
  st.outputs = left;
  return due.map((o) => o.line);
}

// When the shell should wake this module next (a synthesized line is due), or null.
function wakeAt(st) {
  let min = null;
  st.outputs.forEach((o) => { if (min === null || o.at < min) min = o.at; });
  return min;
}

// The virtual offset of one seat (default driver) at time now: integer hall counts per axis, added to the real
// seat's position.
function offsetAt(st, now, seat) {
  advance(st, now);
  const which = seat === 'passenger' ? 'passenger' : 'driver';
  const out = {};
  P.AXES.forEach((a) => {
    const v = Math.round(st.axes[which][a].offset);
    out[a] = v === 0 ? 0 : v;
  });
  return out;
}

// One helper -> core line at time now: a position read's answer gets the virtual offset added; every other line
// passes through unchanged.
function transformLine(st, line, now) {
  advance(st, now);
  const msg = P.parseLine(line);
  if (!msg || msg.type !== 'ev' || msg.key !== P.EV.gateway) return line;
  const r = P.parseUdsReply(msg.hex);
  const seat = r && r.unit === P.DRIVER_SEAT ? 'driver' : r && r.unit === P.PASSENGER_SEAT ? 'passenger' : null;
  if (!seat || !r.uds || r.uds.length < 3) return line;
  if (r.uds[0] !== 0x62 || r.uds[1] !== 0xd7 || r.uds[2] !== 0x02) return line;
  const n = parseInt(msg.hex.slice(0, 8), 16);
  if (!isFinite(n) || msg.hex.length < 8 + 2 * n) return line;
  const b = P.bytes(msg.hex.slice(8, 8 + 2 * n));
  if (b.length < 9) return line;
  const ulen = Math.min(b[8], b.length - 9);
  const off = offsetAt(st, now, seat);
  P.AXES.forEach((a, i) => {
    const k = 3 + 2 * i;
    if (k + 1 >= ulen) return;
    const real = (b[9 + k] << 8) | b[9 + k + 1];
    if (!(real >= 8192 && real <= 57344) || real === 0x8000) return;
    const v = Math.max(0, Math.min(65535, real + off[a]));
    b[9 + k] = (v >> 8) & 255;
    b[9 + k + 1] = v & 255;
  });
  const suffix = msg.hex.slice(8 + 2 * n);
  const hex = msg.hex.slice(0, 8) + P.hexOf(b) + suffix;
  return 'ev ' + P.EV.gateway + ' ' + hex.toLowerCase();
}

// The helper went away or restarted: drop pending synthesized answers and actions and stop every virtual motor at
// now, so nothing is left running or waiting on the old helper's ids.
function helperDown(st, now) {
  advance(st, now);
  SEATS.forEach((seat) => {
    P.AXES.forEach((a) => { st.axes[seat][a].motor = null; });
  });
  st.actions = [];
  st.outputs = [];
}

// A seat's core saved state no longer has a sitting position (its return finished, or it was dropped): start afresh
// at the real seat. Call only when no move runs. Without seat: both seats.
function resetOffset(st, now, seat) {
  advance(st, now);
  const which = seat ? [seat === 'passenger' ? 'passenger' : 'driver'] : SEATS;
  which.forEach((s) => {
    P.AXES.forEach((a) => {
      const ax = st.axes[s][a];
      ax.offset = 0;
      ax.t = now;
      ax.motor = null;
    });
  });
  st.actions = [];
}

module.exports = {
  DEFAULTS: DEFAULTS, classify: classify, init: init, send: send, take: take, wakeAt: wakeAt, offsetAt: offsetAt,
  transformLine: transformLine, helperDown: helperDown, resetOffset: resetOffset, gatewayEventHex: gatewayEventHex,
  ALLOWED: ALLOWED,
};
