#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// The markdown rule of this repo: one sentence per line, no hard wrapping at a width.
//   node scripts/md-lines.js [files…]           check: list each line that ends mid-sentence or holds two sentences
//   node scripts/md-lines.js --write [files…]   rewrite the files to follow the rule
// With no files, every *.md git tracks. Exit 1 when a check finds a line. Plain node, Node 8.16.2 or later.
// Tests: node scripts/test/md-lines-test.js
// Parts: sentenceStarts (where a paragraph's sentences start), blocks (the text as paragraphs and list items to
// rewrap, and blocks kept as they are), fix (--write), check, main (the command line).
'use strict';

const ABBREVIATION = /(^|[\s(])(e\.g|i\.e|vs|cf|approx|incl)$/i;
const LIST_ITEM = /^\s*([-*+]|\d+[.)]) +/;
// A heading is kept as it is; a table, HTML or a quote, up to the next blank line.
const HEADING = /^#/;
// A changelog entry's "Parts: service 0.4.7, app 0.4.5" line, under its heading, is kept as it is too.
const PARTS_LINE = /^Parts: /;
const KEPT_RUN = /^(\||<|>)/;
const FENCE = /^(`{3,}|~{3,})/;
const SETEXT_OR_RULE = /^(=+|-+|\*+|_+)$/;

// Where each sentence of a paragraph's text starts: after . ? or ! (and any closing ) " ' * _ ]) outside inline
// code and parentheses, before a capital, a digit (not after a bare number), a code span, bold or a bracket.
function sentenceStarts(text) {
  const starts = [0];
  let code = 0; // the length of the backtick run that opened the code span we are in, or 0
  let depth = 0; // open parentheses outside code
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '`') {
      let n = 1;
      while (text[i + n] === '`') n++;
      if (!code) code = n; else if (n === code) code = 0;
      i += n - 1;
      continue;
    }
    if (code) continue;
    if (c === '(') depth++;
    if (c === ')') depth = Math.max(0, depth - 1);
    if ('.?!'.indexOf(c) < 0) continue;
    const m = /^[)"'*_\]]* +/.exec(text.slice(i + 1));
    if (!m || depth > m[0].split(')').length - 1) continue;
    const next = i + 1 + m[0].length;
    const rest = text.slice(next);
    const before = text.slice(starts[starts.length - 1], i);
    if (!/^[A-Z0-9`*(\["_]/.test(rest) || ABBREVIATION.test(before)) continue;
    if (/^[0-9]/.test(rest) && /(^|\s)\d+$/.test(before)) continue;
    if (LIST_ITEM.test(rest) || HEADING.test(rest) || KEPT_RUN.test(rest)) continue; // would start a block
    starts.push(next);
    depth = 0; // what was open is closed by the closers skipped here
    i = next - 1;
  }
  return starts;
}

// The text as blocks, each with its source lines { first (line number from 0), lines }. A paragraph or list item
// also has { lead (indent and marker of its first line), indent, parts, keep }. Kept as they are: fenced and
// indented code, headings (setext too), a changelog's Parts lines, rules, and until the next blank line tables,
// HTML and quotes; keep marks a paragraph with a hard line break or a setext underline.
function blocks(text) {
  const out = [];
  let para = null;
  let until = null; // while inside a kept block: 'blank', '-->' or the fence that closes it
  function kept(n, line) {
    const last = out[out.length - 1];
    if (last && !last.parts && last.first + last.lines.length === n) last.lines.push(line);
    else out.push({ first: n, lines: [line] });
  }
  text.split('\n').forEach((line, n) => {
    const t = line.trim();
    if (until) {
      const done = until === 'blank' ? t === '' : until === '-->' ? t.indexOf('-->') >= 0
        : t.indexOf(until) === 0 && t.replace(/[`~]/g, '') === '';
      if (done) until = null;
      if (!done || t !== '') { kept(n, line); return; } // the blank line that ends one is handled below
    }
    const fence = FENCE.exec(t);
    const item = LIST_ITEM.exec(line);
    if (fence) until = fence[1];
    else if (t.indexOf('<!--') === 0 && t.indexOf('-->') < 0) until = '-->';
    else if (KEPT_RUN.test(t)) until = 'blank';
    else if (!para && !item && /^ {4}/.test(line)) until = 'blank';
    if (until || t === '' || HEADING.test(t) || (!para && PARTS_LINE.test(line)) || SETEXT_OR_RULE.test(t.replace(/ /g, ''))) {
      if (para && SETEXT_OR_RULE.test(t)) para.keep = true; // the paragraph above is a setext heading
      para = null;
      kept(n, line);
      return;
    }
    if (item || !para) {
      const lead = item ? item[0] : /^\s*/.exec(line)[0];
      para = { first: n, lines: [], lead: lead, indent: ' '.repeat(lead.length), parts: [] };
      out.push(para);
    }
    para.lines.push(line);
    para.parts.push(item ? line.slice(item[0].length).trim() : t);
    if (/( {2}|\\)$/.test(line)) para.keep = true; // a hard line break
  });
  return out;
}

function rewrapped(b) { return b.parts && !b.keep; }

// The text with each paragraph and list item rewritten to one sentence per line.
function fix(text) {
  const out = [];
  blocks(text).forEach((b) => {
    if (!rewrapped(b)) { out.push.apply(out, b.lines); return; }
    const joined = b.parts.join(' ');
    const starts = sentenceStarts(joined);
    starts.forEach((s, i) => {
      out.push((i ? b.indent : b.lead) + joined.slice(s, starts[i + 1]).trimRight());
    });
  });
  return out.join('\n');
}

// [{ line (from 1), why }] for each line that breaks the rule.
function check(text) {
  const found = [];
  blocks(text).forEach((b) => {
    if (!rewrapped(b)) return;
    const starts = sentenceStarts(b.parts.join(' '));
    let offset = 0; // where this line's text starts in the joined paragraph
    b.parts.forEach((p, i) => {
      const end = offset + p.length;
      const line = b.first + i + 1;
      if (starts.some((s) => s > offset && s <= end)) found.push({ line: line, why: 'holds more than one sentence' });
      else if (i < b.parts.length - 1 && starts.indexOf(end + 1) < 0) found.push({ line: line, why: 'ends mid-sentence' });
      offset = end + 1;
    });
  });
  return found;
}

// The command line: check (or with --write, fix) the files named, or every *.md git tracks.
function main(argv) {
  const fs = require('fs');
  const write = argv[0] === '--write';
  let files = write ? argv.slice(1) : argv;
  if (!files.length) {
    files = require('child_process').execFileSync('git', ['ls-files', '*.md'], { encoding: 'utf8' })
      .split('\n').filter(Boolean);
  }
  let bad = 0;
  files.forEach((f) => {
    const text = fs.readFileSync(f, 'utf8');
    if (write) {
      const fixed = fix(text);
      if (fixed !== text) { fs.writeFileSync(f, fixed); console.log('rewrote ' + f); }
      return;
    }
    check(text).forEach((x) => { bad++; console.log(f + ':' + x.line + ': ' + x.why); });
  });
  if (!write) {
    console.log(bad ? 'md-lines: ' + bad + ' line(s) break "one sentence per line" (fix: node scripts/md-lines.js --write)'
      : 'md-lines: ' + files.length + ' file(s), one sentence per line');
  }
  process.exitCode = bad ? 1 : 0;
}

module.exports = { fix: fix, check: check };
if (require.main === module) main(process.argv.slice(2));
