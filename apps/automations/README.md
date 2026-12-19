# Automations (iDrive app)

The iDrive front end of Automations: a native BMW list page (title bar, section header, checkbox row, status line), drawn by the HMI from an RHMI UI description, in the style of "Maps on cluster".
It has a master switch, the steering wheel's settings, and a second page for easy exit:

- **Automations on**: the master switch.
  Off stops every automation at once, without uninstalling (the loaded HMI hook then passes everything on, so the car is stock right away; removing the hook in the Store takes it out of the HMI); the features keep their own settings.
- **Steering wheel → Roller controls volume**: turns the roller-to-volume remap on or off.
- **Steering wheel → Volume acceleration**: a drop-down, Off / Low / Medium (default): how much a fast roller spin multiplies the volume steps (a slow click is always one step).
  Medium is the level picked on the car at visit 5 (then called Low); Low is gentler.
  There is no High (0.1.6, with service 0.1.2).
- **Easy exit** (0.2.0, with service 0.2.0; the passenger seat 0.3.0, with service 0.3.0): opens its own page: the driver's seat moves back when the car is switched off and returns when the driver is back, and the passenger seat (off by default, same page) moves back when the passenger unbuckles while standing and returns on a new buckle with the passenger door shut.
  On/off rows with status lines ("Driver seat", "Passenger seat"), "Disabled with rear passengers", each seat's exit position (Fixed or Automatic) and "Return even if the seat was moved".

It is UI only.
The work is done by the backend tool `automations` (`../../tools/automations/`), reached over `/run/automations/ctl.sock` as `../../docs/automations-protocol.md` specifies.

![preview](docs/preview.png) (an approximation drawn from the UI description, not a car screenshot; regenerate from `docs/preview.svg` with `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --hide-scrollbars --force-device-scale-factor=2 --window-size=960,460 --screenshot="$PWD/docs/preview.png" "file://$PWD/docs/preview.svg"`)

**Status: 0.1.2 was installed from the Store and never opened its page (issue 12: the start hung on proxies the manifest lacked).
0.1.3 fixed that and then failed in the SDK's start on `this._shutdown.bind` (our app had overwritten the SDK's own `_shutdown`; seen in the app's `/tmp` log).
0.1.4 renamed it and got further, then failed when the SDK built its `Provisioning` proxy: the unit copies a SOME/IP interface file into the app only for what `manifest.json` declares.
0.1.5 declares the same proxies as `robertn_waze_cluster` (adds `Provisioning`, `Vehicle`, `EnvironmentalInformation`, `SessionManager`, `HMIContext`); a test checks every proxy the SDK builds at start.
0.1.5 opened and worked on the car (2026-12-14), every control tested.
0.1.6: the levels are Off / Low / Medium (needs service 0.1.2).
0.2.0: the Easy exit page (needs service 0.2.0); on the car it opened blank, because only the main page's rows were sent to the HMI (`updateResources` per state).
0.2.1 sends both pages'.
0.3.0: the passenger seat's rows on the Easy exit page (needs service 0.3.0), not yet seen on the car.
0.3.1: "Out, returns when the door shuts" while the seat waits for the driver's door (shown with service 0.3.2; still needs only 0.3.0), not yet seen on the car.
0.3.2: "Out: unbuckle and buckle to return" when nothing new will return the seat, for both seats (shown with service 0.3.4; still needs only 0.3.0), not yet seen on the car.**

## Layout

