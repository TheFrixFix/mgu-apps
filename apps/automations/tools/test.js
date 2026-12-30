// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Runs the app's modules against the fake SDK (built from a layout's
 * uiDescription.json) and a fake backend socket, once per layout: the
 * half-width source (ui/half), which the package ships, then (in a second
 * process, --layout full) the full-width one tools/layout.js derives from
 * it. Run on the car's Node 8.16.2 from the repo root:
 *
 *   node scripts/test-all.js --only app
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { spawnSync } = require('child_process');
const { FakeBackend, fakeSdk } = require('./fakes.js');
const layout = require('./layout.js');

const HERE = path.join(__dirname, '..');
const PKG = path.join(HERE, 'package');
const LAYOUT = process.argv.indexOf('--layout') >= 0 ? process.argv[process.argv.indexOf('--layout') + 1] : 'half';
const HALF = LAYOUT === 'half';
const { ui: UI, xml: XML } = layout.read(LAYOUT);

/* Each row's help and the live texts, as the pane shows them at half width; a line starting "• " is a bullet. */
const HELP = {
    master: 'Turns all automations on or off.\nSettings are kept.',
    mode: '• Fixed: moves to your saved exit position.\n• Automatic: slides back by the configured distance.',
    save: 'Saves the current seat position as the exit position. Only used with Fixed.',
    allAxes: 'Saves the backrest and seat angles in addition to fore-aft and height.',
    moveBack: 'How far the seat slides back with Automatic.',
    rearBlock: 'When on, easy exit isn\'t triggered while a rear passenger is detected.',
    retDriver: '• On: the seat returns even if it was moved while in exit position.\n' +
        '• Off: the seat doesn\'t return if it was moved while in exit position.\n• A profile change cancels it.',
    retPassenger: '• On: the seat returns even if it was moved while in exit position.\n' +
        '• Off: the seat doesn\'t return if it was moved while in exit position.',
    roller: 'Remaps the roller on the right side of the steering wheel to change the volume instead of scrolling lists.\n' +
        'Needs a head-unit restart: hold the volume knob for 30 s after enabling.',
    stepsEntry: 'How a roller click becomes volume steps: pick one of nine ways on the next page, each with its own help.',
    stepModes: [
        'One volume step per click at any speed, like the volume knob.',
        'One step per click; a fast turn takes 2 per click, at most 2 up or 3 down at once.',
        'One step per click; a fast turn takes 2 per click, at most 3 up or 4 down at once.',
        'Two volume steps per click at any speed, about a short press of the volume buttons.',
        'Two steps per click; a fast turn takes 3 per click, at most 3 up or 4 down at once.',
        'A click after a pause of 250 ms or a change of direction is 1 step, like a tap on the volume buttons; the others 2 each, like holding them.',
        'A click after a pause of 400 ms or a change of direction is 1 step, like a tap on the volume buttons; the others 2 each, like holding them.',
        'A click after a pause of 600 ms or a change of direction is 1 step, like a tap on the volume buttons; the others 2 each, like holding them.',
        'Clicks give 1, 2, 1, 2 … steps: 3 for 2 clicks. A turn starts with 1 after a pause of 0.3 s or a change of direction.'
    ],
    press: 'Remap a press of the roller to mute/unmute audio. Same as pressing the volume knob. Roller will no longer select in the instrument cluster\'s lists.'
};
/* The roller steps rows: [row, mode sent in steps, label shown] in item order. */
const STEP_ROWS = [
    [0, '1', '1 step'],
    [1, '1-low', '1 step, Low acceleration'],
    [2, '1-medium', '1 step, Medium acceleration'],
    [3, '2', '2 steps'],
    [4, '2-accel', '2 steps, with acceleration'],
    [5, 'button-250', 'Button-like, 250 ms'],
    [6, 'button-400', 'Button-like, 400 ms'],
    [7, 'button-600', 'Button-like, 600 ms'],
    [8, '1.5', '1.5 steps']
];
/* The short form after "Roller steps ·" in the wheel page's entry row, in STEP_ROWS order. */
const STEP_SHORT = ['1 step', '1 step, Low', '1 step, Medium', '2 steps', '2 steps, accel.',
    'Button 250 ms', 'Button 400 ms', 'Button 600 ms', '1.5 steps'];

/* The live texts above the help, "! " where they are bad. */
const NO_SERVICE_PANE = '! The Automations service isn\'t running. Install it from the Store, then restart.';
const MASTER_OFF_PANE = 'Automations are off.';
const LIVE = {
    newer: '! Needs a newer Automations service.',
    untick: 'Tick to enable easy exit on this seat.',
    readyDriver: '• Moves back when you switch off.\n• Returns when you buckle up or switch on.',
    readyPassenger: '• Moves back when the passenger unbuckles at a standstill.\n• Returns when they buckle up with the door shut.',
    exiting: 'The seat switch stops it.',
    returning: 'The seat switch or opening the door stops it.',
    error: '! The service reported an error. A head-unit restart may help.',
    blocked: '! Rear passenger detected. Untick "Not with rear passengers" to move anyway.',
    rearDriver: 'Stopped: a rear passenger was detected. Returns when you buckle up or switch on.',
    rearPassenger: 'Stopped: a rear passenger was detected. Returns when the passenger buckles up.',
    standstill: 'Returns at the next standstill.',
    door: 'Returns when the door shuts.',
    buckle: 'Unbuckle and buckle again to return.',
    fault: '! The seat failed to move three times. Clears at the next switch-on.',
    comfort: '! IterioDev Comfort\'s easy exit (Seats app) is on. Switch it off there.',
    noHook: '! Restart the head unit to start the roller remap.',
    rollerError: '! The roller helper failed. A head-unit restart may help.',
    masterOn: 'The roller remap starts after the next head-unit restart.',
    nothingSaved: 'Nothing saved yet: save a position to use Fixed.'
};
/* a pane's text: the live text above the help */
const pane = (liveText, help) => [liveText, help].filter(Boolean).join('\n');
const APPDESC = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/application.json'), 'utf8'));
const MANIFEST = JSON.parse(fs.readFileSync(path.join(HERE, 'mgu-app.json'), 'utf8'));
const SOCK = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'auto-')), 'ctl.sock');
process.env.AUTOMATIONS_SOCKET = SOCK;
/* the file log goes to the test's folder, never /tmp/luca_automations.log */
const LOGDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-log-'));
process.env.AUTOMATIONS_LOG = path.join(LOGDIR, 'app.log');
/* A short press dedupe and backend retry, so the test needn't wait out the
 * real 400 ms and 2 s; realTimingCheck() keeps the real values tested. */
const DEDUPE_MS = 20;
const RECONNECT_MS = 50;
process.env.AUTOMATIONS_PRESS_DEDUPE_MS = String(DEDUPE_MS);
process.env.AUTOMATIONS_RECONNECT_MS = String(RECONNECT_MS);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/* lets the last press's dedupe window pass, so the next press is taken */
const pastDedupe = () => wait(DEDUPE_MS + 10);
async function until(what, fn, ms) {
    const end = Date.now() + (ms || 1500);
    while (Date.now() < end) {
        if (fn()) return;
        await wait(10);
    }
    assert.fail(`timed out: ${what}`);
}
let passed = 0;
let lastOk = '';   // the suite stops at its first failure: the last line says it failed after this step
function ok(msg) { passed++; lastOk = msg; console.log(`ok   ${msg}`); }

/* The page a state's name names, with its rows in the layout's order. */
function pageOf(stateName) {
    const id = Object.keys(UI.containers).find((k) => UI.containers[k].name === stateName);
    assert(id, `a page ${stateName}`);
    return { id, desc: UI.containers[id] };
}

/* a setting with choices: a value list, which opens in place, at half width; a drop-down at full width */
const CHOICES = HALF ? 'valueList' : 'dropDownMenu';

/* A row as the description starts it: "<type> <widget> <visible>/<focus> <text>[: items] [ticked]". */
function rowLine(desc, id) {
    const c = desc.components[id];
    const m = new RegExp(`<component id="${id}" type="${c.type}"(?: widget="(\\w+)")?>\\s*(?:<property id="2" value="(\\d)"\\/>\\s*<property id="3" value="(\\d)"\\/>)?`).exec(XML);
    assert(m, `component ${id} (${c.name}) in application.xml`);
    if (c.type === 'title') return `title ${c.rows[0].Text.value}`;
    const text = c.type === CHOICES ? `${c.cells.HeaderText.value}: ${c.rows.map((r) => r.ItemText.value).join('/')}` : c.rows[0].Text.value;
    const tick = c.type === 'checkBox' ? (c.rows[0].eParam_RowSelected.value ? ' ticked' : ' unticked') : '';
    return `${c.name} ${m[1]} ${m[2]}/${m[3]} ${text}${tick}`;
}

function staticChecks() {
    const ids = (XML.match(/<component id="(\d+)" type="(\w+)"/g) || []).map((s) => s.match(/id="(\d+)" type="(\w+)"/).slice(1).join(' '));
    const all = [].concat(...Object.keys(UI.containers).map((k) => Object.keys(UI.containers[k].components)
        .map((id) => `${id} ${UI.containers[k].components[id].type}`)));
    assert.deepStrictEqual(ids.slice().sort(), all.slice().sort(), 'xml and uiDescription agree');
    assert.deepStrictEqual(Object.keys(UI.containers).map((k) => UI.containers[k].name), ['ST_OnlineApps_Automations',
        'ST_OnlineApps_AutomationsDriver', 'ST_OnlineApps_AutomationsPassenger', 'ST_OnlineApps_AutomationsWheel',
        'ST_OnlineApps_AutomationsRollerSteps'], 'five pages, no Easy exit page');
    const rowsOf = (name) => {
        const p = pageOf(name);
        return Object.keys(p.desc.components).filter((id) => p.desc.components[id].type !== 'preview').map((id) => rowLine(p.desc, id));
    };
    const ddWidget = HALF ? 'LT_ValueList_Regular' : 'LT_DropDownMenu_1Row_2Col3070';
    assert.deepStrictEqual(rowsOf('ST_OnlineApps_Automations'), [
        'title SID_AUTO_TITLE',
        'autoMaster LT_CheckBox_1Row 1/3 Automations on unticked',
        'autoMasterStatus LT_Label_1Row 0/0 ',
        'autoDriverSeat LT_Button_1Row 1/3 Driver seat',
        'autoPassengerSeat LT_Button_1Row 1/3 Passenger seat',
        'autoWheel LT_Button_1Row 1/3 Steering wheel'
    ], 'the main page: the master switch, its hidden restart line, one entry row per place');
    const seatRows = (n) => [
        `${n.head} LT_Label_Header_1Row 1/0 Easy exit`,
        `${n.on} LT_CheckBox_1Row 1/3 Easy exit unticked`,
        `${n.mode} ${ddWidget} 1/3 Exit position: Fixed/Automatic`,
        `${n.save} LT_Button_1Row 1/3 ${HALF ? 'Save as exit position' : 'Save current position as exit position'}`,
        `${n.saved} LT_Label_1Row 0/0 `,
        `${n.all} LT_CheckBox_1Row 1/3 Save all axes unticked`,
        `${n.back} ${ddWidget} 1/3 Auto move distance: A little/Medium/Max`,
        `${n.rear} LT_CheckBox_1Row 1/3 ${HALF ? 'Not with rear passengers' : 'Disabled with rear passengers'} ticked`,
        `${n.ret} LT_CheckBox_1Row 1/3 ${HALF ? 'Return even if moved' : 'Return even if the seat was moved'} ticked`
    ];
    assert.deepStrictEqual(rowsOf('ST_OnlineApps_AutomationsDriver'), ['title SID_AUTO_DRIVER_TITLE'].concat(seatRows({ head: 'autoEeHead',
        on: 'autoEeOn', mode: 'autoEeMode', save: 'autoEeSave', saved: 'autoEeSaved', all: 'autoEeAllAxes', back: 'autoEeMoveBack',
        rear: 'autoEeRearBlock', ret: 'autoEeReturnIfMoved' })), 'the Driver seat page: the Easy exit header and every row of the seat');
    assert.deepStrictEqual(rowsOf('ST_OnlineApps_AutomationsPassenger'), ['title SID_AUTO_PASSENGER_TITLE'].concat(seatRows({
        head: 'autoEePassengerHead', on: 'autoEePassenger', mode: 'autoEePassengerMode', save: 'autoEePassengerSave',
        saved: 'autoEePassengerSaved', all: 'autoEePassengerAllAxes', back: 'autoEePassengerBack', rear: 'autoEePassengerRearBlock',
        ret: 'autoEePassengerReturnIfMoved' })), 'the Passenger seat page: the same rows, its own');
    assert.deepStrictEqual(rowsOf('ST_OnlineApps_AutomationsWheel'), [
        'title SID_AUTO_WHEEL_TITLE',
        'autoHeadRoller LT_Label_Header_1Row 1/0 Roller remap',
        `autoRoller LT_CheckBox_1Row 1/3 ${HALF ? 'Roller for volume' : 'Roller controls volume'} unticked`,
        'autoRollerStepsEntry LT_Button_1Row 1/3 Roller steps',
        'autoRollerPress LT_CheckBox_1Row 1/3 Roller press mutes unticked'
    ], 'the Steering wheel page: the Roller remap header, the roller, the Roller steps entry row and the press');
    assert.deepStrictEqual(rowsOf('ST_OnlineApps_AutomationsRollerSteps'), ['title SID_AUTO_ROLLER_STEPS_TITLE'].concat(
        STEP_ROWS.map(([row, , label]) => `autoRollerStep${row} LT_CheckBox_1Row 1/3 ${label} ${row === 1 ? 'ticked' : 'unticked'}`)),
        'the Roller steps page: nine checkbox rows in STEPS order, 1-low ticked at the start');
    const stateWidget = HALF ? 'LT_State_Regular_ContentHidden' : 'LT_State_Wide';
    assert(new RegExp(`<container id="1" type="state" widget="${stateWidget}">`).test(XML), `the main page is ${stateWidget}`);
    [['ST_OnlineApps_AutomationsDriver', 1], ['ST_OnlineApps_AutomationsPassenger', 1], ['ST_OnlineApps_AutomationsWheel', 1],
        ['ST_OnlineApps_AutomationsRollerSteps', 4]].forEach(([name, parent]) => {
        const p = pageOf(name);
        assert.strictEqual(p.desc.properties.ParentState.value, parent, `${name}: a child of page ${parent}`);
        assert(new RegExp(`<container id="${p.id}" type="state" widget="${stateWidget}">\\s*<property id="9" value="${parent}"\\/>`).test(XML),
            `${name}: ${stateWidget}, its parent in the layout too`);
    });
    paneChecks();
    Object.keys(UI.containers).forEach((k) => Object.keys(UI.containers[k].components).forEach((id) => {
        const c = UI.containers[k].components[id];
        if (c.type === 'checkBox' || c.type === CHOICES) assert.strictEqual(c.properties.Enabled.value, 0, `${c.name}: greyed until a state`);
        /* a value list's item: the text in the open list first (the HMI adds the item with it), then the same text
         * as the closed row's value, which stays empty without it; the HMI creates a list with more than five
         * items with no rows at all, so it takes five items at most (confirmed in the emulator) */
        if (c.type === 'valueList') {
            assert(c.rows.length >= 2 && c.rows.length <= 5, `${c.name}: ${c.rows.length} items`);
            c.rows.forEach((r) => {
                assert.deepStrictEqual(Object.keys(r), ['ItemText', 'ItemSelectionText'], `${c.name}: an item's cells, in order`);
                assert.deepStrictEqual(r.ItemSelectionText, r.ItemText, `${c.name}: the closed row's value is the choice's text`);
            });
        } else if (c.type === 'dropDownMenu') {
            c.rows.forEach((r) => assert.deepStrictEqual(Object.keys(r), ['ItemText'], `${c.name}: a drop-down's item has one text`));
        }
    }));
    const stepsPage = pageOf('ST_OnlineApps_AutomationsRollerSteps').desc.components;
    STEP_ROWS.forEach(([row, , label]) => {
        const c = stepsPage[String(82 + row)];
        assert.strictEqual(c.name, `autoRollerStep${row}`, `step row ${row}`);
        assert.strictEqual(c.rows[0].Text.value, label, `step row ${row} label`);
        assert.strictEqual(c.rows[0].eParam_RowSelected.value, row === 1, `step row ${row}: 1-low ticked at the start`);
    });
    ['en_GB', 'en_US', 'de_DE'].forEach((l) => {
        const t = JSON.parse(fs.readFileSync(path.join(PKG, `rhmiData/variantGroups/Common/texts/${l}.json`), 'utf8'));
        ['SID_AUTO_TITLE', 'SID_AUTO_DRIVER_TITLE', 'SID_AUTO_PASSENGER_TITLE', 'SID_AUTO_WHEEL_TITLE',
            'SID_AUTO_ROLLER_STEPS_TITLE'].forEach((s) => assert(t[s], `${l}: ${s}`));
    });
    const en = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/variantGroups/Common/texts/en_GB.json'), 'utf8'));
    assert.deepStrictEqual([en.SID_AUTO_DRIVER_TITLE, en.SID_AUTO_PASSENGER_TITLE, en.SID_AUTO_WHEEL_TITLE, en.SID_AUTO_ROLLER_STEPS_TITLE],
        ['Driver seat', 'Passenger seat', 'Steering wheel', 'Roller steps'], 'each page titled as its entry row');
    const ep = APPDESC.application.entryPoints[0];
    const texts = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/variantGroups/Common/texts/en_GB.json'), 'utf8'));
    assert.strictEqual(texts[ep.textId], 'Automations', 'app list name');
    assert(fs.existsSync(path.join(PKG, 'rhmiData/variantGroups/Common/images', ep.icon)), 'entry icon exists');
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.name, MANIFEST.id);
    assert.strictEqual(pkg.version, MANIFEST.version);
    manifestChecks(pkg);
    ok(`UI description (${HALF ? 'half width: short labels, value lists' : 'full width: long labels, drop-downs'}): ` +
        'the main page (Automations on, its hidden restart line, Driver seat, Passenger seat, Steering wheel); ' +
        'the two seat pages (Easy exit header and every row of that seat, each its own); the Steering wheel page (Roller remap header) ' +
        'and its child, the Roller steps page (nine checkbox rows in STEPS order); every value list at most five items; ' +
        'entry point "Automations" with icon');
}

