// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Draws the app's pages the way the car's 1920x720 screen shows them, from
 * what the app itself writes: the real src/app.js runs against the fake SDK
 * (built from the shipped uiDescription.json) and a fake backend holding a
 * chosen state, and each page's rows are read back in application.xml's
 * order with the texts, ticks, greying and visibility the app set. A
 * half-width page also shows the focused row's pane text on the right.
 *
 *   node apps/automations/tools/render.js [--layout half|full] [--state FILE] [--out DIR] [--fonts DIR] [--png] [--tall]
 *       [--focus NAME] [--open NAME,...]
 *
 * --layout the UI description to run with (tools/layout.js): half, the shipped one (default), or full
 * --state  a backend state as docs/automations-protocol.md has it ({"state":{...}} or the inner object);
 *          default: that doc's example
 * --out    where page<id>.html (and .png) go; default <tmpdir>/automations-render
 * --fonts  a folder with the head unit's BMWTARG.ttf and BMWTALG.ttf, used only to draw locally:
 *          never commit them; without it a system sans font stands in
 * --png    also screenshots each page with headless Chrome (CHROME, or the macOS default path)
 * --tall   draws the whole list in one image instead of the screen's 720 px
 * --focus  the component name to draw focused; default the first row the controller stops on; an open list's
 *          choice is <list>#<item, from 0>
 * --open   the value lists to draw open, by component name
 *
 * Parts: parseLayout (application.xml), capture (runs the app once; built
 * from startSession, settle and stopSession, which tools/preview.js keeps
 * running), pageModel and rowOf (rows per page), openLists (a page with value
 * lists open), rowHeight, rowsHeight and pageHeight, rowsHtml, paneHtml,
 * panePageHtml and pageHtml (one page as HTML; its fontUrl option maps a font
 * file to the URL the page loads it from), main, arg and pathToUrl (the CLI).
 * Geometry and colours were measured on the head unit's own HMI in the
 * emulator (stock list pages, the value lists on its Units page); a
 * full-width page is assumed to run to the title line's right end.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');
const { FakeBackend, fakeSdk } = require('./fakes.js');
const layouts = require('./layout.js');

const HERE = path.join(__dirname, '..');
const PKG = path.join(HERE, 'package');

/* the example state of docs/automations-protocol.md, "Backend -> app" */
const EXAMPLE_STATE = {
    version: 1,
    master: { enabled: true, hookLoaded: true, restartNeeded: false },
    rollerRemap: { enabled: true, status: 'active', detail: '', acceleration: 'medium', accelerationApplied: 'medium', doubleSteps: false,
        pressMutes: false, pressSupported: true },
    easyExit: {
        enabled: true, status: 'ready', detail: '', exitMode: 'fixed', moveBack: 'medium', saveAllAxes: false,
        exitPosition: { SLV: 32800, SHV: 32500 }, rearBlock: true, returnIfMoved: true, shadow: true,
        passenger: { enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null,
            rearBlock: true, returnIfMoved: true }
    }
};

/* application.xml -> [{ id, widget, parent, components: [{ id, type, widget }] }], in file order */
function parseLayout(xml) {
    const pages = [];
    const re = /<container\s+id="(\d+)"[^>]*?widget="([^"]+)"[^>]*>([\s\S]*?)<\/container>/g;
    let m;
    while ((m = re.exec(xml))) {
        const body = m[3];
        const parent = /<property id="9" value="(\d+)"\/>/.exec(body.split('<layoutGroup')[0]);
        const components = [];
        const cre = /<component\s+id="(\d+)"\s+type="([^"]+)"(?:\s+widget="([^"]+)")?/g;
        let c;
        while ((c = cre.exec(body))) components.push({ id: c[1], type: c[2], widget: c[3] || '' });
        pages.push({ id: m[1], widget: m[2], parent: parent ? parent[1] : null, components });
    }
    return pages;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* Starts src/app.js against the fake SDK and a fake backend holding `state`, and waits until the app has
 * taken the state: -> { sdk, app, backend }. Until stopSession, the app's socket and log variables point
 * at a tmpdir and the fake SDK answers the app's requires. */
