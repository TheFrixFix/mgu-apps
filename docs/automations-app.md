# Automations app: how it works

The detail behind [`apps/automations/README.md`](../apps/automations/README.md); file paths below are inside `apps/automations/` unless they start at the repo root.

The app is native BMW list pages (title bar, section headers, checkbox and button rows, and lists of choices that open in place), drawn by the HMI from an RHMI UI description, in the style of "Maps on cluster".
They are arranged by place in the car (0.4.0): a main page, and under it one page for each seat and one for the steering wheel, with the steering wheel's Roller steps page under that.
Each is a half-width list with a help pane on the right, like the car's own settings pages (below, "Half width and full width").

- **Main page:** "Automations on", the master switch.
  Off stops every automation at once, without uninstalling (the loaded HMI hook then passes everything on, so the car is stock right away; removing the hook in the Store takes it out of the HMI); the features keep their own settings.
  Under it, one row per page: "Driver seat", "Passenger seat", "Steering wheel".
- **Driver seat** and **Passenger seat**, under an *Easy exit* header (0.2.0 with service 0.2.0; the passenger seat 0.3.0 with service 0.3.0): the driver's seat moves back when the car is switched off, or when the driver unbuckles and opens the door in P (service 0.4.4), and returns when the driver is back, and the passenger seat (off by default) moves back when the passenger unbuckles while standing and returns on a new buckle with the passenger door shut.
  Each page has that seat's "Easy exit" on/off row with its status in the row, its exit position (Fixed or Automatic), "Not with rear passengers" and "Return even if moved"; nothing is shared between the two pages (each seat's own rear block and return-if-moved need service 0.4.0).
- **Steering wheel**, under a *Roller remap* header: "Roller for volume" turns the roller-to-volume remap on or off; "Roller steps" opens a page of nine choices that sets how the roller turns the volume: one step, one step with Low or Medium acceleration, two steps, two steps with acceleration, Button-like with a 250, 400 or 600 ms pause, or 1.5 steps; "Roller press mutes" (off by default) makes a short press of the roller mute and unmute like the volume knob's.
  Low and Medium acceleration are the curves: Medium is the level picked on the car at visit 5 (then called Low), Low is gentler, and there is no High (0.1.6, with service 0.1.2).

It is UI only.
The work is done by the backend tool `automations` (`tools/automations/`), reached over `/run/automations/ctl.sock` as `docs/automations-protocol.md` specifies.

## Layout

| Path | What |
|---|---|
| `mgu-app.json` | source-package manifest: id `luca_automations`, the modules (entry first), the oap-sdk names the unit's link resolves. The Store's listing (`build: unit`, `requires: { automations }`, ID7 only) is this app's entry in the repo's `mgu-repo.json` |
| `package/` | the OAP package tree: `package.json`, `manifest.json` (SOME/IP proxies), `permissions.json` (joynr ACL), `rhmiData/` |
| `package/rhmiData/uiDescriptions/ID7/` | the shipped description, half width, written by `node tools/layout.js --write` from `ui/half/`: never edited by hand |
| `ui/half/` | the source description: `application.xml` (layout, widgets, focus) and `uiDescription.json` (names, texts, initial values) of the five pages, half width: the main page (container 1, `ST_OnlineApps_Automations`), with parent 1 the Driver seat (2, `…AutomationsDriver`), Passenger seat (3, `…AutomationsPassenger`) and Steering wheel (4, `…AutomationsWheel`) pages, and with parent 4 the Roller steps page (5, `…AutomationsRollerSteps`), each with its pane of previews; the titles are `SID_AUTO_*` texts in `rhmiData/variantGroups/Common/texts/` |
| `src/main.js` | entry: installs the file log, then starts the app |
| `src/filelog.js` | the log readable on the car (below) |
| `src/app.js` | OnlineApp glue: finds the widgets, maps the entry point, an entry row → its page (`ENTRIES`, and the Roller steps row), checkbox press → `set` (the passenger seat's rows nest `passenger`; both seats' rows in one table, `SEATS`), a Roller steps row pressed → `setSteps` (one ticked), a choice picked → `set …`, state → widgets |
| `src/backend_client.js` | socket client, newline JSON, reconnect every 2 s |
| `src/view.js` | state → `{available, checked, status, short, live}` for the master switch, the roller, easy exit and the passenger seat (`passengerEasyExitView`), `{available, selected}` for the roller steps choices and the wheel page's entry row (`stepsEntryView`), and the per-seat exit position rows (`exitPositionView(state, saveError, seat)`), each seat's rear block and return-if-moved (`rearBlockView`, `returnIfMovedView`), a status row's text (`withStatus`) and a pane's text (`paneText`); each row's help (`HELP`) and the full-width labels (`LONG_LABELS`) (pure) |
| `tools/build.js` | packs `dist/luca_automations@<v>.src.tgz`; with `--sdk <donor>` also the linked OAP tgz; with `--layout full` the full-width pages |
| `tools/layout.js` | the full-width description made from the half-width one (`fullWidth`), for the package (`--write`; `--check` compares), the build, the test, `render.js` and `preview.js`; `SHIPPED` names the layout the package holds |
| `tools/vendor/` | `oap_link.js`, `oap_pack.js` vendored unchanged from robertnisipeanu/idrive-apps (GPL-3.0-or-later) |
| `tools/fakes.js` | fake backend socket and fake oap-sdk/RHMI built from a layout's uiDescription |
| `tools/test.js` | the bench test, once per layout; it also checks that the package holds the shipped layout as `tools/layout.js` makes it |
| `tools/make_icon.js` | writes the 140×140 entry icon |
| `tools/render.js` | draws each page as the car's screen shows it (below) |
| `tools/preview.js` | serves the running app in a browser, drawn by `render.js`, to click through (below) |

