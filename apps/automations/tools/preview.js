// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Click through the app in a browser, drawn like the car: the real src/app.js
 * runs against the fake SDK and a fake backend (tools/render.js's session),
 * and each page is drawn by render.js's pageModel and pageHtml.
 *
 *   node apps/automations/tools/preview.js [--layout half|full] [--state FILE] [--fonts DIR] [--port N]
 *
 * --layout the UI description, as for render.js: half, the shipped one (default), or full
 * --state  the backend's starting state, as for render.js; default the protocol doc's example
 * --fonts  the head unit's fonts, as for render.js (served at /fonts/, never committed)
 * --port   default 8740; it listens on 127.0.0.1 only, prints its URL and opens nothing
 *
 * One live session: each GET / stops it and starts a new one from --state,
 * on the main page, so a reload is the reset (a tab left from an earlier
 * session gets 409 and asks for a reload). The server keeps the page stack,
 * since Back is the HMI's own: a page the app opens (rhmi.openedStates) is
 * pushed, the chevron or Esc pops it, and each change fires the states'
 * visible events as the HMI does. It also holds the focus, and which value
 * lists are open: opening and closing one is the HMI's own, so the app hears
 * only of a choice. The lists behave as on the car's Units page: a press on
 * the row opens it with the focus on the selected choice, a second press on
 * the header or a choice closes it with the focus on the header, several can
 * be open at once, and leaving the page closes them. Each POST answers
 * with the page once the rows settle; nothing is pushed to the browser.
 * The rows scroll below the title line (pageHtml's scroll): the browser keeps
 * each page's scroll, brings the focus into view after a key or a page change,
 * and scrolls on a mouse drag, as a finger does on the car's screen. The keys
 * are the controller (up and down turn it, left and right tilt it, Enter
 * presses it, Esc is the BACK button), the mouse is a finger, and the focus is
 * drawn as after whichever came last. The whole strip left of the list is the
 * chevron.
 *
 *   GET  /                      a new session, and the page
 *   POST /press {name}          presses the row and focuses it; a value list opens or closes, its choice
 *                               (<list>#<item>) is picked
 *   POST /pick  {name, row}     picks a drop-down's item (full width)
 *   POST /key   {key}           up, down (focus over enabled rows), enter (press), right (opens the focused row's
 *                               page), left (closes the value list the focus is in, else back), esc (back)
 *   POST /back                  the chevron: back to the page's parent
 *   POST /patch {feature?, patch}  a backend-side change: pushFeature(feature, patch), or push(patch)
 *   GET  /health                "ok", with no session started
 *
 * The press dedupe is the car's 400 ms (AUTOMATIONS_PRESS_DEDUPE_MS is left alone).
 * Parts: opensPage (which rows Right opens), Preview (the session, page stack and focus: restart, stop, the
 * inputs press, pick, key, back and patch, and view, what a POST answers),
 * serve (the HTTP server), PRESETS, shell and client (the page the browser
 * loads, with its script), start and close (the server's life), arg and the
 * require.main block (the CLI).
 * Node 8 syntax: tools/test.js loads it.
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const render = require('./render.js');
const layouts = require('./layout.js');

const HERE = path.join(__dirname, '..');
const PKG = path.join(HERE, 'package');
const DEFAULT_PORT = 8740;
const FONT_FILES = ['BMWTARG.ttf', 'BMWTALG.ttf'];

/* Rows that open a page but name a text pane instead of the page (they are pressed like the other entry rows). */
const PAGE_ROWS = ['autoRollerStepsEntry'];

/* whether a row opens a page: in the half-width source, which has every row, its Preview names a page */
function opensPage(name) {
    if (PAGE_ROWS.indexOf(name) >= 0) return true;
    const pages = layouts.read('half').ui.containers;
    return Object.keys(pages).some((id) => Object.keys(pages[id].components).some((cid) => {
        const c = pages[id].components[cid];
        return c.name === name && !!(c.properties && c.properties.Preview && pages[c.properties.Preview.value]);
    }));
}

class Preview {
    /* o: { state, ui, appDesc, layout, texts, fonts } */
    constructor(o) {
        this.o = o;
        this.session = null;
        this.id = 0;
        this.stack = [];
        this.events = [];
        this.consumed = 0;
        /* the last input was a finger's (the mouse), not the controller's (a key) */
        this.touch = false;
    }

    _pageSpec(id) { return this.o.layout.filter((p) => p.id === id)[0]; }
    _stateName(id) { return this.o.ui.containers[id].name; }
    _top() { return this.stack[this.stack.length - 1]; }

    _push(id) { this.stack.push({ id, focus: null, open: [] }); }

    /* the page shown, as pageModel draws it, with its open value lists; one that is greyed or hidden closes for good */
    page() {
        const top = this._top();
        const page = render.pageModel(this.o.layout, this.o.ui, this.session.sdk, this.o.texts).filter((p) => p.id === top.id)[0];
        top.open = top.open.filter((name) => page.rows.some((r) => r.name === name && r.enabled));
        return render.openLists(page, top.open);
    }

    /* closes a value list, with the focus on its row */
    _closeList(name) {
        const top = this._top();
        top.open = top.open.filter((n) => n !== name);
        top.focus = name;
    }

    _show(id, visible) {
        const name = this._stateName(id);
        this.events.push({ state: name, visible });
        this.session.sdk.byName[name].hmiVisible(visible);
    }

    /* stops the running session and starts a new one on the main page */
    async restart() {
        await this.stop();
        this.session = await render.startSession(this.o.state, this.o.ui, this.o.appDesc);
        this.id++;
        this.events = [];
        this.consumed = this.session.sdk.rhmi.openedStates.length;
        const main = this.o.layout.filter((p) => !p.parent)[0];
        this.stack = [];
        this._push(main.id);
        this.touch = false;
        await render.settle(this.session.sdk);
        this._show(main.id, true);
        await this._settled();
        return this.id;
    }

    async stop() {
        if (!this.session) return;
        const s = this.session;
        this.session = null;
        await render.stopSession(s);
    }

    /* waits for the rows to settle, then shows each page the app opened meanwhile */
    async _settled() {
        await render.settle(this.session.sdk);
        const opened = this.session.sdk.rhmi.openedStates;
        while (this.consumed < opened.length) {
            const name = opened[this.consumed++];
            const spec = this.o.layout.filter((p) => this._stateName(p.id) === name)[0];
            if (!spec || spec.id === this._top().id) continue;
            this._show(this._top().id, false);
            this._top().open = [];
            this._push(spec.id);
            this._show(spec.id, true);
            await render.settle(this.session.sdk);
        }
    }

    /* the focused row's name: the one kept if it is still on the page (for a choice whose list has closed, the
     * list), else the first the controller stops on */
    focus(page) {
        const p = page || this.page();
        const has = (name) => p.rows.some((r) => r.name === name && r.focusable && r.enabled);
        const kept = this._top().focus;
        if (kept && has(kept)) return kept;
        if (kept && has(kept.split('#')[0])) return kept.split('#')[0];
        const first = p.rows.filter((r) => r.focusable && r.enabled)[0];
        return first ? first.name : null;
    }

    _row(name) { return this.page().rows.filter((r) => r.name === name)[0]; }

    /* why a press (dropdown false) or a pick (dropdown true) can't reach the row, or null: it must be on the page
     * shown, focusable and enabled, and a drop-down exactly when picked */
    _unreachable(name, dropdown) {
        const r = this._row(name);
        if (!r) return `${name} is not on this page`;
        if (!r.focusable || !r.enabled) return `${name} is not enabled`;
        if (dropdown && r.kind !== 'dropdown') return `${name} is no drop-down`;
        if (!dropdown && r.kind === 'dropdown') return `${name} is a drop-down: pick one of its items`;
        return null;
    }

    async press(name) {
        const why = this._unreachable(name, false);
        if (why) return { ignored: why };
        const r = this._row(name);
        if (r.kind === 'valuelist' && !r.open) {
            this._top().open.push(name);
            this._top().focus = `${name}#${r.selected}`;
            return {};
        }
        if (r.kind === 'valuelist') {
            this._closeList(name);
            return {};
        }
        if (r.kind === 'choice') {
            this._closeList(r.list);
            this.session.sdk.byName[r.list].pick(r.item);
            await this._settled();
            return {};
        }
        this._top().focus = name;
        this.session.sdk.byName[name].press();
        await this._settled();
        return {};
    }

    async pick(name, row) {
        const why = this._unreachable(name, true);
        if (why) return { ignored: why };
        const comp = this.session.sdk.byName[name];
        if (!(row >= 0 && row < comp.rows.length)) return { ignored: `${name} has no item ${row}` };
        this._top().focus = name;
        comp.pick(row);
        await this._settled();
        return {};
    }

    /* to the shown page's parent in application.xml: down the stack to it, or in its place if the stack lacks it */
    async back() {
        const parent = this._pageSpec(this._top().id).parent;
        if (!parent) return { ignored: 'the main page has no parent' };
        const left = this.stack.pop();
        const at = this.stack.map((e) => e.id).lastIndexOf(parent);
        if (at >= 0) this.stack.length = at + 1;
        else this._push(parent);
        this._show(left.id, false);
        this._show(parent, true);
        await this._settled();
        return {};
    }

    async key(k) {
        if (k === 'esc') return this.back();
        const page = this.page();
        const focus = this.focus(page);
        const r = page.rows.filter((x) => x.name === focus)[0];
        if (k === 'left') {
            if (!r || !(r.open || r.kind === 'choice')) return this.back();
            this._closeList(r.list || r.name);
            return {};
        }
        if (k === 'enter' || k === 'right') {
            if (!r) return { ignored: 'nothing focused' };
            if (r.kind === 'dropdown') return { ignored: 'a drop-down opens its list in the browser' };
            if (k === 'right' && !opensPage(r.name)) return { ignored: 'right opens a page; this row takes enter' };
            return this.press(focus);
        }
        if (k !== 'up' && k !== 'down') return { ignored: `no key ${k}` };
        const stops = page.rows.filter((r) => r.focusable && r.enabled);
        const at = page.rows.map((r) => r.name).indexOf(focus);
        const next = k === 'down' ? stops.filter((r) => page.rows.indexOf(r) > at)[0]
            : stops.filter((r) => page.rows.indexOf(r) < at).pop();
        if (next) this._top().focus = next.name;
        return {};
    }

    async patch(feature, patch) {
        if (!patch || typeof patch !== 'object') return { ignored: 'patch must be an object' };
        if (feature) this.session.backend.pushFeature(feature, patch);
        else this.session.backend.push(patch);
        await this._settled();
        return {};
    }

    /* what a POST answers: the page as drawn, its rows, the focus and the backend's state */
    view(extra) {
        const page = this.page();
        const focus = this.focus(page);
        const fonts = this.o.fonts;
        return Object.assign({
            session: this.id,
            page: { id: page.id, title: page.title, parent: page.parent, depth: this.stack.length },
            focus,
            rows: page.rows,
            html: render.pageHtml(page, { focus: focus || undefined, fonts, fontUrl: (f) => `/fonts/${f}`, scroll: true, touch: this.touch }),
            state: this.session.backend.state,
            events: this.events.slice()
        }, extra || {});
    }
}

/* The HTTP server: requests run one at a time, in order. */
function serve(preview, opts) {
    let queue = Promise.resolve();
    const send = (res, code, type, body) => {
        res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        res.end(body);
    };
    const json = (res, code, obj) => send(res, code, 'application/json', JSON.stringify(obj));
    const inputs = {
        '/press': (b) => preview.press(b.name),
        '/pick': (b) => preview.pick(b.name, Number(b.row)),
        '/key': (b) => preview.key(b.key),
        '/back': () => preview.back(),
        '/patch': (b) => preview.patch(b.feature, b.patch)
    };
    async function handle(req, res, body) {
        const url = req.url.split('?')[0];
        if (req.method === 'GET' && url === '/health') return send(res, 200, 'text/plain', 'ok');
        if (req.method === 'GET' && url === '/') {
            await preview.restart();
            return send(res, 200, 'text/html; charset=utf-8', shell(preview.view()));
        }
        const font = /^\/fonts\/([^/]+)$/.exec(url);
        if (req.method === 'GET' && font && opts.fonts && FONT_FILES.indexOf(font[1]) >= 0) {
            return send(res, 200, 'font/ttf', fs.readFileSync(path.join(opts.fonts, font[1])));
        }
        if (req.method !== 'POST' || !inputs[url]) return send(res, 404, 'text/plain', 'not found');
        let b;
        try { b = JSON.parse(body || '{}'); } catch (e) { return json(res, 400, { error: `bad JSON: ${e.message}` }); }
        if (!preview.session || b.session !== preview.id) {
            return json(res, 409, { error: 'this tab\'s session was replaced: reload the page' });
        }
        if (url !== '/patch') preview.touch = url !== '/key';
        const r = await inputs[url](b);
        return json(res, 200, preview.view(r));
    }
    const server = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (d) => { body += d; });
        req.on('end', () => {
            queue = queue.then(() => handle(req, res, body)).catch((e) => {
                console.error(e.stack || e);
                if (!res.headersSent) json(res, 500, { error: String(e.message || e) });
            });
        });
    });
    return server;
}

const PRESETS = [
    ['Easy exit: blocked, rear passenger', { feature: 'easyExit', patch: { status: 'blocked', detail: 'rear passenger' } }],
    ['Easy exit: out, returns at the next standstill', { feature: 'easyExit', patch: { status: 'out', detail: 'returns at the next standstill' } }],
    ['Easy exit: fault', { feature: 'easyExit', patch: { status: 'fault', detail: 'seat did not move' } }],
    ['Easy exit: ready', { feature: 'easyExit', patch: { status: 'ready', detail: '' } }],
    ['Roller: no-hook', { patch: { status: 'no-hook' } }],
    ['Roller: active', { patch: { status: 'active' } }],
    ['Master: on, hook not loaded', { feature: 'master', patch: { enabled: true, hookLoaded: false, restartNeeded: true } }]
];

/* The page the browser loads: the 1920x720 frame, and below it the backend form. */
function shell(first) {
    const data = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Automations preview</title>
<style>
body{margin:16px;background:#2a2a2e;color:#ddd;font:14px -apple-system,"Helvetica Neue",Arial,sans-serif}
#wrap{position:relative;width:1920px;height:720px;transform-origin:0 0}
#frame{width:1920px;height:720px;border:0;display:block}
#list{position:absolute;display:none;left:600px;top:120px;min-width:500px;background:#111;border:2px solid #e05409;font-size:40px;color:#fff}
#list div{padding:14px 28px;cursor:pointer}#list div:hover{background:#3d1c0f}
#list .note{font-size:16px;color:#999;cursor:default;padding:8px 28px}
#bar{margin:8px 0;min-height:20px;color:#f0a070}
form{display:flex;gap:16px;align-items:flex-start;flex-wrap:wrap}
textarea{width:560px;height:150px;font:13px Menlo,monospace;background:#111;color:#ddd;border:1px solid #555}
pre{font:12px Menlo,monospace;background:#111;padding:8px;max-height:300px;overflow:auto;margin:0;min-width:400px}
button{margin:0 6px 6px 0}
</style></head><body>
<div id="outer"><div id="wrap"><iframe id="frame"></iframe>
<!-- the drop-down's items: a plain list, not drawn like the car -->
<div id="list"></div></div></div>
<div id="bar"></div>
<form id="form"><div>
<div><b>Backend change</b> (POST /patch): {"feature": "easyExit", "patch": {...}}, or {"patch": {...}} for rollerRemap</div>
<textarea id="patch"></textarea><br>
<button type="submit">Send</button>
<div id="presets"></div>
</div><div><b>Backend state</b><pre id="state"></pre></div></form>
<script>
(${client.toString()})(${data(first)}, ${data(PRESETS)});
</script>
</body></html>
`;
}

/* The browser's side: draws each answer and turns clicks and keys into requests. */
function client(first, presets) {
    var view = first;
    var frame = document.getElementById('frame');
    var wrap = document.getElementById('wrap');
    var list = document.getElementById('list');
    var bar = document.getElementById('bar');
    var sent = 0;
    function fit() {
        var s = Math.min(1, (window.innerWidth - 32) / 1920);
        wrap.style.transform = 'scale(' + s + ')';
        document.getElementById('outer').style.height = (720 * s) + 'px';
    }
    window.addEventListener('resize', fit);
    fit();
    /* each input is sent at once (the server takes them in order, so the app's own dedupe sees a double
     * click); only the answer to the latest input sent is drawn */
    function post(url, body) {
        var n = ++sent;
        body = Object.assign({ session: view.session }, body || {});
        fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
            .then(function (r) {
                if (!r.ok) { bar.textContent = r.j.error; return; }
                if (n === sent) draw(r.j, url === '/key');
            })
            .catch(function (e) { bar.textContent = String(e); });
    }
    /* each page's scroll, by page id: kept across redraws, and back on its page after Back; a page opened starts
     * at the top */
    var scrolls = {};
    function listEl() { var d = frame.contentDocument; return d && d.querySelector('.list'); }
    /* runs in the page drawn: puts the list at its scroll, brings the focused row into view with a margin as the
     * car does, and keeps the scroll bar and the fades at the list's ends in step with the scroll */
    function placeList(scroll, follow) {
        var MARGIN = 80;
        var l = document.querySelector('.list');
        var bar = document.querySelector('.sbar');
        var f = l.querySelector('.focus');
        l.scrollTop = scroll;
        if (f && follow) {
            if (f.offsetTop - MARGIN < l.scrollTop) l.scrollTop = f.offsetTop - MARGIN;
            else if (f.offsetTop + f.offsetHeight + MARGIN > l.scrollTop + l.clientHeight) l.scrollTop = f.offsetTop + f.offsetHeight + MARGIN - l.clientHeight;
        }
        function mark() {
            l.classList.toggle('up', l.scrollTop > 0);
            l.classList.toggle('down', l.scrollTop + l.clientHeight < l.scrollHeight - 1);
            if (bar) bar.firstChild.style.marginTop = (bar.clientHeight * l.scrollTop / l.scrollHeight) + 'px';
        }
        l.addEventListener('scroll', mark);
        mark();
    }
    /* follow: scroll the focused row into view, as the controller does (a key, or another page shown) */
    function draw(v, follow) {
        var l = listEl();
        if (l && view.page) scrolls[view.page.id] = l.scrollTop;
        var other = !view.page || v.page.id !== view.page.id;
        if (other && view.page && v.page.depth > view.page.depth) delete scrolls[v.page.id];
        view = v;
        bar.textContent = v.ignored ? 'ignored: ' + v.ignored : '';
        document.getElementById('state').textContent = JSON.stringify(v.state, null, 2);
        /* set in the page itself, so it is never drawn at the top first */
        var place = '<script>(' + placeList + ')(' + (scrolls[v.page.id] || 0) + ',' + !!(follow || other) + ')</' + 'script>';
        var at = v.html.lastIndexOf('</body>');
        frame.srcdoc = v.html.slice(0, at) + place + v.html.slice(at);
    }
    /* a drag on the list scrolls it, as a finger on the car's screen does, and presses nothing */
    function draggable(d) {
        var l = d.querySelector('.list');
        if (!l) return;
        var drag = null;
        var swallow = false;
        l.addEventListener('mousedown', function (e) {
            if (e.button !== 0) return;
            swallow = false;
            drag = { y: e.clientY, top: l.scrollTop, moved: false };
            e.preventDefault();
        });
        d.addEventListener('mousemove', function (e) {
            if (!drag) return;
            if (!e.buttons) { drag = null; return; }
            var dy = e.clientY - drag.y;
            if (Math.abs(dy) > 8) drag.moved = true;
            if (drag.moved) l.scrollTop = drag.top - dy;
        });
        d.addEventListener('mouseup', function () {
            if (drag && drag.moved) swallow = true;
            drag = null;
        });
        d.addEventListener('click', function (e) {
            if (swallow) { swallow = false; e.stopPropagation(); e.preventDefault(); }
        }, true);
    }
    function openList(row) {
        list.innerHTML = '';
        row.items.forEach(function (text, i) {
            var d = document.createElement('div');
            d.textContent = text;
            d.onclick = function () { closeList(); post('/pick', { name: row.name, row: i }); };
            list.appendChild(d);
        });
        var note = document.createElement('div');
        note.className = 'note';
        note.textContent = 'Not drawn like the car. Esc or the left arrow closes.';
        list.appendChild(note);
        list.style.display = 'block';
    }
    function closeList() { list.style.display = 'none'; }
    function onRow(row) {
        if (row.kind === 'dropdown' && row.enabled && row.focusable) openList(row);
        else post('/press', { name: row.name });
    }
    function onKey(e) {
        if (e.target && e.target.id === 'patch') return;
        var k = { ArrowUp: 'up', ArrowDown: 'down', Enter: 'enter', Escape: 'esc', ArrowLeft: 'left', ArrowRight: 'right' }[e.key];
        if (!k) return;
        e.preventDefault();
        if (list.style.display === 'block') { if (k === 'esc' || k === 'left') closeList(); return; }
        var focused = view.rows.filter(function (r) { return r.name === view.focus; })[0];
        if ((k === 'enter' || k === 'right') && focused && focused.kind === 'dropdown') { if (focused.enabled) openList(focused); return; }
        post('/key', { key: k });
    }
    frame.onload = function () {
        var d = frame.contentDocument;
        var st = d.createElement('style');
        st.textContent = '.row{cursor:pointer}body{user-select:none;-webkit-user-select:none}' +
            '#backhit{position:absolute;left:0;top:81px;width:110px;height:639px;cursor:pointer}';
        d.head.appendChild(st);
        draggable(d);
        Array.prototype.forEach.call(d.querySelectorAll('.list .row'), function (el, i) {
            el.onclick = function () { onRow(view.rows[i]); };
        });
        /* the strip left of the list, chevron and all, is Back: the chevron alone is a small target */
        var hit = d.createElement('div');
        hit.id = 'backhit';
        hit.onclick = function () { closeList(); post('/back'); };
        d.body.appendChild(hit);
        d.addEventListener('keydown', onKey);
        d.addEventListener('click', function (e) { if (e.target === d.body || e.target === d.documentElement) closeList(); });
    };
    document.addEventListener('keydown', onKey);
    var box = document.getElementById('patch');
    presets.forEach(function (p) {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = p[0];
        b.onclick = function () { box.value = JSON.stringify(p[1], null, 2); };
        document.getElementById('presets').appendChild(b);
    });
    document.getElementById('form').onsubmit = function (e) {
        e.preventDefault();
        var body;
        try { body = JSON.parse(box.value); } catch (err) { bar.textContent = 'not JSON: ' + err.message; return; }
        post('/patch', { feature: body.feature, patch: body.patch });
    };
    draw(first);
}

function arg(argv, name) {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
}

/* -> { preview, server }, listening on 127.0.0.1 */
function start(argv) {
    const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
    const statePath = arg(argv, '--state');
    let state = render.EXAMPLE_STATE;
    if (statePath) {
        const j = read(statePath);
        state = j.state || j;
    }
    const fonts = arg(argv, '--fonts');
    const missing = fonts ? FONT_FILES.filter((f) => !fs.existsSync(path.join(fonts, f))) : [];
    if (missing.length) throw new Error(`preview: no ${missing.join(' or ')} in ${fonts}`);
    const desc = layouts.read(arg(argv, '--layout') || layouts.SHIPPED);
    const preview = new Preview({
        state,
        fonts,
        ui: desc.ui,
        appDesc: read(path.join(PKG, 'rhmiData/application.json')),
        layout: render.parseLayout(desc.xml),
        texts: read(path.join(PKG, 'rhmiData/variantGroups/Common/texts/en_GB.json'))
    });
    const server = serve(preview, { fonts });
    const port = arg(argv, '--port') !== undefined ? Number(arg(argv, '--port')) : DEFAULT_PORT;
    return new Promise((resolve, reject) => {
        server.once('error', (e) => reject(e.code === 'EADDRINUSE'
            ? new Error(`preview: port ${port} is in use (another preview?): stop it, or pick --port N`) : e));
        server.listen(port, '127.0.0.1', () => resolve({ preview, server }));
    });
}

/* stops the server taking requests, and the session (a browser's open keep-alive connection is not waited for) */
async function close(p) {
    p.server.close();
    await p.preview.stop();
}

module.exports = { Preview, serve, start, close, DEFAULT_PORT };

if (require.main === module) {
    start(process.argv.slice(2)).then((p) => {
        console.log(`preview: http://127.0.0.1:${p.server.address().port}/`);
        const quit = () => close(p).then(() => process.exit(0), () => process.exit(1));
        process.once('SIGINT', quit);
        process.once('SIGTERM', quit);
    }).catch((e) => { console.error(e.stack || e); process.exit(1); });
}
