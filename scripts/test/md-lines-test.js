#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for scripts/md-lines.js: fix() and check() on small markdown texts. Plain node, no dependencies.
// Node 8.16.2 (the car's) or later:
//   node scripts/test/md-lines-test.js
'use strict';

const assert = require('assert');
const md = require('../md-lines.js');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; } catch (e) { failures.push(name); console.log('FAIL ' + name + '\n' + e.message); }
}
function lines(a) { return a.join('\n') + '\n'; }

test('a hard-wrapped paragraph becomes one sentence per line', () => {
  assert.strictEqual(md.fix(lines([
    'The service runs as root. It serves the',
    'control socket and keeps the settings.'
  ])), lines([
    'The service runs as root.',
    'It serves the control socket and keeps the settings.'
  ]));
});

test('code blocks, tables, headings and comments stay as they are', () => {
  const text = lines([
    '<!-- SPDX: a comment. Not a sentence -->',
    '# A heading. With two parts',
    'A paragraph right under it.',
    '',
    '```sh',
    'echo one. Two',
    'echo three',
    '```',
    '',
    '| Col | What |',
    '|---|---|',
    '| a | One. Two |'
  ]);
  assert.strictEqual(md.fix(text), text);
});

test('a changelog entry\'s Parts line stays on its own line, without a full stop', () => {
  const text = lines([
    '### Roller press mutes',
    'Parts: service 0.4.7, app 0.4.5, hook 0.2.0',
    'A short press of the roller mutes.',
    'It unmutes on the next one.'
  ]);
  assert.strictEqual(md.fix(text), text);
  assert.deepStrictEqual(md.check(text), []);
});

test('quotes, indented code, HTML comments, hard breaks, setext headings and long fences stay as they are', () => {
  const text = lines([
    '> Quote one. Two',
    '> quote three.',
    '',
    '    indented code. One',
    '    more code',
    '',
    '<!--',
    'note one. Two',
    'note three',
    '-->',
    '',
    'A hard break.  ',
    'Then more. Two',
    'lines.',
    '',
    'A title. Two',
    '=====',
    '',
    '````md',
    '```',
    'inner. Text',
    '```',
    '````'
  ]);
  assert.strictEqual(md.fix(text), text);
  assert.deepStrictEqual(md.check(text), []);
});

test('list items join their continuation lines, and later sentences take the item\'s indent', () => {
  assert.strictEqual(md.fix(lines([
    'It does three things:',
    '- `a`: one thing. Then',
    '  another, wrapped. And more.',
    '  - nested: its own',
    '    wrapped line. Two.',
    '- `b`: plain.',
    '',
    '1. First step. Second',
    '   sentence.',
    '10. Wide marker. Again.'
  ])), lines([
    'It does three things:',
    '- `a`: one thing.',
    '  Then another, wrapped.',
    '  And more.',
    '  - nested: its own wrapped line.',
    '    Two.',
    '- `b`: plain.',
    '',
    '1. First step.',
    '   Second sentence.',
    '10. Wide marker.',
    '    Again.'
  ]));
});

test('sentence ends: closers and code or bold starts count; inline code, e.g. and block markers do not', () => {
  assert.strictEqual(md.fix(lines([
    'Run `a. B` first, e.g. `npm test`, i.e. Node. (It was off.) **0.2.0** adds it.',
    '`x` is on. Is it? Yes! Then a star. * stays, as does 2026. 12 and the end.'
  ])), lines([
    'Run `a. B` first, e.g. `npm test`, i.e. Node.',
    '(It was off.)',
    '**0.2.0** adds it.',
    '`x` is on.',
    'Is it?',
    'Yes!',
    'Then a star. * stays, as does 2026. 12 and the end.'
  ]));
});

test('a sentence may start with a version, but not a number after a number', () => {
  assert.strictEqual(md.fix(lines(['It was on (visit 7). 0.1.3 fixed that. In 2026. 12 stays.'])), lines([
    'It was on (visit 7).',
    '0.1.3 fixed that.',
    'In 2026. 12 stays.'
  ]));
});

test('no cut inside parentheses', () => {
  const text = lines(['Each has a cap (30 and 400 s. Core takes 10 s; `:)` is code) and stops. Then it ends.']);
  assert.strictEqual(md.fix(text), lines([
    'Each has a cap (30 and 400 s. Core takes 10 s; `:)` is code) and stops.',
    'Then it ends.'
  ]));
});

test('check names each line that ends mid-sentence or holds two sentences, and nothing else', () => {
  assert.deepStrictEqual(md.check(lines([
    '# Title. Two',
    '',
    'Fine on its own.',
    'This line is cut',
    'in the middle.',
    '',
    '- Item one. Item two.',
    '- Good item.',
    '',
    '| a. B | c |'
  ])), [
    { line: 4, why: 'ends mid-sentence' },
    { line: 7, why: 'holds more than one sentence' }
  ]);
});

console.log(failures.length ? 'md-lines-test: ' + failures.length + ' failed: ' + failures.join('; ')
  : 'md-lines-test: all ' + passed + ' passed');
process.exitCode = failures.length ? 1 : 0;
