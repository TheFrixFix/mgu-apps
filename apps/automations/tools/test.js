// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Runs the app's modules against the fake SDK (built from the shipped
 * uiDescription.json) and a fake backend socket. Node 8 or later.
 *
 *   node tools/test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { FakeBackend, fakeSdk } = require('./fakes.js');

const HERE = path.join(__dirname, '..');
const PKG = path.join(HERE, 'package');
const UI = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/uiDescriptions/ID7/uiDescription.json'), 'utf8'));
const XML = fs.readFileSync(path.join(PKG, 'rhmiData/uiDescriptions/ID7/application.xml'), 'utf8');
const APPDESC = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/application.json'), 'utf8'));
const MANIFEST = JSON.parse(fs.readFileSync(path.join(HERE, 'mgu-app.json'), 'utf8'));
const SOCK = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'auto-')), 'ctl.sock');
process.env.AUTOMATIONS_SOCKET = SOCK;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms) {
    const end = Date.now() + (ms || 1500);
    while (Date.now() < end) {
        if (fn()) return;
        await wait(10);
    }
    assert.fail(`timed out: ${what}`);
}
let passed = 0;
function ok(msg) { passed++; console.log(`ok   ${msg}`); }

function staticChecks() {
    const c = UI.containers['1'];
    const ids = (XML.match(/<component id="(\d+)" type="(\w+)"/g) || []).map((s) => s.match(/id="(\d+)" type="(\w+)"/).slice(1).join(' '));
    assert.deepStrictEqual(ids, Object.keys(c.components).map((id) => `${id} ${c.components[id].type}`), 'xml and uiDescription agree');
    assert.deepStrictEqual(Object.keys(c.components).map((id) => c.components[id].name),
        ['autoTitle', 'autoMaster', 'autoMasterStatus', 'autoHeadWheel', 'autoRoller', 'autoRollerStatus', 'autoRollerAccel']);
    assert(/id="23" type="dropDownMenu" widget="LT_DropDownMenu_1Row_2Col3070">\s*<property id="2" value="1"\/>\s*<property id="3" value="3"\/>/.test(XML),
        'acceleration: the native drop-down (as in Waze on cluster), visible and focusable');
    const dd = c.components['23'];
    assert.deepStrictEqual([dd.cells.HeaderText.value, dd.rows.map((r) => r.ItemText.value), dd.cells.SelectedItem.value, dd.properties.Enabled.value],
        ['Volume acceleration', ['Off', 'Low', 'Medium', 'High'], 2, 0], 'items in ACCEL_LEVELS order, Medium shown, greyed until a state');
    assert(/id="11" type="checkBox" widget="LT_CheckBox_1Row"/.test(XML), 'master checkbox first');
    assert(/id="12" type="label" widget="LT_Label_1Row">\s*<property id="2" value="0"\/>/.test(XML), 'master status hidden at start');
    assert(/id="21" type="checkBox" widget="LT_CheckBox_1Row"/.test(XML));
    assert(/id="20" type="label" widget="LT_Label_Header_1Row">\s*<property id="2" value="1"\/>\s*<property id="3" value="0"\/>/.test(XML), 'header unfocusable');
    const ep = APPDESC.application.entryPoints[0];
    const texts = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/variantGroups/Common/texts/en_GB.json'), 'utf8'));
    assert.strictEqual(texts[ep.textId], 'Automations', 'app list name');
    assert(fs.existsSync(path.join(PKG, 'rhmiData/variantGroups/Common/images', ep.icon)), 'entry icon exists');
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.name, MANIFEST.id);
    assert.strictEqual(pkg.version, MANIFEST.version);
    ok('UI description: master checkbox and its hidden status row first, then header, roller checkbox, status line, "Volume acceleration" drop-down (Off/Low/Medium/High); entry point "Automations" with icon');
}