async function startSession(state, ui, appDesc) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-render-'));
    const session = {
        dir,
        saved: { sock: process.env.AUTOMATIONS_SOCKET, log: process.env.AUTOMATIONS_LOG },
        load: Module._load
    };
    process.env.AUTOMATIONS_SOCKET = path.join(dir, 'ctl.sock');
    process.env.AUTOMATIONS_LOG = path.join(dir, 'app.log');
    try {
        session.backend = new FakeBackend(process.env.AUTOMATIONS_SOCKET, JSON.parse(JSON.stringify(state)));
        await session.backend.listen();
        Object.keys(require.cache).filter((k) => k.indexOf(path.join(HERE, 'src') + path.sep) === 0)
            .forEach((k) => { delete require.cache[k]; });
        const sdk = fakeSdk(ui, appDesc, {});
        session.sdk = sdk;
        const load = session.load;
        Module._load = function (request, parent, isMain) {
            return sdk.modules[request] || load.call(this, request, parent, isMain);
        };
        const { AutomationsApp } = require(path.join(HERE, 'src/app.js'));
        session.app = new AutomationsApp();
        session.app.start();
        const end = Date.now() + 5000;
        while (Date.now() < end && !(session.backend.clients.size && sdk.byName.autoMaster.enabled)) await wait(20);
        if (!sdk.byName.autoMaster.enabled) throw new Error('render: the app never took the backend state');
    } catch (e) {
        await stopSession(session);
        throw e;
    }
    return session;
}

/* Waits until no component has been written to for 150 ms (the rows settled); fails after `ms`. */
async function settle(sdk, ms) {
    const end = Date.now() + (ms || 10000);
    const writes = () => Object.keys(sdk.byName).reduce((n, k) => n + sdk.byName[k].writes.length, 0);
    let last = writes();
    let quietSince = Date.now();
    while (Date.now() - quietSince < 150) {
        if (Date.now() > end) throw new Error('render: the app\'s rows never settled');
        await wait(25);
        const n = writes();
        if (n !== last) { last = n; quietSince = Date.now(); }
    }
}

/* Stops the app and the backend and puts back what startSession changed. */
async function stopSession(session) {
    Module._load = session.load;
    if (session.app && session.app._client) session.app._client.stop();
    if (session.backend && session.backend.server) await session.backend.close();
    const saved = session.saved;
    process.env.AUTOMATIONS_SOCKET = saved.sock;
    process.env.AUTOMATIONS_LOG = saved.log;
    if (saved.sock === undefined) delete process.env.AUTOMATIONS_SOCKET;
    if (saved.log === undefined) delete process.env.AUTOMATIONS_LOG;
    fs.readdirSync(session.dir).forEach((f) => fs.unlinkSync(path.join(session.dir, f)));
    fs.rmdirSync(session.dir);
}

/* Runs src/app.js against the fake SDK and a fake backend holding `state` until its rows settle,
 * then returns read(sdk), taken while the backend is still connected. */
async function capture(state, ui, appDesc, read) {
    const session = await startSession(state, ui, appDesc);
    try {
        await settle(session.sdk);
        return read(session.sdk);
    } finally {
        await stopSession(session);
    }
}

/* One row as drawn: { name, kind (checkbox|header|label|button|dropdown|valuelist, and choice from openLists), text,
 * value, checked, enabled, focusable, pane (its preview's text, or undefined) }; a drop-down and a value list also
 * have items (the choices' texts) and selected (the chosen one's index) */
function rowOf(spec, comp) {
    const focusable = spec.focusable;
    const base = { name: comp.name, enabled: comp.enabled, focusable, pane: spec.pane };
    if (comp.type === 'checkBox') return Object.assign(base, { kind: 'checkbox', text: comp.rows[0].Text, checked: !!comp.rows[0].eParam_RowSelected });
    if (comp.type === 'dropDownMenu' || comp.type === 'valueList') {
        return Object.assign(base, { kind: comp.type === 'valueList' ? 'valuelist' : 'dropdown', text: comp.cells.HeaderText,
            value: comp.value(), items: comp.rows.map((r) => r.ItemText), selected: comp.cells.SelectedItem });
    }
    if (comp.type === 'button') return Object.assign(base, { kind: 'button', text: comp.rows[0].Text });
    if (comp.type === 'label') return Object.assign(base, { kind: /Header/.test(spec.widget) ? 'header' : 'label', text: comp.rows[0].Text });
    return Object.assign(base, { kind: comp.type, text: comp.rows[0] ? comp.rows[0].Text : '' });
}

/* The pages as drawn: [{ id, name, title, parent, wide, pane (it has the pane on the right), rows }]; hidden rows
 * left out, and the previews, which show as the focused row's pane text. A row whose property 4 names a page (an
 * entry row: the HMI's state preview) gets that page as panePage ({ title, rows }), which its pane shows. */
