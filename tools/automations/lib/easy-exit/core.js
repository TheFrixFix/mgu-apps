// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit's pure core: signal decoding (signals.js), the state machine (here) and the seat motion controller
// (motion.js), behind one interface. No clock, no timers, no I/O: every input carries its times, every effect is an
// output. The backend shell (lib/easy-exit.js) owns the helper process, the files and the timers, and feeds it.
// Node 8 compatible. Spec: the workspace's .scratch/easy-exit/spec.md ("Architecture", the state machine table).
//
//   init(opts) -> state                       opts: { motion: overrides of motion.js DEFAULTS, exitBy: counts,
//                                                    saved: what out.persist last gave (the shell's file) }
//   A saved state restores Out (spec: "start | saved state on disk | Out | none"): nothing moves until a new
//   return event. One that makes no sense is ignored.
//   step(state, input) -> { state, out }      the state passed in is not changed
//
// input: { kind, wall, mono, ... }  (wall: ms since the epoch; mono: monotonic ms, pauses while the unit sleeps)
//   { kind: 'helper', up: true | false }      the helper process started / is gone
//   { kind: 'line', line }                    a line the helper wrote (lib/easy-exit/protocol.js)
//   { kind: 'settings', settings, master }    the feature's settings section and the master switch
//   { kind: 'tick' }                          time passed (the shell ticks at out.wakeAt)
//   { kind: 'save-position', id }             read where the seat is now, for "save current position as exit
//                                             position"; the answer comes as out.saved
// out: {
//   helper: [line]                            lines to the helper, in order
//   persist: undefined | object | null        the state to save (null: delete it); undefined: no change
//   status: { status, detail }                for the app: off, master-off, starting, ready, exiting, out
//   log: [text]
//   wakeAt: mono ms | null                    when the core wants a tick
//   saved: [{ id, ok, position: { SLV, SHV, LNV, SNV } | why }]   answers to save-position
// }
//
// settings (the feature's section, lib/easy-exit.js): { enabled, exitMode: 'automatic' | 'fixed',
//   moveBack: 'little' | 'medium' | 'max', exitPosition: { SLV, SHV[, LNV, SNV] } | null, ... }
//
// States (spec): disabled, idle, exiting, out, returning; fault follows (ticket 06).
// Persisted (D27): { sitting, out } when the exit finishes; null when the return finishes. Never during a move.
'use strict';

const P = require('./protocol');
const signals = require('./signals');
const linkLib = require('./link');
const motion = require('./motion');

// The exit position (spec D3, D12, D16, D20). Automatic: fore-aft only, back by the level's counts (rearward is
// minus). Fixed: the saved position (settings.exitPosition), fore-aft never forward.
const MOVE_BACK = { little: 100, medium: 200, max: 250 };
const DEFAULT_MOVE_BACK = 'medium';

function validPosition(p) {
  return !!p && typeof p === 'object' && P.AXES.every((a) => p[a] === undefined ||
    (typeof p[a] === 'number' && p[a] % 1 === 0 && p[a] >= 8192 && p[a] <= 57344));
}

function restored(saved) {
  if (!saved || typeof saved !== 'object' || !validPosition(saved.sitting) || saved.sitting.SLV === undefined) return null;
  return { sitting: saved.sitting, out: validPosition(saved.out) ? saved.out : null };
}

function init(opts) {
  const o = opts || {};
  const saved = restored(o.saved);
  return {
    opts: { motion: o.motion || null },
    phase: 'disabled',
    settings: { enabled: false },
    master: true,
    link: linkLib.init(),
    subsLeft: null,       // subscriptions not yet answered; null before the helper is up
    subError: '',
    car: signals.init(),
    motion: null,
    moving: null,         // what the running move is: 'exit' | 'return'
    learned: {},          // speed and coast per axis and direction (lib/easy-exit/motion.js); kept while running
    sitting: saved ? saved.sitting : null,  // where the driver sat, kept from the exit until the return
    out: saved ? saved.out : null,          // where the exit left the seat
  };
}

function enabled(s) { return s.settings.enabled === true && s.master; }
function linkReady(s) { return s.link.up && s.subsLeft === 0; }

function status(s) {
  if (!s.settings.enabled) return { status: 'off', detail: '' };
  if (!s.master) return { status: 'master-off', detail: '' };
  if (!linkReady(s) && s.phase === 'idle') return { status: 'starting', detail: s.subError };
  const map = { idle: 'ready', exiting: 'exiting', out: 'out', returning: 'returning', disabled: 'off' };
  return { status: map[s.phase], detail: '' };
}

