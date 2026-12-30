#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Stands in for roller-remap-helper in the tests. Behaviour from the file named by $FAKE_HELPER_MODE_FILE
// (read at start, so a test can change it between restarts):
//   ok        "CommandControl available" after 50 ms, runs until SIGTERM
//   wait      runs, never sees the AudioManager
//   flap      available, not available, available
//   crash     a log line, then exit 1
//   stubborn  available, ignores SIGTERM
//   guard     available, then one "turn ignored" and one "turn limited" line as the guard writes them
// Appends "start <pid>" / "term <pid>" / "args <pid> <args>" / "cmd <pid> <line>" to $FAKE_HELPER_LOG.
// Like the real one: "acceleration LEVEL" at start (--accel, default off) and after each "accel LEVEL" on stdin
// (read only with --control-stdin), and "double steps on|off" likewise (--double, "double on|off"), and "press mutes on|off"
// (--mute, "mute on|off").
'use strict';
const fs = require('fs');
const mode = (function () { try { return fs.readFileSync(process.env.FAKE_HELPER_MODE_FILE, 'utf8').trim(); } catch (e) { return 'ok'; } })();
const logf = process.env.FAKE_HELPER_LOG;
function note(s) { if (logf) fs.appendFileSync(logf, s + ' ' + process.pid + '\n'); }
function err(s) { process.stderr.write('roller-remap-helper: ' + s + '\n'); }
note('start');
const argv = process.argv.slice(2);
if (logf) fs.appendFileSync(logf, 'args ' + process.pid + ' ' + argv.join(' ') + '\n');
const ai = argv.indexOf('--accel');
err('acceleration ' + (ai >= 0 ? argv[ai + 1] : 'off'));
err('double steps ' + (argv.indexOf('--double') >= 0 ? 'on' : 'off'));
err('press mutes ' + (argv.indexOf('--mute') >= 0 ? 'on' : 'off'));
if (argv.indexOf('--control-stdin') >= 0 && mode !== 'crash') {  // crash: nothing may keep it alive
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', function (d) {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (logf) fs.appendFileSync(logf, 'cmd ' + process.pid + ' ' + line + '\n');
      const m = /^accel (off|low|medium)$/.exec(line);
      const dbl = /^double (on|off)$/.exec(line);
      const mute = /^mute (on|off)$/.exec(line);
      if (m) err('acceleration ' + m[1]);
      else if (dbl) err('double steps ' + dbl[1]);
      else if (mute) err('press mutes ' + mute[1]);
      else err('ignored command: ' + line);
    }
  });
  process.stdin.on('error', function () {});
}
err('listening on /run/roller-remap/roller.sock, sink 1');
process.on('SIGTERM', function () {
  note('term');
  if (mode === 'stubborn') return;
  err('stopping (signal 15)');
  process.exit(0);
});
const keep = setInterval(function () {}, 1000);
if (mode === 'crash') { err('vsomeip init failed'); clearInterval(keep); process.exitCode = 1; }
else if (mode === 'ok' || mode === 'stubborn') setTimeout(function () { err('AudioManager CommandControl available'); }, 50);
else if (mode === 'guard') {
  setTimeout(function () { err('AudioManager CommandControl available'); }, 50);
  setTimeout(function () { err('turn ignored: value 0xff (+128 click(s)), more than 10'); }, 100);
  setTimeout(function () { err('turn limited: +4 click(s) passed as +1, upward burst; 2 more not logged'); }, 150);
}
else if (mode === 'flap') {
  setTimeout(function () { err('AudioManager CommandControl available'); }, 50);
  setTimeout(function () { err('AudioManager CommandControl not available'); }, 400);
  setTimeout(function () { err('AudioManager CommandControl available'); }, 800);
}