function pageModel(layout, ui, sdk, texts) {
    const pages = layout.map((page) => {
        const desc = ui.containers[page.id];
        let title = '';
        const rows = [];
        page.components.forEach((spec) => {
            const d = desc.components[spec.id];
            const comp = sdk.byName[d.name];
            if (spec.type === 'preview') return;
            if (spec.type === 'title') {
                const t = comp.rows[0].Text;
                title = (texts && texts[t]) || t;
                return;
            }
            if (!comp.visible) return;
            const f = d.properties && d.properties.Focusable;
            const p = d.properties && d.properties.Preview;
            const prev = p && desc.components[String(p.value)];
            const pane = prev ? sdk.byName[prev.name].description() : undefined;
            const row = rowOf(Object.assign({}, spec, { focusable: !!(f && f.value), pane }), comp);
            if (p && !prev && ui.containers[String(p.value)]) row.panePageId = String(p.value);
            rows.push(row);
        });
        return { id: page.id, name: desc.name, title, parent: page.parent, wide: /Wide/.test(page.widget),
            pane: page.components.some((c) => c.type === 'preview'), rows };
    });
    pages.forEach((page) => page.rows.forEach((r) => {
        const sub = r.panePageId && pages.find((q) => q.id === r.panePageId);
        delete r.panePageId;
        if (sub) r.panePage = { title: sub.title, rows: sub.rows };
    }));
    return pages;
}

/* The page with the value lists named in `open` opened in place: the row loses its value (open: true), and its
 * choices follow it as rows of their own ({ kind: 'choice', name: '<list>#<item>', list, item, text, checked },
 * greyed and with the pane text as their list's). A greyed list doesn't open. */
