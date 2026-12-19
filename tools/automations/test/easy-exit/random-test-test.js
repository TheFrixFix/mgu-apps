#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Tests random-test.js itself, run as a command: its workers give the same output as a serial run (the same seeds,
// the same counters, the same verdict), --quick reports coverage without asserting it, a failure names the lowest
// failing seed however the seeds were split, and a worker that dies fails the run. A few seconds.
//
//   node test/easy-exit/random-test-test.js
//
// AUTOMATIONS_RANDOM_FAIL_SEEDS (a test hook of random-test.js): these seeds fail as if an invariant broke;
// "crash:<seed>" makes the process running that seed exit at once without a word.
// Plain node, no dependencies; Node 8.16.2 too.
'use strict';

const assert = require('assert');
const path = require('path');
const spawnSync = require('child_process').spawnSync;

const SCRIPT = path.join(__dirname, 'random-test.js');

function run(args, env) {
  const r = spawnSync(process.execPath, [SCRIPT].concat(args), {
    encoding: 'utf8', timeout: 120000,
    env: Object.assign({}, process.env, { AUTOMATIONS_RANDOM_FAIL_SEEDS: '' }, env) });
  const lines = r.stdout.split('\n').filter((l) => l.length);
  return { code: r.status, out: r.stdout, err: r.stderr, lines: lines, last: lines[lines.length - 1] || '' };
}
// the output without its time and its workers line: what must not depend on the split
function result(r) {
  return r.lines.filter((l) => !/^# random-test: /.test(l)).map((l) => l.replace(/, [\d.]+ s \(random, /, ', T s (random, ')).join('\n');
}

let passed = 0;
const failed = [];
function test(name, fn) {
  try { fn(); passed++; console.log('ok   ' + name); } catch (e) {
    failed.push(name);
    console.log('FAIL ' + name + '\n     ' + String(e && e.message || e).split('\n').join('\n     '));
  }
}

test('--quick: passes without asserting coverage, the same with 1 and 3 workers', () => {
  const one = run(['--quick', '24'], { AUTOMATIONS_TEST_JOBS: '1' });
  const three = run(['--quick', '24'], { AUTOMATIONS_TEST_JOBS: '3' });
  assert.strictEqual(one.code, 0, one.out + one.err);
  assert.ok(/^PASSED \(quick, coverage not asserted\): 24 random runs \(seeds 1-24\)/.test(one.last), one.last);
  assert.ok(one.lines.some((l) => /^coverage below the full run's bar: too few/.test(l)), one.out);
  assert.strictEqual(three.code, 0, three.out + three.err);
  assert.strictEqual(result(three), result(one));
});

test('--quick alone is 200 runs from seed 1; a first seed is kept', () => {
  // only the head of the line: the 200 runs themselves are covered by the full suite's time
  const r = run(['--quick', '5', '300'], { AUTOMATIONS_TEST_JOBS: '2' });
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.ok(/: 5 random runs \(seeds 300-304\)/.test(r.last), r.last);
  const src = require('fs').readFileSync(SCRIPT, 'utf8');
  assert.ok(/QUICK_RUNS = 200\b/.test(src), 'the quick default is 200 runs');
});

test('full mode: coverage asserted; too few runs fail with a FAILED line naming it, the same split or not', () => {
  const one = run(['24'], { AUTOMATIONS_TEST_JOBS: '1' });
  const four = run(['24'], { AUTOMATIONS_TEST_JOBS: '4' });
  assert.strictEqual(one.code, 1, one.out + one.err);
  assert.ok(/^FAILED \(random, node v[\d.]+\): coverage: too few/.test(one.last), one.last);
  assert.strictEqual(four.code, 1, four.out + four.err);
  assert.strictEqual(result(four), result(one));
});

test('a failure names the lowest failing seed, whichever worker had it', () => {
  const env = { AUTOMATIONS_RANDOM_FAIL_SEEDS: '19,7,12' };
  const one = run(['--quick', '24'], Object.assign({ AUTOMATIONS_TEST_JOBS: '1' }, env));
  const four = run(['--quick', '24'], Object.assign({ AUTOMATIONS_TEST_JOBS: '4' }, env));
  assert.strictEqual(one.code, 1, one.out);
  // the workers line comes first: the FAIL block is matched at the start of any line
  assert.ok(/^FAIL .*\n {5}seed 7 \(replay: node test\/easy-exit\/random-test.js 1 7\)/m.test(one.out), one.out);
  assert.ok(!/seed 12|seed 19/.test(one.out), one.out);
  assert.ok(/^FAILED \(random, node v[\d.]+\): seed 7: /.test(one.last), one.last);
  assert.strictEqual(four.code, 1, four.out);
  assert.strictEqual(result(four), result(one));
});

test('a worker that dies without a word fails the run', () => {
  const r = run(['--quick', '24'], { AUTOMATIONS_TEST_JOBS: '3', AUTOMATIONS_RANDOM_FAIL_SEEDS: 'crash:10' });
  assert.notStrictEqual(r.code, 0, r.out);
  assert.ok(/^FAILED \(random, node v[\d.]+\): a worker exited/.test(r.last), r.out + r.err);
});

test('a failing seed below a worker that dies is still the one reported, as a single process would', () => {
  const r = run(['--quick', '24'], { AUTOMATIONS_TEST_JOBS: '4', AUTOMATIONS_RANDOM_FAIL_SEEDS: '3,crash:20' });
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.ok(/^FAILED \(random, node v[\d.]+\): seed 3: /.test(r.last), r.out + r.err);
});

test('the workers line: how many, and why', () => {
  const r = run(['--quick', '6'], { AUTOMATIONS_TEST_JOBS: '3' });
  assert.ok(r.lines.indexOf('# random-test: 3 workers (AUTOMATIONS_TEST_JOBS)') >= 0, r.out);
  const s = run(['--quick', '6'], { AUTOMATIONS_TEST_JOBS: '1' });
  assert.ok(s.lines.indexOf('# random-test: 1 worker, serial (AUTOMATIONS_TEST_JOBS)') >= 0, s.out);
  const capped = run(['--quick', '2'], { AUTOMATIONS_TEST_JOBS: '8' });
  assert.ok(capped.lines.indexOf('# random-test: 2 workers (AUTOMATIONS_TEST_JOBS, at most one per run)') >= 0, capped.out);
  const dflt = run(['--quick', '6'], { AUTOMATIONS_TEST_JOBS: '' });
  assert.ok(dflt.lines.some((l) => /^# random-test: \d+ workers?(, serial)? \((Docker: 6|this machine: \d+ CPUs - 2)/.test(l)), dflt.out);
});

const verdict = failed.length ? 'FAILED: ' + passed + ' passed, ' + failed.length + ' failed: ' + failed.join('; ') : 'PASSED: ' + passed + ' passed, 0 failed';
console.log(verdict + ' (random-test-test, node ' + process.version + ')');
process.exitCode = failed.length ? 1 : 0;
