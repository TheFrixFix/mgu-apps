// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit: the line protocol between the backend and its car helper, and the seat module's diagnostic frames
// (docs/automations-protocol.md, "Easy exit: the helper's line protocol"). Pure: building and parsing only.
// Node 8 compatible.
//
// The diagnostic framing is restated from our own probe (car-probes/seat-axes-probe.js in the workspace) and the
// MIT-licensed bmrmodz reference (dzooky/bmrmodz kit/runtime/diag.js, tools/data-tool/transport.js; same TASU
// framing). Nothing here comes from Comfort.
'use strict';

// The SOME/IP signals the core subscribes to: [id, the sub line's arguments after the id, optional].
// Car-tested on this car (workspace car-docs/vehicle-signals.md, seat-module.md). Optional subscriptions do not
// hold easy exit in `starting` while unanswered or refused: without them the position fallback still works.
const SUBS = [
  ['cond', '0x1531 1 1 2 0x8002'],          // VehicleCondition: condition = byte 5
  ['gear', '0x1536 1 1 4 0x8004'],          // statusGearSelectionDrive: 3 = P
  ['speed', '0xb519 1 1 1 0x8008 0x803e'],  // vehicle speed (u16 BE / 64 km/h) and the parking brake
  ['belts', '0x3530 1 1 1 0x8001'],         // belts and occupancy: driver byte 2, passenger byte 3, rear byte 4/5
  ['doors', '0x5530 1 1 1 0x8001'],         // doors: driver's door byte 2, passenger's byte 3 (1 open, 0 shut)
  ['remote', '0xb538 1 1 1 0x8016'],        // park functions: byte 5 = 2 while a remote start is active
  // driver's and passenger's seat switches, and the seat module's own positions (driver 0x800a, passenger 0x8007;
  // one subscription to the service's event group): optional
  ['seat', '0xb512 1 1 1 0x8017 0x8015 0x800a 0x8007', true],
  ['profile', '0x100b 1 1 4 0x8004', true],  // the active driver profile number (car-tested at visit 7/8): optional
  ['checkControl', '0xb51b 1 1 1 0x801c', true],  // the active Check Control messages (a front backrest folded): optional
  ['gateway', '0xf8a6 128 1 1 0x8001'],     // TASU diagnostic gateway: the seat module's answers
];

const EV = {
  cond: '0x1531 0x8002',
  gear: '0x1536 0x8004',
  speed: '0xb519 0x8008',
  brake: '0xb519 0x803e',
  belt: '0x3530 0x8001',
  door: '0x5530 0x8001',
  remote: '0xb538 0x8016',
  seat: '0xb512 0x8017',
  seatPS: '0xb512 0x8015',
  profile: '0x100b 0x8004',
  interlock: '0xb512 0x800a',
  interlockPS: '0xb512 0x8007',
  checkControl: '0xb51b 0x801c',
  gateway: '0xf8a6 0x8001',
};

// Requests: one per line, each with an id the answer repeats.
//   sub <id> <svc> <inst> <major> <eventgroup> <event>...      -> ok <id> | error <id> <text>
//   call <id> <svc> <inst> <method> <major> <hex|-> [urgent]   -> ok <id> <hex|-> | error <id> <text>
// An urgent call goes out before every request the helper still holds (a STOP never waits behind other traffic).
function subLine(id, args) { return 'sub ' + id + ' ' + args; }
function callLine(id, args, hex, urgent) { return 'call ' + id + ' ' + args + ' ' + (hex || '-') + (urgent ? ' urgent' : ''); }

// One line from the helper -> { type: 'ok', id, hex } | { type: 'error', id, text } | { type: 'ev', key, hex }
// | null (anything else: ignored). key is "<svc> <event>" in lower case, as EV.
function parseLine(line) {
  const w = String(line).trim().split(/\s+/);
  if (w[0] === 'ok' && /^\d+$/.test(w[1] || '')) return { type: 'ok', id: +w[1], hex: w[2] && w[2] !== '-' ? w[2].toLowerCase() : '' };
  if (w[0] === 'error' && /^\d+$/.test(w[1] || '')) return { type: 'error', id: +w[1], text: w.slice(2).join(' ') };
  if (w[0] === 'ev' && w.length >= 4 && /^[0-9a-fA-F]*$/.test(w[3]) && w[3].length % 2 === 0) {
    return { type: 'ev', key: w[1].toLowerCase() + ' ' + w[2].toLowerCase(), hex: w[3].toLowerCase() };
  }
  return null;
}

function bytes(hex) {
  const b = [];
  for (let i = 0; i + 1 < hex.length; i += 2) b.push(parseInt(hex.slice(i, i + 2), 16));
  return b;
}
function hexOf(arr) { return arr.map((x) => (x < 16 ? '0' : '') + x.toString(16)).join(''); }
function hexN(n, digits) { let s = n.toString(16); while (s.length < digits) s = '0' + s; return s; }

