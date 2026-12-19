# thefrixfix-car-apps-dev

My own apps and tools for the car (BMW M440i, MGU head unit, iDrive 7, firmware P18_23w44.2-1-3).
Its own git repo, checked out inside the research workspace (`../`, which ignores this folder).

| Path | What |
|---|---|
| `apps/automations/` | **Automations**, the iDrive app: native BMW menus (like Maps on cluster). A master switch, the steering-wheel roller as the volume knob with its volume acceleration (Off / Low / Medium), and the Easy exit page (the driver's seat moves back when the car is switched off and returns when the driver is back; the passenger's seat, off by default, follows the passenger's belt) |
| `tools/automations/` | the Automations backend: a root service that keeps the settings and runs the features |
| `tools/automations/visit/` | the hand install and uninstall used for the first car test of the roller remap (visit 4), and the two scripts run by hand at that visit. Kept as files; the Store never installs them |
| `tools/automations/prebuilt/roller-remap-helper`, `easy-exit-helper` | the volume helper and easy exit's car helper, built from `native/automations/` and committed so the Store can install them |
| `native/automations/` | our native code: the roller remap's HMI preload (`libroller-remap-hook.so`) and volume helper (`roller-remap-helper`), and easy exit's car helper (`easy-exit-helper`, our own SOME/IP transport) |
| `native/automations/prebuilt/` | the committed hook (the Store's preload tool `automations-roller-hook`), `SHA256SUMS` for all three binaries (the hook and both helpers), and how they are built |
| `mgu-repo.json` | the mgu-store's index of this repo: what the Store offers when the repo is added as a source |
| `docs/automations-protocol.md` | the contract between the app and the backend |
| `docs/adding-a-car-signal.md` | the steps for adding a car signal to easy exit: every file it touches, and when it counts as done |
| `docs/releasing.md`, `scripts/bump.js` | releasing the service, the app or the roller hook: the steps, and the script that sets a part's version everywhere it lives and checks it is ahead of `main` |
| `scripts/md-lines.js` | the markdown check: lists each line that ends mid-sentence or holds two sentences; `--write` rewrites the files to one sentence per line. Tests: `node scripts/test/md-lines-test.js` |
| `scripts/test-all.js` | every suite at once on Node 8.16.2 in Docker (or `--mac`), with a table of results, times and logs: the check before a PR. Tests: `node scripts/test/test-all-test.js` |
| `.github/workflows/test.yml` | CI: on every push, the core, random, process and app suites on Node 8.16.2 (one job each, on x86_64 as the car), `scripts/md-lines.js` and the tests of `md-lines.js` and `test-all.js`; on a pull request, `scripts/bump.js --check` and its tests |

Research, car facts and the issue trackers stay in the workspace: `../car-docs/`, `../research/`, `../.scratch/steering-roller-remap/`.

The roller remap was installed by hand once, for its first car test (visit 4), and removed the same day.
It was then installed from the Store as below (visit 5).
Easy exit for the driver's seat passed its parked motion test on the car with service 0.2.1 (visit 7).
What 0.2.2 to 0.3.4 add (the rear belt memory, the seat switch signals, the passenger's seat, the return after a missed event, a driver-profile change cancelling the return, the "buckle again" hint while Out) is tested off the car only.

## Installing from the mgu-store

The repo is a GitHub source for the mgu-store (IterioDev's Store app on the head unit).
It needs a unit that already has the Store and mgu-inputgate.

1. Store → Sources → **Add source**: `TheFrixFix/thefrixfix-car-apps-dev`, channel **Branch** `main`.
2. Install **Automations** (`luca_automations`).
   The Store pulls in the backend, **Automations service** (`automations`), which it requires.
3. Optionally install **Automations: roller hook** (`automations-roller-hook`), the HMI preload that lets the roller act as the volume knob.
   It loads only at the next head-unit start: Store → **Restart now**.
4. In the app, switch Automations on, then the features you want.
   Easy exit needs no hook and no restart, but Comfort's own easy exit (Seats app) must be off.

What the Store does with each, from `mgu-repo.json` and `tools/automations/component.json`:
- **The app** is built on the unit from `apps/automations/` (`build: unit`).
- **The backend** gets the files `component.json` lists (the Node service, and the two helpers from `tools/automations/prebuilt/`), `automations.service`, and one ordering drop-in for the hook's guard (below).
- **The hook** is a Store preload tool: the Store packs only `libroller-remap-hook.so` and writes its own guard (`automations-roller-hook-guard.service`, a check unit, and the HMI drop-in `zz-automations-roller-hook.conf`).
  Two failed head-unit starts in a row (`strikes: 2`) and the guard leaves the hook out; it counts a start as good once the HMI has run `healthySeconds: 60`, checked `checkAfterSeconds: 120` after boot.
  Two strikes stay below the deploy tool's safe mode, which needs three.
- **Next to mgu-inputgate.**
  The Store's guard reads only `Environment=` lines for another preload, not inputgate's `EnvironmentFile=`, and the last `LD_PRELOAD` wins.
  So the hook's id sorts before inputgate's drop-in, and the backend's drop-in orders the hook's guard before inputgate's: inputgate's guard then writes both libraries, the hook first, inputgate second.
  Both stay loaded.

Removing: uninstall the three in the Store (the hook first), then restart the head unit; the hook stays in the running HMI until then.
The Store's removal leaves nothing behind (`../research/docs/store-tool-lifecycle.md`).
The hand-install tooling (`tools/automations/visit/`, its `guard.sh` and units) is never part of a Store install.

**Rebuilding the binaries.**
After a change in `native/automations/`, run `native/automations/build.sh prebuilt` and commit the three binaries with `SHA256SUMS`; `build.sh test` fails while the committed binaries differ from a fresh build (`native/automations/prebuilt/README.md`).

## Conventions

- **Behaviour is written in one place.**
  What a feature does, and why, lives in its spec in the workspace, not here.
  Here, `docs/automations-protocol.md` holds the wire facts only: the app protocol, the helper's lines, subscriptions, byte layouts, saved-state keys and files.
- **Code comments say what a function does,** in a line or two, not the history of the rule; a file's header maps its parts to function names.
  They cite no spec decision number, ticket or review finding: this repo is public and those are not.
- **READMEs say what each file is for and how to run its tests,** not their behaviour, and give no test counts: each suite prints its own.
  A release's entry in a README is a sentence or two on what changed.
- **Markdown: one sentence per line, no hard wrapping at a width.**
  A list item's later sentences go on their own lines at the item's indent; tables, code blocks and headings are left alone.
  `node scripts/md-lines.js` checks every tracked `*.md` (CI runs it), and `--write` fixes them.

## License

GPL-3.0-or-later ([`LICENSE`](LICENSE)), unless a file's SPDX header says otherwise.
Code adapted from robertnisipeanu/idrive-apps (GPL-3.0-or-later) keeps its copyright line and says where it came from.
Third-party files keep their own licenses: the vsomeip interface headers in `native/automations/third_party/vsomeip/` are MPL-2.0.
