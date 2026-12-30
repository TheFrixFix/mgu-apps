// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * The pages' two layouts from one UI description. The source (ui/half) is
 * half width: each page a narrow list with a pane on the right, a preview
 * per focusable row, the short labels, a setting with choices as a value
 * list, which opens in place. fullWidth derives the full-width pages from it:
 * the wide list state, no pane or previews, the long labels (LONG_LABELS in
 * src/view.js), drop-downs instead of value lists. The package
 * (package/rhmiData/uiDescriptions/ID7), which the Store installs, holds the
 * SHIPPED layout, written by --write. The app finds its layout from the
 * description it runs with.
 *
 *   const { read } = require('./layout.js'); read('full') -> { xml, ui }
 *   node tools/layout.js --write     writes the SHIPPED layout into the package
 *   node tools/layout.js --check     fails if the package's isn't the SHIPPED layout
 *
 * Parts: LAYOUTS, SHIPPED, fullWidth (the transform), read (the source, in a
 * layout), files (a layout as the package's two files), stage and unstage (an
 * app folder whose package holds a layout, for tools/build.js), packaged (the
 * package's files as they are).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LONG_LABELS } = require('../src/view.js');

const HERE = path.join(__dirname, '..');
const SOURCE_REL = 'ui/half';
const UI_REL = 'package/rhmiData/uiDescriptions/ID7';
const LAYOUTS = ['half', 'full'];
/* The layout the package holds, and so the one the Store installs. */
const SHIPPED = 'half';

const FULL_COMMENT = '<!-- Automations: the main page, and under it (property 9 = the parent state) the Driver seat, Passenger seat and ' +
    'Steering wheel pages,\n     and under the Steering wheel page the Roller steps page, full width (made by tools/layout.js). ' +
    'property 2 = visible, property 3 = focus (0 skipped, 3 stops). -->';

/* { xml, ui } of the half-width description -> the same pages at full width. */
function fullWidth(desc) {
    const xml = desc.xml
        .replace(/<!--[\s\S]*?-->/, FULL_COMMENT)
        .replace(/widget="LT_State_Regular_ContentHidden"/g, 'widget="LT_State_Wide"')
        .replace(/\s*<layoutGroup id="\d+" name="ContentPreview">[\s\S]*?<\/layoutGroup>/g, '')
        .replace(/\s*<property id="4" value="\d+"\/>/g, '')
        .replace(/type="valueList" widget="LT_ValueList_Regular"/g, 'type="dropDownMenu" widget="LT_DropDownMenu_1Row_2Col3070"');
    const ui = JSON.parse(JSON.stringify(desc.ui));
    Object.keys(ui.containers).forEach((cid) => {
        const comps = ui.containers[cid].components;
        Object.keys(comps).forEach((id) => {
            const c = comps[id];
            if (c.type === 'preview') {
                delete comps[id];
                return;
            }
            if (c.properties) delete c.properties.Preview;
            if (c.type === 'valueList') {
                c.type = 'dropDownMenu';
                c.rows.forEach((r) => { delete r.ItemSelectionText; });
            }
            (c.rows || []).forEach((r) => {
                if (r.Text && Object.prototype.hasOwnProperty.call(LONG_LABELS, r.Text.value)) r.Text.value = LONG_LABELS[r.Text.value];
            });
        });
    });
    return { xml, ui };
}

/* The source's UI description in a layout ('half', the default, or 'full'): { xml, ui }. */
function read(layout) {
    if (layout && LAYOUTS.indexOf(layout) < 0) throw new Error(`layout must be one of ${LAYOUTS.join(', ')}: ${layout}`);
    const half = sourceFiles();
    const desc = { xml: half['application.xml'], ui: JSON.parse(half['uiDescription.json']) };
    return layout === 'full' ? fullWidth(desc) : desc;
}

function sourceFiles() {
    const dir = path.join(HERE, SOURCE_REL);
    const f = (n) => fs.readFileSync(path.join(dir, n), 'utf8');
    return { 'application.xml': f('application.xml'), 'uiDescription.json': f('uiDescription.json') };
}

/* A layout as the package's two files, by name: the source's own text at half width. */
function files(layout) {
    if (layout !== 'full') {
        read(layout);
        return sourceFiles();
    }
    const desc = read(layout);
    return { 'application.xml': desc.xml, 'uiDescription.json': JSON.stringify(desc.ui, null, 2) + '\n' };
}

/* The package's two files as they are, by name. */
function packaged(dir) {
    const d = path.join(dir || HERE, UI_REL);
    const f = (n) => fs.readFileSync(path.join(d, n), 'utf8');
    return { 'application.xml': f('application.xml'), 'uiDescription.json': f('uiDescription.json') };
}

/* A copy of the app folder (its manifest, src/ and package/) whose UI description is in `layout`, under
 * a new temporary folder: -> its path. The caller removes it. */
function stage(layout) {
    const want = files(layout);
    const to = fs.mkdtempSync(path.join(os.tmpdir(), 'automations-layout-'));
    const copy = (rel) => {
        const from = path.join(HERE, rel);
        if (fs.statSync(from).isDirectory()) {
            fs.mkdirSync(path.join(to, rel));
            fs.readdirSync(from).forEach((n) => copy(path.join(rel, n)));
        } else {
            fs.writeFileSync(path.join(to, rel), fs.readFileSync(from));
        }
    };
    ['mgu-app.json', 'src', 'package'].forEach(copy);
    Object.keys(want).forEach((n) => fs.writeFileSync(path.join(to, UI_REL, n), want[n]));
    return to;
}

/* Removes a folder stage made, with everything in it. */
function unstage(dir) {
    fs.readdirSync(dir).forEach((n) => {
        const p = path.join(dir, n);
        if (fs.lstatSync(p).isDirectory()) unstage(p);
        else fs.unlinkSync(p);
    });
    fs.rmdirSync(dir);
}

/* --write: the SHIPPED layout into the package; --check: exit 1 if the package holds anything else. */
function main(argv) {
    const want = files(SHIPPED);
    if (argv.indexOf('--write') >= 0) {
        const dir = path.join(HERE, UI_REL);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir);
        Object.keys(want).forEach((n) => fs.writeFileSync(path.join(dir, n), want[n]));
        console.log(`layout: wrote the ${SHIPPED}-width description into ${UI_REL}`);
    } else if (argv.indexOf('--check') >= 0) {
        let have = null;
        try {
            have = packaged();
        } catch (e) {
            have = {};
        }
        const off = Object.keys(want).filter((n) => have[n] !== want[n]);
        if (off.length) {
            console.error(`layout: ${off.join(' and ')} in ${UI_REL} not the ${SHIPPED}-width description: run node tools/layout.js --write`);
            process.exitCode = 1;
        } else {
            console.log(`layout: ${UI_REL} holds the ${SHIPPED}-width description`);
        }
    } else {
        console.error('usage: node tools/layout.js --write | --check');
        process.exitCode = 2;
    }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { LAYOUTS, SHIPPED, fullWidth, read, files, packaged, stage, unstage };
