// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * The pages' two layouts from one UI description. The package's
 * (package/rhmiData/uiDescriptions/ID7) is half width: each page a narrow
 * list with a pane on the right, a preview per focusable row, the short
 * labels, a drop-down's value under its "Name:". fullWidth derives the
 * full-width pages from it: the wide list state, no pane or previews, the
 * long labels (LONG_LABELS in src/view.js), a drop-down's value beside its
 * name. The app finds its layout from the description it runs with.
 *
 *   const { read } = require('./layout.js'); read('full') -> { xml, ui }
 *
 * Parts: LAYOUTS, fullWidth (the transform), read (the package's, in a layout),
 * stage and unstage (an app folder whose package holds a layout, for
 * tools/build.js).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LONG_LABELS } = require('../src/view.js');

const HERE = path.join(__dirname, '..');
const UI_REL = 'package/rhmiData/uiDescriptions/ID7';
const LAYOUTS = ['half', 'full'];

const FULL_COMMENT = '<!-- Automations: the main page, and under it (property 9 = the parent state) the Driver seat, Passenger seat and ' +
    'Steering wheel pages,\n     full width (made by tools/layout.js). property 2 = visible, property 3 = focus (0 skipped, 3 stops). -->';

/* { xml, ui } of the half-width description -> the same pages at full width. */
function fullWidth(desc) {
    const xml = desc.xml
        .replace(/<!--[\s\S]*?-->/, FULL_COMMENT)
        .replace(/widget="LT_State_Regular_ContentHidden"/g, 'widget="LT_State_Wide"')
        .replace(/\s*<layoutGroup id="\d+" name="ContentPreview">[\s\S]*?<\/layoutGroup>/g, '')
        .replace(/\s*<property id="4" value="\d+"\/>/g, '')
        .replace(/widget="LT_DropDownMenu_2Row"/g, 'widget="LT_DropDownMenu_1Row_2Col3070"');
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
            if (c.cells && c.cells.HeaderText) c.cells.HeaderText.value = c.cells.HeaderText.value.replace(/:$/, '');
            (c.rows || []).forEach((r) => {
                if (r.Text && Object.prototype.hasOwnProperty.call(LONG_LABELS, r.Text.value)) r.Text.value = LONG_LABELS[r.Text.value];
            });
        });
    });
    return { xml, ui };
}

/* The package's UI description in a layout ('half', the default, or 'full'): { xml, ui }. */
function read(layout) {
    if (layout && LAYOUTS.indexOf(layout) < 0) throw new Error(`layout must be one of ${LAYOUTS.join(', ')}: ${layout}`);
    const dir = path.join(HERE, UI_REL);
    const half = {
        xml: fs.readFileSync(path.join(dir, 'application.xml'), 'utf8'),
        ui: JSON.parse(fs.readFileSync(path.join(dir, 'uiDescription.json'), 'utf8'))
    };
    return layout === 'full' ? fullWidth(half) : half;
}

/* A copy of the app folder (its manifest, src/ and package/) whose UI description is in `layout`, under
 * a new temporary folder: -> its path. The caller removes it. */
function stage(layout) {
    const desc = read(layout);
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
    fs.writeFileSync(path.join(to, UI_REL, 'application.xml'), desc.xml);
    fs.writeFileSync(path.join(to, UI_REL, 'uiDescription.json'), JSON.stringify(desc.ui, null, 2) + '\n');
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

module.exports = { LAYOUTS, fullWidth, read, stage, unstage };
