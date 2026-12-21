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
 *   node apps/automations/tools/render.js [--layout half|full] [--state FILE] [--out DIR] [--fonts DIR] [--png] [--tall] [--focus NAME]
 *
 * --layout the UI description to run with (tools/layout.js): half, the shipped one (default), or full
 * --state  a backend state as docs/automations-protocol.md has it ({"state":{...}} or the inner object);
 *          default: that doc's example
 * --out    where page<id>.html (and .png) go; default <tmpdir>/automations-render
 * --fonts  a folder with the head unit's BMWTARG.ttf and BMWTALG.ttf, used only to draw locally:
 *          never commit them; without it a system sans font stands in
 * --png    also screenshots each page with headless Chrome (CHROME, or the macOS default path)
 * --tall   draws the whole list in one image instead of the screen's 720 px
 * --focus  the component name to draw focused; default the first row the controller stops on
 *
 * Parts: parseLayout (application.xml), capture (runs the app once; built
 * from startSession, settle and stopSession, which tools/preview.js keeps
 * running), pageModel and rowOf (rows per page), pageHeight, paneHtml and
 * pageHtml (one page as HTML; its fontUrl option maps a font file to the URL
 * the page loads it from), main, arg and pathToUrl (the CLI).
 * Geometry and colours were measured on the head unit's own HMI in the
 * emulator (stock list pages); a full-width page is assumed to run to the
 * title line's right end.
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

/* One row as drawn: { name, kind (checkbox|header|label|button|dropdown), text, value, checked, enabled, focusable,
 * pane (its preview's text, or undefined), two (a drop-down with its value under its name) } */