/* Half width: each focusable row names its own one-text preview (property 4, "<row>Pane") in its page's pane, but
 * the main page's entry rows, which name the page they open (the HMI's state preview: a child of the row's page).
 * Headers and hidden lines name none. No drop-down there: the HMI refuses one that names a preview.
 * Full width: no pane and no preview anywhere. */
const ENTRY_PAGES = { autoDriverSeat: 'ST_OnlineApps_AutomationsDriver', autoPassengerSeat: 'ST_OnlineApps_AutomationsPassenger',
    autoWheel: 'ST_OnlineApps_AutomationsWheel' };
function paneChecks() {
    const groups = XML.match(/<layoutGroup id="\d+" name="ContentPreview">/g) || [];
    if (!HALF) {
        assert.strictEqual(groups.length, 0, 'full width: no pane');
        assert(!/<property id="4" /.test(XML), 'full width: no row names a preview');
        Object.keys(UI.containers).forEach((k) => Object.keys(UI.containers[k].components).forEach((id) => {
            const c = UI.containers[k].components[id];
            assert(c.type !== 'preview' && !(c.properties && c.properties.Preview), `full width: ${c.name} has no preview`);
        }));
        ok('full width: no pane, no preview, no row names one');
        return;
    }
    assert.strictEqual(groups.length, 5, 'a pane on each of the five pages');
    let rows = 0;
    let entries = 0;
    let lists = 0;
    Object.keys(UI.containers).forEach((k) => {
        const comps = UI.containers[k].components;
        const body = new RegExp(`<container id="${k}" [^>]*>([\\s\\S]*?)</container>`).exec(XML)[1];
        const paneIds = (/<layoutGroup id="\d+" name="ContentPreview">([\s\S]*?)<\/layoutGroup>/.exec(body)[1]
            .match(/<component id="\d+" type="preview" widget="LT_PreviewTable_1Text"\/>/g) || []).map((s) => s.match(/\d+/)[0]);
        const named = [];
        Object.keys(comps).forEach((id) => {
            const c = comps[id];
            const focus = c.properties && c.properties.Focusable && c.properties.Focusable.value;
            const prev = c.properties && c.properties.Preview && c.properties.Preview.value;
            if (c.type === 'preview' || c.type === 'title') return;
            if (!focus) {
                assert(!prev, `${c.name}: takes no focus, so names no preview`);
                return;
            }
            if (ENTRY_PAGES[c.name]) {
                const sub = UI.containers[String(prev)];
                assert(sub && sub.name === ENTRY_PAGES[c.name], `${c.name}: names the page it opens, ${ENTRY_PAGES[c.name]}`);
                assert(new RegExp(`<container id="${prev}" [^>]*>\\s*<property id="9" value="${k}"\\/>`).test(XML),
                    `${sub.name}: a child of ${UI.containers[k].name}, as a state preview needs`);
                assert(new RegExp(`<component id="${id}" [^>]*>(?:(?!</component>)[\\s\\S])*<property id="4" value="${prev}"\\/>`).test(body),
                    `${c.name}: property 4 in the layout too`);
                assert(!Object.keys(comps).some((i) => comps[i].name === `${c.name}Pane`), `${c.name}: no preview of its own`);
                entries++;
                return;
            }
            assert(c.type !== 'dropDownMenu', `${c.name}: no drop-down at half width`);
            if (c.type === 'valueList') lists++;
            const p = comps[String(prev)];
            assert(p && p.type === 'preview' && p.name === `${c.name}Pane`, `${c.name}: names its own preview ${c.name}Pane in its page`);
            assert(new RegExp(`<component id="${id}" [^>]*>(?:(?!</component>)[\\s\\S])*<property id="4" value="${prev}"\\/>`).test(body),
                `${c.name}: property 4 in the layout too`);
            assert.deepStrictEqual(p.rows.map((r) => Object.keys(r)), [['Description']], `${p.name}: one text`);
            named.push(String(prev));
            rows++;
        });
        assert.deepStrictEqual(named.sort(), paneIds.slice().sort(), `${UI.containers[k].name}: one preview per focusable row, all in its pane`);
    });
    assert.strictEqual(entries, 3, 'the three entry rows');
    assert.strictEqual(lists, 4, 'the four value lists');
    ok(`half width: each page is LT_State_Regular_ContentHidden with a pane; each of ${rows} focusable rows, value lists too, names its own ` +
        'one-text preview (property 4), and each entry row the page it opens (a child of the main page) and no preview of its own; ' +
        'the headers and hidden lines name none');
}

/* OnlineApp.start() (oap-sdk 4.20.2, the unit's donor) builds these proxies
 * before 'initialized'. The unit copies an interface file into the app's
 * someipInterfaces/ only for what the manifest declares, so one it lacks
 * either hangs the start (AppBookmarks, PrivateEntryPoint, WakeUpOnDemand:
 * 0.1.2) or fails it (Provisioning: 0.1.4, ENOENT on its .json); Vehicle and
 * EnvironmentalInformation (CurrentVehicleUnits) only log errors. Issue 12.
 * The manifest matches robertn_waze_cluster's, which runs on the car. */
function manifestChecks(pkg) {
    const proxies = JSON.parse(fs.readFileSync(path.join(PKG, 'manifest.json'), 'utf8')).proxies;
    const P = 'de.bmw.infotainment.telematic.oap.';
    const want = {
        [P + 'AppBookmarks']: { instances: ['${userId}'], methods: ['registerBookmark'] },
        [P + 'PrivateEntryPoint']: { instances: ['${userId}'], methods: ['registerEntryPoint', 'unregisterEntryPoint', 'setSelected', 'setAvailability'] },
        [P + 'WakeUpOnDemand']: { instances: ['${userId}'], methods: ['registerParticipant', 'unregisterParticipant'] },
        [P + 'WodControl']: { instances: '${userId}', methods: ['offerService', 'stopOfferingService'] },
        'de.bmw.infotainment.telematic.provisioning.Provisioning': { instances: '1', broadcasts: ['provisioningDataJSON'], methods: ['getValueJSON', 'setFilterForProvisioningData'] },
        'de.bmw.infotainment.vehicle.Vehicle': '*',
        'de.bmw.infrastructure.EnvironmentalInformation': '*'
    };
    Object.keys(want).forEach((k) => assert.deepStrictEqual(proxies[k], want[k], `manifest proxy ${k}`));
    const acl = JSON.parse(fs.readFileSync(path.join(PKG, 'permissions.json'), 'utf8')).masterAccessTable;
    [[P + 'appstart', 'de/bmw/infotainment/telematic/oap/appstart/AppStart'],
        [P + 'privateEntryPoint_${APPNAME}', 'de/bmw/infotainment/telematic/oap/privateentrypoint/PrivateEntryPoint']].forEach(([d, i]) => {
        const e = acl.find((x) => x.domain === d);
        assert(e && e.interfaceName === i && e.uid === '${APPNAME}' && e.defaultConsumerPermission === 'YES', `ACL ${d}`);
    });
    const s = pkg.oapAppSettings;
    assert(s.cpuLimit >= 20, 'cpuLimit >= 20');
    assert(s.memoryThresholdKB >= 102400, 'memoryThresholdKB >= 102400 (V8 heap = this / 1024 MB)');
    assert(pkg.files.indexOf('npm-shrinkwrap.json') >= 0, 'shrinkwrap shipped');
    const shrink = JSON.parse(fs.readFileSync(path.join(PKG, 'npm-shrinkwrap.json'), 'utf8'));
    assert.strictEqual(shrink.version, MANIFEST.version);
    assert.strictEqual(APPDESC.application.version, MANIFEST.version);
    assert.strictEqual(MANIFEST.modules[0], 'src/main.js', 'main.js first');
    assert(MANIFEST.modules.indexOf('src/filelog.js') > 0, 'filelog.js linked');
    ok('manifest names every proxy OnlineApp.start() builds (AppBookmarks, PrivateEntryPoint, WakeUpOnDemand, Provisioning, Vehicle, EnvironmentalInformation) and WodControl; ACL appstart and privateEntryPoint; cpuLimit ' + s.cpuLimit + ', memoryThresholdKB ' + s.memoryThresholdKB);
}

/* Loads src/app.js afresh against a new fake SDK and starts one app. */
function startApp(opts) {
    Object.keys(require.cache).filter((k) => k.indexOf(path.join(HERE, 'src') + path.sep) === 0)
        .forEach((k) => { delete require.cache[k]; });
    const sdk = fakeSdk(UI, APPDESC, opts);
    Module._load = function (request, parent, isMain) {
        return sdk.modules[request] || realLoad.call(this, request, parent, isMain);
    };
    const { AutomationsApp } = require(path.join(HERE, 'src/app.js'));
    const app = new AutomationsApp();
    app.start();
    return { sdk, app };
}

async function startScenarios() {
    const uuid = APPDESC.application.entryPoints[0].uuid;
    const fg = startApp({ startReason: 'ENTRY_POINT', lastUuid: uuid });
    await until('foreground: page opened', () => fg.sdk.rhmi.opened.length === 1);
    assert.deepStrictEqual(fg.sdk.calls, ['registerActive', 'initialized', 'registerActive', 'registerHmiVisible', `openEntryState ${uuid}`]);
    fg.app._client.stop();
    ok('foreground start (ENTRY_POINT): registerActive before initialized(), then visible reported and the last-executed entry point opened');
    const bg = startApp({});
    await until('background: ENABLED', () => bg.sdk.entryPoints[0].availability === 'ENABLED');
    await wait(50);
    assert.deepStrictEqual(bg.sdk.calls, ['initialized']);
    assert.strictEqual(bg.sdk.rhmi.opened.length, 0);
    bg.app._client.stop();
    ok('background start (no reason): no registerActive, no visible report, no page opened');
    const first = startApp({ startReason: 'ENTRY_POINT' });
    await until('first start: page opened', () => first.sdk.rhmi.opened.length === 1);
    assert.deepStrictEqual(first.sdk.rhmi.opened, [uuid]);
    first.app._client.stop();
    ok('foreground start with no last-executed entry point (first start): opens our own entry point');
}

