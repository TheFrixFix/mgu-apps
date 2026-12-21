// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu (structure of apps/robertn_waze_cluster/tools/build.js, robertnisipeanu/idrive-apps)
'use strict';
/**
 * Packs the source package luca_automations@<version>.src.tgz (mgu-app.json,
 * src/ modules, the package/ tree) that the catalog publishes with
 * "build": "unit": the head unit links it against its own oap-sdk.
 *
 *   node tools/build.js [--layout half|full] [--sdk <donor .tgz|.js>]     (or MGU_SDK_DONOR)
 *
 * --layout the pages' layout (tools/layout.js): half, the shipped description (default), or full, the
 *          full-width pages derived from it; the app finds its layout from the description it is built with
 *
 * With a donor (a browserify bundle carrying oap-sdk, from the unit) it also
 * builds the OAP tgz luca_automations@<version>.tgz as the unit would.
 * Output goes to dist/.
 */
const fs = require('fs');
const path = require('path');
const link = require('./vendor/oap_link.js');
const layouts = require('./layout.js');

const HERE = path.join(__dirname, '..');

function donorArg(argv) {
    const i = argv.indexOf('--sdk');
    if (i >= 0) {
        if (!argv[i + 1]) throw new Error('--sdk needs a donor .tgz or .js');
        return path.resolve(argv[i + 1]);
    }
    return process.env.MGU_SDK_DONOR ? path.resolve(process.env.MGU_SDK_DONOR) : null;
}

function layoutArg(argv) {
    const i = argv.indexOf('--layout');
    const l = i >= 0 ? argv[i + 1] : layouts.SHIPPED;
    if (layouts.LAYOUTS.indexOf(l) < 0) throw new Error(`--layout must be one of ${layouts.LAYOUTS.join(', ')}`);
    return l;
}

function main() {
    const argv = process.argv.slice(2);
    const donor = donorArg(argv);
    const layout = layoutArg(argv);
    /* a layout other than the package's packs a staged copy of the app holding that layout */
    const from = layout === layouts.SHIPPED ? HERE : layouts.stage(layout);
    try {
        const m = link.readManifest(from);
        const out = path.join(HERE, 'dist');
        if (!fs.existsSync(out)) fs.mkdirSync(out);
        const src = path.join(out, `${m.id}@${m.version}.src.tgz`);
        const res = { layout, source: path.relative(HERE, src), members: link.packSource(from, src) };
        if (donor) {
            const r = link.build(from, path.join(out, `${m.id}@${m.version}.tgz`),
                { donors: [donor], epoch: process.env.SOURCE_DATE_EPOCH });
            Object.assign(res, { tgz: path.relative(HERE, r.file), entry: r.entry, bundleBytes: r.bytes });
        }
        console.log(JSON.stringify(res, null, 2));
    } finally {
        if (from !== HERE) layouts.unstage(from);
    }
}

try {
    main();
} catch (e) {
    console.error(`build: ${e.message}`);
    process.exitCode = 1;
}