function rowOf(spec, comp) {
    const focusable = spec.focusable;
    const base = { name: comp.name, enabled: comp.enabled, focusable, pane: spec.pane };
    if (comp.type === 'checkBox') return Object.assign(base, { kind: 'checkbox', text: comp.rows[0].Text, checked: !!comp.rows[0].eParam_RowSelected });
    if (comp.type === 'dropDownMenu') {
        const item = comp.rows[comp.cells.SelectedItem];
        return Object.assign(base, { kind: 'dropdown', text: comp.cells.HeaderText, value: item ? item.ItemText : '', two: /2Row/.test(spec.widget) });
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

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const ORANGE = '#e05409';
const ROW_H = 104;
/* a drop-down with its value under its name (half width) */
const ROW_H_TWO = 146;
const LIST_TOP = 90;
/* the pane right of a half-width list, and its text's inset */
const PANE_LEFT = 963;
const PANE_INSET = 60;

const rowHeight = (r) => (r.two ? ROW_H_TWO : ROW_H);

/* The image's height: the screen's 720 px, or with tall the whole list. */
function pageHeight(page, tall) {
    return tall ? Math.max(720, LIST_TOP + page.rows.reduce((n, r) => n + rowHeight(r), 0) + 20) : 720;
}

/* The focused row's pane text as drawn: one line per line of the text, wrapped at the pane's width; the car
 * draws it as plain text, so a "• " or "! " stays as written. */
function paneHtml(text) {
    return `<div class="pline"></div><div class="pane"><div class="ptext">${(text || '').split('\n')
        .map((l) => `<p>${esc(l)}</p>`).join('')}</div></div>`;
}

/* The page an entry row opens, as its pane shows it while the row has focus (the HMI's state preview): the page's
 * rows, dimmed, none focused, cut at the screen's foot. How the car draws it (dimmed, scaled, cut) is a car check. */
function panePageHtml(sub) {
    const rows = sub.rows.map((r) => {
        const cls = ['prow', r.kind, r.two ? 'two' : '', r.enabled ? '' : 'off'].filter(Boolean).join(' ');
        if (r.kind === 'checkbox') return `<div class="${cls}"><span class="box">${r.checked ? '✓' : ''}</span>${esc(r.text)}</div>`;
        if (r.kind === 'dropdown') return `<div class="${cls}">${esc(r.text)}<span class="v">${esc(r.value)}</span></div>`;
        return `<div class="${cls}">${esc(r.text)}</div>`;
    }).join('');
    return `<div class="pline"></div><div class="pane"><div class="ppage">${rows}</div></div>`;
}

/* One page as a standalone HTML document, 1920 wide and pageHeight high. With scroll (not with tall), the rows
 * sit in a .list below the title line, right of the chevron's strip, that scrolls as the car's list does; without it, the rows past the
 * screen's foot are cut off. A page with a pane shows the focused row's pane text right of the list, or for an
 * entry row the page it opens. */
function pageHtml(page, opts) {
    const o = opts || {};
    const right = page.wide ? 1910 : 957;
    const focusName = o.focus || (page.rows.find((r) => r.focusable && r.enabled) || {}).name;
    const fontFaces = o.fonts ? [['RG', 400], ['LG', 300]].map(([n, w]) =>
        `@font-face{font-family:HMI;font-weight:${w};src:url("${esc((o.fontUrl || ((f) => pathToUrl(path.join(o.fonts, f))))(`BMWTA${n}.ttf`))}")}`).join('') : '';
    const scroll = o.scroll && !o.tall;
    let y = scroll ? 0 : LIST_TOP;
    const rows = page.rows.map((r) => {
        const h = rowHeight(r);
        const top = y;
        y += h;
        const cls = ['row', r.kind, r.two ? 'two' : '', r.enabled ? '' : 'off', r.name === focusName ? 'focus' : ''].filter(Boolean).join(' ');
        let inner = '';
        if (r.kind === 'checkbox') {
            inner = `<span class="box">${r.checked ? '<svg viewBox="0 0 44 44"><path d="M9 22 L19 32 L37 8" fill="none" stroke="' + ORANGE + '" stroke-width="5"/></svg>' : ''}</span><span class="t cb">${esc(r.text)}</span>`;
        } else if (r.kind === 'dropdown') {
            inner = `<span class="t">${esc(r.text)}</span><span class="v">${esc(r.value)}</span><span class="tri"></span>`;
        } else {
            inner = `<span class="t">${esc(r.text)}</span>`;
        }
        return `<div class="${cls}" style="top:${top}px;height:${h}px;width:${right - 110}px">${inner}</div>`;
    }).join('\n');
    const focused = page.rows.find((r) => r.name === focusName);
    const pane = !page.pane ? '' : focused && focused.panePage ? panePageHtml(focused.panePage) : paneHtml(focused && focused.pane);
    const height = pageHeight(page, o.tall);
    const chevron = '<svg class="back" viewBox="0 0 24 44"><path d="M20 4 L4 22 L20 40" fill="none" stroke="#fff" stroke-width="4"/></svg>';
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
.back{position:absolute;left:44px;top:378px;width:22px;height:44px}
.ic{position:absolute;top:22px;width:36px;height:36px}
.clock{position:absolute;right:36px;top:14px;font-size:46px;font-weight:400}
.clock small{font-size:30px}
.panel{position:absolute;left:110px;top:${LIST_TOP - 9}px;width:${right - 110}px;height:${height - LIST_TOP + 9}px;background:linear-gradient(180deg,#1a1a1c,#232325)}
.row{position:absolute;left:110px;height:${ROW_H}px;display:flex;align-items:center}
.row::after{content:"";position:absolute;left:10px;right:10px;bottom:0;height:4px;background:linear-gradient(180deg,#0f0f10 75%,#65656a 75%)}
.row .t{position:absolute;left:28px;top:25px;font-size:49px;white-space:nowrap;text-shadow:0 2px 3px #000}
.row .t.cb{left:92px}
.row .v{position:absolute;left:30%;top:25px;font-size:49px;white-space:nowrap;text-shadow:0 2px 3px #000}
.row .tri{position:absolute;right:30px;bottom:16px;width:0;height:0;border-left:14px solid transparent;border-bottom:14px solid #ddd}
.row.two .t{top:16px}
.row.two .v{left:28px;top:74px;font-size:44px;color:#a0a0a6}
.pline{position:absolute;left:${PANE_LEFT}px;top:77px;height:3px;width:952px;background:#8a8a8e}
.pane{position:absolute;left:${PANE_LEFT}px;top:81px;width:952px;height:${height - 81}px}
.ptext{position:absolute;left:${PANE_INSET}px;top:34px;right:${PANE_INSET}px;font-size:40px;line-height:52px;color:#c8c8cc}
.ptext p{margin:0}
.ppage{position:absolute;left:0;top:0;right:0;bottom:0;overflow:hidden;opacity:.45}
.prow{position:relative;height:84px;padding:20px 0 0 40px;font-size:40px;white-space:nowrap;overflow:hidden;border-bottom:3px solid #3a3a3e}
.prow.two{height:118px}
.prow.header{color:${ORANGE}}
.prow.label{color:#a0a0a6}
.prow.off{color:#6e6e72}
.prow .box{display:inline-block;width:36px;height:36px;margin-right:24px;border:3px solid #ddd;color:${ORANGE};font-size:30px;line-height:30px;text-align:center;vertical-align:-4px}
.prow .v{display:block;font-size:36px;color:#a0a0a6;margin-top:6px}
.row.label .t{color:#a0a0a6;top:29px;font-size:44px}
.row.header .t{color:${ORANGE}}
.row.off .t,.row.off .v{color:#6e6e72}
.row.off .tri{border-bottom-color:#6e6e72}
.row .box{position:absolute;left:30px;width:44px;height:44px;border:3px solid #ddd;border-radius:2px}
.row.off .box{border-color:#6e6e72}
.row .box svg{position:absolute;left:-3px;top:-3px;width:44px;height:44px}
.row.focus{background:linear-gradient(90deg,#3d1c0f,#2e1d18);border-top:4px solid #d85a00;border-bottom:4px solid #d85a00}
.row.focus::after{display:none}
${scroll ? `.list{position:absolute;left:110px;top:${LIST_TOP}px;width:${right - 110}px;height:${720 - LIST_TOP}px;overflow-y:auto;overflow-x:hidden;scrollbar-width:none}
.list .row{left:0}
.list::-webkit-scrollbar{display:none}
` : ''}</style></head><body>
<div class="panel"></div>
${home}<div class="hline"></div>
<div class="title">${esc(page.title)}</div><div class="tline"></div>
${speaker}${person}
<div class="clock">${esc(o.clock || '6:22')}<small>pm</small></div>
${chevron}
${scroll ? `<div class="list">\n${rows}\n</div>` : rows}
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
    pages.forEach((page) => {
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

module.exports = { EXAMPLE_STATE, parseLayout, startSession, settle, stopSession, capture, pageModel, pageHtml };

if (require.main === module) {
    main(process.argv.slice(2)).catch((e) => { console.error(e.stack || e); process.exit(1); });
}