## Half width and full width

The source UI description (`ui/half/`) is half width, the list state the car's own settings pages use.
The package ships it as it is.
The HMI refuses a whole description over one thing it doesn't take (`RhmiApplication::init()` fails with `INVALID_PARAMETER`), and then the app doesn't open: 0.4.1's did, because its drop-downs named a preview.
0.4.3's opens on the car: drop-downs that name none, and otherwise the pages below.
The value lists that replace those drop-downs opened and worked on the car in a test build (2026-12-20), each naming its preview; that build lacked the roller steps choices and "Roller press mutes".
The half-width description:
- Each page is `LT_State_Regular_ContentHidden`: the list on the left half, and a `ContentPreview` layout group on the right (the pane) holding one `LT_PreviewTable_1Text` preview per focusable row.
  A row names its preview by property 4 (`Preview` in `uiDescription.json`), and the HMI shows that preview while the row has focus; previews are named after their row (`autoEeOnPane` for `autoEeOn`).
  Headers and the hidden lines under rows take no focus and name none.
- The four settings with choices ("Exit position" and "Auto move distance" on each seat page) are value lists (`valueList`, `LT_ValueList_Regular`), the widget of the car's own Units page: a press opens the choices in place under the row, and the rows below move down.
  Each item has its text twice: `ItemText` is the choice in the open list, `ItemSelectionText` what the closed row shows as the value.
  `ItemText` comes first, because the HMI adds the item with it; a list takes at most five items.
  Confirmed in the emulator (2026-12-29): with six or nine items the HMI creates the list with no rows and doesn't draw the row at all, with no refusal of the page, and DLT says `CRhmiValueListComponent::setSelectedItem Row index (1) exceeds existing row count (0)!`.
  More than five choices therefore use another form: the nine "Roller steps" choices are checkbox rows on their own page (container 5, a child of the steering wheel page), one ticked by the app.
  Opening and closing is the HMI's own; the app hears of a choice as it does from a drop-down, and ignores an action that names no item.
