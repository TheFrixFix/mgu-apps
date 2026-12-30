// SPDX-License-Identifier: GPL-3.0-or-later
// Automations, hand install for the first car test (issue 09 in the workspace's .scratch/steering-roller-remap/):
// puts the roller-remap hook, its boot guard and the helper on the head unit the way mgu-deploy would, minus what
// this test can leave out, and takes exactly that off again. Runs ON THE HEAD UNIT (Node 8.16.2), streamed from the
// Mac with its files inside (tools/automations/visit/bundle.js builds out/automations-visit.js):
//
//   hu 'node - check'            < mgu-apps/tools/automations/visit/out/automations-visit.js   read-only
//   hu 'node - install'          < …   dry run: prints every path it would write, writes nothing
//   hu 'node - install --go'     < …   writes them (/ remounted read-write only for the three /etc files)
//   hu 'node - status'           < …   read-only: what of it is there, whether the HMI has the hook
//   hu 'node - uninstall'        < …   dry run
//   hu 'node - uninstall --go'   < …   removes exactly what install wrote, and what the tool wrote beside it
//
// What install writes (the manifest; nothing else):
//   /var/opt/automations/versions/<component.json's version>/{libroller-remap-hook.so, roller-remap-helper, easy-exit-helper, guard.sh,
//       automations.js, lib/settings.js, lib/helper.js, lib/hook.js, lib/server.js, lib/backend.js, lib/roller-remap.js,
//       lib/easy-exit.js, lib/easy-exit/{core,protocol,signals,link,motion,shadow,decision-log}.js}   and the link
//       /var/opt/automations/current
//   /var/opt/automations/visit-manifest.json   (what it wrote, the folders it made, the parents' times before)
//   /etc/systemd/system/automations-hook-guard.service, automations-hook-check.service,
//       hmi.service.d/zzz-automations-hook.conf   (hmi.service.d made only if missing)
// Written later by the tool itself, removed by uninstall with the rest of /var/opt/automations/: hook-strikes (the
// guard), hook-disabled (the master switch), settings.json, easy-exit.json (the backend) and its shadow state and
// decision log (easy-exit-shadow.json, easy-exit.log, easy-exit.log.1), and the roller remap's log (roller.log,
// roller.log.1).
// Not written (store-tool-lifecycle.md has why each is safe to leave out for this test): recmgr's and the crash
// handler's lists, mgu-deploy's limits drop-ins (LimitCORE=1 is in our units; the helper sets its own), enable links
// (the hmi drop-in pulls both units in), mgu-deploy's state, restart-requested (the restart used is the HMI's own,
// which safe mode never counts). No systemctl daemon-reload, start or stop: everything takes effect at the next start
// of the head unit, which the plan asks for separately (nsm_control).
//
// Every write: a temp file beside the target, fsync, rename. A failure part-way removes whatever this run wrote and
// leaves / read-only. Uninstall puts back each parent folder's modification time if nothing else changed that
// folder since install, so a before/after snapshot (temp/snapshot.sh) matches line for line.
//
// For the bench only: AUTOMATIONS_VISIT_ROOT (a fake root every path is under), AUTOMATIONS_VISIT_FAIL_AT (fail at
// that step, to test the roll-back), AUTOMATIONS_VISIT_MOUNT / _SYSTEMCTL / _SYNC / _DF (the commands).
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const PAYLOAD = null; // bundle.js puts the files here: { version, files: { rel: { mode, sha256, data(base64) } }, etc: {…} }

process.umask(0o022);   // as mgu-deploy: folders 0755, files their own mode
const env = process.env;
const ROOT = env.AUTOMATIONS_VISIT_ROOT || '';
const R = (p) => ROOT + p;
const CMD = {
  mount: env.AUTOMATIONS_VISIT_MOUNT || 'mount',
  systemctl: env.AUTOMATIONS_VISIT_SYSTEMCTL || 'systemctl',
  sync: env.AUTOMATIONS_VISIT_SYNC || 'sync',
  df: env.AUTOMATIONS_VISIT_DF || 'df',
};
const FAIL_AT = env.AUTOMATIONS_VISIT_FAIL_AT || '';

