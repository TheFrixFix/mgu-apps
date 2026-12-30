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
// Like the real one: "steps MODE" at start (--steps, default 1-low) and after each "steps MODE" on stdin
// (read only with --control-stdin), and "press mutes on|off" (--mute, "mute on|off").
'use strict';
const fs = require('fs');
const mode = (function () { try { return fs.readFileSync(process.env.FAKE_HELPER_MODE_FILE, 'utf8').trim(); } catch (e) { return 'ok'; } })();
const logf = process.env.FAKE_HELPER_LOG;
function note(s) { if (logf) fs.appendFileSync(logf, s + ' ' + process.pid + '\n'); }
function err(s) { process.stderr.write('roller-remap-helper: ' + s + '\n'); }
note('start');
const argv = process.argv.slice(2);
if (logf) fs.appendFileSync(logf, 'args ' + process.pid + ' ' + argv.join(' ') + '\n');
const si = argv.indexOf('--steps');
err('steps ' + (si >= 0 ? argv[si + 1] : '1-low'));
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
      const m = /^steps (1|1-low|1-medium|2|2-accel|button-250|button-400|button-600|1\.5)$/.exec(line);
      const mute = /^mute (on|off)$/.exec(line);
      if (m) err('steps ' + m[1]);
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