// The gateway: service 0xF8A6, instance 128, method 1; the answer comes as event 0x8001.
const GATEWAY_CALL = '0xf8a6 128 1 1';
const TESTER = 0xf2;
const DRIVER_SEAT = 0x6d;
const PASSENGER_SEAT = 0x6e;
const SEAT_UNIT = { driver: DRIVER_SEAT, passenger: PASSENGER_SEAT };

// A UDS request to a unit as the gateway call's payload: F2 <unit> <SID> 00 <n u16> <n u32> <data> 00,
// n = number of data bytes after the SID.
function udsRequest(unit, uds) {
  const n = uds.length - 1;
  return hexN(TESTER, 2) + hexN(unit, 2) + hexN(uds[0], 2) + '00' + hexN(n, 4) + hexN(n, 8) + hexOf(uds.slice(1)) + '00';
}

// The gateway event's payload -> { unit, uds (bytes) } | { refused: code } | null.
// Shape: <u32 n> then n bytes: 9 header bytes (byte 2 0x7F = refused by the gateway, code in byte 4; byte 6 the unit;
// byte 8 the UDS length), then the UDS answer.
function parseUdsReply(hex) {
  if (hex.length < 8 + 18) return null;
  const n = parseInt(hex.slice(0, 8), 16);
  const b = bytes(hex.slice(8, 8 + 2 * n));
  if (b.length < 9) return null;
  if (b[2] === 0x7f) return { refused: b[4] };
  const len = Math.min(b[8], b.length - 9);
  return { unit: b[6], uds: b.slice(9, 9 + len) };
}

// The seat module (workspace car-docs/seat-module.md).
// Hall counters in 22 D7 02's answer, in motor order; valid 8192..57344.
const AXES = ['SLV', 'SHV', 'LNV', 'SNV'];
const MOTOR = { SLV: 0, SHV: 1, LNV: 2, SNV: 3 };
const PLUS = 1;    // SLV plus = forward
const MINUS = 2;   // SLV minus = rearward
const PWM = 0x64;

const SESSION_EXTENDED = [0x10, 0x03];
const SESSION_DEFAULT = [0x10, 0x01];
const READ_POSITIONS = [0x22, 0xd7, 0x02];
function motorJob(axis, dir) { return [0x2e, 0xd7, 0x08, MOTOR[axis], dir, PWM]; }
function motorStop(axis) { return [0x2e, 0xd7, 0x08, MOTOR[axis], 0, 0]; }

// The bytes an answer to `req` starts with when positive (SID + 0x40, then the echoed session or DID).
function positiveFor(req) {
  const echo = req[0] === 0x10 ? 1 : 2;
  return [req[0] + 0x40].concat(req.slice(1, 1 + echo));
}

// A UDS answer -> 'ok' | 'pending' (NRC 0x78) | 'negative' | null (not an answer to req).
function matchAnswer(req, uds) {
  if (uds[0] === 0x7f && uds[1] === req[0]) return uds[2] === 0x78 ? 'pending' : 'negative';
  const p = positiveFor(req);
  for (let i = 0; i < p.length; i++) if (uds[i] !== p[i]) return null;
  return 'ok';
}

// Whether a position read's counter is a position. 0x8000 is one: an ordinary count on a fitted axis, and the constant
// value of one that isn't fitted, whose saved position is then the same.
function validCount(v) { return v >= 8192 && v <= 57344; }

// 62 D7 02 <u16 per motor...> -> { SLV, SHV, ... } for the axes with a valid count.
function parsePositions(uds) {
  const out = {};
  AXES.forEach((a, i) => {
    const k = 3 + 2 * i;
    if (k + 1 >= uds.length) return;
    const v = (uds[k] << 8) | uds[k + 1];
    if (validCount(v)) out[a] = v;
  });
  return out;
}

module.exports = {
  SUBS: SUBS, EV: EV, subLine: subLine, callLine: callLine, parseLine: parseLine, bytes: bytes, hexOf: hexOf, hexN: hexN,
  GATEWAY_CALL: GATEWAY_CALL, DRIVER_SEAT: DRIVER_SEAT, PASSENGER_SEAT: PASSENGER_SEAT, SEAT_UNIT: SEAT_UNIT,
  udsRequest: udsRequest, parseUdsReply: parseUdsReply,
  AXES: AXES, MOTOR: MOTOR, PLUS: PLUS, MINUS: MINUS, SESSION_EXTENDED: SESSION_EXTENDED, SESSION_DEFAULT: SESSION_DEFAULT,
  READ_POSITIONS: READ_POSITIONS, motorJob: motorJob, motorStop: motorStop, matchAnswer: matchAnswer,
  validCount: validCount, parsePositions: parsePositions,
};
