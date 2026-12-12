#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Stands in for roller-remap-helper in the tests. Behaviour from the file named by $FAKE_HELPER_MODE_FILE
// (read at start, so a test can change it between restarts):
//   ok        "CommandControl available" after 50 ms, runs until SIGTERM
//   wait      runs, never sees the AudioManager
//   flap      available, not available, available
//   crash     a log line, then exit 1
//   stubborn  available, ignores SIGTERM
// Appends "start <pid>" / "term <pid>" to $FAKE_HELPER_LOG.
'use strict';
const fs = require('fs');
const mode = (function () { try { return fs.readFileSync(process.env.FAKE_HELPER_MODE_FILE, 'utf8').trim(); } catch (e) { return 'ok'; } })();
const logf = process.env.FAKE_HELPER_LOG;
function note(s) { if (logf) fs.appendFileSync(logf, s + ' ' + process.pid + '\n'); }
function err(s) { process.stderr.write('roller-remap-helper: ' + s + '\n'); }
note('start');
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
else if (mode === 'flap') {
  setTimeout(function () { err('AudioManager CommandControl available'); }, 50);
  setTimeout(function () { err('AudioManager CommandControl not available'); }, 400);
  setTimeout(function () { err('AudioManager CommandControl available'); }, 800);
}
