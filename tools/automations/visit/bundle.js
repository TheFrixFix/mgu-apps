#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Runs on the Mac. Builds out/automations-visit.js: install.js with every file it installs inside (base64, sha256),
// so one `hu 'node - …' < out/automations-visit.js` carries them to the head unit and nothing is copied there first.
//
//   node tools/automations/visit/bundle.js        (after native/automations/build.sh)
//
// The version is component.json's (the Store version of the tool), and so are the modes of the files it lists. The
// hook and guard.sh are this hand install's own: the Store installs the hook as its own preload tool
// (mgu-repo.json, automations-roller-hook) behind its own guard, so component.json lists neither.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HERE = __dirname, TOOL = path.join(HERE, '..'), NATIVE = path.join(TOOL, '../../native/automations/build');
const comp = JSON.parse(fs.readFileSync(path.join(TOOL, 'component.json'), 'utf8'));
const FILES = [   // installed path under versions/<v>/, source, mode
  ['libroller-remap-hook.so', path.join(NATIVE, 'libroller-remap-hook.so'), '0755'],
  ['roller-remap-helper', path.join(NATIVE, 'roller-remap-helper'), '0755'],
  ['easy-exit-helper', path.join(NATIVE, 'easy-exit-helper'), '0755'],
  ['guard.sh', path.join(TOOL, 'preload/guard.sh'), '0755'],
  ['automations.js', path.join(TOOL, 'automations.js'), '0644'],
  ['lib/settings.js', path.join(TOOL, 'lib/settings.js'), '0644'],
  ['lib/helper.js', path.join(TOOL, 'lib/helper.js'), '0644'],
  ['lib/hook.js', path.join(TOOL, 'lib/hook.js'), '0644'],
  ['lib/server.js', path.join(TOOL, 'lib/server.js'), '0644'],
  ['lib/backend.js', path.join(TOOL, 'lib/backend.js'), '0644'],
  ['lib/roller-remap.js', path.join(TOOL, 'lib/roller-remap.js'), '0644'],
  ['lib/easy-exit.js', path.join(TOOL, 'lib/easy-exit.js'), '0644'],
  ['lib/easy-exit/core.js', path.join(TOOL, 'lib/easy-exit/core.js'), '0644'],
  ['lib/easy-exit/protocol.js', path.join(TOOL, 'lib/easy-exit/protocol.js'), '0644'],
  ['lib/easy-exit/signals.js', path.join(TOOL, 'lib/easy-exit/signals.js'), '0644'],
  ['lib/easy-exit/link.js', path.join(TOOL, 'lib/easy-exit/link.js'), '0644'],
  ['lib/easy-exit/motion.js', path.join(TOOL, 'lib/easy-exit/motion.js'), '0644'],
  ['lib/easy-exit/shadow.js', path.join(TOOL, 'lib/easy-exit/shadow.js'), '0644'],
  ['lib/easy-exit/decision-log.js', path.join(TOOL, 'lib/easy-exit/decision-log.js'), '0644'],
];
const ETC = [
  ['automations-hook-guard.service', path.join(TOOL, 'preload/automations-hook-guard.service')],
  ['automations-hook-check.service', path.join(TOOL, 'preload/automations-hook-check.service')],
  ['zzz-automations-hook.conf', path.join(TOOL, 'preload/hmi.service.d-zzz-automations-hook.conf')],
];
// component.json must agree on the modes of the files it lists (one source of truth for the Store version)
const HAND_ONLY = ['libroller-remap-hook.so', 'guard.sh'];
FILES.forEach(([rel, , mode]) => {
  const c = comp.files.find((f) => f.path === rel);
  if (HAND_ONLY.indexOf(rel) >= 0 ? c : (!c || c.mode !== mode)) {
    console.error('bundle: ' + rel + (HAND_ONLY.indexOf(rel) >= 0 ? ' must not be in component.json (hand install only)' : ' is ' + (c ? 'mode ' + c.mode : 'missing') + ' in component.json'));
    process.exit(1);
  }
});
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const entry = (src, mode) => {
  if (!fs.existsSync(src)) { console.error('bundle: missing ' + src + (src.indexOf(NATIVE) === 0 ? ' (run native/automations/build.sh)' : '')); process.exit(1); }
  const b = fs.readFileSync(src);
  return { mode, sha256: sha(b), size: b.length, data: b.toString('base64') };
};
const payload = { version: comp.version, builtAt: new Date().toISOString(), files: {}, etc: {} };
FILES.forEach(([rel, src, mode]) => { payload.files[rel] = entry(src, mode); });
ETC.forEach(([name, src]) => { payload.etc[name] = entry(src, '0644'); });

const src = fs.readFileSync(path.join(HERE, 'install.js'), 'utf8');
const marker = 'const PAYLOAD = null;';
if (src.split(marker).length !== 2) { console.error('bundle: install.js must hold exactly one "' + marker + '"'); process.exit(1); }
const outDir = path.join(HERE, 'out');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'automations-visit.js');
fs.writeFileSync(outFile, src.replace(marker, 'const PAYLOAD = ' + JSON.stringify(payload) + ';'));
Object.keys(payload.files).forEach((k) => console.log(`${payload.files[k].sha256.slice(0, 12)} ${String(payload.files[k].size).padStart(7)} ${payload.files[k].mode} versions/${comp.version}/${k}`));
Object.keys(payload.etc).forEach((k) => console.log(`${payload.etc[k].sha256.slice(0, 12)} ${String(payload.etc[k].size).padStart(7)} 0644 etc ${k}`));
console.log(`bundle: ${path.relative(process.cwd(), outFile)} (${fs.statSync(outFile).size} bytes, version ${comp.version})`);
