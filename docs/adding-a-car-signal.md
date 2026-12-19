# Adding a car signal to easy exit

One new SOME/IP signal touches about eight places in `tools/automations/`, and no test notices a missed one.
Go through the steps in order. The driver profile (`0x100b 0x8004`) is the worked example: search for `profile` to see each place filled in, except step 9: `random-test.js` doesn't generate it yet.

## Before any code

1. **No recording, no build.** A signal never heard on this car is recorded first: a part of a car visit, or a log read with the signal logged (the workspace's `AGENTS.md`, "Car visits").
   Cut the recording into a fixture under the fixture rule (the workspace's `research/docs/bench.md`, "Fixtures from car recordings") before the behaviour that uses it is built.
2. **The meaning goes in the spec.** If a rule of easy exit uses the signal, its meaning and the rule go into the feature's spec in the workspace (README, "Conventions"), not into this repo.

## The code

3. `lib/easy-exit/protocol.js`: an entry in `SUBS` (`[id, sub-line arguments, true]` if it is optional: easy exit then becomes ready without it), and its event key in `EV`.
4. `lib/easy-exit/signals.js`: its field in `init()` (`null` while unheard), a branch in `onEvent` that decodes it (and returns an edge only if the state machine reacts to a change), a level helper if the core checks it (as `knownProfile`), and the field and helper in the header's lists.
5. `lib/easy-exit/core.js`:
   - `onLine`: a value the core reacts to without an edge gets its check called here by event key (the profile's: `if (msg.key === P.EV.profile) profileCheck(s, ctx)`); an edge goes to `onEdge`.
   - `answers()`: the log text for a refused optional subscription is chosen by name (`profile`, else the seat switch's text). An optional signal gets its own text there.
   - `wakeCheck`: a wake resets `s.car` to `signals.init()` and keeps only `remoteStart`, as the car doesn't resend it at a wake. Decide whether the new value is forgotten too. A helper restart (`onHelper`) resets all of `s.car`, `remoteStart` included.
6. `lib/easy-exit/decision-log.js`: a branch in `SignalTracker.update` if its changes should show in the decision log (most signals have one; the profile hasn't, as the core logs its changes itself).

## The tests

7. A unit test in `test/easy-exit/core-test.js` that decodes the signal through `signals.onEvent`, with every value the protocol doc lists, plus an empty or short payload (the profile's: `signals: the driver profile number (0x100b 0x8004) is one byte, ...`).
   A replay test of the fixture from step 1.
8. `test/easy-exit/sim-car.js`: its default in `DEFAULTS.car`, its service in `SUB_KEYS`, its encoding in `sendSignal`, a `changed(...)` line in `set()`, its place in `wake()`'s `order` (if the car doesn't resend it at a wake: `wake()` honours `noWakeResend` for `remote` only, so extend that check), and the header's `set()` and `wake()` lists.
   The same layout goes into the workspace's `bench/car.js` (`tools/automations/README.md`, "Kept in step by hand").
9. `test/easy-exit/random-test.js`: the event generator sends it (a `kind` in the `pick([...])` list and its branch), and `truth()` carries it if an invariant needs it.

## The docs

10. `docs/automations-protocol.md`, "What the core subscribes to": the sub line, the payload layout and values, when the first value comes, and for an optional one what happens without it.
11. `tools/automations/README.md`: the `sim-car.js` paragraph's `set()` list. Behaviour goes in the spec (step 2), not here.

## Checked and unchanged

`lib/easy-exit/shadow.js` passes any well-formed `sub` line, and the helper (`native/automations/src/easy_exit_helper.cpp`) subscribes to any service and event group it is given: neither has a list of signals.

## Done when

- the signal is decoded in a unit test (step 7);
- the sim car sends it on subscribe, on change and at the wake (step 8);
- `random-test.js` generates it (step 9);
- the subscription is listed in the protocol doc (step 10).
