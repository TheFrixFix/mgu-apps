<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# AGENTS.md

Rules for agents working on this repo: the Automations app (`apps/automations/`), its backend (`tools/automations/`) and its native code (`native/automations/`).
`README.md` and the modules' READMEs are for people (Conventions below).

If `../AGENTS.md` exists, you are inside the research workspace this repo is developed in: read it for the features' specs, the car's facts and the tickets.

## Conventions

- **Behaviour is written in one place.**
  What a feature does, and why, lives in its spec in the workspace, not here.
  Here, `docs/automations-protocol.md` holds the wire facts only: the app protocol, the helper's lines, subscriptions, byte layouts, saved-state keys and files.
- **Code comments say what a function does,** in a line or two, not the history of the rule; a file's header maps its parts to function names.
  They cite no spec decision number, ticket or review finding: this repo is public and those are not.
- **READMEs are a newcomer's overview:** what the repo or module is, a short list of its apps and tools, how to install and test it.
  Detail (what each file is for, the tests, packaging, what is car-tested) goes in the module's doc, `docs/automations-backend.md`, `-app.md` or `-native.md`, linked from its README.
  What isn't tested on the car yet is listed once, in `docs/not-yet-tested.md`, which the top-level `README.md` links to (`docs/releasing.md`, "The gates").
  What each version changed goes in its product's changelog, `changelogs/automations.md` (the top-level `CHANGELOG.md` lists them), one entry per change with a `Parts:` line that `scripts/bump.js` fills in; a module README only links it.
  Test counts stay out of both: each suite prints its own.
  Rules for agents go here, in one section per module.
- **A bug in this repo is a GitHub issue** on `TheFrixFix/mgu-apps` (`gh issue create --label bug`), so others can see it; a workspace ticket that plans the fix links it, and the fix says `Fixes #NN`.
  The issue is public: it carries what a stranger needs to reproduce the bug, with no car address, host keys, raw captures or personal details.
  The workspace's `docs/agents/issue-tracker.md`, "Bugs in the dev repo", has the rest.
- **Markdown: one sentence per line, no hard wrapping at a width.**
  A list item's later sentences go on their own lines at the item's indent; tables, code blocks and headings are left alone.
  `node scripts/md-lines.js` checks every tracked `*.md` (CI runs it), and `--write` fixes them.

## Tests and CI

**Node 8 is the check.**
A ticket's results are `node scripts/test-all.js` from the repo root: every suite (core, random, process, app) at once on the car's Node 8.16.2 in Docker, one container each with its own cap.
Start it in the background and claim nothing green before it has finished.
The suites run on Node 8 only, the quick loop too: `--only <suite>` runs one suite, and `-- <arguments>` after it pass a test name or random's `--quick` and seed.
A suite's file run by a newer `node` is no result.
The flags, caps and environment variables are in the script's header.

**Read the last line.**
It is enough alone, so a run cut with `tail -1` keeps the verdict: `test-all: PASSED: ...`, `test-all: FAILED: <suite> failed (exit <N>): <the suite's own FAILED line>`, or `<suite> TIMED OUT after <cap> s; its last line: ...`.
A suite's FAILED line names its failed tests (at most five, then `and N more`) and the first line of each error, which says the wait that timed out; the app suite, which stops at its first failure, names the last step that passed instead.

**A flake** is told from a regression by load and by count:
- `--serial` rules load in or out.
- `AUTOMATIONS_TEST_KEEP=<folder>` keeps a failed process test's tmpdir and whole backend output, for when the 15 backend lines its FAIL prints aren't enough.
- Run the test N times on the branch and N times on `origin/next` (a detached `git worktree add`), and compare the counts.

**CI** (`.github/workflows/test.yml`; its header says what runs when, and why) runs the same suites on GitHub's x86_64 runners, the car's architecture: a Mac's colima runs the image as arm64.
`.github/workflows/versions.yml` runs `scripts/bump.js --check` on each pull request into `next` (and `main`, where it passes on a promotion).
`.github/workflows/promotion.yml` runs `scripts/promote.js --check` (the promotion gate) on each pull request into `main`, and `sync-next.yml` brings each push to `main` back into `next`.
Each check name shows up once on a commit, so any of them can be a required check: a new job in `test.yml` takes its name from its matrix, as the others do, and one that runs on a single event goes in a workflow of its own on that event (`test.yml`'s header says why).

## Releasing

`next` is the test channel and `main` the stable one (`docs/releasing.md`).
Pull requests go to `next` (`gh pr create --base next`); agents never merge into or push to `main`: only the owner merges a promotion.
A change that ships (any file the Store installs) needs a new version of its part.
`docs/releasing.md` has the steps, `scripts/bump.js` sets the version and `--check` proves it is above `next`'s (`main`'s, with a warning, while the repo has no `next`).
A change to a signal easy exit reads follows `docs/adding-a-car-signal.md`, step by step.

