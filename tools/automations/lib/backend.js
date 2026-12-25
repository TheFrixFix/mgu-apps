// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: the settings, the master switch and the features, behind the protocol's get and set
// (docs/automations-protocol.md). Nothing here knows a feature: each one is a module with this interface.
// Node 8 compatible.
//
// A feature module is an EventEmitter with:
//   name                         its key in settings.json, in the state and in `set`'s "feature"
//   loadSettings(raw, fileVersion, note) -> section
//                                its settings section, normalized: raw is what the file holds (anything, or undefined
//                                for a fresh or broken file), fileVersion the file's "version", note(text) (may be
//                                absent) logs a change a migration made to a saved value. The section always has a
//                                boolean `enabled`; unknown fields should be kept (rollback)
//   parseSet(msg, section) -> { patch } | { error }
//                                the `set` line's fields other than cmd, id, feature and enabled (checked here):
//                                its own settings to merge into the section, or why the line is refused; section is
//                                the current normalized section (for nested parts such as easyExit.passenger)
//   state(section) -> object     its part of the state sent to the app ({ enabled, status, detail, ... }). While the
//                                master switch is off the backend reports status 'master-off' and an empty detail
//   apply(section, prev)         bring what runs in line with the section; called only while the master switch is
//                                on, at start (prev null), at master on (prev null) and after each saved change
//   stop(cb)                     stop everything it runs (master off, shutdown); cb once stopped
//   emits 'change'               when its state may have changed
//   commands (optional)          { <cmd>: fn(section, cb(error | null, patch), msg) }: protocol commands other than
//                                get and set that the feature answers (easyExit: saveExitPosition; msg carries
//                                fields such as seat). The patch is saved and applied as a `set`'s would be
'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const settingsLib = require('./settings');

const copy = (o) => JSON.parse(JSON.stringify(o));
const OWN_FIELDS = ['cmd', 'id', 'feature', 'enabled'];

// opts: { settingsFile, flagFile, hook (EventEmitter with .loaded, lib/hook.js HookWatcher), features, log }
// Emits 'change' when the state may have changed.
class Backend extends EventEmitter {
  constructor(opts) {
    super();
    this.file = opts.settingsFile;
    this.flag = opts.flagFile;
    this.hook = opts.hook;
    this.features = opts.features;
    this.log = opts.log || function () {};
    this.settings = settingsLib.load(this.file, this.log, this.features);
    const changed = () => this.emit('change');
    this.features.forEach((f) => f.on('change', changed));
    this.hook.on('change', changed);
  }

  feature(name) { return this.features.filter((f) => f.name === name)[0] || null; }

  getState() {
    const m = this.settings.master.enabled;
    const s = { version: 1, master: { enabled: m, hookLoaded: this.hook.loaded, restartNeeded: m && !this.hook.loaded } };
    this.features.forEach((f) => {
      const part = f.state(this.settings[f.name]);
      if (!m) {
        part.status = 'master-off'; part.detail = '';
        if (part.passenger && typeof part.passenger === 'object') {
          part.passenger.status = 'master-off'; part.passenger.detail = '';
        }
      }
      s[f.name] = part;
    });
    return s;
  }

  // Brings every feature and the flag file in line with the settings.
  start() {
    if (this.settings.master.enabled) this.features.forEach((f) => f.apply(this.settings[f.name], null));
    this.syncFlag();
  }

  // Stops every feature (master off, shutdown); cb once all have stopped.
  stop(cb) {
    let left = this.features.length;
    if (!left) { cb(); return; }
    this.features.forEach((f) => f.stop(() => { if (--left === 0) cb(); }));
  }

  syncFlag() {
    try {
      if (this.settings.master.enabled) settingsLib.removeFlag(this.flag);
      else if (!fs.existsSync(this.flag)) settingsLib.writeFlag(this.flag);
      return true;
    } catch (e) {
      this.log('flag: cannot update ' + this.flag + ': ' + e.message);
      return false;
    }
  }

  save(next) {
    try {
      settingsLib.save(this.file, next);
    } catch (e) {
      this.log('settings: cannot write ' + this.file + ': ' + e.message);
      return 'cannot save the setting';
    }
    this.settings = next;
    return null;
  }

  // A `set` line: null when done, or why it is refused.
  set(msg) {
    const f = msg.feature === 'master' ? null : this.feature(msg.feature);
    if (msg.feature !== 'master' && !f) return 'unknown feature';
    if (msg.enabled !== undefined && typeof msg.enabled !== 'boolean') return 'enabled must be true or false';
    if (!f) return this.setMaster(msg);
    const parsed = f.parseSet(msg, this.settings[f.name]);
    if (parsed.error) return parsed.error;
    const patch = Object.assign({}, parsed.patch);
    if (msg.enabled !== undefined) patch.enabled = msg.enabled;
    if (!Object.keys(patch).length) return 'enabled must be true or false';
    if (!this.settings.master.enabled) return 'master off';
    return this.patch(f, patch);
  }

  // A command a feature answers ({ cmd, id, ... }); cb(null) when done, cb(why) when refused.
  command(msg, cb) {
    const f = this.features.filter((x) => x.commands && Object.prototype.hasOwnProperty.call(x.commands, msg.cmd))[0];
    if (!f) { cb('unknown command'); return; }
    if (!this.settings.master.enabled) { cb('master off'); return; }
    f.commands[msg.cmd](this.settings[f.name], (err, patch) => {
      if (err) { cb(err); return; }
      if (!this.settings.master.enabled) { cb('master off'); return; }
      cb(this.patch(f, patch || {}));
    }, msg);
  }

  // Saves a feature's changed settings and applies them: null, or why not.
  patch(f, patch) {
    const prev = this.settings[f.name];
    const section = Object.assign(copy(prev), patch);
    if (JSON.stringify(section) === JSON.stringify(prev)) return null;
    const next = copy(this.settings);
    next[f.name] = section;
    const err = this.save(next);
    if (err) return err;
    this.log(f.name + ' ' + Object.keys(patch).map((k) => k + '=' + JSON.stringify(patch[k])).join(' '));
    f.apply(section, prev);
    return null;
  }

  setMaster(msg) {
    const extra = Object.keys(msg).filter((k) => OWN_FIELDS.indexOf(k) < 0);
    if (extra.length) return 'master takes only enabled (not ' + extra.join(', ') + ')';
    if (msg.enabled === undefined) return 'enabled must be true or false';
    if (this.settings.master.enabled === msg.enabled) return null;
    const next = copy(this.settings);
    next.master.enabled = msg.enabled;
    const err = this.save(next);
    if (err) return err;
    this.log('master ' + (msg.enabled ? 'on' : 'off'));
    if (msg.enabled) {
      this.syncFlag();
      this.features.forEach((f) => f.apply(this.settings[f.name], null));
    } else {
      // stop first, then the flag (protocol: "stops every feature's process, then creates the flag file")
      this.stop(() => { if (!this.settings.master.enabled) this.syncFlag(); this.emit('change'); });
    }
    return null;
  }
}

module.exports = { Backend: Backend };