| Path | What |
|---|---|
| `mgu-app.json` | source-package manifest: id `luca_automations`, the modules (entry first), the oap-sdk names the unit's link resolves. The Store's listing (`build: unit`, `requires: { automations }`, ID7 only) is this app's entry in the repo's `mgu-repo.json` |
| `package/` | the OAP package tree: `package.json`, `manifest.json` (SOME/IP proxies), `permissions.json` (joynr ACL), `rhmiData/` |
| `package/rhmiData/uiDescriptions/ID7/` | `application.xml` (layout, widgets, focus) and `uiDescription.json` (names, texts, initial values) of the two pages: the main page (container 1) and the Easy exit page (container 2, parent 1, including both seats' rows and exit position settings) |
| `src/main.js` | entry: installs the file log, then starts the app |
| `src/filelog.js` | the log readable on the car (below) |
| `src/app.js` | OnlineApp glue: finds the widgets, maps the entry point, checkbox press → `set` (the passenger seat's `set` nests `passenger`), drop-down item → `set …`, state → widgets |
| `src/backend_client.js` | socket client, newline JSON, reconnect every 2 s |
| `src/view.js` | state → `{available, checked, status}` for the master switch, the roller, easy exit and the passenger seat (`passengerEasyExitView`), `{available, selected}` for the acceleration drop-down, and the per-seat exit position rows (`exitPositionView(state, saveError, seat)`) (pure) |
| `tools/build.js` | packs `dist/luca_automations@<v>.src.tgz`; with `--sdk <donor>` also the linked OAP tgz |
| `tools/vendor/` | `oap_link.js`, `oap_pack.js` vendored unchanged from robertnisipeanu/idrive-apps (GPL-3.0-or-later) |
| `tools/fakes.js` | fake backend socket and fake oap-sdk/RHMI built from the shipped uiDescription |
| `tools/test.js` | the bench test |
| `tools/make_icon.js` | writes the 140×140 entry icon |

## What the page shows

Master switch (first row; its status row shows only while `master.restartNeeded`):

| Backend | "Automations on" | Status row |
|---|---|---|
| no connection / no state | greyed, unticked | "Automations service not running" |
| on, hook loaded | ticked | (hidden) |
| on, hook not loaded | ticked | "Takes effect after the next head-unit restart" |
| off, hook still loaded | unticked | (hidden): the hook passes everything on, so the car is stock already. An older backend that still sends `restartNeeded` here gets "Fully off after the next head-unit restart" |
| off, hook not loaded | unticked | (hidden) |

"Easy exit" (a button row under the master switch) opens the **Easy exit page** (`ST_OnlineApps_AutomationsEasyExit`, the layout of the combined Automations UI prototype).
Its "Driver seat" checkbox switches `easyExit`, its status line says what easy exit is doing:

| Backend (`easyExit.status`) | "Driver seat" | Status line |
|---|---|---|
| no connection / no state | greyed, unticked | "Automations service not running" |
| a backend without `easyExit` (older) | greyed, unticked | "Needs a newer Automations service" |
| `off` | unticked | (hidden) |
| `starting` | ticked | "Starting…" |
| `ready` | ticked | "Ready" |
| `exiting` | ticked | "Moving out" |
| `blocked` (`detail` `rear passenger`) | ticked | "Blocked: rear passenger" |
| `out` | ticked | "Out"; "Out, stopped: rear passenger" with `detail` `rear passenger`; "Out, returns at the next standstill" with that `detail`; "Out, returns when the door shuts" with that `detail` (the driver buckled or switched on with the door open; the seat returns when the door shuts); "Out: unbuckle and buckle to return" with `detail` `buckle again` (nothing new will return the seat; an older app shows "Out") |
| `returning` | ticked | "Returning" |
| `fault` | ticked | "Fault: " and the backend's reason (`detail`), "Fault" without one |
| `error` | ticked | "Not working" |
| `comfort` (Comfort's easy exit is on), ours on | ticked | "Disabled: Comfort's easy exit is on" |
| `comfort`, ours off | unticked | "Comfort's easy exit is on" (switching it on is refused) |
| master off (`master-off`) | greyed, showing the kept setting | "Automations are off" |

"Passenger seat" (a second checkbox row directly under the Driver seat's status line, with its own status line) shows `easyExit.passenger`; a press sends `{"cmd":"set","id":n,"feature":"easyExit","passenger":{"enabled":<opposite of easyExit.passenger.enabled>}}`.
Its status line follows the same table with `easyExit.passenger.status` / `detail` (for `off`, `starting`, `ready`, `exiting`, `out`, `blocked`, `returning`, `fault`, `error`, `comfort`, `master-off`); a backend without `easyExit.passenger` is older: the row is greyed, unticked, "Needs a newer Automations service".
With the master off it is greyed, shows the kept tick and "Automations are off".

Roller (under "Steering wheel"):

| Backend | Checkbox | Status line |
|---|---|---|
| no connection / no state | greyed, unticked | "Automations service not running" |
| `off` | unticked | (hidden) |
| `starting` | ticked | "Starting…" |
| `active` | ticked | (hidden) |
| `no-hook` | ticked | "Needs a head-unit restart" |
| `error` | ticked | "Not working" (`detail` goes to the log only) |
| master off (`master-off`) | greyed, showing the kept setting | "Automations are off" |

Under the status lines, "Disabled with rear passengers" (a checkbox) shows `easyExit.rearBlock` (on by default, shared by both seats: rear-left blocks the driver, rear-right the passenger) and a press sends `{"cmd":"set","id":n,"feature":"easyExit","rearBlock":<the opposite>}`; it is greyed while neither seat row is usable (master off / no backend) and for a backend without `rearBlock` (older).

Under the driver's "Exit position" header (the prototype's rows, without the column and "Move back to"): "Exit position" (a drop-down: Fixed, Automatic) picks `easyExit.exitMode`; "Save current position as exit position" (a button) sends `{"cmd":"saveExitPosition","id":n,"seat":"driver"}`, and the line under it says "No exit position saved", "Exit position saved: fore-aft and height" / "…: all axes", or "Not saved: <why>" after a refused save; "Save all axes" (a checkbox) sends `saveAllAxes`; "Seat moves back" (a drop-down: A little, Medium, Max) picks `moveBack`.
Under a second header, "Passenger exit position", the same four rows show and set the passenger seat's own `easyExit.passenger.exitMode`, `moveBack` and `saveAllAxes` (sent nested in `"passenger": {…}`), with its own saved line and save-refusal reason; its "Save current position as exit position" sends `{"cmd":"saveExitPosition","id":n,"seat":"passenger"}`.
A backend without `easyExit.passenger` greys the passenger exit position rows.
The oap-sdk's drop-down can't be hidden, so the rows that don't apply are greyed rather than hidden:

| Backend (for that seat) | Exit position | Save current position, its line, Save all axes | Seat moves back |
|---|---|---|---|
| no state, a backend without that seat's `exitMode` (older), or that seat's row greyed (master off, or passenger not on an older backend) | greyed | greyed, line hidden | greyed |
| `exitMode` `automatic` | usable | greyed, line hidden | usable, the backend's level |
| `exitMode` `fixed` | usable | usable, line shown | greyed, the kept level |

Picks and presses send `{"cmd":"set","id":n,"feature":"easyExit","exitMode"|"moveBack"|"saveAllAxes":…}` for the driver and the same fields nested in `"passenger": {…}` for the passenger; a pick on a greyed drop-down sends nothing and the backend's value is written back.

Under a "Return" header (the spec's replacement for the prototype's "Move back when" rows), "Return even if the seat was moved" (a checkbox) shows `easyExit.returnIfMoved` (on by default, shared) and a press sends `{"cmd":"set","id":n,"feature":"easyExit","returnIfMoved":<the opposite>}`; greyed while neither seat row is usable (master off / no backend) and for a backend without `returnIfMoved` (older).

Volume acceleration (a native drop-down, `LT_DropDownMenu_1Row_2Col3070` as in Waze on cluster; items Off, Low, Medium):

| Backend | Drop-down |
|---|---|
| no connection / no state, a backend without `acceleration`, or a level the app doesn't offer (an older service's `high`) | greyed, Medium (the backend's default) |
| `acceleration` given | the backend's level; usable whenever the roller checkbox is (also while the roller is off: the level is kept) |
| master off | greyed, showing the kept level |

Picking an item sends `{"cmd":"set","id":n,"feature":"rollerRemap","acceleration":"off"|"low"|"medium"}`; an item picked while greyed sends nothing and the kept level is written back.
The HMI moves the choice itself; the next state push writes the backend's level over it.

A press sends `{"cmd":"set","id":n,"feature":"master"|"rollerRemap"|"easyExit","enabled":<opposite of the backend's enabled>}`; a press on a greyed row sends nothing.
A refused set (`"master off"`) is logged.
The HMI flips the tick itself; the next state push writes the backend's value over it.
Showing either page sends `{"cmd":"get"}`.

## Start, limits and the log on the car

- **What the SDK's start needs.**
  `OnlineApp.start()` builds the AppBookmarks, PrivateEntryPoint and WakeUpOnDemand proxies and waits for each with no timeout before it emits `initialized`; a proxy `manifest.json` doesn't allow never comes up, and the start hangs (0.1.2 did: the tile showed "Loading").
  The manifest declares these and WodControl exactly as Waze on cluster does, and `permissions.json` has Waze's `appstart` and `privateEntryPoint_${APPNAME}` entries.
  `tools/test.js` checks all of it.
- **Limits:** `cpuLimit` 20, `memoryThresholdKB` 102400 (as IterioDev's apps).
  The app manager sets V8's heap (`--max_old_space_size`) to `memoryThresholdKB` / 1024 MB; the SDK alone takes about 53 MB.
- **Foreground start.**
  Started by its tile (or another foreground reason: `ENTRY_POINT`, `LUM`, `BOOKMARK`, `START_WIDGET`, `TRIGGER_HMI`, `SPEECH_COMMAND`, from `getVisibilityData().reason` or `--startReason`), the app gets no `entryPointExecute` for that tap.
  As Waze does, it calls `registerActive()` before `initialized()` (so the manager keeps it running), then reports itself visible and opens the last executed entry point (`getLastExecutedEntryPointUuid()`).
  A background start does none of this.
- **The log:** `cat /tmp/luca_automations.log` (and `.1`) on the unit. tmpfs, so no eMMC writes, gone at the next restart; capped at 256 KB (then moved to `.1`, one kept).
  It holds the start (pid, version, argv), every line of the SDK's shared logger (the SDK's own start lines and the app's, which also go to DLT), the app's milestones (initialized, page set up, entry point ENABLED, page opened, visible/hidden), `uncaughtException` and `unhandledRejection`, and a watchdog line if `initialized` hasn't fired 20 s after start.
  File errors are swallowed.
  `AUTOMATIONS_LOG` and `AUTOMATIONS_LOG_WATCHDOG_MS` override the path and delay (the bench uses them).

## Build, test, pack

The check for every suite, this one included, is `node scripts/test-all.js` from the repo root (`--only app` for this suite alone).
The `docker run` line below is the same check by hand.

```sh
docker run --rm -v "$PWD":/app:ro -w /app node:8.16.2-slim node tools/test.js   # the same check by hand: car's Node
node tools/test.js                                   # Mac: a quick loop while writing, not a result
node tools/build.js                                  # dist/luca_automations@0.3.2.src.tgz
node tools/build.js --sdk <donor.tgz>                # also the OAP tgz (donor from the unit)
```

The bench test takes about 3 s.
It sets `AUTOMATIONS_PRESS_DEDUPE_MS` (20 ms instead of the press dedupe's 400 ms) and `AUTOMATIONS_RECONNECT_MS` (50 ms instead of the 2 s retry), so it waits on conditions rather than out the real windows; one check starts an app without them, tests the real 400 ms dedupe by timing presses, and checks that the retry is set to 2 s (without waiting one out).
Neither is set on the car.

CI (`.github/workflows/test.yml` at the repo root) runs the same `docker run` line on every push, in its own `app` job.

`tools/test.js` stops at its first failure.
Its last line is enough alone, so a run cut with `tail -1` keeps it: `PASSED: <n> passed (node v8.16.2)`, or `FAILED: <n> passed, then failed after "<the last step that passed>" [<first line of the error>] (node v8.16.2)`.

The Store installs the app from the repo tree (`../../mgu-repo.json`, `"build": "unit"`): the updater packs this folder itself, and the head unit's deploy tool links it against its own oap-sdk, as for Maps on cluster.
`tools/build.js` makes the same source package for the bench and for a check by hand.

## To check on the car

- The app starts and the tile "Automations" appears (entry `insertionStateId` 20974 copied from Maps on cluster), with the icon.
- The `manifest.json` proxies and `permissions.json` (Waze's PrivateEntryPoint, AppBookmarks, WakeUpOnDemand, WodControl and the AppStart and PrivateEntryPoint ACL; no HMIContext, Vehicle, Provisioning, SessionManager) are enough for the oap-sdk to start: `/tmp/luca_automations.log` shows `initialized` (0.1.2 hung before it, issue 12).
- A tile tap that starts the app opens the page (the foreground start).
- `setEnabled(false)` really greys an `LT_CheckBox_1Row`, and a press on a greyed row sends no event.
- The checkbox press arrives as `action` (or `userEvent`), and writing `eParam_RowSelected` fixes the tick.
- `setVisible` on the status row hides it without a gap.
- The acceleration drop-down: `Enabled` (setProperty) greys it, the pick arrives as `action` with `row` = the item, and `setValue('SelectedItem', n, 'UInt')` moves it (the pattern Waze on cluster uses for its "Show on" drop-down).
- The app's OAP uid can connect to the backend's `0666` socket under `/run/automations/` (directory must be searchable for that uid; sandbox may block `/run`).
- Whether the app manager keeps the app running in the background (otherwise it connects only while the page is open, which is enough for this UI).
