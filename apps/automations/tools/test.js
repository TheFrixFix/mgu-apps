// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Runs the app's modules against the fake SDK (built from the shipped
 * uiDescription.json) and a fake backend socket. Run on the car's Node 8.16.2
 * from the repo root:
 *
 *   node scripts/test-all.js --only app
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

function eeTextsOf(ee, id) {
    return ee.components[id].rows.map((r) => (r.Text || r.ItemText).value);
}

function staticChecks() {
    const c = UI.containers['1'];
    const ids = (XML.match(/<component id="(\d+)" type="(\w+)"/g) || []).map((s) => s.match(/id="(\d+)" type="(\w+)"/).slice(1).join(' '));
    const all = [].concat(...Object.keys(UI.containers).map((k) => Object.keys(UI.containers[k].components)
        .map((id) => `${id} ${UI.containers[k].components[id].type}`)));
    assert.deepStrictEqual(ids.slice().sort(), all.slice().sort(), 'xml and uiDescription agree');
    assert.deepStrictEqual(ids.filter((s) => parseInt(s, 10) >= 30), ['30 title', '31 checkBox', '32 label', '42 checkBox', '43 label', '33 checkBox', '34 label',
        '35 dropDownMenu', '36 button', '37 label', '38 checkBox', '39 dropDownMenu', '44 label', '45 dropDownMenu', '46 button',
        '47 label', '48 checkBox', '49 dropDownMenu', '40 label', '41 checkBox'], 'the page order: both seats at the top, each exit position, then Return');
    assert.deepStrictEqual(Object.keys(c.components).map((id) => c.components[id].name),
        ['autoTitle', 'autoMaster', 'autoMasterStatus', 'autoEasyExit', 'autoHeadWheel', 'autoRoller', 'autoRollerStatus', 'autoRollerAccel']);
    assert(/id="13" type="button" widget="LT_Button_1Row">\s*<property id="2" value="1"\/>\s*<property id="3" value="3"\/>/.test(XML),
        '"Easy exit" button on the main page, focusable');
    const ee = UI.containers['2'];
    assert.deepStrictEqual([ee.name, ee.properties.ParentState.value], ['ST_OnlineApps_AutomationsEasyExit', 1], 'the Easy exit page, child of the main page');
    assert(/<container id="2" type="state" widget="LT_State_Wide">\s*<property id="9" value="1"\/>/.test(XML), 'its parent in the layout too');
    assert.deepStrictEqual(Object.keys(ee.components).map((id) => ee.components[id].name), ['autoEeTitle', 'autoEeOn', 'autoEeStatus',
        'autoEeRearBlock', 'autoEeHeadPosition', 'autoEeMode', 'autoEeSave', 'autoEeSaved', 'autoEeAllAxes', 'autoEeMoveBack',
        'autoEeHeadReturn', 'autoEeReturnIfMoved', 'autoEePassenger', 'autoEePassengerStatus', 'autoEeHeadPassengerPosition',
        'autoEePassengerMode', 'autoEePassengerSave', 'autoEePassengerSaved', 'autoEePassengerAllAxes', 'autoEePassengerBack']);
    assert.deepStrictEqual([ee.components['42'].rows[0].Text.value, ee.components['42'].rows[0].eParam_RowSelected.value],
        ['Passenger seat', false], 'the passenger seat row, off by default');
    assert.deepStrictEqual([ee.components['43'].type, ee.components['44'].rows[0].Text.value,
        ee.components['45'].cells.HeaderText.value, eeTextsOf(ee, '45'), eeTextsOf(ee, '46'), eeTextsOf(ee, '48'),
        ee.components['49'].cells.HeaderText.value, eeTextsOf(ee, '49')],
    ['label', 'Passenger exit position', 'Exit position', ['Fixed', 'Automatic'], ['Save current position as exit position'],
        ['Save all axes'], 'Seat moves back', ['A little', 'Medium', 'Max']], 'the passenger exit position rows');
    assert(/id="42" type="checkBox" widget="LT_CheckBox_1Row">\s*<property id="2" value="1"\/>\s*<property id="3" value="3"\/>/.test(XML), 'passenger seat focusable');
    ['45', '49'].forEach((id) => assert(new RegExp(`id="${id}" type="dropDownMenu" widget="LT_DropDownMenu_1Row_2Col3070">\\s*<property id="2" value="1"\\/>\\s*<property id="3" value="3"\\/>`).test(XML), `passenger drop-down ${id}`));
    assert.deepStrictEqual([ee.components['40'].rows[0].Text.value, ee.components['41'].type, ee.components['41'].rows[0].Text.value,
        ee.components['41'].rows[0].eParam_RowSelected.value], ['Return', 'checkBox', 'Return even if the seat was moved', true],
    'the return rows, on by default');
    assert(/id="40" type="label" widget="LT_Label_Header_1Row">\s*<property id="2" value="1"\/>\s*<property id="3" value="0"\/>/.test(XML), 'the return header unfocusable');
    assert(/id="41" type="checkBox" widget="LT_CheckBox_1Row">\s*<property id="2" value="1"\/>\s*<property id="3" value="3"\/>/.test(XML), 'the return row focusable');
    assert.strictEqual(ee.components['31'].rows[0].Text.value, 'Driver seat');
    assert.deepStrictEqual([ee.components['33'].type, ee.components['33'].rows[0].Text.value, ee.components['33'].rows[0].eParam_RowSelected.value],
        ['checkBox', 'Disabled with rear passengers', true], 'the rear passenger row, on by default');
    assert(/id="33" type="checkBox" widget="LT_CheckBox_1Row">\s*<property id="2" value="1"\/>\s*<property id="3" value="3"\/>/.test(XML), 'focusable');
    const eeTexts = (id) => { const k = ee.components[id]; return k.rows.map((r) => (r.Text || r.ItemText).value); };
    assert.deepStrictEqual([eeTexts('34'), ee.components['35'].cells.HeaderText.value, eeTexts('35'), eeTexts('36'),
        eeTexts('38'), ee.components['39'].cells.HeaderText.value, eeTexts('39')],
        [['Exit position'], 'Exit position', ['Fixed', 'Automatic'], ['Save current position as exit position'],
            ['Save all axes'], 'Seat moves back', ['A little', 'Medium', 'Max']], 'the exit position rows, as the prototype');
    assert(/id="34" type="label" widget="LT_Label_Header_1Row">\s*<property id="2" value="1"\/>\s*<property id="3" value="0"\/>/.test(XML), 'its header unfocusable');
    ['35', '39'].forEach((id) => assert(new RegExp(`id="${id}" type="dropDownMenu" widget="LT_DropDownMenu_1Row_2Col3070">\\s*<property id="2" value="1"\\/>\\s*<property id="3" value="3"\\/>`).test(XML), `drop-down ${id}`));
    ['en_GB', 'en_US', 'de_DE'].forEach((l) => {
        const t = JSON.parse(fs.readFileSync(path.join(PKG, `rhmiData/variantGroups/Common/texts/${l}.json`), 'utf8'));
        assert(t.SID_AUTO_EE_TITLE, `${l}: the Easy exit title`);
    });
    assert(/id="23" type="dropDownMenu" widget="LT_DropDownMenu_1Row_2Col3070">\s*<property id="2" value="1"\/>\s*<property id="3" value="3"\/>/.test(XML),
        'acceleration: the native drop-down (as in Waze on cluster), visible and focusable');
    const dd = c.components['23'];
    assert.deepStrictEqual([dd.cells.HeaderText.value, dd.rows.map((r) => r.ItemText.value), dd.cells.SelectedItem.value, dd.properties.Enabled.value],
        ['Volume acceleration', ['Off', 'Low', 'Medium'], 2, 0], 'items in ACCEL_LEVELS order (no High), Medium shown (the backend\'s default), greyed until a state');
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
    manifestChecks(pkg);
    ok('UI description: master checkbox and its hidden status row first, the "Easy exit" button (its page: title, "Driver seat", status), then header, roller checkbox, status line, "Volume acceleration" drop-down (Off/Low/Medium); entry point "Automations" with icon');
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
    const status = sdk.byName.autoRollerStatus;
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
    await until('status line shown', () => status.visible && status.text() === 'Automations service not running');
    assert.strictEqual(roller.enabled, false);
    assert.strictEqual(roller.checked(), false);
    const accel = sdk.byName.autoRollerAccel;
    assert.strictEqual(accel.enabled, false, 'drop-down greyed without a backend');
    roller.press();
    assert.strictEqual(roller.checked(), true, 'the HMI ticks it itself');
    await until('a press while greyed is written back', () => !roller.checked());
    ok('no backend: checkbox greyed and unticked, status "Automations service not running"');

    // 2. backend appears (the next retry connects) with enabled=true active
    const be = new FakeBackend(SOCK, { version: 1, rollerRemap: { enabled: true, status: 'active', detail: '' } });
    await be.listen();
    const t0 = Date.now();
    await until('connected and ticked', () => roller.enabled && roller.checked());
    const dt = Date.now() - t0;
    assert.strictEqual(status.visible, false);
    ok(`backend started later: connected after ${dt} ms (retry every ${RECONNECT_MS} ms here, 2 s on the car), checkbox enabled and ticked, no status line`);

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
    await pastDedupe();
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
    await until('reconnected', () => roller.enabled && roller.checked() && status.text() === 'Needs a head-unit restart');
    ok('backend restart: reconnected at the next retry, shows the new state');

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
    accel.pick(1);
    await until('acceleration set', () => be2.received.some((l) => /"acceleration"/.test(l)));
    const aset = JSON.parse(be2.received.filter((l) => /"acceleration"/.test(l))[0]);
    assert.deepStrictEqual([aset.cmd, aset.feature, aset.acceleration, aset.enabled, typeof aset.id], ['set', 'rollerRemap', 'low', undefined, 'number']);
    await until('Low from the state', () => be2.state.rollerRemap.acceleration === 'low' && accel.cells.SelectedItem === 1);
    ok(`picking Low sends ${JSON.stringify(aset)}; the pushed state keeps Low`);
    be2.push({ acceleration: 'medium' });
    await until('Medium written', () => accel.shown() === 'Volume acceleration: Medium');
    ok('a pushed level (changed elsewhere) is written to the drop-down');
    be2.push({ enabled: false, status: 'off' });
    await pastDedupe();
    accel.pick(0);
    await until('off sent while roller off', () => be2.received.some((l) => /"acceleration":"off"/.test(l)));
    await until('Off shown', () => accel.shown() === 'Volume acceleration: Off' && accel.enabled);
    ok('roller off: the drop-down stays usable (the level is kept for the next start)');
    be2.push({ enabled: true, status: 'active', acceleration: 'medium' });
    await until('medium again', () => accel.shown() === 'Volume acceleration: Medium');
    be2.push({ acceleration: 'high' });
    await until('greyed on high', () => !accel.enabled);
    ok('a level the app doesn\'t offer (an older service\'s "high"): the drop-down is greyed');
    be2.push({ acceleration: 'medium' });
    await until('medium after high', () => accel.enabled && accel.shown() === 'Volume acceleration: Medium');

    // 8. master switch
    const master = sdk.byName.autoMaster;
    const mstatus = sdk.byName.autoMasterStatus;
    be2.push({ enabled: true, status: 'active' }, { enabled: true, hookLoaded: true, restartNeeded: false });
    await until('master on, no restart line', () => master.enabled && master.checked() && !mstatus.visible && !status.visible);
    ok('master on and hook loaded: "Automations on" ticked, no restart line');
    await pastDedupe();
    master.press();
    await until('master set', () => be2.received.some((l) => /"feature":"master"/.test(l)));
    const mset = JSON.parse(be2.received.filter((l) => /"feature":"master"/.test(l))[0]);
    assert.deepStrictEqual([mset.cmd, mset.feature, mset.enabled], ['set', 'master', false]);
    await until('master off view', () => !master.checked() && !mstatus.visible &&
        !roller.enabled && roller.checked() && status.text() === 'Automations are off');
    ok(`master toggle sends ${JSON.stringify(mset)}; off + hook loaded: no restart line (the hook passes everything on); roller greyed, keeps its tick, "Automations are off"`);
    const nSet = be2.received.filter((l) => /"feature":"rollerRemap"/.test(l)).length;
    await pastDedupe();
    roller.press();
    await wait(60);
    assert.strictEqual(be2.received.filter((l) => /"feature":"rollerRemap"/.test(l)).length, nSet, 'no set while master off');
    assert.strictEqual(roller.checked(), true, 'the kept tick is written back');
    ok('a press on the greyed roller sends nothing and the kept tick stays');
    assert.strictEqual(accel.enabled, false, 'drop-down greyed while master is off');
    const nAccel = be2.received.filter((l) => /"acceleration"/.test(l)).length;
    await pastDedupe();
    accel.pick(1);
    await until('Medium written back', () => accel.shown() === 'Volume acceleration: Medium');
    assert.strictEqual(be2.received.filter((l) => /"acceleration"/.test(l)).length, nAccel, 'no acceleration set while master off');
    ok('master off: the drop-down is greyed; an item picked anyway sends nothing and the kept level is written back');
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: false, restartNeeded: false });
    await until('fully off', () => !mstatus.visible && !roller.enabled && status.text() === 'Automations are off');
    ok('master off after restart (hook not loaded): no restart line');
    await pastDedupe();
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

    // 10. the Easy exit page
    const eeButton = sdk.byName.autoEasyExit;
    const eeOn = sdk.byName.autoEeOn;
    const eeStatus = sdk.byName.autoEeStatus;
    be2.push({ enabled: true, status: 'active' }, { enabled: true, hookLoaded: true, restartNeeded: false });
    await until('older backend: easy exit greyed', () => master.checked() && !eeOn.enabled &&
        eeStatus.visible && eeStatus.text() === 'Needs a newer Automations service');
    ok('a backend without easyExit (older): "Driver seat" greyed, "Needs a newer Automations service"');
    eeButton.press();
    await until('easy exit page opened', () => sdk.rhmi.openedStates.indexOf('ST_OnlineApps_AutomationsEasyExit') >= 0);
    ok('"Easy exit" on the main page opens the Easy exit page');
    be2.pushFeature('easyExit', { enabled: false, status: 'off', detail: '' });
    await until('easy exit off', () => eeOn.enabled && !eeOn.checked() && !eeStatus.visible);
    await pastDedupe();
    eeOn.press();
    await until('easyExit set', () => be2.received.some((l) => /"feature":"easyExit"/.test(l)));
    const eset = JSON.parse(be2.received.filter((l) => /"feature":"easyExit"/.test(l))[0]);
    assert.deepStrictEqual([eset.cmd, eset.feature, eset.enabled, typeof eset.id], ['set', 'easyExit', true, 'number']);
    await until('starting', () => eeOn.checked() && eeStatus.visible && eeStatus.text() === 'Starting…');
    ok(`"Driver seat" sends ${JSON.stringify(eset)}; the pushed state ticks it, "Starting…"`);
    const eeCases = [['ready', 'Ready'], ['exiting', 'Moving out'], ['out', 'Out'], ['returning', 'Returning'], ['error', 'Not working'],
        ['blocked', 'Blocked: rear passenger', 'rear passenger'], ['out', 'Out, stopped: rear passenger', 'rear passenger'],
        ['out', 'Out, returns at the next standstill', 'returns at the next standstill'],
        ['out', 'Out, returns when the door shuts', 'returns when the door shuts'],
        ['out', 'Out: unbuckle and buckle to return', 'buckle again'],
        ['fault', 'Fault: session: no answer', 'session: no answer'], ['fault', 'Fault', '']];
    for (const [st, text, detail] of eeCases) {
        be2.pushFeature('easyExit', { enabled: true, status: st, detail: detail || '' });
        await until(`easy exit ${st}`, () => eeOn.enabled && eeOn.checked() && eeStatus.visible && eeStatus.text() === text);
    }
    ok('easy exit states: ready "Ready", exiting "Moving out", out "Out", returning "Returning", error "Not working", ' +
        'blocked "Blocked: rear passenger", out after a rear buckle "Out, stopped: rear passenger", out with the rest ' +
        'held "Out, returns at the next standstill", out with the door open at the return "Out, returns when the door ' +
        'shuts", out with nothing new to return it "Out: unbuckle and buckle to return", fault "Fault: <reason>"');
    be2.pushFeature('easyExit', { enabled: true, status: 'comfort', detail: '' });
    await until('easy exit comfort, on', () => eeOn.enabled && eeOn.checked() && eeStatus.visible &&
        eeStatus.text() === 'Disabled: Comfort\'s easy exit is on');
    be2.pushFeature('easyExit', { enabled: false, status: 'comfort', detail: '' });
    await until('easy exit comfort, off', () => eeOn.enabled && !eeOn.checked() && eeStatus.visible &&
        eeStatus.text() === 'Comfort\'s easy exit is on');
    ok('Comfort\'s easy exit on: "Disabled: Comfort\'s easy exit is on" while ours is on; switched off, the line ' +
        'still says why switching it on is refused');
    be2.pushFeature('easyExit', { enabled: true, status: 'ready', detail: '' });
    be2.pushFeature('easyExit', { status: 'master-off' });
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: true, restartNeeded: false });
    await until('easy exit master off', () => !eeOn.enabled && eeOn.checked() && eeStatus.text() === 'Automations are off');
    ok('master off: "Driver seat" greyed with its kept tick, "Automations are off"');
    const nGet = be2.received.filter((l) => /"cmd":"get"/.test(l)).length;
    sdk.byName.ST_OnlineApps_AutomationsEasyExit.emit('visible', { visible: true });
    await until('get on show', () => be2.received.filter((l) => /"cmd":"get"/.test(l)).length === nGet + 1);
    ok('showing the Easy exit page sends get');

    // 11. the exit position rows (Fixed / Automatic)
    const eeMode = sdk.byName.autoEeMode;
    const eeSave = sdk.byName.autoEeSave;
    const eeSaved = sdk.byName.autoEeSaved;
    const eeAll = sdk.byName.autoEeAllAxes;
    const eeBack = sdk.byName.autoEeMoveBack;
    be2.push({ enabled: true, status: 'active' }, { enabled: true, hookLoaded: true, restartNeeded: false });
    be2.pushFeature('easyExit', { enabled: true, status: 'ready' });
    await until('older backend: exit rows greyed', () => eeOn.enabled && !eeMode.enabled && !eeSave.enabled && !eeAll.enabled && !eeBack.enabled);
    ok('a backend without the exit position settings: its rows are greyed');
    const eeRear = sdk.byName.autoEeRearBlock;
    await until('older backend: rear row greyed', () => !eeRear.enabled);
    be2.pushFeature('easyExit', { rearBlock: true });
    await until('rear row on', () => eeRear.enabled && eeRear.checked());
    await pastDedupe();
    eeRear.press();
    await until('rearBlock sent', () => be2.received.some((l) => /"rearBlock":false/.test(l)));
    const rset = JSON.parse(be2.received.filter((l) => /"rearBlock"/.test(l))[0]);
    assert.deepStrictEqual([rset.cmd, rset.feature, rset.rearBlock, rset.enabled], ['set', 'easyExit', false, undefined]);
    await until('rear row off', () => eeRear.enabled && !eeRear.checked());
    ok(`"Disabled with rear passengers": greyed for a backend without it, ticked when on; a press sends ${JSON.stringify(rset)}`);
    const eeRet = sdk.byName.autoEeReturnIfMoved;
    await until('older backend: return row greyed', () => !eeRet.enabled);
    be2.pushFeature('easyExit', { returnIfMoved: true });
    await until('return row on', () => eeRet.enabled && eeRet.checked());
    await pastDedupe();
    eeRet.press();
    await until('returnIfMoved sent', () => be2.received.some((l) => /"returnIfMoved":false/.test(l)));
    const riset = JSON.parse(be2.received.filter((l) => /"returnIfMoved"/.test(l))[0]);
    assert.deepStrictEqual([riset.cmd, riset.feature, riset.returnIfMoved, riset.enabled], ['set', 'easyExit', false, undefined]);
    await until('return row off', () => eeRet.enabled && !eeRet.checked());
    ok(`"Return even if the seat was moved": greyed for a backend without it, ticked when on; a press sends ${JSON.stringify(riset)}`);
    be2.pushFeature('easyExit', { exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null });
    await until('automatic', () => eeMode.enabled && eeMode.shown() === 'Exit position: Automatic' && eeBack.enabled &&
        eeBack.shown() === 'Seat moves back: Medium' && !eeSave.enabled && !eeAll.enabled && !eeSaved.visible);
    ok('Automatic: "Seat moves back" usable (Medium shown); Save current position and Save all axes greyed');
    await pastDedupe();
    eeBack.pick(2);
    await until('moveBack sent', () => be2.received.some((l) => /"moveBack"/.test(l)));
    const bset = JSON.parse(be2.received.filter((l) => /"moveBack"/.test(l))[0]);
    assert.deepStrictEqual([bset.cmd, bset.feature, bset.moveBack, bset.enabled], ['set', 'easyExit', 'max', undefined]);
    await until('Max shown', () => eeBack.shown() === 'Seat moves back: Max');
    ok(`picking Max sends ${JSON.stringify(bset)}`);
    await pastDedupe();
    eeMode.pick(0);
    await until('exitMode sent', () => be2.received.some((l) => /"exitMode":"fixed"/.test(l)));
    await until('fixed', () => eeMode.shown() === 'Exit position: Fixed' && !eeBack.enabled && eeSave.enabled && eeAll.enabled &&
        eeSaved.visible && eeSaved.text() === 'No exit position saved');
    ok('Fixed: Save current position and Save all axes usable, "No exit position saved"; Seat moves back greyed');
    await pastDedupe();
    eeSave.press();
    await until('save sent', () => be2.received.some((l) => /"saveExitPosition"/.test(l)));
    assert.strictEqual(JSON.parse(be2.received.filter((l) => /"saveExitPosition"/.test(l))[0]).cmd, 'saveExitPosition');
    await until('saved', () => eeSaved.text() === 'Exit position saved: fore-aft and height');
    ok('Save current position sends {"cmd":"saveExitPosition"}; the saved position shows "Exit position saved: fore-aft and height"');
    await pastDedupe();
    eeAll.press();
    await until('saveAllAxes sent', () => be2.received.some((l) => /"saveAllAxes":true/.test(l)));
    await until('all ticked', () => eeAll.checked());
    await pastDedupe();
    eeSave.press();
    await until('all saved', () => eeSaved.text() === 'Exit position saved: all axes');
    ok('Save all axes sends saveAllAxes true; saving then stores all axes');
    be2.refuseSave = 'the seat is moving';
    await pastDedupe();
    eeSave.press();
    await until('refused shown', () => eeSaved.text() === 'Not saved: the seat is moving');
    ok('a refused save shows "Not saved: <why>"');
    be2.refuseSave = '';

    // 11b. the Passenger seat row, its status and its own exit position settings
    const eePass = sdk.byName.autoEePassenger;
    const eePassStatus = sdk.byName.autoEePassengerStatus;
    const eePassMode = sdk.byName.autoEePassengerMode;
    const eePassSave = sdk.byName.autoEePassengerSave;
    const eePassSaved = sdk.byName.autoEePassengerSaved;
    const eePassAll = sdk.byName.autoEePassengerAllAxes;
    const eePassBack = sdk.byName.autoEePassengerBack;
    assert.strictEqual(eePass.enabled, false, 'an older backend without easyExit.passenger greys the Passenger seat row');
    assert.strictEqual(eePassStatus.visible, true);
    assert.strictEqual(eePassStatus.text(), 'Needs a newer Automations service');
    ok('a backend without the passenger part (older): "Passenger seat" greyed, "Needs a newer Automations service"');
    const pSection = (p) => Object.assign({ enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium',
        saveAllAxes: false, exitPosition: null }, p || {});
    be2.pushFeature('easyExit', { enabled: true, status: 'ready', exitMode: 'automatic', moveBack: 'medium',
        saveAllAxes: false, exitPosition: null, passenger: pSection() });
    await until('passenger row enabled, off', () => eePass.enabled && !eePass.checked() && !eePassStatus.visible);
    await pastDedupe();
    eePass.press();
    await until('passenger enabled sent', () => be2.received.some((l) => /"passenger":\{"enabled":true\}/.test(l)));
    const pset = JSON.parse(be2.received.filter((l) => /"passenger":\{"enabled":true\}/.test(l))[0]);
    assert.deepStrictEqual([pset.cmd, pset.feature, pset.passenger, pset.enabled], ['set', 'easyExit', { enabled: true }, undefined]);
    await until('passenger starting', () => eePass.checked() && eePassStatus.visible && eePassStatus.text() === 'Starting…');
    ok(`"Passenger seat" sends ${JSON.stringify(pset)}; the pushed state ticks it, "Starting…"`);
    const pCases = [['ready', 'Ready'], ['exiting', 'Moving out'], ['out', 'Out'], ['returning', 'Returning'],
        ['blocked', 'Blocked: rear passenger', 'rear passenger'], ['out', 'Out, stopped: rear passenger', 'rear passenger'],
        ['out', 'Out: unbuckle and buckle to return', 'buckle again'],
        ['fault', 'Fault: session: no answer', 'session: no answer']];
    for (const [st, text, detail] of pCases) {
        be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: st, detail: detail || '' }) });
        await until(`passenger ${st}`, () => eePass.enabled && eePass.checked() && eePassStatus.visible && eePassStatus.text() === text);
    }
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'comfort', detail: '' }) });
    await until('passenger comfort', () => eePassStatus.text() === 'Disabled: Comfort\'s easy exit is on');
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'ready', detail: '' }) });
    await until('passenger automatic', () => eePassMode.enabled && eePassMode.shown() === 'Exit position: Automatic' &&
        eePassBack.enabled && eePassBack.shown() === 'Seat moves back: Medium' && !eePassSave.enabled && !eePassAll.enabled &&
        !eePassSaved.visible);
    await pastDedupe();
    eePassBack.pick(2);
    await until('passenger moveBack sent', () => be2.received.some((l) => /"passenger":\{"moveBack":"max"\}/.test(l)));
    const pbset = JSON.parse(be2.received.filter((l) => /"passenger":\{"moveBack":"max"\}/.test(l))[0]);
    assert.deepStrictEqual([pbset.cmd, pbset.feature, pbset.passenger], ['set', 'easyExit', { moveBack: 'max' }]);
    await pastDedupe();
    eePassMode.pick(0);
    await until('passenger exitMode sent', () => be2.received.some((l) => /"passenger":\{"exitMode":"fixed"\}/.test(l)));
    await until('passenger fixed', () => eePassMode.shown() === 'Exit position: Fixed' && !eePassBack.enabled &&
        eePassSave.enabled && eePassAll.enabled && eePassSaved.visible && eePassSaved.text() === 'No exit position saved');
    await pastDedupe();
    eePassSave.press();
    await until('passenger save sent', () => be2.received.some((l) => /"cmd":"saveExitPosition".*"seat":"passenger"/.test(l)));
    const psave = JSON.parse(be2.received.filter((l) => /"cmd":"saveExitPosition".*"seat":"passenger"/.test(l))[0]);
    assert.deepStrictEqual([psave.cmd, psave.seat], ['saveExitPosition', 'passenger']);
    await until('passenger saved', () => eePassSaved.text() === 'Exit position saved: fore-aft and height');
    assert.strictEqual(eeSaved.visible, false, 'the driver\'s saved line is its own (driver is Automatic: hidden)');
    await pastDedupe();
    eePassAll.press();
    await until('passenger saveAllAxes sent', () => be2.received.some((l) => /"passenger":\{"saveAllAxes":true\}/.test(l)));
    await until('passenger all ticked', () => eePassAll.checked());
    await pastDedupe();
    eePassSave.press();
    await until('passenger all saved', () => eePassSaved.text() === 'Exit position saved: all axes');
    be2.refuseSave = 'the passenger seat is moving';
    await pastDedupe();
    eePassSave.press();
    await until('passenger refused shown', () => eePassSaved.text() === 'Not saved: the passenger seat is moving');
    ok('Passenger seat: own statuses, Automatic (Seat moves back) and Fixed (Save current position with seat "passenger", ' +
        'Save all axes, saved line, refused save); the driver\'s rows are separate');
    be2.refuseSave = '';
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'master-off' }) });
    be2.pushFeature('easyExit', { status: 'master-off' });
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: true, restartNeeded: false });
    await until('rows greyed, master off', () => !eeMode.enabled && !eeSave.enabled && !eeAll.enabled && !eeBack.enabled &&
        !eeRear.enabled && !eeRet.enabled && !eePass.enabled && eePass.checked() && eePassStatus.text() === 'Automations are off' &&
        !eePassMode.enabled && !eePassSave.enabled && !eePassAll.enabled && !eePassBack.enabled);
    ok('master off: every exit position row (both seats), "Disabled with rear passengers" and "Return even if the seat was moved" greyed');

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
    console.log(`\nPASSED: ${passed} passed (node ${process.version})`);
    Module._load = load;
    realExit(0);
}

