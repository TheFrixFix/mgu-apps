# Automations app: how it works

The detail behind [`apps/automations/README.md`](../apps/automations/README.md); file paths below are inside `apps/automations/` unless they start at the repo root.

The app is a native BMW list page (title bar, section header, checkbox row, status line), drawn by the HMI from an RHMI UI description, in the style of "Maps on cluster".
Its rows:

- **Automations on**: the master switch.
  Off stops every automation at once, without uninstalling (the loaded HMI hook then passes everything on, so the car is stock right away; removing the hook in the Store takes it out of the HMI); the features keep their own settings.
- **Steering wheel → Roller controls volume**: turns the roller-to-volume remap on or off.
- **Steering wheel → Volume acceleration**: a drop-down, Off / Low / Medium (default): how much a fast roller spin multiplies the volume steps (a slow click is always one step).
  Medium is the level picked on the car at visit 5 (then called Low); Low is gentler.
  There is no High (0.1.6, with service 0.1.2).
- **Easy exit** (0.2.0, with service 0.2.0; the passenger seat 0.3.0, with service 0.3.0): opens its own page: the driver's seat moves back when the car is switched off and returns when the driver is back, and the passenger seat (off by default, same page) moves back when the passenger unbuckles while standing and returns on a new buckle with the passenger door shut.
  On/off rows with status lines ("Driver seat", "Passenger seat"), "Disabled with rear passengers", each seat's exit position (Fixed or Automatic) and "Return even if the seat was moved".

It is UI only.
The work is done by the backend tool `automations` (`tools/automations/`), reached over `/run/automations/ctl.sock` as `docs/automations-protocol.md` specifies.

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
| `tools/render.js` | draws each page as the car's screen shows it (below) |
| `tools/preview.js` | serves the running app in a browser, drawn by `render.js`, to click through (below) |

## Drawing the pages like the car

`tools/render.js` makes images of the pages that look like the car's 1920×720 screen, for the README, the Store listing and posts.
It runs the real `src/app.js` against the fake SDK and a fake backend holding a chosen state, reads back every row the app wrote (texts, ticks, greyed rows, hidden rows) in `application.xml`'s order, and writes one HTML page per RHMI page; `--png` screenshots each with headless Chrome.
So an image can't drift from the app: a changed row, text or rule shows up in the next render.

```sh
node apps/automations/tools/render.js --png --out /tmp/render                  # the protocol doc's example state, a system font
node apps/automations/tools/render.js --png --out /tmp/render --fonts <dir>    # the head unit's own font
node apps/automations/tools/render.js --png --tall --state state.json          # the whole list in one image, a state of your own
```

- `--state` takes a state as `docs/automations-protocol.md` has it (`{"state":{...}}` or the inner object); `--focus <component name>` picks the focused row.
- `--fonts <dir>` names a folder holding the head unit's `BMWTARG.ttf` and `BMWTALG.ttf`, from `/data/hmi/common/font/` on its system image.
  They are BMW's: use them only to draw locally, and never commit them.
  Without them a system sans font stands in.