/* The car's values: with the test's environment variables unset, a press is
 * taken once per 400 ms (timed) and the backend retry is set to 2 s (not waited out). */
async function realTimingCheck() {
    const saved = [process.env.AUTOMATIONS_PRESS_DEDUPE_MS, process.env.AUTOMATIONS_RECONNECT_MS];
    delete process.env.AUTOMATIONS_PRESS_DEDUPE_MS;
    delete process.env.AUTOMATIONS_RECONNECT_MS;
    const { sdk, app } = startApp({});
    [process.env.AUTOMATIONS_PRESS_DEDUPE_MS, process.env.AUTOMATIONS_RECONNECT_MS] = saved;
    assert.strictEqual(app._client.reconnectMs, 2000, 'the backend is retried every 2 s');
    await until('page set up', () => sdk.entryPoints[0].availability === 'ENABLED');
    const taken = () => sdk.logs.filter((l) => /autoRoller pressed while unavailable/.test(l)).length;
    const t0 = Date.now();
    sdk.byName.autoRoller.press();
    sdk.byName.autoRoller.press();
    assert.strictEqual(taken(), 1, 'a second press at once is the same press');
    await wait(200);
    const at = Date.now() - t0;
    sdk.byName.autoRoller.press();
    /* a stalled event loop may have let the window pass: then this press is the one taken below */
    assert.strictEqual(taken(), at < 400 ? 1 : 2, `one ${at} ms later is too`);
    await wait(Math.max(0, 410 - (Date.now() - t0)));
    sdk.byName.autoRoller.press();
    assert.strictEqual(taken(), 2, 'one 400 ms after the first is taken');
    app._client.stop();
    ok('the car\'s values: a press is taken once per 400 ms, and the backend is retried every 2 s');
}

async function filelogChecks(mainLog) {
    const text = fs.readFileSync(mainLog, 'utf8');
    assert(/automations \S+ start pid \d+ argv /.test(text), 'start line');
    assert(/info initialized/.test(text) && /page set up/.test(text) && /ENABLED/.test(text) && /page opened/.test(text) && /visible/.test(text), 'milestones');
    assert(/set rollerRemap/.test(text), 'the SDK logger\'s lines are copied');
    ok('file log (AUTOMATIONS_LOG): start line, milestones and the SDK logger\'s lines');

    const filelog = require(path.join(HERE, 'src/filelog.js'));
    const file = path.join(LOGDIR, 'cap.log');
    const lines = [];
    const fake = { info: (m) => lines.push(m), warn: (m) => lines.push(m) };
    const log = filelog.createFileLog({ path: file, maxBytes: 2000 });
    assert.deepStrictEqual(filelog.wrapLogger(fake, log), ['warn', 'info']);
    for (let i = 0; i < 100; i++) fake.info(`line ${i} ${'x'.repeat(40)}`);
    assert.strictEqual(lines.length, 100, 'the original still gets every line');
    assert(fs.statSync(file).size <= 2000 && fs.statSync(`${file}.1`).size <= 2000, 'capped');
    assert(/line 99 /.test(fs.readFileSync(file, 'utf8')));
    assert.deepStrictEqual(fs.readdirSync(LOGDIR).filter((f) => /^cap/.test(f)).sort(), ['cap.log', 'cap.log.1'], 'one .1 kept');
    ok('file log: a wrapped logger\'s lines land in the file; over the cap a fresh file starts, one .1 kept');

    const frozen = Object.freeze({ info: () => {} });
    assert.deepStrictEqual(filelog.wrapLogger(frozen, log), [], 'a logger that refuses assignment is left alone');
    const bad = filelog.createFileLog({ path: path.join(LOGDIR, 'no', 'such', 'dir.log') });
    bad.write('info', 'x');
    const stuck = path.join(LOGDIR, 'stuck.log');
    fs.mkdirSync(`${stuck}.1`);
    fs.writeFileSync(path.join(`${stuck}.1`, 'x'), 'x');
    const slog = filelog.createFileLog({ path: stuck, maxBytes: 500 });
    for (let i = 0; i < 50; i++) slog.write('info', `line ${i} ${'x'.repeat(40)}`);
    assert(fs.statSync(stuck).size <= 500, 'capped even when .1 cannot be replaced');
    const nested = filelog.createFileLog({ path: path.join(LOGDIR, 'nested.log') });
    const winstonish = { log(l, m) { return m; }, info(m) { return this.log('info', m); } };
    winstonish.log = winstonish.log.bind(winstonish);
    filelog.wrapLogger(winstonish, nested);
    winstonish.info('once');
    assert.strictEqual(fs.readFileSync(path.join(LOGDIR, 'nested.log'), 'utf8').split('once').length, 2, 'one line per call');
    ok('file log: an unwritable path and a logger refusing assignment are survived');

    filelog._reset();
    const wfile = path.join(LOGDIR, 'watchdog.log');
    filelog.install({ path: wfile, watchdogMs: 40, logger: { info() {} }, version: '9.9.9' });
    await until('watchdog line', () => /watchdog: 'initialized' has not fired 40 ms/.test(fs.readFileSync(wfile, 'utf8')));
    assert(/automations 9\.9\.9 start/.test(fs.readFileSync(wfile, 'utf8')), 'start line');
    filelog._reset();
    const w2 = path.join(LOGDIR, 'watchdog2.log');
    filelog.install({ path: w2, watchdogMs: 40, logger: {}, version: '9.9.9' });
    filelog.initialized();
    await wait(120);
    assert(!/watchdog/.test(fs.readFileSync(w2, 'utf8')), 'no watchdog line once initialized');
    ok('file log: the watchdog logs one line when initialized has not fired in time, none once it has');
}

const realLoad = Module._load;
/* Every member name the oap-sdk's OnlineApp uses itself (fields and methods, read in the unit's donor
 * ts_diagnostic_service@4.20.2 and in 4.31.14). An app that assigns or defines one of them breaks the SDK:
 * 0.1.3 set this._shutdown and 4.20.2's start() failed on this._shutdown.bind (visit 5). The app may read
 * some of them (_initialized, _appStatusService), never set them. */
const SDK_MEMBERS = ["_appBookmarksProxy", "_appStatus", "_appStatusService", "_audioStatus", "_changeVisibilityHandler", "_createAppBookmarksProxy", "_createAppStatusService", "_createRhmiApplication", "_createStartWidgetRhmiApplication", "_entryPoints", "_error", "_executeHandler", "_folderInitializer", "_getExecutedBookmarkUuid", "_getExecutedEntryPointUuidAndReason", "_getInitialVisibilityData", "_getManagedEntryPoints", "_getRhmiDescriptions", "_getStartParameter", "_heartbeat", "_hmiStatus", "_initHeartbeat", "_initialized", "_lastExecutedBookmarkUuid", "_lastExecutedEntryPointReason", "_lastExecutedEntryPointUuid", "_loadJoynrPromise", "_multiLanguageStringBundleFactory", "_oapControllerListener", "_packageJson", "_participantIdGenerator", "_privateEntryPointProxy", "_provisioningNotifierFactory", "_registeredEntryPoints", "_rhmiManager", "_sendStatus", "_shutdown", "_shutdownHeartbeat", "_shuttingDown", "_startWidgetMultiLanguageStringBundleFactory", "_startWidgetRhmiResourcesLocator", "_started", "_tryRegisterPrivateEntryPoint", "_uiDescription", "_useCaseFactory", "_visibilityData", "appBookmarksProxy", "appHmiVisible", "appStatus", "appStatusService", "asyncEntryPointFactory", "asyncProvisioningNotifierFactory", "asyncResourceBundleFactory", "asyncResourceManagerFactory", "asyncRhmiApplicationFactory", "asyncRhmiDescriptionsFactory", "asyncRhmiManagerFactory", "asyncStringBundleFactory", "audioStatus", "changeVisibilityHandler", "conditionalLoading", "createAppBookmarksProxy", "createAppStatusService", "createRegisteredEntryPoint", "createRhmiApplication", "createStartWidgetRhmiApplication", "currentVehicleUnits", "destroyBundles", "entryPointUuidToDomainsRegisteredAfterStart", "entryPoints", "error", "executeHandler", "folderInitializer", "getAppId", "getBundles", "getEntryPointFactory", "getExecutedBookmarkUuid", "getExecutedEntryPointUuidAndReason", "getInitialVisibilityData", "getManagedEntryPoints", "getStartParameter", "handleStartWidgetConfigurationMessage", "heartbeat", "hmiStatus", "initHeartbeat", "initialized", "instanceDomainSuffix", "isInitialized", "joynrProviderFactory", "joynrProxyFactory", "lastExecutedBookmarkUuid", "lastExecutedEntryPointReason", "lastExecutedEntryPointUuid", "loadEntryPointsPromise", "loadInitialRegisteredEntryPoints", "loadJoynr", "loadJoynrPromise", "loadedJoynr", "multiLanguageStringBundleFactory", "oapControllerListener", "onlineAppAnalytics", "packageJson", "parseStartReason", "participantIdGenerator", "privateEntryPointProxy", "processStartWidgetEvents", "registeredEntryPoints", "resourceBundle", "rhmiManager", "rhmiResourcesLocator", "sdkVersion", "sendStatus", "shutdown", "shutdownHeartbeat", "shuttingDown", "startReason", "startWidgetMultiLanguageStringBundleFactory", "startWidgetRhmiApplication", "startWidgetRhmiResourcesLocator", "started", "stringBundle", "tryRegisterPrivateEntryPoint", "uiDescription", "updateAllRegisteredEntryPoints", "useCaseFactory", "userManagerPromise", "version", "visibilityData", "wakeUpOnDemandProxy"];

function sdkNameCheck(sdk) {
    const { AutomationsApp } = require(path.join(HERE, 'src/app.js'));
    const base = Object.keys(new sdk.OnlineApp());
    const app = new AutomationsApp();
    const own = Object.keys(app).filter((k) => base.indexOf(k) < 0);
    const methods = Object.getOwnPropertyNames(AutomationsApp.prototype).filter((k) => k !== 'constructor');
    const clash = own.concat(methods).filter((k) => SDK_MEMBERS.indexOf(k) >= 0);
    assert.deepStrictEqual(clash, [], `the app must not set or define the SDK's own members: ${clash.join(', ')}`);
    ok(`the app sets and defines none of the ${SDK_MEMBERS.length} member names the SDK's OnlineApp uses (${own.length} fields, ${methods.length} methods checked)`);
}

