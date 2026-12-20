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

/* The page a state's name names, with its rows in the layout's order. */
function pageOf(stateName) {
    const id = Object.keys(UI.containers).find((k) => UI.containers[k].name === stateName);
    assert(id, `a page ${stateName}`);
    return { id, desc: UI.containers[id] };
}

/* A row as the description starts it: "<type> <widget> <visible>/<focus> <text>[: items] [ticked]". */
function rowLine(desc, id) {
    const c = desc.components[id];
    const m = new RegExp(`<component id="${id}" type="${c.type}"(?: widget="(\\w+)")?>\\s*(?:<property id="2" value="(\\d)"\\/>\\s*<property id="3" value="(\\d)"\\/>)?`).exec(XML);
    assert(m, `component ${id} (${c.name}) in application.xml`);
    if (c.type === 'title') return `title ${c.rows[0].Text.value}`;
    const text = c.type === 'dropDownMenu' ? `${c.cells.HeaderText.value}: ${c.rows.map((r) => r.ItemText.value).join('/')}` : c.rows[0].Text.value;
    const tick = c.type === 'checkBox' ? (c.rows[0].eParam_RowSelected.value ? ' ticked' : ' unticked') : '';
    return `${c.name} ${m[1]} ${m[2]}/${m[3]} ${text}${tick}`;
}

