# Automations app

An iDrive app for the car's screen: one place to switch the car's small automations on and off.
It shows native BMW menus and does no work itself; the [Automations service](../../tools/automations/) does.

![The app's main page: Automations on, Driver seat, Passenger seat and Steering wheel](docs/preview.png) Rendered from the app's UI description, not a photo of the car.

- **Automations on:** the master switch, which stops every automation at once without uninstalling anything.
- **Driver seat** and **Passenger seat** (a page each), with **Easy exit**: the driver's seat moves back when the car is switched off, or when the driver unbuckles and opens the door in P, and returns when the driver is back; the passenger's seat can do the same, following the passenger's belt.
  Each seat has its own settings: its exit position (Fixed or Automatic), "Not with rear passengers" to keep it where it is when someone sits behind it, and "Return even if moved".
- **Steering wheel** (its own page): let the roller act as the volume knob, with a volume acceleration (Off, Low, Medium) and one or two volume steps per click, and its press mute and unmute.

The Store installs it as **Automations** (`luca_automations`) and builds it on the head unit.

## Build and test

**Test:** `node scripts/test-all.js --only app` from the repo root (the bench test, on Node 8.16.2 in Docker).

```sh
node tools/build.js                                  # dist/luca_automations@0.4.6.src.tgz
node tools/build.js --sdk <donor.tgz>                # also the OAP tgz (donor from the unit)
node tools/build.js --layout full                    # the full-width pages instead of the half-width ones
node tools/layout.js --write                         # after a change to ui/half/: the shipped description in package/
```

**More:** each file, what every row shows for every service state, the start on the car and its log are in [docs/automations-app.md](../../docs/automations-app.md).

## Versions

0.1.2 was installed from the Store and never opened its page (the start hung on proxies the manifest lacked).
0.1.3 fixed that and then failed in the SDK's start on `this._shutdown.bind` (our app had overwritten the SDK's own `_shutdown`; seen in the app's `/tmp` log).
0.1.4 renamed it and got further, then failed when the SDK built its `Provisioning` proxy: the unit copies a SOME/IP interface file into the app only for what `manifest.json` declares.
0.1.5 declares the same proxies as `robertn_waze_cluster` (adds `Provisioning`, `Vehicle`, `EnvironmentalInformation`, `SessionManager`, `HMIContext`); a test checks every proxy the SDK builds at start.
0.1.5 opened and worked on the car (2026-12-14), every control tested.
0.1.6: the levels are Off / Low / Medium (needs service 0.1.2).
0.2.0: the Easy exit page (needs service 0.2.0); on the car it opened blank, because only the main page's rows were sent to the HMI (`updateResources` per state).
0.2.1 sends both pages'.
0.3.0: the passenger seat's rows on the Easy exit page (needs service 0.3.0), not yet seen on the car.
0.3.1: "Out, returns when the door shuts" while the seat waits for the driver's door (shown with service 0.3.2; still needs only 0.3.0), not yet seen on the car.
0.3.2: "Out: unbuckle and buckle to return" when nothing new will return the seat, for both seats (shown with service 0.3.4; still needs only 0.3.0), not yet seen on the car.
0.4.0: the pages are by place (Driver seat, Passenger seat and Steering wheel under the main page), and a status shows in its own row ("Easy exit · Ready"), not yet seen on the car.
Each seat has its own "Disabled with rear passengers" and "Return even if the seat was moved"; the passenger's are greyed with a service before 0.4.0 (the app still needs only 0.3.0).
With the exit position on Automatic, "Save current position as exit position" and "Save all axes" are hidden rather than greyed.
0.4.1: every page is a half-width list with a help pane on the right, like the car's own settings pages, not yet seen on the car.
The rows have short labels, a status row shows a short word ("Easy exit · Out"), and the pane explains the focused row and what its status means; `tools/build.js --layout full` still builds the full-width pages of 0.4.0.
On the car 0.4.1 didn't open: the HMI refused its half-width page description when the app started (`INVALID_PARAMETER`).
0.4.2: the full-width pages of 0.4.0 again, with 0.4.1's rows and texts, so the app opens; the half-width pages stay in the source (`ui/half/`, `tools/build.js --layout half`), not yet seen on the car.
0.4.3: the half-width pages with the help pane again, now without a help text on the drop-downs, which is what the HMI had refused in 0.4.1; the pane is blank while a drop-down has focus.
The same page description opened on the car in a test build, all four pages (2026-12-20); `tools/build.js --layout full` still builds the full-width pages.
0.4.4: "Double volume steps" on the Steering wheel page: two volume steps per roller click (greyed with a service before 0.4.5; the app still needs only 0.3.0), not yet seen on the car.
0.4.5: "Roller press mutes" on the Steering wheel page: a short press of the roller mutes and unmutes like the volume knob's (needs service 0.4.7, and the roller hook 0.2.0 for the press), not yet seen on the car.
0.4.6: "Exit position", "Auto move distance" and "Volume acceleration" open their choices in place, like the car's own Units menu, and show their help in the pane; "Auto move distance" is hidden while the exit position is Fixed.
The lists opened and worked on the car in a test build (2026-12-20), without the two rows added in 0.4.4 and 0.4.5.