async function main() {
    staticChecks();
    if (HALF) helpLineChecks(35, 6);
    if (LAYOUT === layout.SHIPPED) packageChecks();
    else stageChecks();
    const sdk = fakeSdk(UI, APPDESC);
    const load = Module._load;
    Module._load = function (request, parent, isMain) {
        return sdk.modules[request] || load.call(this, request, parent, isMain);
    };
    const exits = [];
    process.exit = (code) => { exits.push(code); };

    sdkNameCheck(sdk);
    require(path.join(HERE, MANIFEST.modules[0]));
    const roller = sdk.byName.autoRoller;
    const stepsEntry = sdk.byName.autoRollerStepsEntry;
    const stepRows = STEP_ROWS.map(([i]) => sdk.byName[`autoRollerStep${i}`]);
    const paneText = (name) => sdk.byName[`${name}Pane`].description();
    const row = (label, s) => (s ? `${label} · ${s}` : label);
    /* the entry row's text, and the step rows' ticks: exactly one row, or a given index */
    const entrySays = (short) => stepsEntry.text() === row('Roller steps', short);
    const onlyTicked = (i) => assert.deepStrictEqual(stepRows.map((r) => r.checked()), STEP_ROWS.map(([row]) => row === i),
        `only step row ${i} ticked`);
    /* A status row after its "·": the long status at full width; at half width the short word, and its pane's live text
     * (the help follows it, the roller's and the master's fixed, the seat's "Easy exit" none). */
    const rollerSays = (long, short, live) => (HALF ? roller.text() === row('Roller for volume', short) &&
        paneText('autoRoller') === pane(live, HELP.roller) : roller.text() === row('Roller controls volume', long));
    const eeSays = (box, long, short, live) => (HALF ? box.text() === row('Easy exit', short) && paneText(box.name) === (live || '')
        : box.text() === row('Easy exit', long));
    /* "Automations on": the line under it at full width, its pane at half width (the line stays hidden) */
    const mstatus = sdk.byName.autoMasterStatus;
    const masterSays = (line, live) => (HALF ? !mstatus.visible && paneText('autoMaster') === pane(live, HELP.master)
        : (line ? mstatus.visible && mstatus.text() === line : !mstatus.visible));
    /* "Save current position as exit position": the line under it at full width, its pane at half width */
    const savedSays = (save, saved, line, live) => (HALF ? !saved.visible && paneText(save.name) === pane(live, HELP.save)
        : (line ? saved.visible && saved.text() === line : !saved.visible));
    if (!HALF) {
        assert(!sdk.byName.autoMasterPane && !sdk.byName.autoRollerPane, 'full width: no panes');
    }
    await until('page set up', () => sdk.entryPoints[0].availability === 'ENABLED');
    assert.deepStrictEqual(sdk.rhmi.mapped, [[APPDESC.application.entryPoints[0].uuid, 'ST_OnlineApps_Automations']]);
    ok('entry point mapped to the page and ENABLED');
    Object.keys(UI.containers).forEach((cid) => {
        const c = UI.containers[cid];
        Object.keys(c.components).forEach((id) => {
            const comp = sdk.byName[c.components[id].name];
            assert.ok(comp.drawn, `${c.name}: "${comp.name}" never sent to the HMI (updateResources): the page opens blank`);
            assert.strictEqual(comp.early, 0, `${comp.name}: written before its starting values`);
        });
    });
    ok('every page\'s rows and texts are sent to the HMI before the app writes to them');

    // 1. no backend -> greyed, status says so
    await until('status in the row', () => rollerSays('Automations service not running', 'No service', NO_SERVICE_PANE));
    assert.strictEqual(roller.enabled, false);
    assert.strictEqual(roller.checked(), false);
    assert.strictEqual(stepsEntry.enabled, false, 'Roller steps row greyed without a backend');
    assert.strictEqual(stepsEntry.text(), 'Roller steps', 'no known steps: the label alone');
    stepRows.forEach((r, i) => {
        assert.strictEqual(r.enabled, false, `step row ${i} greyed without a backend`);
        assert.strictEqual(r.checked(), i === 1, `step row ${i}: only 1-low ticked as the default`);
    });
    if (HALF) assert.strictEqual(paneText('autoRollerStepsEntry'), pane(NO_SERVICE_PANE, HELP.stepsEntry),
        'the Roller steps row\'s pane: the service live text above its help');
    roller.press();
    assert.strictEqual(roller.checked(), true, 'the HMI ticks it itself');
    await until('a press while greyed is written back', () => !roller.checked());
    ok(HALF ? 'no backend: checkbox greyed and unticked, "Roller for volume · No service", its pane says the service isn\'t running'
        : 'no backend: checkbox greyed and unticked, "Roller controls volume · Automations service not running"');
    ['autoEeOn', 'autoEePassenger'].forEach((n) => assert(eeSays(sdk.byName[n], 'Automations service not running', 'No service', NO_SERVICE_PANE),
        `${n}: ${sdk.byName[n].text()}`));
    ['autoEeOn', 'autoEeMode', 'autoEeSave', 'autoEeAllAxes', 'autoEeMoveBack', 'autoEeRearBlock', 'autoEeReturnIfMoved', 'autoEePassenger',
        'autoEePassengerMode', 'autoEePassengerSave', 'autoEePassengerAllAxes', 'autoEePassengerBack', 'autoEePassengerRearBlock',
        'autoEePassengerReturnIfMoved', 'autoMaster'].forEach((n) => assert.strictEqual(sdk.byName[n].enabled, false, `${n} greyed`));
    assert(masterSays('Automations service not running', NO_SERVICE_PANE), 'the line under "Automations on", or its pane');
    ok(HALF ? 'no backend: "Automations on" greyed, its pane says the service isn\'t running above its help; both seat pages\' rows greyed, ' +
        'each "Easy exit · No service" with the same live text'
        : 'no backend: "Automations on" greyed with "Automations service not running" under it; both seat pages\' rows greyed, ' +
        'each "Easy exit · Automations service not running"');
    if (HALF) {
        const fixed = [['autoEeMode', HELP.mode], ['autoEeMoveBack', HELP.moveBack],
            ['autoEePassengerMode', HELP.mode], ['autoEePassengerBack', HELP.moveBack],
            ['autoRollerPress', HELP.press], ['autoEeAllAxes', HELP.allAxes], ['autoEeRearBlock', HELP.rearBlock], ['autoEeReturnIfMoved', HELP.retDriver],
            ['autoEePassengerAllAxes', HELP.allAxes], ['autoEePassengerRearBlock', HELP.rearBlock], ['autoEePassengerReturnIfMoved', HELP.retPassenger], ['autoEeSave', HELP.save],
            ['autoEePassengerSave', HELP.save]];
        fixed.forEach(([n, help]) => assert.strictEqual(paneText(n), help, `${n}'s pane`));
        STEP_ROWS.forEach(([i]) => assert.strictEqual(paneText(`autoRollerStep${i}`), HELP.stepModes[i], `step row ${i}'s pane help`));
        Object.keys(ENTRY_PAGES).forEach((n) => assert(!sdk.byName[`${n}Pane`], `${n}: no text pane (it shows its page)`));
        ok('half width: the checkboxes, value lists and save buttons show their help in their pane, the Roller steps row and its ' +
            'nine rows their own help, the main page\'s entry rows have none; the passenger\'s "Return even if moved" its own');
    }

    // 2. backend appears (the next retry connects) with enabled=true active
    const be = new FakeBackend(SOCK, { version: 1, rollerRemap: { enabled: true, status: 'active', detail: '' } });
    await be.listen();
    const t0 = Date.now();
    await until('connected and ticked', () => roller.enabled && roller.checked());
    const dt = Date.now() - t0;
    await until('active shown', () => rollerSays('', 'On', null));
    ok(`backend started later: connected after ${dt} ms (retry every ${RECONNECT_MS} ms here, 2 s on the car), checkbox enabled and ticked, ` +
        (HALF ? '"Roller for volume · On", its pane only its help' : 'no status in the row'));

    // 3. toggle -> correct set line
    await pastDedupe();
    roller.press();
    await until('set line', () => be.received.some((l) => /"cmd":"set"/.test(l)));
    const set = JSON.parse(be.received.filter((l) => /"cmd":"set"/.test(l))[0]);
    assert.deepStrictEqual([set.cmd, set.feature, set.enabled, typeof set.id], ['set', 'rollerRemap', false, 'number']);
    await until('unticked by state', () => !roller.checked() && be.state.rollerRemap.status === 'off');
    ok(`toggle sends ${JSON.stringify(set)}; the pushed state unticks it`);
    await pastDedupe();
    roller.press();
    await until('second set', () => be.received.filter((l) => /"cmd":"set"/.test(l)).length === 2);
    assert.strictEqual(JSON.parse(be.received.filter((l) => /"cmd":"set"/.test(l))[1]).enabled, true);
    await until('ticked, starting', () => roller.checked() && rollerSays('Starting…', 'Starting…', null));
    ok('toggle again sends enabled:true; state starting -> ticked, "Starting…"');

    // 4. each status -> its text: [state, ticked, long status, short word, the pane's live text]
    const cases = [
        [{ enabled: false, status: 'off' }, false, '', '', null],
        [{ enabled: true, status: 'starting' }, true, 'Starting…', 'Starting…', null],
        [{ enabled: true, status: 'active' }, true, '', 'On', null],
        [{ enabled: true, status: 'no-hook' }, true, 'Needs a head-unit restart', 'Restart', LIVE.noHook],
        [{ enabled: true, status: 'error', detail: 'helper exited 1' }, true, 'Not working', 'Not working', LIVE.rollerError]
    ];
    for (const [st, checked, long, short, live] of cases) {
        be.push(st);
        await until(`status ${st.status}`, () => roller.checked() === checked && rollerSays(long, short, live));
        assert.strictEqual(roller.enabled, true);
    }
    ok(HALF ? 'statuses in the row: off unticked and no word, starting "· Starting…", active "· On", no-hook "· Restart", ' +
        'error "· Not working"; no-hook and error say what to do in the pane, marked bad'
        : 'statuses in the row: off unticked, starting "· Starting…", active none, no-hook "· Needs a head-unit restart", error "· Not working"');

    // 5. a pushed state overrides a tick the HMI flipped itself, refused set keeps state
    be.push({ enabled: true, status: 'active' });
    await pastDedupe();
    roller.press();
    await until('set sent', () => be.received.filter((l) => /"cmd":"set"/.test(l)).length === 3);
    await until('state back', () => !roller.checked());
    ok('every press sends the opposite of the backend\'s setting; the page follows the backend');

    // 6. backend restart -> greyed, then reconnect
    be.state.rollerRemap = { enabled: true, status: 'active', detail: '' };
    await be.close();
    await until('greyed after close', () => !roller.enabled && rollerSays('Automations service not running', 'No service', NO_SERVICE_PANE));
    ok('backend gone: greyed again, never shown as off');
    const be2 = new FakeBackend(SOCK, { version: 1, rollerRemap: { enabled: true, status: 'no-hook', detail: '' } });
    await be2.listen();
    await until('reconnected', () => roller.enabled && roller.checked() && rollerSays('Needs a head-unit restart', 'Restart', LIVE.noHook));
    ok('backend restart: reconnected at the next retry, shows the new state');

    // 7. bad lines are ignored, page visible sends get
    be2.clients.forEach((s) => s.write('not json\n{"ok":false,"id":99,"error":"unknown feature"}\n'));
    sdk.byName.ST_OnlineApps_Automations.emit('visible', { visible: true });
    await until('get on show', () => be2.received.some((l) => /"cmd":"get"/.test(l)));
    assert.strictEqual(roller.enabled, true);
    assert(sdk.logs.some((l) => /not JSON/.test(l)));
    ok('a line that is not JSON is logged and ignored; showing the page sends get');

    // 7b. Roller steps: the wheel page's entry row and the page of nine checkbox rows
    assert.deepStrictEqual(stepRows.map((r) => r.text()), STEP_ROWS.map((r) => r[2]), 'the nine labels in order');
    assert.strictEqual(stepsEntry.enabled, false, 'a backend without steps (older) greys the Roller steps row');
    assert.strictEqual(stepsEntry.text(), 'Roller steps', 'no known steps: the label alone');
    stepRows.forEach((r) => assert.strictEqual(r.enabled, false, 'a backend without steps leaves the step rows greyed'));
    onlyTicked(1);
    if (HALF) {
        assert.strictEqual(paneText('autoRollerStepsEntry'), HELP.stepsEntry, 'no known steps: its pane only its help');
        STEP_ROWS.forEach(([i]) => assert.strictEqual(paneText(`autoRollerStep${i}`), HELP.stepModes[i], `step row ${i}'s help`));
    }
    ok('Roller steps: the nine labels in order; a backend without steps greys the entry row and the nine rows, with 1-low ticked; each pane shows its help');
    be2.push({ enabled: true, status: 'active', steps: '1-medium', stepsApplied: '1-medium' });
    await until('steps enabled, 1 step, Medium acceleration', () => stepsEntry.enabled && entrySays('1 step, Medium') && stepRows[2].enabled);
    onlyTicked(2);
    ok('state with steps 1-medium: the entry row reads "Roller steps · 1 step, Medium", the rows are usable and only 1-medium is ticked');
    /* pressing the ticked row sends nothing and keeps it ticked */
    await pastDedupe();
    const nTicked = be2.received.filter((l) => /"steps"/.test(l)).length;
    stepRows[2].press();
    await until('ticked row stays ticked', () => stepRows[2].checked());
    await wait(60);
    assert.strictEqual(be2.received.filter((l) => /"steps"/.test(l)).length, nTicked, 'pressing the ticked row sends nothing');
    ok('pressing the ticked row sends nothing and it stays ticked');
    for (const [row, mode, label] of STEP_ROWS) {
        await pastDedupe();
        const before = be2.received.filter((l) => /"steps"/.test(l)).length;
        stepRows[row].press();
        await until(`steps ${mode} sent`, () => be2.received.filter((l) => /"steps"/.test(l)).length === before + 1);
        const sent = JSON.parse(be2.received.filter((l) => /"steps"/.test(l))[before]);
        assert.deepStrictEqual([sent.cmd, sent.feature, sent.steps, sent.enabled, typeof sent.id],
            ['set', 'rollerRemap', mode, undefined, 'number']);
        await until(`${label} from the state`, () => be2.state.rollerRemap.steps === mode &&
            entrySays(STEP_SHORT[row]) && stepRows[row].enabled && stepRows[row].checked());
        onlyTicked(row);
    }
    ok('pressing each unticked row sends its matching steps; the pushed state ticks that row, and the entry row shows its short form');
    be2.push({ steps: '2-accel' });
    await until('2-accel written', () => entrySays('2 steps, accel.') && stepRows[4].checked());
    onlyTicked(4);
    ok('a pushed mode (changed elsewhere) ticks its row and updates the entry row');
    be2.push({ enabled: false, status: 'off' });
    await pastDedupe();
    const beforeOff = be2.received.filter((l) => /"steps"/.test(l)).length;
    stepRows[3].press();
    await until('2 shown while roller off', () => be2.received.filter((l) => /"steps"/.test(l)).length === beforeOff + 1 &&
        entrySays('2 steps') && stepRows[3].checked() && stepsEntry.enabled);
    ok('roller off: the entry row and the step rows stay usable (the mode is kept for the next start)');
    be2.push({ enabled: true, status: 'active', steps: '1-medium' });
    await until('1-medium again', () => entrySays('1 step, Medium') && stepRows[2].checked());
    onlyTicked(2);
    be2.push({ steps: 'high' });
    await until('greyed on unknown mode', () => !stepsEntry.enabled && stepsEntry.text() === 'Roller steps' && !stepRows[0].enabled);
    stepRows.forEach((r) => assert.strictEqual(r.enabled, false, 'unknown mode greys every step row'));
    onlyTicked(1);
    ok('a mode the app doesn\'t offer: the entry row and the step rows are greyed, the entry row drops its pick, row 1 is ticked');
    be2.push({ steps: '1-medium' });
    await until('1-medium after unknown', () => stepsEntry.enabled && entrySays('1 step, Medium') && stepRows[2].enabled);
    onlyTicked(2);
    assert(!sdk.byName.autoRollerDouble && !sdk.byName.autoRollerDoublePane, 'the double volume steps checkbox is gone');
    assert(!sdk.byName.autoRollerSteps, 'the old steps value list is gone');
    ok('the double volume steps checkbox and the old steps value list are gone');

    // 7d. roller press mutes checkbox
    const press = sdk.byName.autoRollerPress;
    const pressSets = () => be2.received.filter((l) => /"pressMutes"/.test(l)).map((l) => JSON.parse(l));
    const pressSays = (full, half, live) => press.text() === `Roller press mutes${(HALF ? half : full) ? ` · ${HALF ? half : full}` : ''}` &&
        (!HALF || paneText('autoRollerPress') === pane(live, HELP.press));
    assert.deepStrictEqual([press.enabled, press.checked()], [false, false], 'a backend without pressMutes (older): greyed, unticked');
    be2.push({ pressMutes: false, pressSupported: false });
    await until('press mutes usable', () => press.enabled && !press.checked());
    assert(pressSays('', '', null), 'unticked: no status, whatever hook is loaded');
    press.press();
    await until('press mutes set', () => pressSets().length === 1);
    const muteSet = pressSets()[0];
    assert.deepStrictEqual([muteSet.cmd, muteSet.feature, muteSet.pressMutes, muteSet.enabled], ['set', 'rollerRemap', true, undefined]);
    await until('ticked, the old hook still loaded', () => press.checked() && pressSays('Needs a head-unit restart', 'Restart',
        '! Update "Automations: roller hook" in the Store, then restart the head unit.'));
    assert(rollerSays('', 'On', null), 'the volume has no such status: it works');
    be2.push({ pressSupported: true });
    await until('the new hook loaded', () => pressSays('', '', null) && press.checked());
    ok(`"Roller press mutes": greyed with an older service; a press sends ${JSON.stringify(muteSet)}; ticked with an old hook it needs a restart, the volume doesn't`);
    be2.push({ enabled: false, status: 'off', pressSupported: false });
    await until('roller off: greyed', () => !press.enabled);
    assert(press.checked() && pressSays('', '', null), 'its tick kept, no status');
    await pastDedupe();
    press.press();
    await until('the tick written back', () => press.checked());
    assert.strictEqual(pressSets().length, 1, 'nothing sent while greyed');
    be2.push({ enabled: true, status: 'active', pressSupported: true });
    await until('usable again', () => press.enabled && press.checked());
    ok('roller off: "Roller press mutes" is greyed and keeps its tick; a press sends nothing');

    // 8. master switch
    const master = sdk.byName.autoMaster;
    be2.push({ enabled: true, status: 'active' }, { enabled: true, hookLoaded: true, restartNeeded: false });
    await until('master on, no restart line', () => master.enabled && master.checked() && masterSays('', null) && rollerSays('', 'On', null));
    ok(`master on and hook loaded: "Automations on" ticked, ${HALF ? 'its pane only its help' : 'no restart line'}`);
    await pastDedupe();
    master.press();
    await until('master set', () => be2.received.some((l) => /"feature":"master"/.test(l)));
    const mset = JSON.parse(be2.received.filter((l) => /"feature":"master"/.test(l))[0]);
    assert.deepStrictEqual([mset.cmd, mset.feature, mset.enabled], ['set', 'master', false]);
    await until('master off view', () => !master.checked() && masterSays('', null) &&
        !roller.enabled && roller.checked() && rollerSays('Automations are off', 'Off', MASTER_OFF_PANE));
    ok(`master toggle sends ${JSON.stringify(mset)}; off + hook loaded: no restart text (the hook passes everything on); roller greyed, keeps its tick, ` +
        (HALF ? '"Roller for volume · Off", "Automations are off." in its pane' : '"Automations are off"'));
    const nSet = be2.received.filter((l) => /"feature":"rollerRemap"/.test(l)).length;
    await pastDedupe();
    roller.press();
    await wait(60);
    assert.strictEqual(be2.received.filter((l) => /"feature":"rollerRemap"/.test(l)).length, nSet, 'no set while master off');
    assert.strictEqual(roller.checked(), true, 'the kept tick is written back');
    ok('a press on the greyed roller sends nothing and the kept tick stays');
    assert.strictEqual(stepsEntry.enabled, false, 'Roller steps row greyed while master is off');
    assert(entrySays('1 step, Medium'), `master off keeps the short mode: ${stepsEntry.text()}`);
    if (HALF) assert.strictEqual(paneText('autoRollerStepsEntry'), pane(MASTER_OFF_PANE, HELP.stepsEntry),
        'master off: the entry row\'s pane says automations are off');
    stepRows.forEach((r) => assert.strictEqual(r.enabled, false, 'step row greyed while master is off'));
    onlyTicked(2);
    const nSteps = be2.received.filter((l) => /"steps"/.test(l)).length;
    await pastDedupe();
    stepRows[0].press();
    await until('kept mode written back', () => stepRows[2].checked() && !stepRows[0].checked());
    assert.strictEqual(be2.received.filter((l) => /"steps"/.test(l)).length, nSteps, 'no steps set while master off');
    ok('master off: the Roller steps row and the nine rows are greyed with the kept mode ticked; a press on a greyed row sends nothing and keeps the tick');
    assert.deepStrictEqual([press.enabled, press.checked()], [false, true], 'master off: the press greyed, its tick kept');
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: false, restartNeeded: false });
    await until('fully off', () => masterSays('', null) && !roller.enabled && rollerSays('Automations are off', 'Off', MASTER_OFF_PANE));
    ok('master off after restart (hook not loaded): no restart text');
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: true, restartNeeded: true });
    await until('master off, still loaded', () => masterSays('Fully off after the next head-unit restart',
        'The roller remap stops fully after the next head-unit restart.'));
    ok(HALF ? 'master off, hook still loaded until a restart: the pane says the roller remap stops fully after the next head-unit restart'
        : 'master off, hook still loaded until a restart: "Fully off after the next head-unit restart"');
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: false, restartNeeded: false });
    await until('fully off again', () => masterSays('', null));
    await pastDedupe();
    master.press();
    await until('master on, needs restart', () => master.checked() &&
        masterSays('Takes effect after the next head-unit restart', LIVE.masterOn) && roller.enabled &&
        rollerSays('Needs a head-unit restart', 'Restart', LIVE.noHook));
    ok(HALF ? 'master on, hook not loaded: the pane says the roller remap starts after the next head-unit restart; roller enabled again, "· Restart"'
        : 'master on, hook not loaded: "Takes effect after the next head-unit restart"; roller enabled again');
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

    // 10. the entry rows and the pages they open
    const gets = () => be2.received.filter((l) => /"cmd":"get"/.test(l)).length;
    const entries = [['autoDriverSeat', 'ST_OnlineApps_AutomationsDriver'], ['autoPassengerSeat', 'ST_OnlineApps_AutomationsPassenger'],
        ['autoWheel', 'ST_OnlineApps_AutomationsWheel'], ['autoRollerStepsEntry', 'ST_OnlineApps_AutomationsRollerSteps']];
    for (const [button, page] of entries) {
        const opened = sdk.rhmi.openedStates.length;
        sdk.byName[button].press();
        await until(`${button} opens ${page}`, () => sdk.rhmi.openedStates.length === opened + 1);
        assert.strictEqual(sdk.rhmi.openedStates[opened], page);
        const n = gets();
        sdk.byName[page].emit('visible', { visible: true });
        await until(`get on showing ${page}`, () => gets() === n + 1);
        /* Back: the HMI hides the child page and shows its parent again */
        sdk.byName[page].emit('visible', { visible: false });
        sdk.byName.ST_OnlineApps_Automations.emit('visible', { visible: true });
        await until(`get on Back from ${page}`, () => gets() === n + 2);
    }
    await pastDedupe();
    const ue = sdk.rhmi.openedStates.length;
    sdk.rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: sdk.byName.autoWheel.getId() });
    await until('an entry press as userEvent', () => sdk.rhmi.openedStates.length === ue + 1);
    ok('"Driver seat", "Passenger seat", "Steering wheel" and "Roller steps" each open their page (also as a userEvent); showing a page sends get, ' +
        'and so does the main page shown again after Back');

    // 10b. the Driver seat page: "Easy exit" and its status in the row
    const eeOn = sdk.byName.autoEeOn;
    be2.push({ enabled: true, status: 'active' }, { enabled: true, hookLoaded: true, restartNeeded: false });
    await until('older backend: easy exit greyed', () => master.checked() && !eeOn.enabled &&
        eeSays(eeOn, 'Needs a newer Automations service', '', LIVE.newer));
    ok(HALF ? 'a backend without easyExit (older): the driver\'s "Easy exit" greyed, no word in the row, its pane says it needs a newer service'
        : 'a backend without easyExit (older): the driver\'s "Easy exit" greyed, "Easy exit · Needs a newer Automations service"');
    be2.pushFeature('easyExit', { enabled: false, status: 'off', detail: '' });
    await until('easy exit off', () => eeOn.enabled && !eeOn.checked() && eeSays(eeOn, '', 'Off', LIVE.untick));
    await pastDedupe();
    eeOn.press();
    await until('easyExit set', () => be2.received.some((l) => /"feature":"easyExit"/.test(l)));
    const eset = JSON.parse(be2.received.filter((l) => /"feature":"easyExit"/.test(l))[0]);
    assert.deepStrictEqual([eset.cmd, eset.feature, eset.enabled, typeof eset.id], ['set', 'easyExit', true, 'number']);
    await until('starting', () => eeOn.checked() && eeSays(eeOn, 'Starting…', 'Starting…', null));
    ok(`the driver's "Easy exit" sends ${JSON.stringify(eset)}; the pushed state ticks it, "Easy exit · Starting…"` +
        (HALF ? '; unticked it was "Easy exit · Off", its pane "Tick to enable easy exit on this seat."' : ''));
    /* [status, long status, detail, short word, the pane's live text] */
    const eeCases = [['ready', 'Ready', '', 'Ready', LIVE.readyDriver], ['exiting', 'Moving out', '', 'Moving out', LIVE.exiting],
        ['out', 'Out', '', 'Out', null], ['returning', 'Returning', '', 'Returning', LIVE.returning],
        ['error', 'Not working', '', 'Not working', LIVE.error],
        ['blocked', 'Blocked: rear passenger', 'rear passenger', 'Blocked', LIVE.blocked],
        ['out', 'Out, stopped: rear passenger', 'rear passenger', 'Out', LIVE.rearDriver],
        ['out', 'Out, returns at the next standstill', 'returns at the next standstill', 'Out', LIVE.standstill],
        ['out', 'Out, returns when the door shuts', 'returns when the door shuts', 'Out', LIVE.door],
        ['out', 'Out: unbuckle and buckle to return', 'buckle again', 'Out', LIVE.buckle],
        ['fault', 'Fault: session: no answer', 'session: no answer', 'Fault', LIVE.fault], ['fault', 'Fault', '', 'Fault', LIVE.fault]];
    for (const [st, long, detail, short, live] of eeCases) {
        be2.pushFeature('easyExit', { enabled: true, status: st, detail });
        await until(`easy exit ${st} ${detail}`, () => eeOn.enabled && eeOn.checked() && eeSays(eeOn, long, short, live));
    }
    ok(HALF ? 'easy exit states, after "Easy exit · ": the short words Ready, Moving out, Out, Returning, Not working, Blocked, Fault; ' +
        'the pane says what each means for the driver (an out by its detail: stopped by a rear passenger, at the next standstill, ' +
        'when the door shuts, buckle again), blocked, error and fault marked bad; Out alone and Starting… have no live text'
        : 'easy exit states, after "Easy exit · ": ready "Ready", exiting "Moving out", out "Out", returning "Returning", error "Not working", ' +
        'blocked "Blocked: rear passenger", out after a rear buckle "Out, stopped: rear passenger", out with the rest ' +
        'held "Out, returns at the next standstill", out with the door open at the return "Out, returns when the door ' +
        'shuts", out with nothing new to return it "Out: unbuckle and buckle to return", fault "Fault: <reason>"');
    be2.pushFeature('easyExit', { enabled: true, status: 'comfort', detail: '' });
    await until('easy exit comfort, on', () => eeOn.enabled && eeOn.checked() &&
        eeSays(eeOn, 'Disabled: IterioDev Comfort\'s easy exit is on', 'Disabled', LIVE.comfort));
    be2.pushFeature('easyExit', { enabled: false, status: 'comfort', detail: '' });
    await until('easy exit comfort, off', () => eeOn.enabled && !eeOn.checked() &&
        eeSays(eeOn, 'IterioDev Comfort\'s easy exit is on', 'Off', LIVE.comfort));
    ok(HALF ? 'Comfort\'s easy exit on: "Easy exit · Disabled" while ours is on, "· Off" once off; the pane says to switch Comfort\'s off, ' +
        'so it still says why switching ours on is refused'
        : 'Comfort\'s easy exit on: "Easy exit · Disabled: IterioDev Comfort\'s easy exit is on" while ours is on; switched off, the row ' +
        'still says why switching it on is refused');
    be2.pushFeature('easyExit', { enabled: true, status: 'ready', detail: '' });
    be2.pushFeature('easyExit', { status: 'master-off' });
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: true, restartNeeded: false });
    await until('easy exit master off', () => !eeOn.enabled && eeOn.checked() && eeSays(eeOn, 'Automations are off', 'Off', MASTER_OFF_PANE));
    ok(`master off: the driver's "Easy exit" greyed with its kept tick, ${HALF ? '"Easy exit · Off", "Automations are off." in its pane'
        : '"Easy exit · Automations are off"'}`);

    // 11. the exit position rows (Fixed / Automatic)
    const eeMode = sdk.byName.autoEeMode;
    const eeSave = sdk.byName.autoEeSave;
    const eeSaved = sdk.byName.autoEeSaved;
    const eeAll = sdk.byName.autoEeAllAxes;
    const eeBack = sdk.byName.autoEeMoveBack;
    be2.push({ enabled: true, status: 'active' }, { enabled: true, hookLoaded: true, restartNeeded: false });
    be2.pushFeature('easyExit', { enabled: true, status: 'ready' });
    await until('older backend: exit rows greyed', () => eeOn.enabled && !eeMode.enabled && !eeSave.enabled && !eeAll.enabled && !eeBack.enabled &&
        eeMode.shown() === 'Exit position: Automatic' && eeBack.visible && !eeSave.visible && !eeAll.visible);
    ok('a backend without the exit position settings: its rows are greyed, the drop-down shows Automatic, so Fixed\'s rows are hidden');
    const eeRear = sdk.byName.autoEeRearBlock;
    await until('older backend: rear row greyed', () => !eeRear.enabled);
    be2.pushFeature('easyExit', { rearBlock: true });
    await until('rear row on', () => eeRear.enabled && eeRear.checked());
    await pastDedupe();
    eeRear.press();
    await until('rearBlock sent', () => be2.received.some((l) => /"rearBlock":false/.test(l)));
    const rset = JSON.parse(be2.received.filter((l) => /"rearBlock"/.test(l))[0]);
    assert.deepStrictEqual([rset.cmd, rset.feature, rset.rearBlock, rset.enabled, rset.passenger], ['set', 'easyExit', false, undefined, undefined]);
    await until('rear row off', () => eeRear.enabled && !eeRear.checked());
    ok(`the driver's "Disabled with rear passengers": greyed for a backend without it, ticked when on, usable without a passenger part; a press sends ${JSON.stringify(rset)}`);
    const eeRet = sdk.byName.autoEeReturnIfMoved;
    await until('older backend: return row greyed', () => !eeRet.enabled);
    be2.pushFeature('easyExit', { returnIfMoved: true });
    await until('return row on', () => eeRet.enabled && eeRet.checked());
    await pastDedupe();
    eeRet.press();
    await until('returnIfMoved sent', () => be2.received.some((l) => /"returnIfMoved":false/.test(l)));
    const riset = JSON.parse(be2.received.filter((l) => /"returnIfMoved"/.test(l))[0]);
    assert.deepStrictEqual([riset.cmd, riset.feature, riset.returnIfMoved, riset.enabled, riset.passenger], ['set', 'easyExit', false, undefined, undefined]);
    await until('return row off', () => eeRet.enabled && !eeRet.checked());
    ok(`the driver's "Return even if the seat was moved": greyed for a backend without it, ticked when on; a press sends ${JSON.stringify(riset)}`);
    be2.pushFeature('easyExit', { exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null });
    await until('automatic', () => eeMode.enabled && eeMode.shown() === 'Exit position: Automatic' && eeBack.enabled &&
        eeBack.visible && eeBack.shown() === 'Auto move distance: Medium' && !eeSave.visible && !eeAll.visible && !eeSaved.visible);
    ok('Automatic: "Auto move distance" usable (Medium shown); Save current position, its line and Save all axes hidden');
    await pastDedupe();
    eeBack.pick(2);
    await until('moveBack sent', () => be2.received.some((l) => /"moveBack"/.test(l)));
    const bset = JSON.parse(be2.received.filter((l) => /"moveBack"/.test(l))[0]);
    assert.deepStrictEqual([bset.cmd, bset.feature, bset.moveBack, bset.enabled], ['set', 'easyExit', 'max', undefined]);
    await until('Max shown', () => eeBack.shown() === 'Auto move distance: Max');
    ok(`picking Max sends ${JSON.stringify(bset)}`);
    assert(savedSays(eeSave, eeSaved, '', null), 'Automatic: the save line hidden, the save pane only its help');
    await pastDedupe();
    eeMode.pick(0);
    await until('exitMode sent', () => be2.received.some((l) => /"exitMode":"fixed"/.test(l)));
    await until('fixed', () => eeMode.shown() === 'Exit position: Fixed' && !eeBack.visible && !eeBack.enabled && eeSave.enabled && eeAll.enabled &&
        eeSave.visible && eeAll.visible && savedSays(eeSave, eeSaved, 'No exit position saved', LIVE.nothingSaved));
    ok(`Fixed: Save current position and Save all axes shown and usable, ${HALF ? 'the save pane says nothing is saved yet'
        : '"No exit position saved"'}; Auto move distance hidden`);
    await pastDedupe();
    eeSave.press();
    await until('save sent', () => be2.received.some((l) => /"saveExitPosition"/.test(l)));
    assert.strictEqual(JSON.parse(be2.received.filter((l) => /"saveExitPosition"/.test(l))[0]).cmd, 'saveExitPosition');
    await until('saved', () => savedSays(eeSave, eeSaved, 'Exit position saved: fore-aft and height', 'Saved: fore-aft and height.'));
    ok(`Save current position sends {"cmd":"saveExitPosition"}; the saved position shows ${HALF ? '"Saved: fore-aft and height." in its pane'
        : '"Exit position saved: fore-aft and height"'}`);
    await pastDedupe();
    eeAll.press();
    await until('saveAllAxes sent', () => be2.received.some((l) => /"saveAllAxes":true/.test(l)));
    await until('all ticked', () => eeAll.checked());
    await pastDedupe();
    eeSave.press();
    await until('all saved', () => savedSays(eeSave, eeSaved, 'Exit position saved: all axes', 'Saved: all axes.'));
    ok('Save all axes sends saveAllAxes true; saving then stores all axes');
    be2.refuseSave = 'the seat is moving';
    await pastDedupe();
    eeSave.press();
    await until('refused shown', () => savedSays(eeSave, eeSaved, 'Not saved: the seat is moving', 'Not saved: the seat is moving.'));
    ok(`a refused save shows "Not saved: <why>"${HALF ? ' in the save pane' : ''}`);
    be2.refuseSave = '';

    // 11b. the Passenger seat page: its "Easy exit", status and its own exit position settings
    const eePass = sdk.byName.autoEePassenger;
    const eePassMode = sdk.byName.autoEePassengerMode;
    const eePassSave = sdk.byName.autoEePassengerSave;
    const eePassSaved = sdk.byName.autoEePassengerSaved;
    const eePassAll = sdk.byName.autoEePassengerAllAxes;
    const eePassBack = sdk.byName.autoEePassengerBack;
    const eePassRear = sdk.byName.autoEePassengerRearBlock;
    const eePassRet = sdk.byName.autoEePassengerReturnIfMoved;
    assert.strictEqual(eePass.enabled, false, 'an older backend without easyExit.passenger greys the passenger\'s "Easy exit"');
    assert(eeSays(eePass, 'Needs a newer Automations service', '', LIVE.newer), eePass.text());
    assert(!eePassRear.enabled && !eePassRet.enabled, 'and its two split rows');
    ok('a backend without the passenger part (older): the passenger\'s "Easy exit" greyed, ' +
        (HALF ? 'its pane says it needs a newer service' : '"Easy exit · Needs a newer Automations service"'));
    const pSection = (p) => Object.assign({ enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium',
        saveAllAxes: false, exitPosition: null }, p || {});
    be2.pushFeature('easyExit', { enabled: true, status: 'ready', exitMode: 'automatic', moveBack: 'medium',
        saveAllAxes: false, exitPosition: null, passenger: pSection() });
    await until('passenger row enabled, off', () => eePass.enabled && !eePass.checked() && eeSays(eePass, '', 'Off', LIVE.untick));
    await pastDedupe();
    eePass.press();
    await until('passenger enabled sent', () => be2.received.some((l) => /"passenger":\{"enabled":true\}/.test(l)));
    const pset = JSON.parse(be2.received.filter((l) => /"passenger":\{"enabled":true\}/.test(l))[0]);
    assert.deepStrictEqual([pset.cmd, pset.feature, pset.passenger, pset.enabled], ['set', 'easyExit', { enabled: true }, undefined]);
    await until('passenger starting', () => eePass.checked() && eeSays(eePass, 'Starting…', 'Starting…', null));
    ok(`the passenger's "Easy exit" sends ${JSON.stringify(pset)}; the pushed state ticks it, "Easy exit · Starting…"`);
    assert(!eePassRear.enabled && !eePassRet.enabled, 'a passenger part without its own rearBlock / returnIfMoved: greyed');
    /* both shared values are off now (pressed above), against the description's ticked start */
    assert(!eePassRear.checked() && !eePassRet.checked(), 'showing the shared values the older service uses for both seats');
    assert(eeRear.enabled && eeRet.enabled, 'the driver\'s stay usable');
    ok('a service without the passenger\'s own rearBlock / returnIfMoved (older): the passenger\'s two rows greyed, ' +
        'showing the shared values; the driver\'s stay usable');
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'starting', rearBlock: true, returnIfMoved: false }) });
    await until('passenger split rows', () => eePassRear.enabled && eePassRear.checked() && eePassRet.enabled && !eePassRet.checked());
    assert(!eeRear.checked() && !eeRet.checked(), 'the driver\'s rows show the driver\'s values');
    await pastDedupe();
    eePassRear.press();
    await until('passenger rearBlock sent', () => be2.received.some((l) => /"passenger":\{"rearBlock":false\}/.test(l)));
    const prset = JSON.parse(be2.received.filter((l) => /"passenger":\{"rearBlock":false\}/.test(l))[0]);
    assert.deepStrictEqual([prset.cmd, prset.feature, prset.rearBlock, prset.passenger], ['set', 'easyExit', undefined, { rearBlock: false }]);
    await until('passenger rear off', () => !eePassRear.checked());
    await pastDedupe();
    eePassRet.press();
    await until('passenger returnIfMoved sent', () => be2.received.some((l) => /"passenger":\{"returnIfMoved":true\}/.test(l)));
    const priset = JSON.parse(be2.received.filter((l) => /"passenger":\{"returnIfMoved":true\}/.test(l))[0]);
    assert.deepStrictEqual([priset.cmd, priset.feature, priset.returnIfMoved, priset.passenger], ['set', 'easyExit', undefined, { returnIfMoved: true }]);
    await until('passenger return on', () => eePassRet.checked());
    assert(!eeRear.checked() && !eeRet.checked(), 'the driver\'s unchanged');
    ok(`the passenger's own "Disabled with rear passengers" and "Return even if the seat was moved": a press sends ` +
        `${JSON.stringify(prset)} / ${JSON.stringify(priset)}; the driver's rows don't change`);
    const pCases = [['ready', 'Ready', '', 'Ready', LIVE.readyPassenger], ['exiting', 'Moving out', '', 'Moving out', LIVE.exiting],
        ['out', 'Out', '', 'Out', null], ['returning', 'Returning', '', 'Returning', LIVE.returning],
        ['blocked', 'Blocked: rear passenger', 'rear passenger', 'Blocked', LIVE.blocked],
        ['out', 'Out, stopped: rear passenger', 'rear passenger', 'Out', LIVE.rearPassenger],
        ['out', 'Out: unbuckle and buckle to return', 'buckle again', 'Out', LIVE.buckle],
        ['fault', 'Fault: session: no answer', 'session: no answer', 'Fault', LIVE.fault]];
    for (const [st, long, detail, short, live] of pCases) {
        be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: st, detail }) });
        await until(`passenger ${st} ${detail}`, () => eePass.enabled && eePass.checked() && eeSays(eePass, long, short, live));
    }
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'comfort', detail: '' }) });
    await until('passenger comfort', () => eeSays(eePass, 'Disabled: IterioDev Comfort\'s easy exit is on', 'Disabled', LIVE.comfort));
    assert(eeSays(eeOn, 'Ready', 'Ready', LIVE.readyDriver), `the driver's row keeps its own status: ${eeOn.text()}`);
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'ready', detail: '' }) });
    await until('passenger automatic', () => eePassMode.enabled && eePassMode.shown() === 'Exit position: Automatic' &&
        eePassBack.visible && eePassBack.enabled && eePassBack.shown() === 'Auto move distance: Medium' && !eePassSave.visible && !eePassAll.visible &&
        !eePassSaved.visible);
    await pastDedupe();
    eePassBack.pick(2);
    await until('passenger moveBack sent', () => be2.received.some((l) => /"passenger":\{"moveBack":"max"\}/.test(l)));
    const pbset = JSON.parse(be2.received.filter((l) => /"passenger":\{"moveBack":"max"\}/.test(l))[0]);
    assert.deepStrictEqual([pbset.cmd, pbset.feature, pbset.passenger], ['set', 'easyExit', { moveBack: 'max' }]);
    await pastDedupe();
    eePassMode.pick(0);
    await until('passenger exitMode sent', () => be2.received.some((l) => /"passenger":\{"exitMode":"fixed"\}/.test(l)));
    await until('passenger fixed', () => eePassMode.shown() === 'Exit position: Fixed' && !eePassBack.visible && !eePassBack.enabled &&
        eePassSave.enabled && eePassAll.enabled && eePassSave.visible && eePassAll.visible &&
        savedSays(eePassSave, eePassSaved, 'No exit position saved', LIVE.nothingSaved));
    await pastDedupe();
    eePassSave.press();
    await until('passenger save sent', () => be2.received.some((l) => /"cmd":"saveExitPosition".*"seat":"passenger"/.test(l)));
    const psave = JSON.parse(be2.received.filter((l) => /"cmd":"saveExitPosition".*"seat":"passenger"/.test(l))[0]);
    assert.deepStrictEqual([psave.cmd, psave.seat], ['saveExitPosition', 'passenger']);
    await until('passenger saved', () => savedSays(eePassSave, eePassSaved, 'Exit position saved: fore-aft and height', 'Saved: fore-aft and height.'));
    assert(savedSays(eeSave, eeSaved, '', null), 'the driver\'s save line or pane is its own (driver is Automatic: no saved text)');
    await pastDedupe();
    eePassAll.press();
    await until('passenger saveAllAxes sent', () => be2.received.some((l) => /"passenger":\{"saveAllAxes":true\}/.test(l)));
    await until('passenger all ticked', () => eePassAll.checked());
    await pastDedupe();
    eePassSave.press();
    await until('passenger all saved', () => savedSays(eePassSave, eePassSaved, 'Exit position saved: all axes', 'Saved: all axes.'));
    be2.refuseSave = 'the passenger seat is moving';
    await pastDedupe();
    eePassSave.press();
    await until('passenger refused shown', () => savedSays(eePassSave, eePassSaved, 'Not saved: the passenger seat is moving',
        'Not saved: the passenger seat is moving.'));
    ok('Passenger seat page: own statuses in its "Easy exit" row' + (HALF ? ' and its own live texts for Ready and a rear passenger' : '') +
        ', Automatic (Auto move distance) and Fixed (Save current position with seat "passenger", Save all axes, ' +
        `${HALF ? 'the save pane' : 'saved line'}, refused save); the driver's rows are separate`);
    be2.refuseSave = '';
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'ready', rearBlock: true, returnIfMoved: true }) });
    await until('passenger rows usable', () => eePassRear.enabled && eePassRet.enabled);
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'master-off', rearBlock: true, returnIfMoved: true }) });
    be2.pushFeature('easyExit', { status: 'master-off' });
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: true, restartNeeded: false });
    await until('rows greyed, master off', () => !eeMode.enabled && !eeSave.enabled && !eeAll.enabled && !eeBack.enabled &&
        !eeRear.enabled && !eeRet.enabled && !eePass.enabled && eePass.checked() && eeSays(eePass, 'Automations are off', 'Off', MASTER_OFF_PANE) &&
        !eePassMode.enabled && !eePassSave.enabled && !eePassAll.enabled && !eePassBack.enabled && !eePassRear.enabled && !eePassRet.enabled &&
        eeBack.visible && eePassBack.visible && !eeSave.visible && !eeAll.visible && !eePassSave.visible && !eePassAll.visible);
    be2.pushFeature('easyExit', { exitMode: 'fixed' });
    await until('master off, Fixed', () => !eeBack.visible && eeSave.visible && eeAll.visible && !eeSave.enabled && !eeAll.enabled && savedSays(eeSave, eeSaved, '', null));
    ok(`master off: every row of both seat pages greyed, ${HALF ? '"Easy exit · Off"' : '"Easy exit · Automations are off"'}; ` +
        'Fixed\'s rows hidden in Automatic, shown greyed in Fixed with no saved text');

    // 9. tile tap opens the page; shutdown closes the socket and exits
    const app = sdk.holder.app;
    app.emit("entryPointExecute", APPDESC.application.entryPoints[0].uuid);
    await until("opened", () => sdk.rhmi.opened.length === 1);
    app.emit("shutdown", { reason: "test" });
    await until("exit", () => exits.length === 1);
    await until("socket closed", () => be2.clients.size === 0);
    ok("tile tap opens the page; shutdown closes the socket and exits 0");
    await be2.close();
    await filelogChecks(process.env.AUTOMATIONS_LOG);
    await startScenarios();
    await realTimingCheck();
    await renderChecks();
    await previewChecks();
    Module._load = load;
    if (!HALF) {
        console.log(`\nPASSED: ${passed} passed (node ${process.version})`);
        realExit(0);
    }
    const full = fullWidthRun();
    if (full === null) return;
    console.log(`\nPASSED: ${passed + full} passed, ${passed} at half width and ${full} at full width (node ${process.version})`);
    realExit(0);
}