function openLists(page, open) {
    const rows = [];
    page.rows.forEach((r) => {
        if (r.kind !== 'valuelist' || !r.enabled || open.indexOf(r.name) < 0) {
            rows.push(r);
            return;
        }
        rows.push(Object.assign({}, r, { open: true }));
        r.items.forEach((text, i) => rows.push({ name: `${r.name}#${i}`, enabled: r.enabled, focusable: true, pane: r.pane,
            kind: 'choice', list: r.name, item: i, text, checked: i === r.selected }));
    });
    return Object.assign({}, page, { rows });
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const ORANGE = '#e05409';
const ROW_H = 104;
/* a closed value list: its value under its name */
const ROW_H_TWO = 144;
const LIST_TOP = 90;
const LIST_H = 720 - LIST_TOP;
/* the pane right of a half-width list, and its text's inset */
const PANE_LEFT = 963;
const PANE_INSET = 60;
/* a page previewed in the pane: the same rows, moved right by 950 px */
const PREVIEW_LEFT = 1060;

/* the scroll bar's track */
const SBAR_TOP = 84;
const SBAR_H = 632;

const isTwo = (r) => r.kind === 'valuelist' && !r.open;
const rowHeight = (r) => (isTwo(r) ? ROW_H_TWO : ROW_H);
const rowsHeight = (rows) => rows.reduce((n, r) => n + rowHeight(r), 0);

/* The image's height: the screen's 720 px, or with tall the whole list. */
function pageHeight(page, tall) {
    return tall ? Math.max(720, LIST_TOP + rowsHeight(page.rows) + 20) : 720;
}

/* Rows as HTML, one under the other from the top of the box they are put in, the one named focusName focused. */
function rowsHtml(rows, focusName) {
    let y = 0;
    return rows.map((r) => {
        const h = rowHeight(r);
        const top = y;
        y += h;
        const cls = ['row', r.kind, isTwo(r) ? 'two' : '', r.open ? 'open' : '', r.kind === 'choice' && r.checked ? 'checked' : '', r.enabled ? '' : 'off',
            r.name === focusName ? 'focus' : ''].filter(Boolean).join(' ');
        let inner = `<span class="t">${esc(r.text)}</span>`;
        if (r.kind === 'checkbox') {
            inner = `<span class="box">${r.checked ? '<svg viewBox="0 0 48 40"><path d="M8 19 L19 30 L44 2" fill="none" stroke-width="6"/></svg>' : ''}</span>${inner}`;
        } else if (r.kind === 'choice') {
            inner = `<span class="radio"></span>${inner}`;
        } else if (r.kind === 'dropdown' || r.kind === 'valuelist') {
            inner += `${r.open ? '' : `<span class="v">${esc(r.value)}</span>`}<span class="tri"></span>`;
        }
        return `<div class="${cls}" style="top:${top}px;height:${h}px">${inner}</div>`;
    }).join('\n');
}

/* The focused row's pane text as drawn: one line per line of the text, wrapped at the pane's width; the car
 * draws it as plain text, so a "• " or "! " stays as written. */
function paneHtml(text) {
    return `<div class="pline"></div><div class="pane"><div class="ptext">${(text || '').split('\n')
        .map((l) => `<p>${esc(l)}</p>`).join('')}</div></div>`;
}

/* The page an entry row opens, as its pane shows it while the row has focus (the HMI's state preview): the page's
 * rows as on the page itself, a little greyer, without the list's panel, none focused, cut at the screen's foot. */
function panePageHtml(sub) {
    return `<div class="pline sub"></div><div class="ppage${rowsHeight(sub.rows) > LIST_H ? ' down' : ''}">${rowsHtml(sub.rows)}</div>`;
}

/* One page as a standalone HTML document, 1920 wide and pageHeight high. The rows sit in a .list below the title
 * line, right of the chevron's strip; what doesn't fit fades out at the screen's foot beside a scroll bar, and with
 * scroll (not with tall) the list scrolls. A page with a pane shows the focused row's pane text right of the list,
 * or for an entry row the page it opens. The focus is drawn as after the controller, or with touch as after a tap. */
function pageHtml(page, opts) {
    const o = opts || {};
    const right = page.wide ? 1910 : 957;
    const focusName = o.focus || (page.rows.find((r) => r.focusable && r.enabled) || {}).name;
    const fontFaces = o.fonts ? [['RG', 400], ['LG', 300]].map(([n, w]) =>
        `@font-face{font-family:HMI;font-weight:${w};src:url("${esc((o.fontUrl || ((f) => pathToUrl(path.join(o.fonts, f))))(`BMWTA${n}.ttf`))}")}`).join('') : '';
    const scroll = o.scroll && !o.tall;
    const height = pageHeight(page, o.tall);
    const total = rowsHeight(page.rows);
    const over = !o.tall && total > LIST_H;
    const focused = page.rows.find((r) => r.name === focusName);
    const pane = !page.pane ? '' : focused && focused.panePage ? panePageHtml(focused.panePage) : paneHtml(focused && focused.pane);
    const list = `<div class="list${over ? ' down' : ''}">\n${rowsHtml(page.rows, focusName)}\n</div>` +
        (over ? `\n<div class="sbar"><div style="height:${Math.round(SBAR_H * LIST_H / total)}px"></div></div>` : '');
    const chevron = '<svg class="back" viewBox="0 0 24 44"><path d="M20 4 L4 22 L20 40" fill="none" stroke-width="4"/></svg>';
    const handle = o.touch ? '<div class="tab"></div>'
        : '<svg class="caret" viewBox="0 0 36 18"><path d="M1 17 L18 3 L35 17" fill="none" stroke="#ff6300" stroke-width="4"/></svg>';
    const home = '<svg class="home" viewBox="0 0 40 40"><path d="M3 19 L20 3 L37 19 L37 37 L25 37 L25 26 L15 26 L15 37 L3 37 Z" fill="#fff"/></svg>';
    const speaker = '<svg class="ic" style="left:1492px" viewBox="0 0 40 40"><path d="M4 14 H12 L28 4 V36 L12 26 H4 Z" fill="none" stroke="#bbb" stroke-width="2.5"/></svg>';
    const person = '<svg class="ic" style="left:1578px" viewBox="0 0 40 40"><circle cx="20" cy="12" r="8" fill="none" stroke="#bbb" stroke-width="2.5"/><path d="M4 36 C6 24 34 24 36 36 Z" fill="none" stroke="#bbb" stroke-width="2.5"/></svg>';
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${esc(page.title)}</title>
<style>
${fontFaces}
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1920px;height:${height}px;background:#000;overflow:hidden;font-family:${o.fonts ? 'HMI,' : ''}"Helvetica Neue",Arial,sans-serif;color:#fff;-webkit-font-smoothing:antialiased}
.title{position:absolute;left:112px;top:15px;font-size:48px;font-weight:300;color:${ORANGE};white-space:nowrap}
.tline{position:absolute;left:113px;top:76px;height:5px;width:${right - 113}px;background:#fff}
.hline{position:absolute;left:0;top:76px;height:5px;width:94px;background:#fff;clip-path:polygon(0 0,100% 0,90% 100%,0 100%)}
.home{position:absolute;left:26px;top:22px;width:38px;height:38px}
.back{position:absolute;left:43px;top:377px;width:22px;height:44px;stroke:${o.touch ? '#fff' : '#ff6300'}}
.tab{position:absolute;left:1347px;top:3px;width:90px;height:11px;background:linear-gradient(#000,#000) 32px 4px/26px 3px no-repeat,#fff;clip-path:polygon(0 0,100% 0,89% 100%,11% 100%)}
.caret{position:absolute;left:1365px;top:26px;width:36px;height:18px}
.ic{position:absolute;top:22px;width:36px;height:36px}
.clock{position:absolute;right:36px;top:14px;font-size:46px;font-weight:400}
.clock small{font-size:30px}
.panel{position:absolute;left:108px;top:81px;width:${right - 107}px;height:${height - 81}px;border:solid #4d4d4d;border-width:0 2px;background:linear-gradient(180deg,rgba(0,0,0,.75),transparent 45px),linear-gradient(90deg,#1a1a1c,#1f1f20 35%,#222224 70%,#242426)}
.list,.ppage{position:absolute;left:110px;top:${LIST_TOP}px;width:${right - 119}px;height:${height - LIST_TOP}px;overflow:hidden}
.down{-webkit-mask-image:linear-gradient(180deg,#000 calc(100% - 61px),transparent)}
.up{-webkit-mask-image:linear-gradient(180deg,transparent -4px,#000 56px)}
.up.down{-webkit-mask-image:linear-gradient(180deg,transparent -4px,#000 56px,#000 calc(100% - 61px),transparent)}
.sbar{position:absolute;left:${right - 8}px;top:${SBAR_TOP}px;width:5px;height:${SBAR_H}px}
.sbar div{background:${o.touch ? '#fff' : '#d5d5dd'};clip-path:polygon(0 0,100% 0,100% calc(100% - 4px),0 100%)}
.row{position:absolute;left:0;width:100%;font-weight:300}
.row::after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:4px;background:linear-gradient(180deg,#0f0f10 75%,transparent 75%),linear-gradient(90deg,#222224,#2d2d30 2.4%,#636367 11%,#66666a 82%,#4a4a4e 94%,#252527)}
.row .t{position:absolute;left:28px;top:25px;font-size:52px;letter-spacing:-.1px;white-space:nowrap;text-shadow:3px 3px 4px #000}
.row.checkbox .t{left:92px}
.row.choice .t{left:83px}
.row .v{position:absolute;left:30%;top:25px;font-size:52px;white-space:nowrap;text-shadow:3px 3px 4px #000}
.row .tri{position:absolute;left:798px;bottom:20px;border:solid transparent;border-width:0 0 15px 15px;border-bottom-color:#fff}
.row.dropdown .tri{left:auto;right:30px}
.row.two .t,.row.open .t{top:16px}
.row.two .v{left:28px;top:78px;font-size:45.5px;color:#a0a0a6}
.row.open .tri{left:795px;bottom:40px;border-width:11px 11px 0;border-color:#fff transparent transparent}
.row .radio{position:absolute;left:29px;top:37px;width:31px;height:31px;border:3px solid #cfcfd6;border-radius:50%}
.row.checked .radio::after{content:"";position:absolute;left:0;top:0;box-sizing:border-box;width:25px;height:25px;border-radius:50%;background:#b23500;border:2px solid #d33500}
.pline{position:absolute;left:${PANE_LEFT}px;top:78px;height:3px;width:952px;background:#a3a3a6}
.pline.sub{left:${PREVIEW_LEFT}px;width:850px}
.pane{position:absolute;left:${PANE_LEFT}px;top:81px;width:952px;height:${height - 81}px}
.ptext{position:absolute;left:${PANE_INSET}px;top:34px;right:${PANE_INSET}px;font-size:40px;line-height:52px;color:#c8c8cc}
.ptext p{margin:0}
.row.label .t{color:#a0a0a6;top:29px;font-size:44px}
.row.header .t{color:${ORANGE};top:29px}
.row .box{position:absolute;left:29px;top:37px;width:36px;height:36px;border:2px solid #d2d2d9}
.row .box svg{position:absolute;left:0;top:-4px;width:48px;height:40px;stroke:#ff6300}
.ppage{left:${PREVIEW_LEFT}px;width:838px;color:#d2d2d9}
.ppage .row::after{height:1px;background:linear-gradient(90deg,#111,#565659 11%,#565659 82%,#111)}
.ppage .row.two .v{color:#95959c}
.row.focus{background:${o.touch ? 'linear-gradient(90deg,#3d1b0f,#3b1c11 35%,#351e16 70%,#2f1e19)' : 'linear-gradient(90deg,#5e220b,#5a2410 35%,#4a2417 58%,#3d251d 82%,#38241e)'}}
.row.focus::after{left:0;right:0;top:0;bottom:0;height:auto;border:solid;border-width:4px 0;border-image:${o.touch
        ? 'linear-gradient(90deg,#733000,#7e3400 11%,#c35100 35%,#d15700 58%,#8f3b00 82%,#733000)'
        : 'linear-gradient(90deg,#952a00,#d04e00 17%,#f06000 35%,#d04e00 58%,#a03000 82%,#942900)'} 4;background:none}
${o.touch ? '' : `/* the glow, stronger to the left: shadows, which add nothing to the list's scroll height */
.row.focus{box-shadow:0 0 56px rgba(255,80,0,.06),-250px 0 56px rgba(255,80,0,.1),-500px 0 56px rgba(255,80,0,.1)}
`}.row.focus .v{color:#ff6300}
.row.focus.two .tri{border-bottom-color:#ff6300}
.row.off .t,.row.off .v,.ppage .row.off .v{color:#6e6e72}
.row.off .tri{border-bottom-color:#6e6e72}
.row.off .box{border-color:#6e6e72}
.row.off .box svg{stroke:#6e6e72}
${scroll ? `.list{overflow-y:auto;scrollbar-width:none}
.list::-webkit-scrollbar{display:none}
` : ''}</style></head><body>
<div class="panel"></div>
${handle}
${home}<div class="hline"></div>
<div class="title">${esc(page.title)}</div><div class="tline"></div>
${speaker}${person}
<div class="clock">${esc(o.clock || '6:22')}<small>pm</small></div>
${chevron}
${list}
${pane}
</body></html>
`;
}

function pathToUrl(p) {
    return 'file://' + path.resolve(p).split(path.sep).map(encodeURIComponent).join('/');
}

function arg(argv, name) {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
}

async function main(argv) {
    const desc = layouts.read(arg(argv, '--layout') || layouts.SHIPPED);
    const ui = desc.ui;
    const layout = parseLayout(desc.xml);
    const appDesc = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/application.json'), 'utf8'));
    const texts = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/variantGroups/Common/texts/en_GB.json'), 'utf8'));
    const statePath = arg(argv, '--state');
    let state = EXAMPLE_STATE;
    if (statePath) {
        const j = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        state = j.state || j;
    }
    const out = path.resolve(arg(argv, '--out') || path.join(os.tmpdir(), 'automations-render'));
    const fonts = arg(argv, '--fonts');
    if (fonts && !fs.existsSync(path.join(fonts, 'BMWTARG.ttf'))) throw new Error(`render: no BMWTARG.ttf in ${fonts}`);
    const pages = await capture(state, ui, appDesc, (sdk) => pageModel(layout, ui, sdk, texts));
    out.split(path.sep).reduce((p, part) => {
        const d = p + part + path.sep;
        if (!fs.existsSync(d)) fs.mkdirSync(d);
        return d;
    }, '');
    const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const tall = argv.indexOf('--tall') >= 0;
    const open = (arg(argv, '--open') || '').split(',');
    pages.map((p) => openLists(p, open)).forEach((page) => {
        const html = pageHtml(page, { fonts, tall, focus: arg(argv, '--focus') });
        const base = path.join(out, `page${page.id}`);
        fs.writeFileSync(`${base}.html`, html);
        console.log(`${base}.html  ${page.title}: ${page.rows.length} rows`);
        if (argv.indexOf('--png') >= 0) {
            const h = pageHeight(page, tall);
            execFileSync(chrome, ['--headless', '--hide-scrollbars', '--allow-file-access-from-files', `--window-size=1920,${h}`,
                `--screenshot=${base}.png`, pathToUrl(`${base}.html`)], { stdio: 'ignore' });
            console.log(`${base}.png`);
        }
    });
    return pages;
}

module.exports = { EXAMPLE_STATE, parseLayout, startSession, settle, stopSession, capture, pageModel, openLists, pageHtml };

if (require.main === module) {
    main(process.argv.slice(2)).catch((e) => { console.error(e.stack || e); process.exit(1); });
}