const ID = 'automations';
const D = '/var/opt/automations';
const MANIFEST = D + '/visit-manifest.json';
const SYSD = '/etc/systemd/system';
const ETC_FILES = [   // unit path, payload name
  [SYSD + '/automations-hook-guard.service', 'automations-hook-guard.service'],
  [SYSD + '/automations-hook-check.service', 'automations-hook-check.service'],
  [SYSD + '/hmi.service.d/zzz-automations-hook.conf', 'zzz-automations-hook.conf'],
];
const TOOL_DATA = ['hook-strikes', 'hook-disabled', 'settings.json', 'easy-exit.json', 'easy-exit-shadow.json',
  'easy-exit.log', 'easy-exit.log.1', 'roller.log', 'roller.log.1'];   // the tool's own files beside versions/
const HOOK = 'libroller-remap-hook.so';

const out = (s) => process.stdout.write(s + '\n');
const say = (s) => out('  ' + s);
const fail = (s) => { const e = new Error(s); e.refuse = true; return e; };
function inject(step) { if (FAIL_AT && FAIL_AT === step) throw new Error('injected failure at ' + step + ' (AUTOMATIONS_VISIT_FAIL_AT)'); }

/* ---------------------------------------------------------------- reading the unit (no writes) ---- */
function lstat(p) { try { return fs.lstatSync(R(p)); } catch (e) { return null; } }
function read(p) { try { return fs.readFileSync(R(p)); } catch (e) { return null; } }
function readText(p) { const b = read(p); return b === null ? null : b.toString('utf8'); }
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function run(cmd, args) {
  const r = cp.spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), error: r.error };
}
function rootMode() {
  const m = readText('/proc/mounts');
  if (m === null) return 'unknown';
  let mode = 'unknown';
  m.split('\n').forEach((l) => { const f = l.split(' '); if (f[1] === '/') mode = /^ro(,|$)/.test(f[3]) ? 'ro' : 'rw'; });
  return mode;
}
function procs() {   // [{ pid, comm, cmd, uid }]
  let names = [];
  try { names = fs.readdirSync(R('/proc')); } catch (e) { return []; }
  return names.filter((n) => /^\d+$/.test(n)).map((pid) => {
    const comm = (readText('/proc/' + pid + '/comm') || '').trim();
    const cmd = (readText('/proc/' + pid + '/cmdline') || '').split('\0').join(' ').trim();
    const st = readText('/proc/' + pid + '/status') || '';
    const u = /^Uid:\s+(\d+)/m.exec(st);
    return { pid, comm, cmd, uid: u ? u[1] : '' };
  });
}
function hmi() {
  const p = procs().find((x) => x.comm === 'HmiMain3D');
  if (!p) return null;
  const maps = readText('/proc/' + p.pid + '/maps') || '';
  const envs = (readText('/proc/' + p.pid + '/environ') || '').split('\0');
  const pre = envs.find((e) => /^LD_PRELOAD=/.test(e));
  return { pid: p.pid, uid: p.uid, hook: maps.indexOf(HOOK) >= 0, inputgate: maps.indexOf('mgu-inputgate.so') >= 0,
    preload: pre ? pre.slice(11) : '' };
}
// processes running something of ours, other than the HMI (which maps the hook until the restart)
function oursRunning() {
  return procs().filter((p) => p.comm !== 'HmiMain3D' && p.cmd.indexOf(D + '/') >= 0 && p.pid !== String(process.pid));
}
function mtimeMs(p) { const s = lstat(p); return s ? s.mtimeMs : null; }