/* Each help text in at most `most` pane lines: words wrapped at `width` characters a line. */
function helpLineChecks(width, most) {
    const lines = (text) => text.split('\n').reduce((n, para) => {
        let count = 1;
        let len = 0;
        para.split(' ').forEach((w) => {
            if (len && len + 1 + w.length > width) { count++; len = w.length; } else len += (len ? 1 : 0) + w.length;
        });
        return n + count;
    }, 0);
    const { HELP: APP_HELP } = require(path.join(HERE, 'src/view.js'));
    const texts = [];
    Object.keys(APP_HELP).forEach((k) => (typeof APP_HELP[k] === 'string' ? texts.push([k, APP_HELP[k]])
        : Object.keys(APP_HELP[k]).forEach((s) => texts.push([`${k} (${s})`, APP_HELP[k][s]]))));
    texts.forEach(([k, t]) => assert(lines(t) <= most, `${k}'s help takes ${lines(t)} lines of ${width} characters: ${t}`));
    ok(`every help text (${texts.length}) fits ${most} pane lines of ${width} characters`);
}

/* The full-width pass: this file again with --layout full, in a process of its own (its own fake SDK, socket and
 * log), its lines passed through. -> how many it passed; on a failure its FAILED line, marked full width, ends this run. */
function fullWidthRun() {
    console.log('\n--- full width (--layout full) ---');
    const r = spawnSync(process.execPath, [__filename, '--layout', 'full'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const out = (r.stdout || '').replace(/\n+$/, '').split('\n');
    const last = out.pop() || '';
    console.log(out.join('\n'));
    /* its errors on stdout too, so they come before the verdict line */
    if (r.stderr) console.log(r.stderr.replace(/\n+$/, ''));
    const m = /^PASSED: (\d+) passed/.exec(last);
    if (r.status !== 0 || !m) {
        process.stdout.write(`${last.replace(/^(FAILED: )?/, 'FAILED: at full width: ')}\n`, () => realExit(1));
        return null;
    }
    return Number(m[1]);
}

/* tools/render.js: the pages it draws hold the rows the app shows for a state, in application.xml's order */
async function renderChecks() {
    const render = require('./render.js');
    const texts = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/variantGroups/Common/texts/en_GB.json'), 'utf8'));
    const layout = render.parseLayout(XML);
    /* each page's components; at half width with one preview per focusable row but the main page's entry rows */
    assert.deepStrictEqual(layout.map((p) => [p.id, p.parent, p.components.length]),
        HALF ? [['1', null, 7], ['2', '1', 17], ['3', '1', 17], ['4', '1', 8], ['5', '4', 19]]
            : [['1', null, 6], ['2', '1', 10], ['3', '1', 10], ['4', '1', 5], ['5', '4', 10]]);
    const pages = await render.capture(render.EXAMPLE_STATE, UI, APPDESC, (sdk) => render.pageModel(layout, UI, sdk, texts));
    const show = (r) => [r.kind, r.text, r.value, r.checked, r.enabled].filter((v) => v !== undefined).join(' ');
    assert.deepStrictEqual(pages.map((p) => [p.title, p.wide, p.pane]), [['Automations', !HALF, HALF], ['Driver seat', !HALF, HALF],
        ['Passenger seat', !HALF, HALF], ['Steering wheel', !HALF, HALF], ['Roller steps', !HALF, HALF]],
        `five ${HALF ? 'half-width pages with a pane' : 'full-width pages'}, titled`);
    const kind = HALF ? 'valuelist' : 'dropdown';
    const L = (half, full) => (HALF ? half : full);
    assert.deepStrictEqual(pages[0].rows.map(show), [
        'checkbox Automations on true true',
        'button Driver seat true',
        'button Passenger seat true',
        'button Steering wheel true'
    ]);
    assert.deepStrictEqual(pages[1].rows.map(show), [
        'header Easy exit true',
        `checkbox Easy exit · Ready true true`,
        `${kind} Exit position Fixed true`,
        `button ${L('Save as exit position', 'Save current position as exit position')} true`
    ].concat(HALF ? [] : ['label Exit position saved: fore-aft and height true']).concat([
        'checkbox Save all axes false true',
        `checkbox ${L('Not with rear passengers', 'Disabled with rear passengers')} true true`,
        `checkbox ${L('Return even if moved', 'Return even if the seat was moved')} true true`
    ]), 'the driver: Fixed, a saved position, Ready');
    assert.deepStrictEqual(pages[2].rows.map(show), [
        'header Easy exit true',
        `checkbox Easy exit${L(' · Off', '')} false true`,
        `${kind} Exit position Automatic true`,
        `${kind} Auto move distance Medium true`,
        `checkbox ${L('Not with rear passengers', 'Disabled with rear passengers')} true true`,
        `checkbox ${L('Return even if moved', 'Return even if the seat was moved')} true true`
    ], 'the passenger: off, Automatic (its rows usable to set up before switching it on)');
    assert.deepStrictEqual(pages[3].rows.map(show), [
        'header Roller remap true',
        `checkbox ${L('Roller for volume · On', 'Roller controls volume')} true true`,
        'button Roller steps · 1 step, Medium true',
        'checkbox Roller press mutes false true'
    ], 'the wheel: the roller, the Roller steps entry row showing the current pick, and the press');
    assert.deepStrictEqual(pages[4].rows.map(show), STEP_ROWS.map(([row, , label]) =>
        `checkbox ${label} ${row === 2 ? 'true' : 'false'} true`), 'the Roller steps page: the nine rows, 1-medium ticked');
    const panes = pages.map((p) => p.rows.filter((r) => r.focusable).map((r) => r.pane));
    if (HALF) {
        assert.deepStrictEqual(panes[1], [LIVE.readyDriver, HELP.mode, pane('Saved: fore-aft and height.', HELP.save), HELP.allAxes,
            HELP.rearBlock, HELP.retDriver], 'the driver page\'s panes, its value list\'s too');
        assert.deepStrictEqual(panes[2].slice(0, 3), [LIVE.untick, HELP.mode, HELP.moveBack],
            'the passenger\'s unticked "Easy exit" and its two value lists');
        assert.deepStrictEqual(panes[3], [HELP.roller, HELP.stepsEntry, HELP.press], 'the wheel page\'s panes');
        assert.deepStrictEqual(panes[4], HELP.stepModes, 'the Roller steps page\'s panes: each row\'s own help');
        assert.deepStrictEqual(pages[0].rows.slice(1).map((r) => [r.pane, r.panePage.title, r.panePage.rows]),
            [1, 2, 3].map((i) => [undefined, pages[i].title, pages[i].rows]), 'each entry row\'s pane is the page it opens, as drawn');
        assert(pages.slice(1).every((p) => p.rows.every((r) => !r.panePage)) && !pages[0].rows[0].panePage, 'no other row has one');
        const entryPageHtml = render.pageHtml(pages[0], { focus: 'autoDriverSeat' });
        const ppage = entryPageHtml.split('<div class="ppage down">')[1];
        const own = render.pageHtml(pages[1], { focus: 'none' }).split('<div class="list down">\n')[1].split('\n</div>')[0];
        assert(entryPageHtml.indexOf('class="ptext"') < 0, 'focus on "Driver seat": its page in the pane, no text');
        assert.strictEqual((own.match(/class="row /g) || []).length, pages[1].rows.length, 'every row of the driver page');
        assert(ppage.indexOf(own) === 0 && ppage.indexOf(' focus') < 0, 'its rows as drawn on the page itself, no row focused');
    } else {
        assert(panes.every((p) => p.every((t) => t === undefined)), 'full width: no row has a pane');
    }
    const html = render.pageHtml(pages[3], {});
    assert(html.indexOf('@font-face') < 0, 'no font is named without --fonts');
    assert(html.indexOf(L('Roller for volume', 'Roller controls volume')) > 0 && /class="row checkbox focus"/.test(html), 'first stop focused');
    if (HALF) {
        assert(html.indexOf('<div class="pane"><div class="ptext"><p>Remaps the roller on the right side of the steering wheel to change the volume instead of scrolling lists.</p>' +
            '<p>Needs a head-unit restart: hold the volume knob for 30 s after enabling.</p></div></div>') > 0, 'the pane shows the focused row\'s text, a paragraph a line');
        const stepsEntryHtml = render.pageHtml(pages[3], { focus: 'autoRollerStepsEntry' });
        assert(/class="row button focus"/.test(stepsEntryHtml) &&
            stepsEntryHtml.indexOf('<p>How a roller click becomes volume steps: pick one of nine ways on the next page, each with its own help.</p>') > 0,
            'focus on the Roller steps row: its help in the pane');
        const stepsHtml = render.pageHtml(pages[4], { focus: 'autoRollerStep2' });
        assert(/class="row checkbox focus"/.test(stepsHtml) && stepsHtml.indexOf('1 step, Medium acceleration') > 0 &&
            stepsHtml.indexOf('<p>One step per click; a fast turn takes 2 per click, at most 3 up or 4 down at once.</p>') > 0,
            'the Roller steps page: the focused row\'s help in the pane');
        const opened = render.openLists(pages[1], ['autoEeMode']);
        const expectedOpen = [['autoEeMode', 'valuelist', 'Exit position', undefined, true, true, true]];
        ['Fixed', 'Automatic'].forEach((label, row) => expectedOpen.push(
            [`autoEeMode#${row}`, 'choice', label, row === 0, undefined, true, true]));
        assert.deepStrictEqual(opened.rows.slice(2, 3 + 2)
            .map((r) => [r.name, r.kind, r.text, r.checked, r.open, r.enabled, r.focusable]),
            expectedOpen, 'opened: the header, then the two choices, the selected one checked');
        const openHtml = render.pageHtml(opened, { focus: 'autoEeMode#0' });
        assert(/class="row valuelist open" style="top:208px;height:104px/.test(openHtml) && openHtml.indexOf('class="v"') < 0 &&
            /class="row choice checked focus" style="top:312px;height:104px/.test(openHtml) &&
            openHtml.indexOf('<p>• Fixed: moves to your saved exit position.</p>') > 0,
            'open: a one-line header without its value, a line per choice, the same help');
        const greyed = Object.assign({}, pages[1], { rows: pages[1].rows.map((r) => Object.assign({}, r, { enabled: false })) });
        assert.deepStrictEqual(render.openLists(greyed, ['autoEeMode']), greyed, 'a greyed list doesn\'t open');
    } else {
        assert(html.indexOf('class="pane"') < 0, 'full width: no pane drawn');
    }
    const mainHtml = render.pageHtml(pages[0], {});
    const list = mainHtml.slice(mainHtml.indexOf('<div class="list">'), mainHtml.indexOf('\n</div>'));
    assert(/class="row checkbox focus" style="top:0px/.test(list) && (list.match(/class="row /g) || []).length === pages[0].rows.length,
        'every row in the list, placed from its top');
    assert(mainHtml.indexOf('class="sbar"') < 0 && mainHtml.indexOf('overflow-y:auto') < 0 &&
        render.pageHtml(pages[0], { scroll: true }).indexOf('overflow-y:auto') > 0, 'scrolls with scroll only; no scroll bar where all rows fit');
    const long = render.pageHtml(pages[1], {});
    assert(long.indexOf('<div class="list down">') > 0 && long.indexOf('class="sbar"') > 0 &&
        render.pageHtml(pages[1], { tall: true }).indexOf('class="sbar"') < 0, 'a longer page fades at its foot beside a scroll bar, unless drawn whole');
    assert(mainHtml.indexOf('class="caret"') > 0 && render.pageHtml(pages[0], { touch: true }).indexOf('class="tab"') > 0, 'the controller\'s look, and a finger\'s');
    ok(`render.js (${HALF ? 'half width' : 'full width'}): the five pages' visible rows as the app writes them for a state, in application.xml order; ` +
        (HALF ? 'the focused row\'s pane text right of the list, value lists closed and open; ' : 'no pane; ') +
        'no font without --fonts; the scrolling list');
}

/* The package, which the Store installs, holds the shipped layout's description as tools/layout.js --write makes it */
function packageChecks() {
    const have = layout.packaged();
    const want = layout.files(LAYOUT);
    Object.keys(want).forEach((n) => assert.strictEqual(have[n], want[n], `package's ${n}: not the ${LAYOUT}-width description ` +
        '(node tools/layout.js --write)'));
    assert.strictEqual(have['application.xml'], XML);
    assert.deepStrictEqual(JSON.parse(have['uiDescription.json']), UI);
    ok(`the package holds the shipped ${LAYOUT}-width description, as tools/layout.js --write makes it`);
}

/* tools/build.js's build of the other layout: the app folder it packs holds that description, and is removed after */
function stageChecks() {
    const dir = layout.stage(LAYOUT);
    try {
        const got = layout.packaged(dir);
        assert.strictEqual(got['application.xml'], XML);
        assert.deepStrictEqual(JSON.parse(got['uiDescription.json']), UI);
        assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'src')).sort(), fs.readdirSync(path.join(HERE, 'src')).sort());
        assert(fs.existsSync(path.join(dir, 'mgu-app.json')));
    } finally {
        layout.unstage(dir);
    }
    assert(!fs.existsSync(dir), 'unstaged');
    ok(`build.js --layout ${LAYOUT}: packs a copy of the app holding the ${LAYOUT}-width description, removed afterwards`);
}