function step(prev, input) {
  const s = JSON.parse(JSON.stringify(prev));
  const out = { helper: [], persist: undefined, status: null, log: [], wakeAt: null, saved: [] };
  const ctx = { now: input.mono, wall: input.wall, out: out, log: (t) => out.log.push(t) };

  if (input.kind === 'settings') onSettings(s, ctx, input);
  else if (input.kind === 'helper') onHelper(s, ctx, input.up);
  else if (input.kind === 'line') onLine(s, ctx, input.line);
  else if (input.kind === 'tick') onTick(s, ctx);
  else if (input.kind === 'save-position') onSavePosition(s, ctx, input.id);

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

// "Save current position as exit position": one position read, not while the seat moves.
function onSavePosition(s, ctx, id) {
  let why = '';
  if (!enabled(s)) why = 'easy exit is off';
  else if (!linkReady(s)) why = 'the car helper is not ready';
  else if (s.motion) why = 'the seat is moving';
  if (why) { ctx.out.saved.push({ id: id, ok: false, why: why }); return; }
  linkLib.uds(s.link, ctx, P.READ_POSITIONS, 'save:' + id);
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
    } else if (a.tag.indexOf('save:') === 0) {
      const id = a.tag.slice(5);
      const pos = a.ok && a.uds[0] === 0x62 ? P.parsePositions(a.uds) : null;
      if (pos && P.AXES.every((x) => pos[x] !== undefined)) ctx.out.saved.push({ id: id, ok: true, position: pos });
      else if (pos) ctx.out.saved.push({ id: id, ok: false, why: 'the seat module did not report every axis' });
      else ctx.out.saved.push({ id: id, ok: false, why: 'the seat module did not answer: ' + (a.why || 'not a position') });
    } else if (a.tag === 'motion' && s.motion) {
      const r = motion.onAnswer(s.motion, s.link, ctx, a);
      if (r) moveDone(s, ctx, r);
    }
  });
}

function onEdge(s, ctx, e) {
  if (e.type === 'buckled' || e.type === 'switched-on') { onReturnEvent(s, ctx, e); return; }
  if (e.type !== 'switched-off') return;
  if (s.phase !== 'idle' || !linkReady(s) || s.motion) return;
  if (!signals.standing(s.car)) { ctx.log('switched off, not standing: no exit'); return; }
  const targets = exitTargets(s.settings);
  if (!targets) { ctx.log('switched off while standing: Fixed, but no exit position saved: no exit'); return; }
  ctx.log('switched off while standing: exit');
  s.phase = 'exiting';
  s.motion = motion.start(s.link, ctx, targets, s.opts.motion, s.learned);
  s.moving = 'exit';
}

// Where the exit goes: { axis: { by } | { to, noForward } }, or null (Fixed, nothing saved).
function exitTargets(settings) {
  if (settings.exitMode === 'fixed') {
    const p = settings.exitPosition;
    if (!validPosition(p) || !P.AXES.some((a) => p[a] !== undefined)) return null;
    const t = {};
    P.AXES.forEach((a) => { if (p[a] !== undefined) t[a] = { to: p[a], noForward: a === 'SLV' }; });
    return t;
  }
  const level = MOVE_BACK.hasOwnProperty(settings.moveBack) ? settings.moveBack : DEFAULT_MOVE_BACK;
  return { SLV: { by: -MOVE_BACK[level] } };
}

// Out -> Returning (D5, D11): the driver's belt newly buckled, or a switch-on that isn't a remote start, with the
// driver's door shut at that moment. Only edges heard while Out count: the exit has finished.
function onReturnEvent(s, ctx, e) {
  if (s.phase !== 'out' || !linkReady(s) || s.motion) return;
  const what = e.type === 'buckled' ? 'driver buckled' : 'switched on';
  if (e.type === 'switched-on' && e.remote) { ctx.log(what + ' during a remote start: no return'); return; }
  if (!signals.doorShut(s.car)) { ctx.log(what + ', the driver\'s door not shut: no return'); return; }
  ctx.log(what + ', door shut: return');
  s.phase = 'returning';
  const targets = {};
  P.AXES.forEach((a) => { if (s.sitting[a] !== undefined) targets[a] = { to: s.sitting[a] }; });
  s.motion = motion.start(s.link, ctx, targets, s.opts.motion, s.learned);
  s.moving = 'return';
}

function moveDone(s, ctx, r) {
  const moving = s.moving;
  s.motion = null;
  s.moving = null;
  if (r.learned) s.learned = r.learned;
  ctx.log('move ' + (r.ok ? 'done' : 'failed: ' + r.why) + ' at ' + JSON.stringify(r.pos));
  if (moving === 'return') {
    if (s.phase !== 'returning') return;     // stopped (disabled): the sitting position is kept
    if (r.ok) {
      // Returning -> Idle: the sitting position is used up
      s.phase = 'idle';
      s.sitting = null;
      s.out = null;
      ctx.out.persist = null;
    } else {
      s.phase = 'out';   // keeps the sitting position: the next return event tries again (ticket 06: Fault)
    }
    return;
  }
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

module.exports = { init: init, step: step, MOVE_BACK: MOVE_BACK, DEFAULT_MOVE_BACK: DEFAULT_MOVE_BACK };
