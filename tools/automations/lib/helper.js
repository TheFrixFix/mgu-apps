// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: runs a feature's helper as a child process while the feature is on, restarts it with
// backoff, and turns its stderr into a phase: 'stopped', 'starting', 'active', 'backoff'. Commands go to the helper's
// stdin (send(); roller-remap-helper reads it with --control-stdin); its "acceleration LEVEL" line sets
// `acceleration`. 'up' / 'down' say when a helper process started and when it is gone. With `stdout: true` (easy
// exit's car helper) the helper's stdout lines are emitted as 'out', and the feature calls markActive() once the
// helper works. Each stderr line is emitted as 'line'; 'stopped' (why) says a helper stopped on request, 'backoff'
// (reason, delay ms, failure count) that one failed and when it restarts. Node 8 compatible.
'use strict';

const childProcess = require('child_process');
const EventEmitter = require('events');

const DEFAULTS = {
  backoffMinMs: 1000,   // first restart delay, doubled per quick failure
  backoffMaxMs: 30000,
  stableMs: 30000,      // a run this long (or reaching 'active') resets the backoff and the failure count
  errorAfter: 3,        // this many failures in a row without reaching 'active' make the status 'error'
  stopTimeoutMs: 3000,  // SIGTERM, then SIGKILL after this
};

class HelperRunner extends EventEmitter {
  constructor(opts) {
    super();
    this.cmd = opts.cmd;
    this.args = opts.args || [];   // an array, or a function returning one (called at each start)
    this.env = opts.env;
    this.stdout = opts.stdout === true;
    this.log = opts.log || function () {};
    this.o = Object.assign({}, DEFAULTS, opts.timing || {});
    this.child = null;
    this.wanted = false;
    this.phase = 'stopped';
    this.failures = 0;
    this.lastError = '';
    this.timer = null;
    this.startedAt = 0;
    this.acceleration = null;  // the level the running helper last confirmed; null while none runs
  }

  get failing() { return this.failures >= this.o.errorAfter; }

  setPhase(p) {
    if (this.phase === p) return;
    this.phase = p;
    this.emit('change');
  }

  start() {
    if (this.wanted) return;
    this.wanted = true;
    this.failures = 0;
    this.lastError = '';
    this.spawn();
  }

  spawn() {
    this.timer = null;
    if (!this.wanted || this.child) return;
    let child;
    try {
      const args = typeof this.args === 'function' ? this.args() : this.args;
      child = childProcess.spawn(this.cmd, args, { env: this.env, stdio: ['pipe', this.stdout ? 'pipe' : 'ignore', 'pipe'] });
    } catch (e) {
      this.onExit(null, null, 'spawn failed: ' + e.message);
      return;
    }
    this.child = child;
    child.stdin.on('error', () => { /* the helper is gone; its exit is handled below */ });
    this.startedAt = Date.now();
    this.log('helper: started pid ' + child.pid);
    this.setPhase('starting');
    if (this.stdout) {
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        out += d;
        let i;
        while ((i = out.indexOf('\n')) >= 0) {
          const line = out.slice(0, i);
          out = out.slice(i + 1);
          if (line && child === this.child) this.emit('out', line);
        }
        if (out.length > 65536) out = '';
      });
    }
    this.emit('up');
    let buf = '';
    let lastLine = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line) { lastLine = line; this.onLine(line); }
      }
      if (buf.length > 4096) buf = '';
    });
    let done = false;
    const finish = (code, signal, err) => {
      if (done) return;
      done = true;
      if (child === this.child) { this.child = null; this.acceleration = null; this.emit('down'); }
      this.onExit(code, signal, err || lastLine, child.stopRequested === true);
    };
    child.on('error', (e) => finish(null, null, 'spawn failed: ' + e.message));
    child.on('exit', (code, signal) => finish(code, signal));
  }

  // One command line to the running helper; false if none runs (the next start gets the settings as arguments).
  send(line) {
    const c = this.child;
    if (!c || !c.stdin || c.stdin.destroyed || c.stopRequested) return false;
    c.stdin.write(line + '\n');
    return true;
  }

  // The helper works (the feature decides what that means): the failure count is reset.
  markActive() {
    this.failures = 0;
    this.lastError = '';
    this.setPhase('active');
  }

  onLine(line) {
    this.log('helper: ' + line);
    this.emit('line', line);
    const a = /: acceleration (off|low|medium)$/.exec(line);
    if (a) {
      this.acceleration = a[1];
      this.emit('change');
    } else if (/CommandControl available/.test(line)) {
      this.failures = 0;
      this.lastError = '';
      this.setPhase('active');
    } else if (/CommandControl not available/.test(line)) {
      this.setPhase('starting');
    }
  }

  onExit(code, signal, lastLine, stopRequested) {
    const why = signal ? 'killed by ' + signal : 'exit code ' + code;
    if (stopRequested || !this.wanted) {
      this.log('helper: stopped (' + why + ')');
      this.emit('stopped', why);
      if (this.wanted) this.spawn();  // turned on again while it was stopping
      else this.setPhase('stopped');
      return;
    }
    const ranMs = this.startedAt ? Date.now() - this.startedAt : 0;
    if (ranMs >= this.o.stableMs) this.failures = 0;
    this.failures++;
    this.lastError = 'helper ' + (code === null && !signal ? '' : why) +
      (lastLine ? (code === null && !signal ? '' : ': ') + lastLine.replace(/^roller-remap-helper: /, '') : '');
    const delay = Math.min(this.o.backoffMaxMs, this.o.backoffMinMs * Math.pow(2, Math.max(0, this.failures - 1)));
    this.log('helper: ' + this.lastError + '; restart in ' + delay + ' ms (failure ' + this.failures + ')');
    this.timer = setTimeout(() => this.spawn(), delay);
    this.emit('backoff', this.lastError, delay, this.failures);
    if (this.phase === 'backoff') this.emit('change');  // the failure count or detail changed
    else this.setPhase('backoff');
  }

  // Calls cb once the child is gone (at once if there is none).
  stop(cb) {
    this.wanted = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.failures = 0;
    this.lastError = '';
    const child = this.child;
    if (!child) {
      this.setPhase('stopped');
      if (cb) setImmediate(cb);
      return;
    }
    const kill = setTimeout(() => {
      this.log('helper: did not stop on SIGTERM, SIGKILL');
      try { child.kill('SIGKILL'); } catch (e) { /* gone */ }
    }, this.o.stopTimeoutMs);
    child.stopRequested = true;
    this.once('stopped', () => { clearTimeout(kill); if (cb) cb(); });
    try { child.kill('SIGTERM'); } catch (e) { /* gone */ }
  }
}

module.exports = { HelperRunner: HelperRunner, DEFAULTS: DEFAULTS };