/* tools/preview.js's value lists, on the Driver seat page in Automatic: they open, take the focus and close as the
 * car's own do, and the app hears only of a choice. Leaves the page shown, its lists closed. */
async function listChecks(post, openIn, row) {
    const key = (k) => post('/key', { key: k });
    const at = (v, focus, open, why) => assert.deepStrictEqual([v.page.title, v.focus, openIn(v)], ['Driver seat', focus, open], why);
    let v = await key('right');
    assert(/opens a page/.test(v.ignored), 'right doesn\'t open a list');
    at(v, 'autoEeMode', [], 'nor move');
    v = await key('enter');
    at(v, 'autoEeMode#1', ['autoEeMode'], 'Enter opens it, on the selected choice');
    assert.deepStrictEqual(v.rows.filter((r) => r.kind === 'choice').map((r) => [r.text, r.checked]), [['Fixed', false], ['Automatic', true]]);
    v = await key('down');
    at(v, 'autoEeMoveBack', ['autoEeMode'], 'down leaves the last choice for the next row; the list stays open');
    v = await key('enter');
    at(v, 'autoEeMoveBack#1', ['autoEeMode', 'autoEeMoveBack'], 'two lists open');
    v = await key('left');
    at(v, 'autoEeMoveBack', ['autoEeMode'], 'left closes the list the focus is in, only that one');
    v = await key('up');
    v = await key('up');
    v = await key('up');
    at(v, 'autoEeMode', ['autoEeMode'], 'up through the choices to the open header');
    v = await key('left');
    at(v, 'autoEeMode', [], 'left on an open header closes it');
    v = await post('/press', { name: 'autoEeMode' });
    v = await post('/press', { name: 'autoEeMode' });
    at(v, 'autoEeMode', [], 'a press on the open header closes it');
    assert.strictEqual(v.state.easyExit.exitMode, 'automatic', 'opening and closing sets nothing');
    v = await post('/press', { name: 'autoEeMoveBack' });
    v = await post('/patch', { feature: 'easyExit', patch: { exitMode: 'fixed' } });
    assert(!v.rows.some((r) => /^autoEeMoveBack/.test(r.name)), 'Fixed hides the open list and its choices');
    at(v, 'autoEeOn', [], 'a list hidden while open closes; its focus goes to the page\'s first stop');
    return v;
}

