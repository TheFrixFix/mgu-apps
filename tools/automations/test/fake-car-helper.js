#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Stands in for easy exit's car helper in the process tests: it speaks the helper's line protocol
// (lib/easy-exit/protocol.js; requests on stdin, answers and events on stdout, logs on stderr) and plays the small
// simulated car of test/easy-exit/sim-car.js in real time.
//
// Environment (all optional):
//   FAKE_CAR_CTL    a file the test appends JSON lines to: {"set":{"cond":12}} changes the car (sim-car set());
//                   {"driveTo":{"axis":"SLV","to":32600}} or {"seatSwitch":{"axis":"SHV","dir":1,"ms":500}}
//                   moves the seat by itself (sim-car driveTo()/seatSwitch())
//   FAKE_CAR_STATE  where it writes what the car does, as JSON, whenever that changes:
//                   { seat: { SLV, ... }, motors: [axis], jobs: [{ t, axis, dir }], car: { cond, gear, ... } }
//                   It starts from the seat and car found there (a restarted helper plays the same car)
//   FAKE_CAR_OPTS   JSON options for SimCar (speeds, delays, silentGateway, ...)
//   FAKE_CAR_LOG    appends "start <pid>" / "term <pid>"
//   FAKE_CAR_REQUEST_LOG  appends every request line received on stdin (without the newline)
'use strict';

const fs = require('fs');
const SimCar = require('./easy-exit/sim-car').SimCar;

const env = process.env;
const t0 = process.hrtime();
function now() { const d = process.hrtime(t0); return d[0] * 1000 + Math.floor(d[1] / 1e6); }
function note(s) { if (env.FAKE_CAR_LOG) fs.appendFileSync(env.FAKE_CAR_LOG, s + ' ' + process.pid + '\n'); }
function log(s) { process.stderr.write('fake-car-helper: ' + s + '\n'); }

const opts = env.FAKE_CAR_OPTS ? JSON.parse(env.FAKE_CAR_OPTS) : {};
try {
  const prev = JSON.parse(fs.readFileSync(env.FAKE_CAR_STATE, 'utf8'));
  opts.seat = prev.seat;
  if (prev.passengerSeat) opts.passengerSeat = prev.passengerSeat;
  opts.car = prev.car;
} catch (e) { /* a fresh car */ }
const car = new SimCar(opts);
note('start');
log('started');

let timer = null;
function flush() {
  timer = null;
  car.take(now()).forEach((o) => process.stdout.write(o.line + '\n'));
  schedule();
  dump();
}
function schedule() {
  if (timer) clearTimeout(timer);
  const at = car.nextAt();
  if (at === Infinity) { timer = null; return; }
  timer = setTimeout(flush, Math.max(0, at - now()));
}

let lastDump = '';
function dump() {
  if (!env.FAKE_CAR_STATE) return;
  const t = now();
  const s = JSON.stringify({ seat: car.seatAt(t), passengerSeat: car.seatAt(t, 'passenger'), motors: car.motorsAt(t), jobs: car.jobs, car: car.c });
  if (s === lastDump) return;
  lastDump = s;
  const tmp = env.FAKE_CAR_STATE + '.tmp';
  fs.writeFileSync(tmp, s);
  fs.renameSync(tmp, env.FAKE_CAR_STATE);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) {
      if (env.FAKE_CAR_REQUEST_LOG) fs.appendFileSync(env.FAKE_CAR_REQUEST_LOG, line + '\n');
      car.input(line, now());
    }
  }
  schedule();
});
process.stdin.on('end', () => { log('stdin closed'); process.exit(0); });

// the test's car changes, and the seat while it moves
let ctlOffset = 0;
setInterval(() => {
  if (env.FAKE_CAR_CTL) {
    let text = '';
    try { text = fs.readFileSync(env.FAKE_CAR_CTL, 'utf8'); } catch (e) { /* none yet */ }
    const fresh = text.slice(ctlOffset);
    const end = fresh.lastIndexOf('\n');
    if (end >= 0) {
      ctlOffset += end + 1;
      fresh.slice(0, end).split('\n').filter(Boolean).forEach((l) => {
        const m = JSON.parse(l);
        if (m.set) { log('car ' + JSON.stringify(m.set)); car.set(m.set, now()); }
        if (m.driveTo) { log('driveTo ' + JSON.stringify(m.driveTo)); car.driveTo(m.driveTo.axis, m.driveTo.to, now(), m.driveTo.seat); }
        if (m.seatSwitch) {
          log('seatSwitch ' + JSON.stringify(m.seatSwitch));
          car.seatSwitch(m.seatSwitch.axis, m.seatSwitch.dir, now(), m.seatSwitch.ms || 500);
        }
      });
      schedule();
    }
  }
  dump();
}, 20);

process.on('SIGTERM', () => { note('term'); log('stopping (signal 15)'); process.exit(0); });
