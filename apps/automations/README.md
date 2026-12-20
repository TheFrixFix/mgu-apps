# Automations app

An iDrive app for the car's screen: one place to switch the car's small automations on and off.
It shows native BMW menus and does no work itself; the [Automations service](../../tools/automations/) does.

![The app's main page: Automations on, Easy exit, and the steering wheel's roller settings](docs/preview.png) Rendered from the app's UI description, not a photo of the car.

- **Automations on:** the master switch, which stops every automation at once without uninstalling anything.
- **Steering wheel:** let the roller act as the volume knob, with a volume acceleration (Off, Low, Medium).
- **Easy exit** (its own page): the driver's seat moves back when the car is switched off and returns when the driver is back; the passenger's seat can do the same, following the passenger's belt.
  Each seat has its exit position (Fixed or Automatic), and "Disabled with rear passengers" keeps a seat where it is when someone sits behind it.

The Store installs it as **Automations** (`luca_automations`) and builds it on the head unit.

## Build and test

**Test:** `node scripts/test-all.js --only app` from the repo root (the bench test, on Node 8.16.2 in Docker).

```sh
node tools/build.js                                  # dist/luca_automations@0.3.2.src.tgz
node tools/build.js --sdk <donor.tgz>                # also the OAP tgz (donor from the unit)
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