/* tools/render.js: the pages it draws hold the rows the app shows for a state, in application.xml's order */
async function renderChecks() {
    const render = require('./render.js');
    const texts = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/variantGroups/Common/texts/en_GB.json'), 'utf8'));
    const layout = render.parseLayout(XML);
    assert.deepStrictEqual(layout.map((p) => [p.id, p.parent, p.components.length]), [['1', null, 8], ['2', '1', 20]]);
    const pages = await render.capture(render.EXAMPLE_STATE, UI, APPDESC, (sdk) => render.pageModel(layout, UI, sdk, texts));
    const show = (r) => [r.kind, r.text, r.value, r.checked, r.enabled].filter((v) => v !== undefined).join(' ');
    assert.strictEqual(pages[0].title, 'Automations');
    assert.deepStrictEqual(pages[0].rows.map(show), [
        'checkbox Automations on true true',
        'button Easy exit true',
        'header Steering wheel true',
        'checkbox Roller controls volume true true',
        'dropdown Volume acceleration Medium true'
    ]);
    const ee = pages[1];
    assert.strictEqual(ee.title, 'Easy exit');
    assert.strictEqual(ee.rows[0].text, 'Driver seat');
    assert.strictEqual(ee.rows[1].text, 'Ready', 'the status line as the app writes it');
    assert(ee.rows.some((r) => r.kind === 'dropdown' && r.text === 'Seat moves back' && !r.enabled), 'Seat moves back greyed in Fixed');
    const html = render.pageHtml(pages[0], {});
    assert(html.indexOf('@font-face') < 0, 'no font is named without --fonts');
    assert(html.indexOf('Roller controls volume') > 0 && /class="row checkbox focus"/.test(html), 'first stop focused');
    assert(html.indexOf('class="list"') < 0 && /class="row checkbox focus" style="top:90px/.test(html), 'no scrolling list without scroll');
    const scrolled = render.pageHtml(pages[0], { scroll: true });
    const list = scrolled.slice(scrolled.indexOf('<div class="list">'), scrolled.indexOf('</body>'));
    assert(/class="row checkbox focus" style="top:0px/.test(list) && (list.match(/class="row /g) || []).length === pages[0].rows.length,
        'with scroll, every row in the list, placed from its top');
    ok('render.js: each page\'s visible rows as the app writes them for a state, in application.xml order; no font without --fonts; the scrolling list');
}