- **A drop-down (`dropDownMenu`) must not name a preview;** a value list names its own like any other row.
- The main page's entry rows ("Driver seat", "Passenger seat", "Steering wheel") have no preview of their own: their property 4 names the page they open (2, 3 and 4), so while one has focus the pane shows that page, as BMW's own apps do (the HMI's state preview).
  A previewed page must be a child of the page that shows it, as these are (property 9).
  The car shows the page there; on its own settings pages that is the page at full size, a little greyer, without the list's panel and cut at the screen's foot.
- The steering wheel page's "Roller steps" row opens page 5 with its action, like an entry row, but names a text preview of its own (its help pane) instead of the page.
  Its text is "Roller steps · <short>" or just "Roller steps" without a known mode.
- The rows have short labels: "Save as exit position", "Not with rear passengers", "Return even if moved", "Roller for volume", "Roller steps".
  Entry rows show no ›.
- A status row shows a short word after its "·" ("Easy exit · Out", "Roller for volume · Restart"); the pane says what it means and what to do.
- Each pane shows the row's live text, if it has one, above the row's fixed help (`HELP` in `src/view.js`), one text with a line per `\n`.
  A live text that reports a problem starts with an exclamation mark and a space, and a help line starting with a bullet and a space is a list item.
  The HMI draws both marks as plain text.
- The lines under "Automations on" and under "Save as exit position" stay hidden: their texts are in the pane of the row above them.
- The app writes a pane's text with `setValue(0, 'Description', text, 'Text')` on the preview.

The full-width pages, which 0.4.2 shipped, are the way back; `node tools/build.js --layout full` builds them.
`tools/layout.js` makes the full-width pages from the half-width description, so they have no rows of their own: each state becomes `LT_State_Wide`, the pane and every row's preview go, a value list becomes a drop-down (`LT_DropDownMenu_1Row_2Col3070`), and the long labels of 0.4.0 come back ("Save current position as exit position", "Disabled with rear passengers", "Return even if the seat was moved", "Roller controls volume").
There a status row shows the long status in the row ("Easy exit · Out, returns when the door shuts"), the lines under rows show, and there is no help.
The app finds its layout at the start by whether the description has the panes (`autoMasterPane`).
`node tools/layout.js --write` writes the shipped layout into the package after a change to `ui/half/`; `tools/test.js` fails while the package differs.
`tools/test.js` runs every check against each layout, the full width in a second process.

## Drawing the pages like the car

`tools/render.js` makes images of the pages that look like the car's 1920×720 screen, for the README, the Store listing and posts.
It runs the real `src/app.js` against the fake SDK and a fake backend holding a chosen state, reads back every row the app wrote (texts, ticks, greyed rows, hidden rows) in `application.xml`'s order, and writes one HTML page per RHMI page; `--png` screenshots each with headless Chrome.
So an image can't drift from the app: a changed row, text or rule shows up in the next render.

```sh
node apps/automations/tools/render.js --png --out /tmp/render                  # the protocol doc's example state, a system font
node apps/automations/tools/render.js --png --out /tmp/render --fonts <dir>    # the head unit's own font
node apps/automations/tools/render.js --png --tall --state state.json          # the whole list in one image, a state of your own
node apps/automations/tools/render.js --png --layout full --out /tmp/render-full  # the full-width pages
```

- `--state` takes a state as `docs/automations-protocol.md` has it (`{"state":{...}}` or the inner object); `--focus <component name>` picks the focused row, and at half width the pane shows that row's text, or for an entry row the page it opens.
- `--open <component name>,...` draws value lists open; an open list's choice is focused as `--focus <component name>#<item, from 0>`.
- `--layout full` draws the full-width build's pages; the default is the shipped half width.
- `--fonts <dir>` names a folder holding the head unit's `BMWTARG.ttf` and `BMWTALG.ttf`, from `/data/hmi/common/font/` on its system image.
  They are BMW's: use them only to draw locally, and never commit them.
  Without them a system sans font stands in.
- Row heights, colours, the focus highlight, separators, text sizes, the scroll bar, the fades at the list's ends, the value lists (closed and open) and a page previewed in the pane were measured on the head unit's own HMI running in an emulator (its settings and Units pages), and match within a few pixels with its font.
  The HMI draws the focus differently after the controller and after a finger; `render.js` draws the controller's look.
  The pane's text is placed as on those pages (from x 963); its size (40 px, 52 px lines) is an estimate, about 35 characters a line.
  Not measured, because no stock page uses them: the full-width page (`LT_State_Wide`, assumed to run to the title line's end), the one-row drop-down (`LT_DropDownMenu_1Row_2Col3070`, its value drawn at 30 % of the width, so a label longer than that would run into it), and how a greyed value list looks.
  A value list's help also shows while one of its choices has focus, as on the car.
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
  `--state`, `--fonts` and `--layout` are `render.js`'s.
- The mouse is a finger: click a row to press it, and the chevron (or the strip it sits in, left of the list) to go back.
  The keys are the controller: up and down move the focus over the enabled rows, Enter presses, right opens an entry row's page, left goes back, and Esc is the BACK button.
  The focus is drawn as after whichever came last.
- Value lists behave as on the car's own Units page: a press opens the list with the focus on the selected choice; a choice, or a press on the open row, closes it with the focus back on the row; the left arrow inside an open list closes only that list, while Esc and the chevron leave the page; several can be open at once, and leaving the page closes them.
  The car does the same with this app's lists.
- At full width a drop-down opens a plain list of its items, not drawn like the car.
- The rows scroll below the title line, as on the car: the focus moved by a key stays in view, and a drag with the mouse (or the wheel) scrolls the list without pressing a row.
  Each page keeps its scroll while it is open and when Back returns to it.
- Each load of the page starts the app afresh from `--state`, on the main page: a reload is the reset, and a tab left open from before says it is stale.
- Below the screen, a backend change (`{"feature": "easyExit", "patch": {...}}`, or `{"patch": {...}}` for `rollerRemap`) is pushed as the backend would push it; its buttons fill in examples, such as easy exit blocked or the roller's `no-hook`.
  The backend's state is shown beside it.
- The preview keeps its own page stack and tells the app each page shown or left (the states' `visible` event), as the HMI does, since Back never reaches the app.
- A press is taken once per 400 ms, as on the car, so a quick double click is one press.
- Not drawn: the scroll's momentum, the animation as a list opens, and anything `render.js` doesn't draw.
- In the research workspace, `scripts/preview.sh [<branch or worktree>]` runs it from any checkout, with the head unit's fonts, and opens the browser.

## What the pages show

A row with a status shows it after a "·" in the row itself: at half width a short word ("Easy exit · Ready", "Roller for volume · Restart"), at full width the long status ("Roller controls volume · Needs a head-unit restart"); with no status the row shows its label alone.
The tables below give the text after the "·" in each layout, and the live text the half-width pane shows above the row's help (none: the pane shows only the help).
A live text marked with "!" below starts with an exclamation mark and a space in the pane.

### Main page

The master switch is the first row.
At full width the line under it shows only while there is no service or `master.restartNeeded`; at half width that line stays hidden, and the pane says it instead, above the row's help (`HELP.master`):

| Backend | "Automations on" | Full width: line under it | Half width: pane's live text |
|---|---|---|---|
| no connection / no state | greyed, unticked | "Automations service not running" | ! "The Automations service isn't running. Install it from the Store, then restart." |
| on, hook loaded | ticked | (hidden) | none |
| on, hook not loaded | ticked | "Takes effect after the next head-unit restart" | "The roller remap starts after the next head-unit restart." |
| off, hook still loaded | unticked | (hidden): the hook passes everything on, so the car is stock already. An older backend that still sends `restartNeeded` here gets "Fully off after the next head-unit restart" | none; with `restartNeeded`, "The roller remap stops fully after the next head-unit restart." |
| off, hook not loaded | unticked | (hidden) | none |

Under it, three button rows open their pages (`openState`): "Driver seat", "Passenger seat", "Steering wheel".
They show no status.
Each page is a child of the main page, so the HMI's Back returns to it.

### Driver seat and Passenger seat pages

Both pages have the same rows, under an *Easy exit* header; the Driver seat's show and set the top-level `easyExit` fields, the Passenger seat's the fields of `easyExit.passenger`, sent nested in `"passenger": {…}`.
No row of one page changes the other seat.

The "Easy exit" checkbox switches that seat's easy exit (`{"cmd":"set","id":n,"feature":"easyExit","enabled":…}`, the passenger's `"passenger":{"enabled":…}`), and its row says what easy exit is doing for that seat (`easyExit.status` / `detail`, or `easyExit.passenger.status` / `detail`):

"Easy exit" has no help: its pane shows only the live text.

| Backend (that seat's status) | "Easy exit" | Full width: after "Easy exit · " | Half width: after "·" | Half width: pane |
|---|---|---|---|---|
| no connection / no state | greyed, unticked | "Automations service not running" | "No service" | ! "The Automations service isn't running. Install it from the Store, then restart." |
| a backend without `easyExit` (older), or for the passenger without `easyExit.passenger` | greyed, unticked | "Needs a newer Automations service" | (nothing) | ! "Needs a newer Automations service." |
| `off` | unticked | (nothing) | "Off" | "Tick to enable easy exit on this seat." |
| `starting` | ticked | "Starting…" | "Starting…" | none |
| `ready` | ticked | "Ready" | "Ready" | the driver: "• Moves back when you switch off. • Returns when you buckle up or switch on."; the passenger: "• Moves back when the passenger unbuckles at a standstill. • Returns when they buckle up with the door shut." |
| `exiting` | ticked | "Moving out" | "Moving out" | "The seat switch stops it." |
| `blocked` (`detail` `rear passenger`) | ticked | "Blocked: rear passenger" | "Blocked" | ! "Rear passenger detected. Untick "Not with rear passengers" to move anyway." |
| `out` | ticked | "Out"; "Out, stopped: rear passenger" with `detail` `rear passenger`; "Out, returns at the next standstill" with that `detail`; "Out, returns when the door shuts" with that `detail` (the driver buckled or switched on with the door open; the seat returns when the door shuts); "Out: unbuckle and buckle to return" with `detail` `buckle again` (nothing new will return the seat; an older app shows "Out") | "Out" | none; by `detail`: "Stopped: a rear passenger was detected. Returns when you buckle up or switch on." (the passenger: "… Returns when the passenger buckles up."), "Returns at the next standstill.", "Returns when the door shuts.", "Unbuckle and buckle again to return." |
| `returning` | ticked | "Returning" | "Returning" | "The seat switch or opening the door stops it." |
| `fault` | ticked | "Fault: " and the backend's reason (`detail`), "Fault" without one | "Fault" | ! "The seat failed to move three times. Clears at the next switch-on." |
| `error` | ticked | "Not working" | "Not working" | ! "The service reported an error. A head-unit restart may help." |
| `comfort` (Comfort's easy exit is on), ours on | ticked | "Disabled: IterioDev Comfort's easy exit is on" | "Disabled" | ! "IterioDev Comfort's easy exit (Seats app) is on. Switch it off there." |
| `comfort`, ours off | unticked | "IterioDev Comfort's easy exit is on" (switching it on is refused) | "Off" | the same |
| master off (`master-off`) | greyed, showing the kept setting | "Automations are off" | "Off" | "Automations are off." |

Under it, the seat's exit position rows: "Exit position" (a value list, a drop-down at full width: Fixed, Automatic) picks `exitMode`; "Save as exit position" (a button; "Save current position as exit position" at full width) sends `{"cmd":"saveExitPosition","id":n,"seat":"driver"|"passenger"}`, and what is saved shows while the seat's rows are usable under Fixed (each seat its own): at full width the line under it says "No exit position saved", "Exit position saved: fore-aft and height" / "…: all axes", or "Not saved: <why>" after a refused save; at half width its pane says "Nothing saved yet: save a position to use Fixed.", "Saved: fore-aft and height." / "Saved: all axes.", or "Not saved: <why>.", above its help; "Save all axes" (a checkbox) sends `saveAllAxes`; "Auto move distance" (the same: A little, Medium, Max) picks `moveBack`.
Fixed's three rows are hidden while "Exit position" shows Automatic, and "Auto move distance" is hidden while it shows Fixed.
The oap-sdk gives a value list and a drop-down no `setVisible`, so the app writes their `Visible` property, which hid a value list without a gap on the car (a test build, 2026-12-20; a drop-down not yet seen); under Fixed the row is also disabled, so it would be greyed if the HMI ignored that.

| Backend (for that seat) | Exit position | Save current position, its line, Save all axes | Auto move distance |
|---|---|---|---|
| no state, or a backend without that seat's `exitMode` (older) | greyed, Automatic shown | hidden | greyed |
| that seat's "Easy exit" greyed (master off, or the passenger on a backend without `easyExit.passenger`) | greyed | Fixed: greyed, line hidden; Automatic: hidden | Fixed: hidden; Automatic: greyed |
| `exitMode` `automatic` | usable | hidden | usable, the backend's level |
| `exitMode` `fixed` | usable | usable, line shown | hidden |

Picks and presses send `{"cmd":"set","id":n,"feature":"easyExit","exitMode"|"moveBack"|"saveAllAxes":…}` for the driver and the same fields nested in `"passenger": {…}` for the passenger; a pick on a greyed row sends nothing and the backend's value is written back.

Last, "Not with rear passengers" (`rearBlock`: rear-left blocks the driver, rear-right the passenger; "Disabled with rear passengers" at full width) and "Return even if moved" (`returnIfMoved`; "Return even if the seat was moved"), two checkboxes, each that seat's own (the passenger's "Return even if moved" has its own help): a press sends `{"cmd":"set","id":n,"feature":"easyExit","rearBlock"|"returnIfMoved":<the opposite>}` for the driver, nested as `"passenger":{"rearBlock"|"returnIfMoved":…}` for the passenger.

| Backend (for that seat) | Each of the two rows |
|---|---|
| that seat's "Easy exit" greyed (no state, master off, an older backend) | greyed, showing the kept value |
| the driver's without top-level `rearBlock` / `returnIfMoved` (older) | greyed, ticked (the default) |
| the passenger's without `easyExit.passenger.rearBlock` / `returnIfMoved` (a service before 0.4.0, which uses the shared top-level value for both seats) | greyed, showing the top-level value |
| reported | usable, the backend's value |

### Steering wheel page

Under a *Roller remap* header, "Roller for volume" ("Roller controls volume" at full width; a checkbox) switches `rollerRemap`; its row says:

| Backend | Checkbox | Full width: after "Roller controls volume · " | Half width: after "·" | Half width: pane's live text |
|---|---|---|---|---|
| no connection / no state | greyed, unticked | "Automations service not running" | "No service" | ! "The Automations service isn't running. Install it from the Store, then restart." |
| `off` | unticked | (nothing) | (nothing) | none |
| `starting` | ticked | "Starting…" | "Starting…" | none |
| `active` | ticked | (nothing) | "On" | none |
| `no-hook` | ticked | "Needs a head-unit restart" | "Restart" | ! "Restart the head unit to start the roller remap." |
| `error` | ticked | "Not working" (`detail` goes to the log only) | "Not working" | ! "The roller helper failed. A head-unit restart may help." |
| master off (`master-off`) | greyed, showing the kept setting | "Automations are off" | "Off" | "Automations are off." |

"Roller steps" is a button row that opens the **Roller steps** page (container 5), and shows the current pick after "·" in its short form: "Roller steps · 1 step", "Roller steps · 1 step, Low", "Roller steps · 1 step, Medium", "Roller steps · 2 steps", "Roller steps · 2 steps, accel.", "Roller steps · Button 250 ms", "Roller steps · Button 400 ms", "Roller steps · Button 600 ms" or "Roller steps · 1.5 steps".
At half width its pane shows its help (`HELP.stepsEntry`), with the service live text above it when there is no service and "Automations are off." when master is off.

| Backend | Roller steps row |
|---|---|
| no connection / no state, a backend without `steps`, or a mode the app doesn't offer | greyed, the label alone ("Roller steps") |
| `steps` given | usable whenever the roller checkbox is (also while the roller is off: the mode is kept), showing its short form |
| master off | greyed, keeping the short form of the known mode |

The **Roller steps** page has nine checkbox rows with their own help in their panes at half width: "1 step", "1 step, Low acceleration", "1 step, Medium acceleration", "2 steps", "2 steps, with acceleration", "Button-like, 250 ms", "Button-like, 400 ms", "Button-like, 600 ms" and "1.5 steps".
Exactly the row of the current `steps` is ticked; with no known steps (no service, an older backend or an unknown mode) row 1 (`1-low`) is ticked as the default.
The rows are greyed with the entry row (no service, master off, unknown mode), keeping that tick.
Pressing an unticked row sends `{"cmd":"set","id":n,"feature":"rollerRemap","steps":"1"|"1-low"|"1-medium"|"2"|"2-accel"|"button-250"|"button-400"|"button-600"|"1.5"}`.
Pressing the ticked row sends nothing and keeps it ticked; a press on a greyed row sends nothing and the current tick is written back.
`rollerRemap.stepsApplied` is the mode the running helper confirmed; the app does not show it.

"Roller press mutes" (a checkbox, the same label at both widths) shows and sets `rollerRemap.pressMutes` (`{"cmd":"set","id":n,"feature":"rollerRemap","pressMutes":<the opposite>}`):

| Backend | Checkbox | Full width: after "Roller press mutes · " | Half width: after "·" | Half width: pane's live text |
|---|---|---|---|---|
| no connection / no state, or a backend without the field (older) | greyed, unticked | (nothing) | (nothing) | none |
| master off, or the roller off (the mute works only with it) | greyed, showing the kept setting | (nothing) | (nothing) | none |
| roller on | usable, the backend's value | (nothing) | (nothing) | none |
| roller on, ticked, `pressSupported` false | ticked | "Needs a head-unit restart" | "Restart" | ! "Update "Automations: roller hook" in the Store, then restart the head unit." |

A press sends `{"cmd":"set","id":n,"feature":"master"|"rollerRemap"|"easyExit","enabled":<opposite of the backend's enabled>}`; a press on a greyed row sends nothing.
A refused set (`"master off"`) is logged.
The HMI flips the tick itself; the next state push writes the backend's value over it.
Showing any page sends `{"cmd":"get"}`, the main page again after Back too.
Every page's rows are sent to the HMI at the start (`updateResources` per state), so none opens blank.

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
The bench test runs once per layout, about 5 s each, and stops at its first failure; its last line says how far it got, and in which layout.
`node tools/build.js --layout full` packs the full-width pages under the same name and version.

The Store installs the app from the repo tree (`mgu-repo.json`, `"build": "unit"`): the updater packs this folder itself, and the head unit's deploy tool links it against its own oap-sdk, as for Maps on cluster.
`tools/build.js` makes the same source package for the bench and for a check by hand.

## To check on the car

- The app starts and the tile "Automations" appears (entry `insertionStateId` 20974 copied from Maps on cluster), with the icon.
- The `manifest.json` proxies and `permissions.json` (Waze's PrivateEntryPoint, AppBookmarks, WakeUpOnDemand, WodControl and the AppStart and PrivateEntryPoint ACL; no HMIContext, Vehicle, Provisioning, SessionManager) are enough for the oap-sdk to start: `/tmp/luca_automations.log` shows `initialized` (0.1.2 hung before it).
- A tile tap that starts the app opens the page (the foreground start).
- `setEnabled(false)` really greys an `LT_CheckBox_1Row`, and a press on a greyed row sends no event.
- The checkbox press arrives as `action` (or `userEvent`), and writing `eParam_RowSelected` fixes the tick.
- Writing a preview's `Description` while its row has focus redraws the pane, and a text of four lines wraps there as `tools/render.js` draws it.
- `Enabled` greys a value list (`LT_ValueList_Regular`), and it then doesn't open.
- Whether an entry row's pane shows the page it opens whole or cut (on "Driver seat" it is dimmed, with a status that seems live), and how it looks on "Passenger seat" and "Steering wheel".
- `setVisible` on the master's line and the save line hides them without a gap.
- `setVisible` on "Save as exit position" (a button) and "Save all axes" (a checkbox) hides them without a gap and skips them with the controller, and picking Fixed brings them back in place.
- Writing a checkbox row's `Text` (the status after "·") redraws the row, and in the full-width build a long one ("Easy exit · Out, returns when the door shuts") fits the row.
- Each entry row's `openState` opens its page filled in, and Back returns to the main page with that entry row focused.
- The app's OAP uid can connect to the backend's `0666` socket under `/run/automations/` (directory must be searchable for that uid; sandbox may block `/run`).
- Whether the app manager keeps the app running in the background (otherwise it connects only while the page is open, which is enough for this UI).
