// SPDX-License-Identifier: GPL-3.0-or-later
// How many workers a suite runs on, and why, for test/test.js and test/easy-exit/random-test.js:
// AUTOMATIONS_TEST_JOBS if set (1: one at a time, in the suite's own process), else 6 in a container (at most its
// CPUs), else this machine's CPUs - 2; never more than there are items (unit names them in the reason).
'use strict';

const fs = require('fs');
const os = require('os');

function inContainer() { return fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv'); }

// workerCount(count, unit): { n, why }; throws on a bad AUTOMATIONS_TEST_JOBS.
function workerCount(count, unit) {
  const env = process.env.AUTOMATIONS_TEST_JOBS;
  const cpus = os.cpus().length;
  let n, why;
  if (env !== undefined && env !== '') {
    if (!/^\d+$/.test(env) || +env < 1) throw new Error('AUTOMATIONS_TEST_JOBS must be a whole number from 1: ' + env);
    n = +env;
    why = 'AUTOMATIONS_TEST_JOBS';
  } else if (inContainer()) {
    n = Math.min(6, cpus);
    why = 'Docker: 6' + (cpus < 6 ? ', capped at its ' + cpus + ' CPUs' : '');
  } else {
    n = Math.max(1, cpus - 2);
    why = 'this machine: ' + cpus + ' CPUs - 2';
  }
  if (n > count) { n = Math.max(1, count); why += ', at most one per ' + unit; }
  return { n: n, why: why };
}

module.exports = { workerCount: workerCount };
