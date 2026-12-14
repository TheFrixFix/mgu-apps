// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit's pure core: signal decoding (signals.js), the state machine (here) and the seat motion controller
// (motion.js), behind one interface. No clock, no timers, no I/O: every input carries its times, every effect is an
// output. The backend shell (lib/easy-exit.js) owns the helper process, the files and the timers, and feeds it.
// Node 8 compatible. Spec: the workspace's .scratch/easy-exit/spec.md ("Architecture", the state machine table).
//
//   init(opts) -> state                       opts: { motion: overrides of motion.js DEFAULTS, exitBy: counts }
//   step(state, input) -> { state, out }      the state passed in is not changed
//
// input: { kind, wall, mono, ... }  (wall: ms since the epoch; mono: monotonic ms, pauses while the unit sleeps)
//   { kind: 'helper', up: true | false }      the helper process started / is gone
//   { kind: 'line', line }                    a line the helper wrote (lib/easy-exit/protocol.js)
//   { kind: 'settings', settings, master }    the feature's settings section and the master switch
//   { kind: 'tick' }                          time passed (the shell ticks at out.wakeAt)
// out: {
//   helper: [line]                            lines to the helper, in order
//   persist: undefined | object | null        the state to save (null: delete it); undefined: no change
//   status: { status, detail }                for the app: off, master-off, starting, ready, exiting, out
//   log: [text]
//   wakeAt: mono ms | null                    when the core wants a tick
// }
//
// States (spec): disabled, idle, exiting, out (ticket 02); returning and fault follow (tickets 03, 06).
'use strict';

const P = require('./protocol');
const signals = require('./signals');
const linkLib = require('./link');
const motion = require('./motion');

const EXIT_BY = -100;   // counts fore-aft (rearward); ticket 05 makes it a setting

function init(opts) {
  const o = opts || {};
  return {
    opts: { motion: o.motion || null, exitBy: o.exitBy || EXIT_BY },
    phase: 'disabled',
    settings: { enabled: false },
    master: true,
    link: linkLib.init(),
    subsLeft: null,       // subscriptions not yet answered; null before the helper is up
    subError: '',
    car: signals.init(),
    motion: null,
    sitting: null,        // where the driver sat, kept from the exit until the return
    out: null,            // where the exit left the seat
  };
}

function enabled(s) { return s.settings.enabled === true && s.master; }
function linkReady(s) { return s.link.up && s.subsLeft === 0; }

function status(s) {
  if (!s.settings.enabled) return { status: 'off', detail: '' };
  if (!s.master) return { status: 'master-off', detail: '' };
  if (!linkReady(s) && s.phase === 'idle') return { status: 'starting', detail: s.subError };
  const map = { idle: 'ready', exiting: 'exiting', out: 'out', disabled: 'off' };
  return { status: map[s.phase], detail: '' };
}

function step(prev, input) {
  const s = JSON.parse(JSON.stringify(prev));
  const out = { helper: [], persist: undefined, status: null, log: [], wakeAt: null };
  const ctx = { now: input.mono, wall: input.wall, out: out, log: (t) => out.log.push(t) };

  if (input.kind === 'settings') onSettings(s, ctx, input);
  else if (input.kind === 'helper') onHelper(s, ctx, input.up);
  else if (input.kind === 'line') onLine(s, ctx, input.line);
  else if (input.kind === 'tick') onTick(s, ctx);

  out.status = status(s);
  const w = Math.min(linkLib.wakeAt(s.link), s.motion ? motion.wakeAt(s.motion) : Infinity);
  out.wakeAt = w === Infinity ? null : w;
  return { state: s, out: out };
}

function onSettings(s, ctx, input) {
  s.settings = Object.assign({}, input.settings);
  s.master = input.master !== false;
  if (enabled(s) && s.phase === 'disabled') {
    s.phase = s.sitting ? 'out' : 'idle';
  } else if (!enabled(s) && s.phase !== 'disabled') {
    // any -> Disabled: stop if moving; keep the sitting and out positions
    if (s.motion) motion.abort(s.motion, s.link, ctx, 'disabled');
    s.phase = 'disabled';
  }
}

function onHelper(s, ctx, up) {
  if (up) {
    s.link = linkLib.init();
    s.link.up = true;
    s.subsLeft = P.SUBS.length;
    s.subError = '';
    s.car = signals.init();
    P.SUBS.forEach((sub) => linkLib.sub(s.link, ctx, sub[1], 'sub:' + sub[0]));
    return;
  }
  s.subsLeft = null;
  answers(s, ctx, linkLib.down(s.link, ctx));
  s.car = signals.init();
}

function onLine(s, ctx, line) {
  const msg = P.parseLine(line);
  if (!msg) return;
  if (msg.type === 'ev') {
    const edges = signals.onEvent(s.car, msg, ctx.now);
    edges.forEach((e) => onEdge(s, ctx, e));
  }
  answers(s, ctx, linkLib.onLine(s.link, ctx, msg));
}

function onTick(s, ctx) {
  answers(s, ctx, linkLib.tick(s.link, ctx));
  if (s.motion) {
    const r = motion.tick(s.motion, s.link, ctx);
    if (r) moveDone(s, ctx, r);
  }
}

function answers(s, ctx, list) {
  list.forEach((a) => {
    if (a.tag.indexOf('sub:') === 0) {
      if (a.ok) s.subsLeft = Math.max(0, s.subsLeft - 1);
      else { s.subError = 'subscribe ' + a.tag.slice(4) + ': ' + a.why; ctx.log(s.subError); }
    } else if (a.tag === 'motion' && s.motion) {
      const r = motion.onAnswer(s.motion, s.link, ctx, a);
      if (r) moveDone(s, ctx, r);
    }
  });
}

function onEdge(s, ctx, e) {
  if (e.type !== 'switched-off') return;
  if (s.phase !== 'idle' || !linkReady(s) || s.motion) return;
  if (!signals.standing(s.car)) { ctx.log('switched off, not standing: no exit'); return; }
  ctx.log('switched off while standing: exit');
  s.phase = 'exiting';
  const t = {};
  t.SLV = { by: s.opts.exitBy };
  s.motion = motion.start(s.link, ctx, t, s.opts.motion);
}

function moveDone(s, ctx, r) {
  s.motion = null;
  ctx.log('move ' + (r.ok ? 'done' : 'failed: ' + r.why) + ' at ' + JSON.stringify(r.pos));
  if (r.from.SLV === undefined) {
    // nothing moved: the sitting position was never read
    if (s.phase === 'exiting') s.phase = 'idle';
    return;
  }
  if (s.phase === 'exiting' || s.phase === 'disabled') {
    s.sitting = r.from;
    s.out = r.pos;
    if (s.phase === 'exiting') s.phase = 'out';
    ctx.out.persist = { sitting: s.sitting, out: s.out };
  }
}

module.exports = { init: init, step: step };