- Row height, colours, the focus highlight, separators and text sizes were measured on the head unit's own HMI running in an emulator (its stock list pages), and match within a few pixels with its font.
  Not measured, because no stock page uses them: the full-width page (`LT_State_Wide`, assumed to run to the title line's end), the one-row drop-down (`LT_DropDownMenu_1Row_2Col3070`, its value drawn at 30 % of the width, so a label longer than that would run into it).
- Header rows keep the text's own case: the stock header "iDRIVE SETTINGS" has a lowercase i, so its capitals are in the text, not added by the HMI.
- A published image says what it is in its caption or alt text, for example "Rendered from the app's UI description, not a photo of the car".
- The README's `apps/automations/docs/preview.png` is the main page in the default state with the head unit's fonts: `node apps/automations/tools/render.js --png --fonts <dir> --out <tmp>`, then copy `<tmp>/page1.png` over it.
  The clock is fixed, so the same app and fonts give the same file.

### Clicking through it in a browser

`tools/preview.js` keeps the same app and fake backend running and serves the page shown on `localhost`, drawn by `render.js`, so pressing a row, opening a page, going back or a status change can be tried at the desk.

```sh
node apps/automations/tools/preview.js                         # http://127.0.0.1:8740/, the protocol doc's example state
node apps/automations/tools/preview.js --fonts <dir> --state state.json --port 8741
```

- It listens on `127.0.0.1` only, prints its URL and opens nothing; Ctrl-C stops it.
  `--state` and `--fonts` are `render.js`'s.
- Click a row to press it, and the chevron (or the strip it sits in, left of the list) to go back; the up and down arrows move the focus over the enabled rows, Enter presses, the right arrow opens what the focused row opens (its page, or a drop-down's list) but leaves a checkbox alone, as the controller pushed right does, and Esc or the left arrow goes back.
  A drop-down opens a plain list of its items, not drawn like the car.
- The rows scroll below the title line, as on the car: the focus moved by a key stays in view, and a drag with the mouse (or the wheel) scrolls the list without pressing a row.
  Each page keeps its scroll while it is open and when Back returns to it.
- Each load of the page starts the app afresh from `--state`, on the main page: a reload is the reset, and a tab left open from before says it is stale.
- Below the screen, a backend change (`{"feature": "easyExit", "patch": {...}}`, or `{"patch": {...}}` for `rollerRemap`) is pushed as the backend would push it; its buttons fill in examples, such as easy exit blocked or the roller's `no-hook`.
  The backend's state is shown beside it.
- The preview keeps its own page stack and tells the app each page shown or left (the states' `visible` event), as the HMI does, since Back never reaches the app.
- A press is taken once per 400 ms, as on the car, so a quick double click is one press.
- Not drawn: the car's scroll bar and its momentum, the controller's own focus rules, and anything `render.js` doesn't draw.
- In the research workspace, `scripts/preview.sh [<branch or worktree>]` runs it from any checkout, with the head unit's fonts, and opens the browser.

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

## Packing

The commands are in the README.
The bench test takes about 3 s and stops at its first failure; its last line says how far it got.

The Store installs the app from the repo tree (`mgu-repo.json`, `"build": "unit"`): the updater packs this folder itself, and the head unit's deploy tool links it against its own oap-sdk, as for Maps on cluster.
`tools/build.js` makes the same source package for the bench and for a check by hand.

## To check on the car

- The app starts and the tile "Automations" appears (entry `insertionStateId` 20974 copied from Maps on cluster), with the icon.
- The `manifest.json` proxies and `permissions.json` (Waze's PrivateEntryPoint, AppBookmarks, WakeUpOnDemand, WodControl and the AppStart and PrivateEntryPoint ACL; no HMIContext, Vehicle, Provisioning, SessionManager) are enough for the oap-sdk to start: `/tmp/luca_automations.log` shows `initialized` (0.1.2 hung before it).
- A tile tap that starts the app opens the page (the foreground start).
- `setEnabled(false)` really greys an `LT_CheckBox_1Row`, and a press on a greyed row sends no event.
- The checkbox press arrives as `action` (or `userEvent`), and writing `eParam_RowSelected` fixes the tick.
- `setVisible` on the status row hides it without a gap.
- The acceleration drop-down: `Enabled` (setProperty) greys it, the pick arrives as `action` with `row` = the item, and `setValue('SelectedItem', n, 'UInt')` moves it (the pattern Waze on cluster uses for its "Show on" drop-down).
- The app's OAP uid can connect to the backend's `0666` socket under `/run/automations/` (directory must be searchable for that uid; sandbox may block `/run`).
- Whether the app manager keeps the app running in the background (otherwise it connects only while the page is open, which is enough for this UI).