/* ---------------------------------------------------------------- the manifest ---- */
function plan() {
  if (!PAYLOAD) return null;
  const v = D + '/versions/' + PAYLOAD.version;
  const dirs = [D, D + '/versions', v];
  Object.keys(PAYLOAD.files).forEach((rel) => {
    const d = path.posix.dirname(v + '/' + rel);
    if (dirs.indexOf(d) < 0) dirs.push(d);
  });
  const files = Object.keys(PAYLOAD.files).map((rel) => ({ path: v + '/' + rel, f: PAYLOAD.files[rel] }));
  const etc = ETC_FILES.map((e) => ({ path: e[0], f: PAYLOAD.etc[e[1]] }));
  return { dirs, files, link: { path: D + '/current', target: 'versions/' + PAYLOAD.version }, etc };
}
function payloadOk() {
  if (!PAYLOAD) return 'no files inside: run the bundle (out/automations-visit.js), not install.js';
  const all = Object.keys(PAYLOAD.files).map((k) => PAYLOAD.files[k]).concat(Object.keys(PAYLOAD.etc).map((k) => PAYLOAD.etc[k]));
  const bad = all.filter((f) => sha(Buffer.from(f.data, 'base64')) !== f.sha256);
  return bad.length ? bad.length + ' file(s) inside fail their sha256: the stream was damaged' : null;
}
function isOurs(p, f) { const b = read(p); return b !== null && sha(b) === f.sha256 && (lstat(p).mode & 0o7777) === parseInt(f.mode, 8); }

/** what of ours is on the unit: { any, complete, present: [paths], wrong: [paths] } */
function inventory() {
  const pl = plan(), present = [], wrong = [];
  const etcPaths = ETC_FILES.map((e) => e[0]);
  [D].concat(etcPaths).forEach((p) => { if (lstat(p)) present.push(p); });
  if (!pl) return { any: present.length > 0, complete: false, present, wrong };
  pl.files.concat(pl.etc).forEach((x) => { if (lstat(x.path) && !isOurs(x.path, x.f)) wrong.push(x.path); });
  const l = lstat(pl.link.path);
  let linkOk = false;
  try { linkOk = !!l && l.isSymbolicLink() && fs.readlinkSync(R(pl.link.path)) === pl.link.target; } catch (e) { linkOk = false; }
  const complete = pl.files.concat(pl.etc).every((x) => isOurs(x.path, x.f)) && linkOk && !!lstat(MANIFEST);
  return { any: present.length > 0, complete, present, wrong };
}