## Backend (`tools/automations/`)

**Headers before tests.**
`test/easy-exit/sim-car.js` and `test/easy-exit/harness.js` say in their headers what the simulated car does (its options beside `DEFAULTS`) and the harness's gotchas (virtual time, when a move's first job lands, what counts as a sleep); `random-test.js`'s header says what `run` holds.
Read them before writing a core or random test, and keep them current when the car model changes.

**`component.json` lists what the Store packs, by name.**
A new file under `lib/` or `lib/easy-exit/` goes into `component.json` and `visit/bundle.js`; `bundle.js` refuses modes that drift from `component.json`.

### Kept in step by hand

No test compares these with each other, so a change to one means a change to all in its row.

**Lists** that the backend and the app each hold (the contract is `docs/automations-protocol.md`):

| Values | Backend | App (`apps/automations/`) | Elsewhere |
|---|---|---|---|
| `rollerRemap.acceleration` | `LEVELS` in `lib/roller-remap.js` | `ACCEL_LEVELS` in `src/view.js` | `native/automations/src/accel.h`, `test/fake-helper.js`, `visit/roller-test.sh` |
| `easyExit.exitMode` | `EXIT_MODES` in `lib/easy-exit.js` | `EXIT_MODES` in `src/view.js` | |
| `easyExit.moveBack` | `MOVE_BACK` in `lib/easy-exit/core.js` | `MOVE_BACKS` in `src/view.js` | |
| `rollerRemap.status` | `lib/roller-remap.js` (`status`), `master-off` in `lib/backend.js` | `STATUS_TEXT` in `src/view.js` | |
| `easyExit.status` and the `detail` texts of `blocked` and `out` | `status` in `lib/easy-exit/core.js`; `comfort`, `off`, `error` in `lib/easy-exit.js` | `EASY_EXIT_TEXT`, `EASY_EXIT_DETAIL` in `src/view.js` | |

The app sends the pick in a value list (a drop-down at full width) by its row number, so its three setting lists must also be in the order of the items in `apps/automations/ui/half/uiDescription.json` (the source; `node tools/layout.js --write` copies the order into the package).
The backend's order doesn't matter.

**Stand-ins for the car** (or for its helper):

| Stand-in | Plays | Used by |
|---|---|---|
| `test/easy-exit/sim-car.js` | the signals, the gateway and the seat, in virtual time, behind the helper's line protocol | the core and random tests |
| `test/fake-car-helper.js` | the helper process, around the same `SimCar` | `test/test.js` |
| `native/automations/test/fake_car.cpp` | the SOME/IP services, for the real helper (no seat model) | `native/automations/test/easy_exit_test.sh` |

The workspace's bench has two more (its car and its fake helper); its `AGENTS.md` leads to them, and they change with the rows below.
- A newly measured signal layout, gateway frame or seat timing goes into `sim-car.js` and the bench's car; a layout or frame that `fake_car.cpp` sends goes there too.
- A change to the helper's line protocol goes into the real helper (`native/automations/src/easy_exit_helper.cpp`), `lib/easy-exit/protocol.js`, `sim-car.js` (so `fake-car-helper.js` has it) and the bench's fake helper.

## App (`apps/automations/`)

- **Wait on conditions.**
  `tools/test.js` shortens the press dedupe and the reconnect retry (`AUTOMATIONS_PRESS_DEDUPE_MS`, `AUTOMATIONS_RECONNECT_MS`, set near its top), and a new test runs under them too.
  One check alone starts the app without them: it times the real 400 ms dedupe and checks that the retry is 2 s.
  Neither variable is set on the car.
- `tools/render.js` draws the pages like the car from the running app (`docs/automations-app.md`, "Drawing the pages like the car"); `tools/test.js` checks its rows.
  `tools/preview.js`, beside it, serves the running app in a browser to click through, drawn by `render.js`; `tools/test.js` drives it through its HTTP endpoints.
  The head unit's fonts they can use are BMW's: never commit them.
- `docs/preview.png` is `tools/render.js`'s main page (`page1.png`) in its default state, with the head unit's fonts; after a change to the main page's rows or texts, regenerate it as `docs/automations-app.md`, "Drawing the pages like the car", says.

## Native (`native/automations/`)

**Committed binaries.**
A change under `native/automations/src/` ships only with its rebuilt binaries and `SHA256SUMS` in the same commit: `native/automations/prebuilt/README.md`, "Rebuilding".