function staticChecks() {
    const ids = (XML.match(/<component id="(\d+)" type="(\w+)"/g) || []).map((s) => s.match(/id="(\d+)" type="(\w+)"/).slice(1).join(' '));
    const all = [].concat(...Object.keys(UI.containers).map((k) => Object.keys(UI.containers[k].components)
        .map((id) => `${id} ${UI.containers[k].components[id].type}`)));
    assert.deepStrictEqual(ids.slice().sort(), all.slice().sort(), 'xml and uiDescription agree');
    assert.deepStrictEqual(Object.keys(UI.containers).map((k) => UI.containers[k].name), ['ST_OnlineApps_Automations',
        'ST_OnlineApps_AutomationsDriver', 'ST_OnlineApps_AutomationsPassenger', 'ST_OnlineApps_AutomationsWheel'], 'four pages, no Easy exit page');
    const rowsOf = (name) => { const p = pageOf(name); return Object.keys(p.desc.components).map((id) => rowLine(p.desc, id)); };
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
        `${n.mode} LT_DropDownMenu_1Row_2Col3070 1/3 Exit position: Fixed/Automatic`,
        `${n.save} LT_Button_1Row 1/3 Save current position as exit position`,
        `${n.saved} LT_Label_1Row 0/0 `,
        `${n.all} LT_CheckBox_1Row 1/3 Save all axes unticked`,
        `${n.back} LT_DropDownMenu_1Row_2Col3070 1/3 Seat moves back: A little/Medium/Max`,
        `${n.rear} LT_CheckBox_1Row 1/3 Disabled with rear passengers ticked`,
        `${n.ret} LT_CheckBox_1Row 1/3 Return even if the seat was moved ticked`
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
        'autoHeadRoller LT_Label_Header_1Row 1/0 Roller',
        'autoRoller LT_CheckBox_1Row 1/3 Roller controls volume unticked',
        'autoRollerAccel LT_DropDownMenu_1Row_2Col3070 1/3 Volume acceleration: Off/Low/Medium'
    ], 'the Steering wheel page: the Roller header, the roller and its acceleration (items in ACCEL_LEVELS order, no High)');
    ['ST_OnlineApps_AutomationsDriver', 'ST_OnlineApps_AutomationsPassenger', 'ST_OnlineApps_AutomationsWheel'].forEach((name) => {
        const p = pageOf(name);
        assert.strictEqual(p.desc.properties.ParentState.value, 1, `${name}: a child of the main page`);
        assert(new RegExp(`<container id="${p.id}" type="state" widget="LT_State_Wide">\\s*<property id="9" value="1"\\/>`).test(XML), `${name}: its parent in the layout too`);
    });
    Object.keys(UI.containers).forEach((k) => Object.keys(UI.containers[k].components).forEach((id) => {
        const c = UI.containers[k].components[id];
        if (c.type === 'checkBox' || c.type === 'dropDownMenu') assert.strictEqual(c.properties.Enabled.value, 0, `${c.name}: greyed until a state`);
    }));
    const dd = pageOf('ST_OnlineApps_AutomationsWheel').desc.components['73'];
    assert.strictEqual(dd.cells.SelectedItem.value, 2, 'Medium shown (the backend\'s default)');
    ['en_GB', 'en_US', 'de_DE'].forEach((l) => {
        const t = JSON.parse(fs.readFileSync(path.join(PKG, `rhmiData/variantGroups/Common/texts/${l}.json`), 'utf8'));
        ['SID_AUTO_TITLE', 'SID_AUTO_DRIVER_TITLE', 'SID_AUTO_PASSENGER_TITLE', 'SID_AUTO_WHEEL_TITLE'].forEach((s) => assert(t[s], `${l}: ${s}`));
    });
    const en = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/variantGroups/Common/texts/en_GB.json'), 'utf8'));
    assert.deepStrictEqual([en.SID_AUTO_DRIVER_TITLE, en.SID_AUTO_PASSENGER_TITLE, en.SID_AUTO_WHEEL_TITLE],
        ['Driver seat', 'Passenger seat', 'Steering wheel'], 'each page titled as its entry row');
    const ep = APPDESC.application.entryPoints[0];
    const texts = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData/variantGroups/Common/texts/en_GB.json'), 'utf8'));
    assert.strictEqual(texts[ep.textId], 'Automations', 'app list name');
    assert(fs.existsSync(path.join(PKG, 'rhmiData/variantGroups/Common/images', ep.icon)), 'entry icon exists');
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.name, MANIFEST.id);
    assert.strictEqual(pkg.version, MANIFEST.version);
    manifestChecks(pkg);
    ok('UI description: the main page (Automations on, its hidden restart line, Driver seat, Passenger seat, Steering wheel); ' +
        'the two seat pages (Easy exit header and every row of that seat, each its own) and the Steering wheel page (Roller header), ' +
        'each a child of the main page; entry point "Automations" with icon');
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
    /* full width: the roller's status is in its own row, after a "·" */
    const rollerSays = (s) => roller.text() === (s ? `Roller controls volume · ${s}` : 'Roller controls volume');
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
    await until('status in the row', () => rollerSays('Automations service not running'));
    assert.strictEqual(roller.enabled, false);
    assert.strictEqual(roller.checked(), false);
    const accel = sdk.byName.autoRollerAccel;
    assert.strictEqual(accel.enabled, false, 'drop-down greyed without a backend');
    roller.press();
    assert.strictEqual(roller.checked(), true, 'the HMI ticks it itself');
    await until('a press while greyed is written back', () => !roller.checked());
    ok('no backend: checkbox greyed and unticked, "Roller controls volume · Automations service not running"');
    ['autoEeOn', 'autoEePassenger'].forEach((n) => assert.strictEqual(sdk.byName[n].text(), 'Easy exit · Automations service not running', n));
    ['autoEeOn', 'autoEeMode', 'autoEeSave', 'autoEeAllAxes', 'autoEeMoveBack', 'autoEeRearBlock', 'autoEeReturnIfMoved', 'autoEePassenger',
        'autoEePassengerMode', 'autoEePassengerSave', 'autoEePassengerAllAxes', 'autoEePassengerBack', 'autoEePassengerRearBlock',
        'autoEePassengerReturnIfMoved', 'autoMaster'].forEach((n) => assert.strictEqual(sdk.byName[n].enabled, false, `${n} greyed`));
    const noServiceLine = sdk.byName.autoMasterStatus;
    assert(noServiceLine.visible && noServiceLine.text() === 'Automations service not running', 'the line under "Automations on"');
    ok('no backend: "Automations on" greyed with "Automations service not running" under it; both seat pages\' rows greyed, ' +
        'each "Easy exit · Automations service not running"');

    // 2. backend appears (the next retry connects) with enabled=true active
    const be = new FakeBackend(SOCK, { version: 1, rollerRemap: { enabled: true, status: 'active', detail: '' } });
    await be.listen();
    const t0 = Date.now();
    await until('connected and ticked', () => roller.enabled && roller.checked());
    const dt = Date.now() - t0;
    assert(rollerSays(''), roller.text());
    ok(`backend started later: connected after ${dt} ms (retry every ${RECONNECT_MS} ms here, 2 s on the car), checkbox enabled and ticked, no status in the row`);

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
    await until('ticked, starting', () => roller.checked() && rollerSays('Starting…'));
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
            rollerSays(text || ''));
        assert.strictEqual(roller.enabled, true);
    }
    ok('statuses in the row: off unticked, starting "· Starting…", active none, no-hook "· Needs a head-unit restart", error "· Not working"');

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
    await until('greyed after close', () => !roller.enabled && rollerSays('Automations service not running'));
    ok('backend gone: greyed again, never shown as off');
    const be2 = new FakeBackend(SOCK, { version: 1, rollerRemap: { enabled: true, status: 'no-hook', detail: '' } });
    await be2.listen();
    await until('reconnected', () => roller.enabled && roller.checked() && rollerSays('Needs a head-unit restart'));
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
    await until('master on, no restart line', () => master.enabled && master.checked() && !mstatus.visible && rollerSays(''));
    ok('master on and hook loaded: "Automations on" ticked, no restart line');
    await pastDedupe();
    master.press();
    await until('master set', () => be2.received.some((l) => /"feature":"master"/.test(l)));
    const mset = JSON.parse(be2.received.filter((l) => /"feature":"master"/.test(l))[0]);
    assert.deepStrictEqual([mset.cmd, mset.feature, mset.enabled], ['set', 'master', false]);
    await until('master off view', () => !master.checked() && !mstatus.visible &&
        !roller.enabled && roller.checked() && rollerSays('Automations are off'));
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
    await until('fully off', () => !mstatus.visible && !roller.enabled && rollerSays('Automations are off'));
    ok('master off after restart (hook not loaded): no restart line');
    await pastDedupe();
    master.press();
    await until('master on, needs restart', () => master.checked() && mstatus.visible &&
        mstatus.text() === 'Takes effect after the next head-unit restart' && roller.enabled &&
        rollerSays('Needs a head-unit restart'));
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

    // 10. the entry rows and the pages under the main page
    const gets = () => be2.received.filter((l) => /"cmd":"get"/.test(l)).length;
    const entries = [['autoDriverSeat', 'ST_OnlineApps_AutomationsDriver'], ['autoPassengerSeat', 'ST_OnlineApps_AutomationsPassenger'],
        ['autoWheel', 'ST_OnlineApps_AutomationsWheel']];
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
    const ue = sdk.rhmi.openedStates.length;
    sdk.rhmi.emit('userEvent', { eventType: 'ACTION', sourceId: sdk.byName.autoWheel.getId() });
    await until('an entry press as userEvent', () => sdk.rhmi.openedStates.length === ue + 1);
    ok('"Driver seat", "Passenger seat" and "Steering wheel" each open their page (also as a userEvent); showing a page sends get, ' +
        'and so does the main page shown again after Back');

    // 10b. the Driver seat page: "Easy exit" and its status in the row
    const eeOn = sdk.byName.autoEeOn;
    /* full width: the seat's status is in its "Easy exit" row, after a "·" */
    const eeSays = (box, s) => box.text() === (s ? `Easy exit · ${s}` : 'Easy exit');
    be2.push({ enabled: true, status: 'active' }, { enabled: true, hookLoaded: true, restartNeeded: false });
    await until('older backend: easy exit greyed', () => master.checked() && !eeOn.enabled &&
        eeSays(eeOn, 'Needs a newer Automations service'));
    ok('a backend without easyExit (older): the driver\'s "Easy exit" greyed, "Easy exit · Needs a newer Automations service"');
    be2.pushFeature('easyExit', { enabled: false, status: 'off', detail: '' });
    await until('easy exit off', () => eeOn.enabled && !eeOn.checked() && eeSays(eeOn, ''));
    await pastDedupe();
    eeOn.press();
    await until('easyExit set', () => be2.received.some((l) => /"feature":"easyExit"/.test(l)));
    const eset = JSON.parse(be2.received.filter((l) => /"feature":"easyExit"/.test(l))[0]);
    assert.deepStrictEqual([eset.cmd, eset.feature, eset.enabled, typeof eset.id], ['set', 'easyExit', true, 'number']);
    await until('starting', () => eeOn.checked() && eeSays(eeOn, 'Starting…'));
    ok(`the driver's "Easy exit" sends ${JSON.stringify(eset)}; the pushed state ticks it, "Easy exit · Starting…"`);
    const eeCases = [['ready', 'Ready'], ['exiting', 'Moving out'], ['out', 'Out'], ['returning', 'Returning'], ['error', 'Not working'],
        ['blocked', 'Blocked: rear passenger', 'rear passenger'], ['out', 'Out, stopped: rear passenger', 'rear passenger'],
        ['out', 'Out, returns at the next standstill', 'returns at the next standstill'],
        ['out', 'Out, returns when the door shuts', 'returns when the door shuts'],
        ['out', 'Out: unbuckle and buckle to return', 'buckle again'],
        ['fault', 'Fault: session: no answer', 'session: no answer'], ['fault', 'Fault', '']];
    for (const [st, text, detail] of eeCases) {
        be2.pushFeature('easyExit', { enabled: true, status: st, detail: detail || '' });
        await until(`easy exit ${st}`, () => eeOn.enabled && eeOn.checked() && eeSays(eeOn, text));
    }
    ok('easy exit states, after "Easy exit · ": ready "Ready", exiting "Moving out", out "Out", returning "Returning", error "Not working", ' +
        'blocked "Blocked: rear passenger", out after a rear buckle "Out, stopped: rear passenger", out with the rest ' +
        'held "Out, returns at the next standstill", out with the door open at the return "Out, returns when the door ' +
        'shuts", out with nothing new to return it "Out: unbuckle and buckle to return", fault "Fault: <reason>"');
    be2.pushFeature('easyExit', { enabled: true, status: 'comfort', detail: '' });
    await until('easy exit comfort, on', () => eeOn.enabled && eeOn.checked() && eeSays(eeOn, 'Disabled: Comfort\'s easy exit is on'));
    be2.pushFeature('easyExit', { enabled: false, status: 'comfort', detail: '' });
    await until('easy exit comfort, off', () => eeOn.enabled && !eeOn.checked() && eeSays(eeOn, 'Comfort\'s easy exit is on'));
    ok('Comfort\'s easy exit on: "Easy exit · Disabled: Comfort\'s easy exit is on" while ours is on; switched off, the row ' +
        'still says why switching it on is refused');
    be2.pushFeature('easyExit', { enabled: true, status: 'ready', detail: '' });
    be2.pushFeature('easyExit', { status: 'master-off' });
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: true, restartNeeded: false });
    await until('easy exit master off', () => !eeOn.enabled && eeOn.checked() && eeSays(eeOn, 'Automations are off'));
    ok('master off: the driver\'s "Easy exit" greyed with its kept tick, "Easy exit · Automations are off"');

    // 11. the exit position rows (Fixed / Automatic)
    const eeMode = sdk.byName.autoEeMode;
    const eeSave = sdk.byName.autoEeSave;
    const eeSaved = sdk.byName.autoEeSaved;
    const eeAll = sdk.byName.autoEeAllAxes;
    const eeBack = sdk.byName.autoEeMoveBack;
    be2.push({ enabled: true, status: 'active' }, { enabled: true, hookLoaded: true, restartNeeded: false });
    be2.pushFeature('easyExit', { enabled: true, status: 'ready' });
    await until('older backend: exit rows greyed', () => eeOn.enabled && !eeMode.enabled && !eeSave.enabled && !eeAll.enabled && !eeBack.enabled &&
        eeMode.shown() === 'Exit position: Automatic' && !eeSave.visible && !eeAll.visible);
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
        eeBack.shown() === 'Seat moves back: Medium' && !eeSave.visible && !eeAll.visible && !eeSaved.visible);
    ok('Automatic: "Seat moves back" usable (Medium shown); Save current position, its line and Save all axes hidden');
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
        eeSave.visible && eeAll.visible && eeSaved.visible && eeSaved.text() === 'No exit position saved');
    ok('Fixed: Save current position and Save all axes shown and usable, "No exit position saved"; Seat moves back greyed');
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
    assert(eeSays(eePass, 'Needs a newer Automations service'), eePass.text());
    assert(!eePassRear.enabled && !eePassRet.enabled, 'and its two split rows');
    ok('a backend without the passenger part (older): the passenger\'s "Easy exit" greyed, "Easy exit · Needs a newer Automations service"');
    const pSection = (p) => Object.assign({ enabled: false, status: 'off', detail: '', exitMode: 'automatic', moveBack: 'medium',
        saveAllAxes: false, exitPosition: null }, p || {});
    be2.pushFeature('easyExit', { enabled: true, status: 'ready', exitMode: 'automatic', moveBack: 'medium',
        saveAllAxes: false, exitPosition: null, passenger: pSection() });
    await until('passenger row enabled, off', () => eePass.enabled && !eePass.checked() && eeSays(eePass, ''));
    await pastDedupe();
    eePass.press();
    await until('passenger enabled sent', () => be2.received.some((l) => /"passenger":\{"enabled":true\}/.test(l)));
    const pset = JSON.parse(be2.received.filter((l) => /"passenger":\{"enabled":true\}/.test(l))[0]);
    assert.deepStrictEqual([pset.cmd, pset.feature, pset.passenger, pset.enabled], ['set', 'easyExit', { enabled: true }, undefined]);
    await until('passenger starting', () => eePass.checked() && eeSays(eePass, 'Starting…'));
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
    const pCases = [['ready', 'Ready'], ['exiting', 'Moving out'], ['out', 'Out'], ['returning', 'Returning'],
        ['blocked', 'Blocked: rear passenger', 'rear passenger'], ['out', 'Out, stopped: rear passenger', 'rear passenger'],
        ['out', 'Out: unbuckle and buckle to return', 'buckle again'],
        ['fault', 'Fault: session: no answer', 'session: no answer']];
    for (const [st, text, detail] of pCases) {
        be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: st, detail: detail || '' }) });
        await until(`passenger ${st}`, () => eePass.enabled && eePass.checked() && eeSays(eePass, text));
    }
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'comfort', detail: '' }) });
    await until('passenger comfort', () => eeSays(eePass, 'Disabled: Comfort\'s easy exit is on'));
    assert(eeSays(eeOn, 'Ready'), `the driver's row keeps its own status: ${eeOn.text()}`);
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'ready', detail: '' }) });
    await until('passenger automatic', () => eePassMode.enabled && eePassMode.shown() === 'Exit position: Automatic' &&
        eePassBack.enabled && eePassBack.shown() === 'Seat moves back: Medium' && !eePassSave.visible && !eePassAll.visible &&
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
        eePassSave.enabled && eePassAll.enabled && eePassSave.visible && eePassAll.visible && eePassSaved.visible &&
        eePassSaved.text() === 'No exit position saved');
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
    ok('Passenger seat page: own statuses in its "Easy exit" row, Automatic (Seat moves back) and Fixed (Save current position with seat "passenger", ' +
        'Save all axes, saved line, refused save); the driver\'s rows are separate');
    be2.refuseSave = '';
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'ready', rearBlock: true, returnIfMoved: true }) });
    await until('passenger rows usable', () => eePassRear.enabled && eePassRet.enabled);
    be2.pushFeature('easyExit', { passenger: pSection({ enabled: true, status: 'master-off', rearBlock: true, returnIfMoved: true }) });
    be2.pushFeature('easyExit', { status: 'master-off' });
    be2.push({ status: 'master-off' }, { enabled: false, hookLoaded: true, restartNeeded: false });
    await until('rows greyed, master off', () => !eeMode.enabled && !eeSave.enabled && !eeAll.enabled && !eeBack.enabled &&
        !eeRear.enabled && !eeRet.enabled && !eePass.enabled && eePass.checked() && eeSays(eePass, 'Automations are off') &&
        !eePassMode.enabled && !eePassSave.enabled && !eePassAll.enabled && !eePassBack.enabled && !eePassRear.enabled && !eePassRet.enabled &&
        !eeSave.visible && !eeAll.visible && !eePassSave.visible && !eePassAll.visible);
    be2.pushFeature('easyExit', { exitMode: 'fixed' });
    await until('master off, Fixed', () => eeSave.visible && eeAll.visible && !eeSave.enabled && !eeAll.enabled && !eeSaved.visible);
    ok('master off: every row of both seat pages greyed, "Easy exit · Automations are off"; Fixed\'s rows hidden in Automatic, shown greyed in Fixed');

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
    assert.deepStrictEqual(layout.map((p) => [p.id, p.parent, p.components.length]), [['1', null, 6], ['2', '1', 10], ['3', '1', 10], ['4', '1', 4]]);
    const pages = await render.capture(render.EXAMPLE_STATE, UI, APPDESC, (sdk) => render.pageModel(layout, UI, sdk, texts));
    const show = (r) => [r.kind, r.text, r.value, r.checked, r.enabled].filter((v) => v !== undefined).join(' ');
    assert.deepStrictEqual(pages.map((p) => [p.title, p.wide]), [['Automations', true], ['Driver seat', true], ['Passenger seat', true],
        ['Steering wheel', true]], 'four full-width pages, titled');
    assert.deepStrictEqual(pages[0].rows.map(show), [
        'checkbox Automations on true true',
        'button Driver seat true',
        'button Passenger seat true',
        'button Steering wheel true'
    ]);
    assert.deepStrictEqual(pages[1].rows.map(show), [
        'header Easy exit true',
        'checkbox Easy exit · Ready true true',
        'dropdown Exit position Fixed true',
        'button Save current position as exit position true',
        'label Exit position saved: fore-aft and height true',
        'checkbox Save all axes false true',
        'dropdown Seat moves back Medium false',
        'checkbox Disabled with rear passengers true true',
        'checkbox Return even if the seat was moved true true'
    ], 'the driver: Fixed, a saved position, Ready');
    assert.deepStrictEqual(pages[2].rows.map(show), [
        'header Easy exit true',
        'checkbox Easy exit false true',
        'dropdown Exit position Automatic true',
        'dropdown Seat moves back Medium true',
        'checkbox Disabled with rear passengers true true',
        'checkbox Return even if the seat was moved true true'
    ], 'the passenger: off, Automatic (its rows usable to set up before switching it on)');
    assert.deepStrictEqual(pages[3].rows.map(show), [
        'header Roller true',
        'checkbox Roller controls volume true true',
        'dropdown Volume acceleration Medium true'
    ]);
    const html = render.pageHtml(pages[3], {});
    assert(html.indexOf('@font-face') < 0, 'no font is named without --fonts');
    assert(html.indexOf('Roller controls volume') > 0 && /class="row checkbox focus"/.test(html), 'first stop focused');
    const mainHtml = render.pageHtml(pages[0], {});
    assert(mainHtml.indexOf('class="list"') < 0 && /class="row checkbox focus" style="top:90px/.test(mainHtml), 'no scrolling list without scroll');
    const scrolled = render.pageHtml(pages[0], { scroll: true });
    const list = scrolled.slice(scrolled.indexOf('<div class="list">'), scrolled.indexOf('</body>'));
    assert(/class="row checkbox focus" style="top:0px/.test(list) && (list.match(/class="row /g) || []).length === pages[0].rows.length,
        'with scroll, every row in the list, placed from its top');
    ok('render.js: the four pages\' visible rows as the app writes them for a state, in application.xml order; no font without --fonts; the scrolling list');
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
    const SHORT = { ST_OnlineApps_Automations: 'main', ST_OnlineApps_AutomationsDriver: 'driver',
        ST_OnlineApps_AutomationsPassenger: 'passenger', ST_OnlineApps_AutomationsWheel: 'wheel' };
    const shown = (v) => v.events.map((e) => `${SHORT[e.state]} ${e.visible}`);
    const row = (v, name) => v.rows.filter((r) => r.name === name)[0];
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
        assert.strictEqual(p.preview.session.backend.received.filter((l) => /"cmd":"get"/.test(l)).length, 2, 'a get each time a page shows');

        assert(!row(v, 'autoEeMoveBack').enabled, 'Seat moves back greyed in Fixed');
        v = await post('/pick', { name: 'autoEeMode', row: 1 });
        assert.strictEqual(v.state.easyExit.exitMode, 'automatic');
        assert.strictEqual(row(v, 'autoEeMode').value, 'Automatic', 'the pick stays after the backend\'s push');
        assert(row(v, 'autoEeMoveBack').enabled, 'Seat moves back usable in Automatic');
        assert(!row(v, 'autoEeSave') && !row(v, 'autoEeSaved') && !row(v, 'autoEeAllAxes'), 'Fixed\'s rows hidden in Automatic');
        assert.strictEqual(v.focus, 'autoEeMode');

        v = await post('/patch', { feature: 'easyExit', patch: { status: 'blocked', detail: 'rear passenger' } });
        assert.strictEqual(row(v, 'autoEeOn').text, 'Easy exit · Blocked: rear passenger', 'a backend change shows on the open page');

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
        v = await post('/pick', { name: 'autoRollerAccel', row: 1 });
        assert.strictEqual(v.state.rollerRemap.acceleration, 'low');
        assert.strictEqual(row(v, 'autoRollerAccel').value, 'Low');
        v = await post('/patch', { patch: { status: 'no-hook' } });
        assert.strictEqual(row(v, 'autoRoller').text, 'Roller controls volume · Needs a head-unit restart', 'a roller patch (no feature) shows');

        v = await post('/key', { key: 'up' });
        assert.strictEqual(v.focus, 'autoRoller', 'up from the drop-down');
        v = await post('/key', { key: 'up' });
        assert.strictEqual(v.focus, 'autoRoller', 'up skips the header: the first stop stays');
        v = await post('/key', { key: 'esc' });
        assert.strictEqual(v.page.title, 'Automations', 'Esc goes back');
        assert.strictEqual(v.focus, 'autoWheel', 'back on the row that opened the page');
        v = await post('/key', { key: 'up' });
        assert.strictEqual(v.focus, 'autoPassengerSeat');
        v = await post('/key', { key: 'enter' });
        assert.strictEqual(v.page.title, 'Passenger seat', 'Enter presses the focused row');
        v = await post('/key', { key: 'esc' });
        assert.strictEqual(v.focus, 'autoPassengerSeat', 'back on the row that opened the page');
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
    ok('preview.js: the seat and wheel pages opened and left with the HMI\'s visible events, picks kept after the push, a checkbox, ' +
        'backend patches, keys, and a reload starting afresh');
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