/* ---------------------------------------------------------------- check (read-only) ---- */
function preflight(forInstall) {
  const problems = [], info = [];
  const p = (s) => problems.push(s), i = (s) => info.push(s);
  if (typeof process.getuid === 'function' && process.getuid() !== 0 && !ROOT) p('not root');
  if (!lstat('/usr/bin/HmiMain3D')) p('no /usr/bin/HmiMain3D: not an iDrive 7 unit');
  const h = hmi();
  if (!h) p('HmiMain3D is not running');
  else {
    i('HmiMain3D pid ' + h.pid + ', uid ' + h.uid + (h.uid === '5000' ? ' (the helper\'s default --uid)' : ' (NOT 5000: start the helper with --uid ' + h.uid + ')'));
    i('HmiMain3D LD_PRELOAD: ' + (h.preload || '(none)'));
    i('mgu-inputgate.so in its maps: ' + (h.inputgate ? 'yes' : 'NO'));
    i('our hook in its maps: ' + (h.hook ? 'YES (already loaded)' : 'no'));
  }
  i('mgu-inputgate drop-in: ' + (lstat(SYSD + '/hmi.service.d/zz-mgu-inputgate.conf') ? 'present' : 'absent'));
  i('hmi.service.d: ' + (lstat(SYSD + '/hmi.service.d') ? 'present' : 'absent (install makes it, uninstall removes it)'));
  const mode = rootMode();
  i('/ is mounted ' + mode);
  if (forInstall && mode !== 'ro') p('/ is ' + mode + ', not read-only: another writer may be at work (mgu-deploy, app-privacy); try again in a minute');
  const dfr = run(CMD.df, ['-k', R('/var/opt')]);
  const m = /\s(\d+)\s+\d+%/.exec(dfr.out);
  if (m) { i('/var/opt free: ' + m[1] + ' KiB'); if (Number(m[1]) < 4096) p('less than 4 MiB free on /var/opt'); }
  else i('/var/opt free: unknown (df: ' + dfr.out.trim().split('\n').pop() + ')');
  // another writer: mgu-deploy's lock with a live pid, or a run of it, or app-privacy's boot run
  const lock = readText('/var/opt/mgu-deploy/lock');
  if (lock !== null) { const pid = lock.trim().split(/\s+/)[0]; if (/^\d+$/.test(pid) && lstat('/proc/' + pid)) p('mgu-deploy holds its lock (pid ' + pid + '): a Store install or removal is running'); }
  procs().forEach((x) => { if (/mgu-deploy\.(js|sh)/.test(x.cmd) && x.pid !== String(process.pid)) p('mgu-deploy is running (pid ' + x.pid + '): wait until it ends'); });
  const ap = run(CMD.systemctl, ['is-active', 'app-privacy.service']).out.trim();
  if (ap === 'activating' || ap === 'reloading') p('app-privacy.service is ' + ap + ': its boot run may remount /');
  i('app-privacy.service: ' + (ap || '?'));
  i('nsm_control (the HMI\'s own restart): ' + (lstat('/usr/bin/nsm_control') ? '/usr/bin/nsm_control' : 'NOT FOUND'));
  if (!lstat('/usr/bin/nsm_control')) p('no /usr/bin/nsm_control: no safe way to restart the head unit');
  // the boot-read lists: shown, never written
  const sect = (t, s) => { const o = []; let cur = null; (t || '').split('\n').forEach((l) => { const x = l.split('#')[0].trim(); const mm = /^\[(.*)\]$/.exec(x); if (mm) cur = mm[1]; else if (x && cur === s) o.push(x); }); return o; };
  const rec = readText('/etc/recmgr-restartlist.conf'), crash = readText('/etc/crashhandler-restartlist.conf');
  i('recmgr list: ' + (rec === null ? 'absent' : 'hmi in [Whitelist]: ' + (sect(rec, 'Whitelist').indexOf('hmi') >= 0 ? 'yes' : 'no') +
    '; ours in it: ' + (sect(rec, 'Whitelist').concat(sect(rec, 'WhitelistExitSuccess')).filter((n) => /^automations/.test(n)).join(' ') || 'none')));
  i('crash list: ' + (crash === null ? 'absent' : 'HmiMain3D in [Whitelist]: ' + (sect(crash, 'Whitelist').indexOf('HmiMain3D') >= 0 ? 'yes' : 'no') +
    '; node in it: ' + (sect(crash, 'Whitelist').indexOf('node') >= 0 ? 'yes' : 'no') +
    '; roller-remap-helper in it: ' + (sect(crash, 'Whitelist').indexOf('roller-remap-helper') >= 0 ? 'yes' : 'no')));
  i('core_pattern: ' + ((readText('/proc/sys/kernel/core_pattern') || '?').trim()));
  i('systemd: ' + (run(CMD.systemctl, ['--version']).out.split('\n')[0] || '?'));
  i('boot id ' + (readText('/proc/sys/kernel/random/boot_id') || '?').trim() + ', up ' + (readText('/proc/uptime') || '? ').split(' ')[0] + ' s');
  const pk = payloadOk();
  if (pk) p(pk); else i('files inside: ' + Object.keys(PAYLOAD.files).length + ' + ' + Object.keys(PAYLOAD.etc).length + ', sha256 ok, version ' + PAYLOAD.version);
  return { problems, info, hmi: h };
}