async function main() {
    staticChecks();
    const sdk = fakeSdk(UI, APPDESC);
    const load = Module._load;
    Module._load = function (request, parent, isMain) {
        return sdk.modules[request] || load.call(this, request, parent, isMain);
    };
    const exits = [];
    process.exit = (code) => { exits.push(code); };

    require(path.join(HERE, MANIFEST.modules[0]));
    const roller = sdk.byName.autoRoller;
    const status = sdk.byName.autoRollerStatus;
    await until('page set up', () => sdk.entryPoints[0].availability === 'ENABLED');
    assert.deepStrictEqual(sdk.rhmi.mapped, [[APPDESC.application.entryPoints[0].uuid, 'ST_OnlineApps_Automations']]);
    ok('entry point mapped to the page and ENABLED');

    // 1. no backend -> greyed, status says so
    await wait(50);
    assert.strictEqual(roller.enabled, false);
    assert.strictEqual(roller.checked(), false);
    assert.strictEqual(status.text(), 'Automations service not running');
    assert.strictEqual(status.visible, true);
    const accel = sdk.byName.autoRollerAccel;
    assert.strictEqual(accel.enabled, false, 'drop-down greyed without a backend');
    roller.press();
    await wait(30);
    assert.strictEqual(roller.checked(), false, 'a press while greyed is written back');
    ok('no backend: checkbox greyed and unticked, status "Automations service not running"');

    // 2. backend appears (reconnect within 2 s) with enabled=true active
    const be = new FakeBackend(SOCK, { version: 1, rollerRemap: { enabled: true, status: 'active', detail: '' } });
    await be.listen();
    const t0 = Date.now();
    await until('connected and ticked', () => roller.enabled && roller.checked(), 2600);
    const dt = Date.now() - t0;
    assert.strictEqual(status.visible, false);
    ok(`backend started later: connected after ${dt} ms (retry every 2 s), checkbox enabled and ticked, no status line`);

    // 3. toggle -> correct set line
    await wait(450);
    roller.press();
    await until('set line', () => be.received.some((l) => /"cmd":"set"/.test(l)));
    const set = JSON.parse(be.received.filter((l) => /"cmd":"set"/.test(l))[0]);
    assert.deepStrictEqual([set.cmd, set.feature, set.enabled, typeof set.id], ['set', 'rollerRemap', false, 'number']);
    await until('unticked by state', () => !roller.checked() && be.state.rollerRemap.status === 'off');
    ok(`toggle sends ${JSON.stringify(set)}; the pushed state unticks it`);
    await wait(450);
    roller.press();
    await until('second set', () => be.received.filter((l) => /"cmd":"set"/.test(l)).length === 2);
    assert.strictEqual(JSON.parse(be.received.filter((l) => /"cmd":"set"/.test(l))[1]).enabled, true);
    await until('ticked, starting', () => roller.checked() && status.text() === 'Starting…');
    ok('toggle again sends enabled:true; state starting -> ticked, "Starting…"');

    // 4. each status -> its text
    const cases = [
        [{ enabled: false, status: 'off' }, false, null],
        [{ enabled: true, status: 'starting' }, true, 'Starting…'],
        [{ enabled: true, status: 'active' }, true, null],
        [{ enabled: true, status: 'no-hook' }, true, 'Needs a head-unit restart'],
        [{ enabled: true, status: 'error', detail: 'helper exited 1' }, true, 'Not working']
    ];
    for (const [st, checked, text] of cases) {
        be.push(st);
        await until(`status ${st.status}`, () => roller.checked() === checked &&
            (text === null ? !status.visible : status.visible && status.text() === text));
        assert.strictEqual(roller.enabled, true);
    }
    ok('statuses: off unticked, starting "Starting…", active none, no-hook "Needs a head-unit restart", error "Not working"');

    // 5. a pushed state overrides a tick the HMI flipped itself, refused set keeps state
    be.push({ enabled: true, status: 'active' });
    await wait(450);
    roller.press();
    await until('set sent', () => be.received.filter((l) => /"cmd":"set"/.test(l)).length === 3);
    await until('state back', () => !roller.checked());
    ok('every press sends the opposite of the backend\'s setting; the page follows the backend');

    // 6. backend restart -> greyed, then reconnect
    be.state.rollerRemap = { enabled: true, status: 'active', detail: '' };
    await be.close();
    await until('greyed after close', () => !roller.enabled && status.text() === 'Automations service not running');
    ok('backend gone: greyed again, never shown as off');
    const be2 = new FakeBackend(SOCK, { version: 1, rollerRemap: { enabled: true, status: 'no-hook', detail: '' } });
    await be2.listen();
    await until('reconnected', () => roller.enabled && roller.checked() && status.text() === 'Needs a head-unit restart', 2600);
    ok('backend restart: reconnected within 2 s, shows the new state');

    // 7. bad lines are ignored, page visible sends get
    be2.clients.forEach((s) => s.write('not json\n{"ok":false,"id":99,"error":"unknown feature"}\n'));
    sdk.byName.ST_OnlineApps_Automations.emit('visible', { visible: true });
    await until('get on show', () => be2.received.some((l) => /"cmd":"get"/.test(l)));
    assert.strictEqual(roller.enabled, true);
    assert(sdk.logs.some((l) => /not JSON/.test(l)));
    ok('a line that is not JSON is logged and ignored; showing the page sends get');

    // 7b. volume acceleration drop-down
    assert.strictEqual(accel.enabled, false, 'a backend without acceleration (older) leaves the drop-down greyed');
    be2.push({ enabled: true, status: 'active', acceleration: 'medium', accelerationApplied: 'medium' });
    await until('drop-down enabled, Medium', () => accel.enabled && accel.shown() === 'Volume acceleration: Medium');
    ok('state with acceleration medium: drop-down enabled, shows "Volume acceleration: Medium"');
    accel.pick(3);
    await until('acceleration set', () => be2.received.some((l) => /"acceleration"/.test(l)));
    const aset = JSON.parse(be2.received.filter((l) => /"acceleration"/.test(l))[0]);
    assert.deepStrictEqual([aset.cmd, aset.feature, aset.acceleration, aset.enabled, typeof aset.id], ['set', 'rollerRemap', 'high', undefined, 'number']);
    await until('High from the state', () => be2.state.rollerRemap.acceleration === 'high' && accel.cells.SelectedItem === 3);
    ok(`picking High sends ${JSON.stringify(aset)}; the pushed state keeps High`);
    be2.push({ acceleration: 'low' });
    await until('Low written', () => accel.shown() === 'Volume acceleration: Low');
    ok('a pushed level (changed elsewhere) is written to the drop-down');
    be2.push({ enabled: false, status: 'off' });
    await wait(450);
    accel.pick(0);
    await until('off sent while roller off', () => be2.received.some((l) => /"acceleration":"off"/.test(l)));
    await until('Off shown', () => accel.shown() === 'Volume acceleration: Off' && accel.enabled);
    ok('roller off: the drop-down stays usable (the level is kept for the next start)');
    be2.push({ enabled: true, status: 'active', acceleration: 'medium' });
    await until('medium again', () => accel.shown() === 'Volume acceleration: Medium');

    // 8. master switch
    const master = sdk.byName.autoMaster;
    const mstatus = sdk.byName.autoMasterStatus;
    be2.push({ enabled: true, status: 'active' }, { enabled: true, hookLoaded: true, restartNeeded: false });
    await until('master on, no restart line', () => master.enabled && master.checked() && !mstatus.visible && !status.visible);
    ok('master on and hook loaded: "Automations on" ticked, no restart line');
    await wait(450);
    master.press();
    await until('master set', () => be2.received.some((l) => /"feature":"master"/.test(l)));
    const mset = JSON.parse(be2.received.filter((l) => /"feature":"master"/.test(l))[0]);
    assert.deepStrictEqual([mset.cmd, mset.feature, mset.enabled], ['set', 'master', false]);
    await until('master off view', () => !master.checked() && mstatus.visible &&
        mstatus.text() === 'Fully off after the next head-unit restart' &&
        !roller.enabled && roller.checked() && status.text() === 'Automations are off');
    ok(`master toggle sends ${JSON.stringify(mset)}; off + hook loaded: "Fully off after the next head-unit restart"; roller greyed, keeps its tick, "Automations are off"`);
    const nSet = be2.received.filter((l) => /"feature":"rollerRemap"/.test(l)).length;
    await wait(450);
    roller.press();
    await wait(60);
    assert.strictEqual(be2.received.filter((l) => /"feature":"rollerRemap"/.test(l)).length, nSet, 'no set while master off');
    assert.strictEqual(roller.checked(), true, 'the kept tick is written back');
    ok('a press on the greyed roller sends nothing and the kept tick stays');
    assert.strictEqual(accel.enabled, false, 'drop-down greyed while master is off');
    const nAccel = be2.received.filter((l) => /"acceleration"/.test(l)).length;
    await wait(450);
    accel.pick(1);
    await until('Medium written back', () => accel.shown() === 'Volume acceleration: Medium');
    assert.strictEqual(be2.received.filter((l) => /"acceleration"/.test(l)).length, nAccel, 'no acceleration set while master off');
    ok('master off: the drop-down is greyed; an item picked anyway sends nothing and the kept level is written back');
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: false, restartNeeded: false });
    await until('fully off', () => !mstatus.visible && !roller.enabled && status.text() === 'Automations are off');
    ok('master off after restart (hook not loaded): no restart line');
    await wait(450);
    master.press();
    await until('master on, needs restart', () => master.checked() && mstatus.visible &&
        mstatus.text() === 'Takes effect after the next head-unit restart' && roller.enabled &&
        status.text() === 'Needs a head-unit restart');
    ok('master on, hook not loaded: "Takes effect after the next head-unit restart"; roller enabled again');
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: false, restartNeeded: false });
    await until('off again', () => !roller.enabled);
    be2.clients.forEach((s) => s.write(JSON.stringify({ cmd: 'x' }) + '\n'));
    const refused = await new Promise((resolve) => {
        sdk.holder.app._client.once('reply', resolve);
        sdk.holder.app._client.set('rollerRemap', true);
    });
    assert.deepStrictEqual([refused.ok, refused.error], [false, 'master off']);
    assert(sdk.logs.some((l) => /master off/.test(l)));
    ok('a feature set while master is off is refused "master off" and logged; the page is unchanged');

    // 9. tile tap opens the page; shutdown closes the socket and exits
    const app = sdk.holder.app;
    app.emit("entryPointExecute", APPDESC.application.entryPoints[0].uuid);
    await until("opened", () => sdk.rhmi.opened.length === 1);
    app.emit("shutdown", { reason: "test" });
    await until("exit", () => exits.length === 1);
    await until("socket closed", () => be2.clients.size === 0);
    ok("tile tap opens the page; shutdown closes the socket and exits 0");
    await be2.close();
    console.log(`\n${passed} passed (node ${process.version})`);
    Module._load = load;
    realExit(0);
}

const realExit = process.exit.bind(process);
main().catch((e) => { console.error(`FAIL ${e.stack || e.message}`); realExit(1); });