/* tools/preview.js: one session driven through its HTTP endpoints, as the browser drives it */
async function previewChecks() {
    const http = require('http');
    const preview = require('./preview.js');
    const p = await preview.start(['--port', '0', '--layout', LAYOUT]);
    const port = p.server.address().port;
    const req = (method, url, body) => new Promise((resolve, reject) => {
        const data = body === undefined ? '' : JSON.stringify(body);
        const r = http.request({ host: '127.0.0.1', port, method, path: url, agent: false,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (d) => { text += d; });
            res.on('end', () => resolve({ status: res.statusCode, text }));
        });
        r.on('error', reject);
        r.end(data);
    });
    const SHORT = { ST_OnlineApps_Automations: 'main', ST_OnlineApps_AutomationsDriver: 'driver',
        ST_OnlineApps_AutomationsPassenger: 'passenger', ST_OnlineApps_AutomationsWheel: 'wheel',
        ST_OnlineApps_AutomationsRollerSteps: 'steps' };
    const shown = (v) => v.events.map((e) => `${SHORT[e.state]} ${e.visible}`);
    const row = (v, name) => v.rows.filter((r) => r.name === name)[0];
    const openIn = (v) => v.rows.filter((r) => r.open).map((r) => r.name);
    try {
        const home = await req('GET', '/');
        assert.strictEqual(home.status, 200);
        assert(home.text.indexOf('Automations on') > 0 && home.text.indexOf('Driver seat') > 0 && home.text.indexOf('<iframe') > 0,
            'the main page and its frame');
        const session = p.preview.id;
        const sdk = p.preview.session.sdk;
        const post = async (url, body) => {
            const r = await req('POST', url, Object.assign({ session }, body));
            assert.strictEqual(r.status, 200, `${url}: ${r.text}`);
            return JSON.parse(r.text);
        };
        /* an item chosen: at half width the value list pressed open, then its choice; at full width the drop-down's list */
        const choose = async (name, item) => {
            if (!HALF) return post('/pick', { name, row: item });
            const o = await post('/press', { name });
            assert.deepStrictEqual([openIn(o), o.focus], [[name], `${name}#${row(o, name).selected}`], 'opened, the selected choice focused');
            return post('/press', { name: `${name}#${item}` });
        };
        const visCalls = () => sdk.calls.filter((c) => /Active|Inactive|HmiVisible/.test(c));
        assert.deepStrictEqual(visCalls(), ['registerActive', 'registerHmiVisible'], 'the main page shown at the start');

        let v = await post('/press', { name: 'autoDriverSeat' });
        assert.strictEqual(v.page.title, 'Driver seat');
        assert.strictEqual(v.page.depth, 2);
        assert.deepStrictEqual(shown(v), ['main true', 'main false', 'driver true']);
        assert.deepStrictEqual(visCalls(), ['registerActive', 'registerHmiVisible', 'unregisterHmiVisible', 'registerInactive',
            'registerActive', 'registerHmiVisible'], 'the app heard the main page left and the Driver seat page shown');
        assert.strictEqual(v.focus, 'autoEeOn', 'a new page focuses its first stop (past the header)');
        assert(/class="row checkbox focus"/.test(v.html) && v.html.indexOf('Easy exit · Ready') > 0, 'the Driver seat page as render.js draws it');
        assert.strictEqual(v.html.indexOf('<p>• Moves back when you switch off.</p>') > 0, HALF, 'the focused row\'s pane at half width only');
        assert.strictEqual(p.preview.session.backend.received.filter((l) => /"cmd":"get"/.test(l)).length, 2, 'a get each time a page shows');

        assert(!row(v, 'autoEeMoveBack'), 'Auto move distance hidden in Fixed');
        await post('/key', { key: 'down' });
        v = await post('/key', { key: 'down' });
        assert.strictEqual(v.focus, 'autoEeSave');
        v = await post('/key', { key: 'right' });
        assert(/opens a page/.test(v.ignored) && !p.preview.session.backend.received.some((l) => /saveExitPosition/.test(l)),
            'right doesn\'t press a button that opens no page');
        v = await choose('autoEeMode', 1);
        assert.strictEqual(v.state.easyExit.exitMode, 'automatic');
        assert.strictEqual(row(v, 'autoEeMode').value, 'Automatic', 'the pick stays after the backend\'s push');
        assert(row(v, 'autoEeMoveBack') && row(v, 'autoEeMoveBack').enabled, 'Auto move distance shown and usable in Automatic');
        assert(!row(v, 'autoEeSave') && !row(v, 'autoEeSaved') && !row(v, 'autoEeAllAxes'), 'Fixed\'s rows hidden in Automatic');
        assert.deepStrictEqual([v.focus, openIn(v)], ['autoEeMode', []], 'the list closes on a pick, the focus on its row');
        if (HALF) v = await listChecks(post, openIn, row);

        v = await post('/patch', { feature: 'easyExit', patch: { status: 'blocked', detail: 'rear passenger' } });
        assert.strictEqual(row(v, 'autoEeOn').text, HALF ? 'Easy exit · Blocked' : 'Easy exit · Blocked: rear passenger', 'a backend change shows on the open page');
        assert.strictEqual(row(v, 'autoEeMode').pane, HALF ? HELP.mode : undefined, 'the list\'s help, at half width');

        v = await post('/back');
        assert.strictEqual(v.page.title, 'Automations');
        assert.strictEqual(v.page.depth, 1);
        assert.deepStrictEqual(shown(v).slice(3), ['driver false', 'main true']);
        assert.strictEqual(v.focus, 'autoDriverSeat', 'back on the row that opened the page');
        v = await post('/back');
        assert(/no parent/.test(v.ignored), 'the main page has no parent');

        v = await post('/press', { name: 'autoWheel' });
        assert.strictEqual(v.page.title, 'Steering wheel');
        v = await post('/press', { name: 'autoRoller' });
        assert.strictEqual(v.state.rollerRemap.enabled, false);
        assert.strictEqual(row(v, 'autoRoller').checked, false, 'a checkbox toggles');
        await pastDedupe();
        v = await post('/press', { name: 'autoRoller' });
        assert.strictEqual(row(v, 'autoRoller').checked, true);
        v = await post('/patch', { patch: { status: 'no-hook' } });
        assert.strictEqual(row(v, 'autoRoller').text, HALF ? 'Roller for volume · Restart' : 'Roller controls volume · Needs a head-unit restart',
            'a roller patch (no feature) shows');
        assert.strictEqual(row(v, 'autoRollerStepsEntry').text, 'Roller steps · 1 step, Medium',
            'the Roller steps entry row shows the current pick');

        v = await post('/key', { key: 'down' });
        assert.strictEqual(v.focus, 'autoRollerStepsEntry', 'down from the roller to the Roller steps row');
        assert.strictEqual(row(v, 'autoRollerStepsEntry').pane, HALF ? HELP.stepsEntry : undefined, 'its help in the pane');
        v = await post('/key', { key: 'right' });
        assert.strictEqual(v.page.title, 'Roller steps', 'right opens the Roller steps page');
        assert.strictEqual(v.page.depth, 3);
        assert.deepStrictEqual(shown(v).slice(-2), ['wheel false', 'steps true'], 'the wheel page left, the Roller steps page shown');
        assert.strictEqual(v.focus, 'autoRollerStep0', 'the new page focuses its first stop');
        assert.deepStrictEqual(STEP_ROWS.map(([i]) => [row(v, `autoRollerStep${i}`).text, row(v, `autoRollerStep${i}`).checked,
            row(v, `autoRollerStep${i}`).enabled]), STEP_ROWS.map(([i, , label]) => [label, i === 2, true]),
            'nine rows in order, only 1-medium ticked, all usable');
        if (HALF) assert.deepStrictEqual(STEP_ROWS.map(([i]) => row(v, `autoRollerStep${i}`).pane), HELP.stepModes, 'each row\'s help in the pane');
        else assert(STEP_ROWS.every(([i]) => row(v, `autoRollerStep${i}`).pane === undefined), 'full width: no pane');
        v = await post('/press', { name: 'autoRollerStep0' });
        assert.strictEqual(v.state.rollerRemap.steps, '1', 'pressing an unticked row sends its steps');
        assert.deepStrictEqual(STEP_ROWS.map(([i]) => row(v, `autoRollerStep${i}`).checked),
            STEP_ROWS.map(([i]) => i === 0), 'only the pressed row is ticked');
        await pastDedupe();
        const nStepSets = p.preview.session.backend.received.filter((l) => /"steps"/.test(l)).length;
        v = await post('/press', { name: 'autoRollerStep0' });
        await wait(60);
        assert.strictEqual(p.preview.session.backend.received.filter((l) => /"steps"/.test(l)).length, nStepSets,
            'pressing the ticked row sends nothing');
        assert.strictEqual(row(v, 'autoRollerStep0').checked, true, 'and it stays ticked');
        v = await post('/back');
        assert.strictEqual(v.page.title, 'Steering wheel', 'Back returns to the wheel page');
        assert.deepStrictEqual(shown(v).slice(-2), ['steps false', 'wheel true'], 'the steps page left, the wheel page shown');
        assert.strictEqual(v.focus, 'autoRollerStepsEntry', 'back on the row that opened the page');
        assert.strictEqual(row(v, 'autoRollerStepsEntry').text, 'Roller steps · 1 step', 'the entry row shows the new pick');

        v = await post('/key', { key: 'up' });
        assert.strictEqual(v.focus, 'autoRoller', 'up from the Roller steps row');
        v = await post('/key', { key: 'up' });
        assert.strictEqual(v.focus, 'autoRoller', 'up skips the header: the first stop stays');
        v = await post('/key', { key: 'esc' });
        assert.strictEqual(v.page.title, 'Automations', 'Esc goes back');
        assert.strictEqual(v.focus, 'autoWheel', 'back on the row that opened the page');
        v = await post('/key', { key: 'up' });
        assert.strictEqual(v.focus, 'autoPassengerSeat');
        v = await post('/key', { key: 'enter' });
        assert.strictEqual(v.page.title, 'Passenger seat', 'Enter presses the focused row');
        v = await post('/key', { key: 'left' });
        assert.strictEqual(v.focus, 'autoPassengerSeat', 'left goes back too, on the row that opened the page');
        await pastDedupe();
        v = await post('/key', { key: 'right' });
        assert.strictEqual(v.page.title, 'Passenger seat', 'right opens the focused row\'s page');
        v = await post('/key', { key: 'esc' });
        v = await post('/key', { key: 'up' });
        v = await post('/key', { key: 'up' });
        const on = row(v, v.focus);
        assert.strictEqual(on.name, 'autoMaster');
        assert.strictEqual(on.kind, 'checkbox');
        v = await post('/key', { key: 'right' });
        assert(/opens a page/.test(v.ignored) && row(v, on.name).checked === on.checked, 'right leaves a checkbox alone');
        v = await post('/press', { name: 'autoEeOn' });
        assert(/not on this page/.test(v.ignored));

        const stale = await req('POST', '/back', { session: session - 1 });
        assert.strictEqual(stale.status, 409, 'an older tab\'s input is refused');
        await req('GET', '/');
        assert.strictEqual(p.preview.id, session + 1);
        assert.strictEqual(p.preview.session.backend.state.rollerRemap.steps, '1-medium', 'a reload starts from the state again');
        assert.strictEqual(p.preview.stack.length, 1);
        assert.strictEqual((await req('POST', '/back', { session })).status, 409, 'the first tab is stale after a reload');
    } finally {
        await preview.close(p);
    }
    ok('preview.js: the seat, wheel and Roller steps pages opened and left with the HMI\'s visible events, picks kept after the push, ' +
        'checkbox rows, backend patches, keys, and a reload starting afresh');
}

const realExit = process.exit.bind(process);
main().catch((e) => {
    console.error(`FAIL ${e.stack || e.message}`);
    /* one line that survives a run cut with tail: where it stopped and why */
    const why = String(e && e.message || e).split('\n')[0];
    /* exit once it is written: a pipe on macOS is written asynchronously, and an exit right away can lose it */
    process.stdout.write(`FAILED: ${passed} passed, then failed after ${lastOk ? `"${lastOk}"` : 'the start'} [${why}] (node ${process.version})\n`,
        () => realExit(1));
});