/* tools/preview.js: one session driven through its HTTP endpoints, as the browser drives it */
async function previewChecks() {
    const http = require('http');
    const preview = require('./preview.js');
    const p = await preview.start(['--port', '0']);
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
    const MAIN = 'ST_OnlineApps_Automations';
    const EE = 'ST_OnlineApps_AutomationsEasyExit';
    const shown = (v) => v.events.map((e) => `${e.state === EE ? 'ee' : 'main'} ${e.visible}`);
    const row = (v, name) => v.rows.filter((r) => r.name === name)[0];
    try {
        const home = await req('GET', '/');
        assert.strictEqual(home.status, 200);
        assert(home.text.indexOf('Roller controls volume') > 0 && home.text.indexOf('<iframe') > 0, 'the page and its frame');
        const session = p.preview.id;
        const sdk = p.preview.session.sdk;
        const post = async (url, body) => {
            const r = await req('POST', url, Object.assign({ session }, body));
            assert.strictEqual(r.status, 200, `${url}: ${r.text}`);
            return JSON.parse(r.text);
        };
        const visCalls = () => sdk.calls.filter((c) => /Active|Inactive|HmiVisible/.test(c));
        assert.deepStrictEqual(visCalls(), ['registerActive', 'registerHmiVisible'], 'the main page shown at the start');

        let v = await post('/press', { name: 'autoEasyExit' });
        assert.strictEqual(v.page.title, 'Easy exit');
        assert.strictEqual(v.page.depth, 2);
        assert.deepStrictEqual(shown(v), ['main true', 'main false', 'ee true']);
        assert.deepStrictEqual(visCalls(), ['registerActive', 'registerHmiVisible', 'unregisterHmiVisible', 'registerInactive',
            'registerActive', 'registerHmiVisible'], 'the app heard the main page left and the easy exit page shown');
        assert.strictEqual(v.focus, 'autoEeOn', 'a new page focuses its first stop');
        assert(/class="row checkbox focus"/.test(v.html) && v.html.indexOf('Driver seat') > 0, 'the easy exit page as render.js draws it');
        assert.strictEqual(p.preview.session.backend.received.filter((l) => /"cmd":"get"/.test(l)).length, 2, 'a get each time a page shows');

        assert(!row(v, 'autoEeMoveBack').enabled, 'Seat moves back greyed in Fixed');
        v = await post('/pick', { name: 'autoEeMode', row: 1 });
        assert.strictEqual(v.state.easyExit.exitMode, 'automatic');
        assert.strictEqual(row(v, 'autoEeMode').value, 'Automatic', 'the pick stays after the backend\'s push');
        assert(row(v, 'autoEeMoveBack').enabled, 'Seat moves back usable in Automatic');
        assert.strictEqual(v.focus, 'autoEeMode');

        v = await post('/patch', { feature: 'easyExit', patch: { status: 'blocked', detail: 'rear passenger' } });
        assert.strictEqual(row(v, 'autoEeStatus').text, 'Blocked: rear passenger', 'a backend change shows on the open page');

        v = await post('/back');
        assert.strictEqual(v.page.title, 'Automations');
        assert.strictEqual(v.page.depth, 1);
        assert.deepStrictEqual(shown(v).slice(3), ['ee false', 'main true']);
        assert.strictEqual(v.focus, 'autoEasyExit', 'back on the row that opened the page');
        v = await post('/back');
        assert(/no parent/.test(v.ignored), 'the main page has no parent');

        v = await post('/press', { name: 'autoRoller' });
        assert.strictEqual(v.state.rollerRemap.enabled, false);
        assert.strictEqual(row(v, 'autoRoller').checked, false, 'a checkbox toggles');
        await pastDedupe();
        v = await post('/press', { name: 'autoRoller' });
        assert.strictEqual(row(v, 'autoRoller').checked, true);
        v = await post('/pick', { name: 'autoRollerAccel', row: 1 });
        assert.strictEqual(v.state.rollerRemap.acceleration, 'low');
        assert.strictEqual(row(v, 'autoRollerAccel').value, 'Low');
        v = await post('/patch', { patch: { status: 'no-hook' } });
        assert.strictEqual(row(v, 'autoRollerStatus').text, 'Needs a head-unit restart', 'a roller patch (no feature) shows');

        v = await post('/key', { key: 'up' });
        assert.strictEqual(v.focus, 'autoRoller', 'up skips the status label and the header');
        v = await post('/key', { key: 'up' });
        assert.strictEqual(v.focus, 'autoEasyExit');
        v = await post('/key', { key: 'enter' });
        assert.strictEqual(v.page.title, 'Easy exit', 'Enter presses the focused row');
        v = await post('/key', { key: 'esc' });
        assert.strictEqual(v.page.title, 'Automations', 'Esc goes back');
        assert.strictEqual(v.focus, 'autoEasyExit', 'back on the row that opened the page');
        await pastDedupe();
        v = await post('/key', { key: 'right' });
        assert.strictEqual(v.page.title, 'Easy exit', 'right opens the focused row\'s page');
        v = await post('/key', { key: 'esc' });
        v = await post('/key', { key: 'up' });
        const on = row(v, v.focus);
        assert.strictEqual(on.kind, 'checkbox');
        v = await post('/key', { key: 'right' });
        assert(/checkbox/.test(v.ignored) && row(v, on.name).checked === on.checked, 'right leaves a checkbox alone');
        v = await post('/press', { name: 'autoEeOn' });
        assert(/not on this page/.test(v.ignored));

        const stale = await req('POST', '/back', { session: session - 1 });
        assert.strictEqual(stale.status, 409, 'an older tab\'s input is refused');
        await req('GET', '/');
        assert.strictEqual(p.preview.id, session + 1);
        assert.strictEqual(p.preview.session.backend.state.rollerRemap.acceleration, 'medium', 'a reload starts from the state again');
        assert.strictEqual(p.preview.stack.length, 1);
        assert.strictEqual((await req('POST', '/back', { session })).status, 409, 'the first tab is stale after a reload');
    } finally {
        await preview.close(p);
    }
    ok('preview.js: a page opened and left with the HMI\'s visible events, picks kept after the push, a checkbox, backend patches, keys, and a reload starting afresh');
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