/* ---------------------------------------------------------------- writing ---- */
function fsyncPath(p) { let fd; try { fd = fs.openSync(R(p), 'r'); fs.fsyncSync(fd); } catch (e) { /* best effort */ } finally { if (fd !== undefined) fs.closeSync(fd); } }
function writeFile(p, f) {
  const tmp = p + '.tmp-' + process.pid, data = Buffer.from(f.data, 'base64');
  const fd = fs.openSync(R(tmp), 'w', parseInt(f.mode, 8));
  try { fs.writeSync(fd, data, 0, data.length); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.chmodSync(R(tmp), parseInt(f.mode, 8));
  fs.renameSync(R(tmp), R(p));
  fsyncPath(path.posix.dirname(p));
  if (!isOurs(p, f)) throw new Error(p + ': read back does not match');
}
function rmrf(p) {   // Node 8 has no fs.rm
  const s = lstat(p);
  if (!s) return;
  if (s.isDirectory()) { fs.readdirSync(R(p)).forEach((n) => rmrf(p + '/' + n)); fs.rmdirSync(R(p)); } else fs.unlinkSync(R(p));
}
function listTree(p) { const s = lstat(p); if (!s) return []; if (!s.isDirectory()) return [p]; return [p].concat(...fs.readdirSync(R(p)).sort().map((n) => listTree(p + '/' + n))); }

/** / read-write for fn(), then read-only again whatever happens */
function rootWindow(fn) {
  const was = rootMode();
  if (was !== 'ro') throw fail('/ is ' + was + ' (expected read-only): not touching it');
  const r = run(CMD.mount, ['-o', 'remount,rw', '/']);
  if (r.code !== 0 || rootMode() !== 'rw') {
    if (rootMode() === 'rw') run(CMD.mount, ['-o', 'remount,ro', '/']);
    throw new Error('remount of / read-write failed: ' + (r.out || (r.error && r.error.message) || 'exit ' + r.code).trim());
  }
  say('/ remounted read-write');
  try { fn(); } finally {
    run(CMD.sync, []);
    const b = run(CMD.mount, ['-o', 'remount,ro', '/']);
    if (b.code !== 0 || rootMode() !== 'ro') out('!! / did NOT go back to read-only: ' + (b.out || 'exit ' + b.code).trim() + '. Run: mount -o remount,ro /');
    else say('/ back to read-only');
  }
}

// parent folders that exist before install and that it changes: their times go back at uninstall
function parentsOf(pl) {
  const ps = ['/var/opt', SYSD];
  if (lstat(SYSD + '/hmi.service.d')) ps.push(SYSD + '/hmi.service.d');
  return ps;
}

function install(go) {
  const pre = preflight(true), pl = plan();
  pre.info.forEach((l) => say(l));
  const inv = inventory();
  if (inv.complete && !inv.wrong.length) { out('# result: already installed, identical: nothing written'); return 0; }
  if (inv.any) { out('# result: REFUSED: something of ours is already there (' + inv.present.join(', ') + '); run uninstall first'); return 3; }
  if (pre.problems.length) { pre.problems.forEach((l) => out('!! ' + l)); out('# result: REFUSED: ' + pre.problems.length + ' problem(s)'); return 3; }
  const makeHmiD = !lstat(SYSD + '/hmi.service.d');
  out('# writes (' + (go ? 'now' : 'dry run, add --go to write') + '):');
  pl.dirs.forEach((d) => say('mkdir ' + d));
  pl.files.forEach((x) => say('file  ' + x.path + ' ' + x.f.mode + ' sha256 ' + x.f.sha256.slice(0, 12)));
  say('link  ' + pl.link.path + ' -> ' + pl.link.target);
  say('file  ' + MANIFEST);
  if (makeHmiD) say('mkdir ' + SYSD + '/hmi.service.d   (/ read-write for this and the next three)');
  pl.etc.forEach((x) => say('file  ' + x.path + ' ' + x.f.mode + ' sha256 ' + x.f.sha256.slice(0, 12) + (makeHmiD ? '' : '   (/ read-write)')));
  if (!go) { out('# result: dry run, nothing written'); return 0; }

  const parents = parentsOf(pl), before = {};
  parents.forEach((p) => { before[p] = mtimeMs(p); });
  const done = [];   // what this run made, in order: { kind: 'dir'|'file'|'link', path, etc }
  try {
    pl.dirs.forEach((d) => { inject('mkdir:' + d); fs.mkdirSync(R(d), 0o755); done.push({ kind: 'dir', path: d }); });
    pl.files.forEach((x) => { inject('file:' + path.posix.basename(x.path)); done.push({ kind: 'file', path: x.path }); writeFile(x.path, x.f); });
    inject('link');
    fs.symlinkSync(pl.link.target, R(pl.link.path + '.tmp-' + process.pid)); done.push({ kind: 'file', path: pl.link.path + '.tmp-' + process.pid });
    fs.renameSync(R(pl.link.path + '.tmp-' + process.pid), R(pl.link.path)); done.pop(); done.push({ kind: 'file', path: pl.link.path });
    fsyncPath(D);
    say('wrote ' + pl.files.length + ' files under ' + D);
    rootWindow(() => {
      if (makeHmiD) { inject('mkdir:hmi.service.d'); fs.mkdirSync(R(SYSD + '/hmi.service.d'), 0o755); done.push({ kind: 'dir', path: SYSD + '/hmi.service.d', etc: true }); }
      pl.etc.forEach((x) => { inject('etc:' + path.posix.basename(x.path)); done.push({ kind: 'file', path: x.path, etc: true }); writeFile(x.path, x.f); });
      say('wrote ' + pl.etc.length + ' files under ' + SYSD);
    });
    inject('manifest');
    const after = {};
    parents.forEach((p) => { after[p] = mtimeMs(p); });
    const man = { id: ID, version: PAYLOAD.version, installedAt: new Date().toISOString(),
      bootId: (readText('/proc/sys/kernel/random/boot_id') || '').trim(),
      written: pl.dirs.concat(pl.files.map((x) => x.path), [pl.link.path, MANIFEST], makeHmiD ? [SYSD + '/hmi.service.d'] : [], pl.etc.map((x) => x.path)),
      madeDirs: makeHmiD ? [SYSD + '/hmi.service.d'] : [],
      parents: parents.map((p) => ({ path: p, before: before[p], after: after[p] })) };
    done.push({ kind: 'file', path: MANIFEST });
    writeFile(MANIFEST, { mode: '0644', data: Buffer.from(JSON.stringify(man, null, 1) + '\n').toString('base64'),
      sha256: sha(Buffer.from(JSON.stringify(man, null, 1) + '\n')) });
  } catch (e) {
    out('!! install failed: ' + e.message);
    rollback(done, before);
    out('# result: FAILED, rolled back: nothing of it is left (check with status)');
    return 1;
  }
  out('# result: installed ' + PAYLOAD.version + '. Nothing changes until the head unit restarts');
  return 0;
}

function rollback(done, before) {
  const etc = done.filter((x) => x.etc), local = done.filter((x) => !x.etc);
  const undo = (list) => list.slice().reverse().forEach((x) => {
    try { if (x.kind === 'dir') rmrf(x.path); else if (lstat(x.path)) fs.unlinkSync(R(x.path)); } catch (e) { out('!! roll-back: ' + x.path + ': ' + e.message); }
    try { if (lstat(x.path + '.tmp-' + process.pid)) fs.unlinkSync(R(x.path + '.tmp-' + process.pid)); } catch (e) { /* none */ }
  });
  const restore = (dirs) => dirs.forEach((p) => { if (before[p] !== undefined && before[p] !== null && lstat(p)) { const s = lstat(p); fs.utimesSync(R(p), s.atimeMs / 1000, before[p] / 1000); } });
  if (etc.length) {
    try { rootWindow(() => { undo(etc); restore([SYSD, SYSD + '/hmi.service.d']); }); } catch (e) { out('!! roll-back of /etc failed: ' + e.message); }
  }
  undo(local);
  if (lstat(D)) rmrf(D);
  restore(['/var/opt']);
  say('rolled back ' + done.length + ' step(s)');
}

/* ---------------------------------------------------------------- uninstall ---- */
function uninstall(go) {
  const inv = inventory();
  const etcHere = ETC_FILES.map((e) => e[0]).filter((p) => lstat(p));
  if (!inv.any) { out('# result: nothing of it on the unit: nothing to remove'); return 0; }
  let man = null;
  try { man = JSON.parse(readText(MANIFEST)); } catch (e) { man = null; }
  if (!man) {
    // no manifest: only a part-install of this very version may go (never a Store install of the tool)
    const pl = plan(), mine = pl ? pl.dirs.concat(pl.files.map((x) => x.path), [pl.link.path]) : [];
    const foreign = listTree(D).filter((p) => mine.indexOf(p) < 0 && TOOL_DATA.indexOf(path.posix.basename(p)) < 0 && !/\.tmp-\d+$/.test(p));
    const changed = pl ? pl.files.filter((x) => lstat(x.path) && !isOurs(x.path, x.f)).map((x) => x.path) : [];
    if (lstat(D) && (foreign.length || changed.length || !pl)) {
      out('!! ' + D + ' has no visit-manifest.json and holds what this bundle did not write: ' + foreign.concat(changed).slice(0, 5).join(', '));
      out('# result: REFUSED: not ours (a Store install?); remove it through the Store');
      return 3;
    }
    say('no visit-manifest.json: removing the known paths; parent folder times stay as they are');
  }
  const running = oursRunning();
  const blocking = running.filter((p) => !/guard\.sh check/.test(p.cmd));
  running.filter((p) => /guard\.sh check/.test(p.cmd)).forEach((p) => say('the check service\'s sh (pid ' + p.pid + ') keeps running from the removed script until the restart (not stopped: stopping a service recmgr has not loaded can restart the head unit)'));
  if (blocking.length) {
    blocking.forEach((p) => out('!! still running: ' + p.pid + ' ' + p.cmd));
    out('# result: REFUSED: stop these first (cstop, or Ctrl-C the roller test), then run uninstall again');
    return 3;
  }
  const h = hmi();
  const known = man ? man.written : [];
  const extra = listTree(D).filter((p) => known.indexOf(p) < 0 && p !== D);
  out('# removes (' + (go ? 'now' : 'dry run, add --go to remove') + '):');
  etcHere.forEach((p) => say('file  ' + p + '   (/ read-write)'));
  const madeDirs = man ? man.madeDirs : [];
  madeDirs.forEach((d) => say('rmdir ' + d + '   (if empty)'));
  say('rm -r ' + D + (lstat(D) ? ' (' + listTree(D).length + ' entries)' : ' (absent)'));
  extra.forEach((p) => say('   the tool\'s own, beside its versions: ' + p + (TOOL_DATA.indexOf(path.posix.basename(p)) >= 0 ? '' : '   (unexpected)')));
  if (!go) { out('# result: dry run, nothing removed'); return 0; }

  const parents = man ? man.parents : [];
  const touchable = {};   // parents nothing else changed since install: their time goes back after the removal
  parents.forEach((x) => { if (x.after !== null && mtimeMs(x.path) === x.after) touchable[x.path] = x.before; });
  const restore = (dirs) => dirs.forEach((p) => {
    if (touchable[p] === undefined || touchable[p] === null || !lstat(p)) return;
    const s = lstat(p); fs.utimesSync(R(p), s.atimeMs / 1000, touchable[p] / 1000);
  });
  try {
    if (etcHere.length || madeDirs.some((d) => lstat(d))) {
      rootWindow(() => {
        etcHere.forEach((p) => { inject('rm:' + path.posix.basename(p)); fs.unlinkSync(R(p)); });
        madeDirs.forEach((d) => { if (lstat(d) && fs.readdirSync(R(d)).length === 0) fs.rmdirSync(R(d)); else if (lstat(d)) say('kept ' + d + ': not empty'); });
        restore([SYSD + '/hmi.service.d', SYSD]);
        say('removed ' + etcHere.length + ' file(s) under ' + SYSD);
      });
    }
    rmrf(D);
    fsyncPath('/var/opt');
    restore(['/var/opt']);
    run(CMD.sync, []);
    say('removed ' + D);
  } catch (e) {
    out('!! uninstall failed: ' + e.message + '. Run it again; status shows what is left');
    return 1;
  }
  const left = inventory();
  if (left.any) { out('# result: INCOMPLETE, still there: ' + left.present.join(', ')); return 1; }
  out('# result: removed.' + (h && h.hook ? ' The HMI still has the hook loaded (it passes everything on with no helper): restart the head unit to unload it' : ''));
  return 0;
}

/* ---------------------------------------------------------------- status ---- */
function status() {
  const inv = inventory(), pl = plan(), h = hmi();
  if (pl) pl.files.concat(pl.etc).forEach((x) => say((lstat(x.path) ? (isOurs(x.path, x.f) ? 'ok      ' : 'CHANGED ') : 'absent  ') + x.path));
  else ETC_FILES.map((e) => e[0]).concat([D]).forEach((p) => say((lstat(p) ? 'present ' : 'absent  ') + p));
  say('manifest: ' + (lstat(MANIFEST) ? 'present' : 'absent'));
  const strikes = readText(D + '/hook-strikes');
  say('hook-strikes: ' + (strikes === null ? 'none' : strikes.trim()) + '; master flag hook-disabled: ' + (lstat(D + '/hook-disabled') ? 'SET (hook left out at boot)' : 'not set'));
  const envf = readText('/run/automations-hook.env');
  say('/run/automations-hook.env: ' + (envf === null ? 'absent' : envf.trim()));
  if (h) say('HmiMain3D pid ' + h.pid + ' uid ' + h.uid + ': hook ' + (h.hook ? 'LOADED' : 'not loaded') + ', mgu-inputgate.so ' + (h.inputgate ? 'loaded' : 'NOT LOADED') + '; LD_PRELOAD=' + (h.preload || '(none)'));
  else say('HmiMain3D: NOT RUNNING');
  ['automations-hook-guard.service', 'automations-hook-check.service', 'mgu-inputgate-guard.service', 'mgu-inputgate-check.service', 'hmi.service'].forEach((u) => {
    say(u + ': ' + (run(CMD.systemctl, ['is-active', u]).out.trim() || '?'));
  });
  oursRunning().forEach((p) => say('running: ' + p.pid + ' ' + p.cmd));
  say('boot id ' + (readText('/proc/sys/kernel/random/boot_id') || '?').trim() + ', up ' + (readText('/proc/uptime') || '? ').split(' ')[0] + ' s');
  out('# result: ' + (inv.complete && !inv.wrong.length ? 'installed' : inv.any ? 'PARTLY there (' + inv.present.join(', ') + (inv.wrong.length ? '; changed: ' + inv.wrong.join(', ') : '') + ')' : 'absent') +
    '; hook ' + (h && h.hook ? 'loaded' : 'not loaded'));
  return 0;
}

function check() {
  const pre = preflight(true), inv = inventory();
  pre.info.forEach((l) => say(l));
  say('ours on the unit: ' + (inv.any ? (inv.complete ? 'installed' : 'PARTLY: ' + inv.present.join(', ')) : 'nothing'));
  pre.problems.forEach((l) => out('!! ' + l));
  out('# result: ' + (pre.problems.length ? pre.problems.length + ' PROBLEM(S): do not install' : 'ok to install'));
  return pre.problems.length ? 1 : 0;
}

function main() {
  const args = process.argv.slice(2), cmd = args[0], go = args.indexOf('--go') >= 0;
  const known = ['--go'];
  const bad = args.slice(1).filter((a) => known.indexOf(a) < 0);
  out('# automations-visit ' + (PAYLOAD ? PAYLOAD.version : '(no files inside)') + ' ' + (cmd || '') + (go ? ' --go' : '') + ' on node ' + process.version + ' at ' + new Date().toISOString());
  if (bad.length) { out('# result: unknown option(s) ' + bad.join(' ')); return 2; }
  try {
    if (cmd === 'check') return check();
    if (cmd === 'install') return install(go);
    if (cmd === 'uninstall') return uninstall(go);
    if (cmd === 'status') return status();
  } catch (e) {
    out('!! ' + (e.refuse ? '' : 'unexpected: ') + e.message);
    out('# result: ' + (e.refuse ? 'REFUSED' : 'FAILED'));
    return e.refuse ? 3 : 1;
  }
  out('# result: usage: node - check | install [--go] | status | uninstall [--go]');
  return 2;
}
process.exitCode = main();
