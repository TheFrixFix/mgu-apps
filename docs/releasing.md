# Releasing the service, the app or the roller hook

Merging a version change to `main` offers it in the car's Store right away.
Three parts have their own versions: the service (`tools/automations`), the app (`apps/automations`) and the roller hook (`native/automations/prebuilt`).
`scripts/bump.js` sets a part's version everywhere it lives, and `scripts/bump.js --check` says whether the branch's versions are right.

## Where the versions live

`scripts/bump.js` writes all of these; you never edit them by hand.

| Part | Files |
|---|---|
| service | `tools/automations/component.json` |
| app | `apps/automations/mgu-app.json`, `apps/automations/package/package.json`, `apps/automations/package/npm-shrinkwrap.json` (the top-level `version` only), `apps/automations/package/rhmiData/application.json`, and the build line in `apps/automations/README.md` (`luca_automations@<version>.src.tgz`) |
| hook | the `automations-roller-hook` entry's `version` in `mgu-repo.json` |

The process tests read the service's version from `component.json`, so a release edits no test.

## Route 1: a feature PR that ships its own release (the usual one)

A release that ships one feature bumps its version in the feature PR itself.

1. While you work, describe the change in the part's README under a marker instead of a version number:
   - service: `**Unreleased** (not yet tested on a car; ...)` (a sentence or two on what changed, no ticket number: `AGENTS.md`, "Conventions") in `tools/automations/README.md`
   - app: `Unreleased: ...` in the Versions list of `apps/automations/README.md`
   - hook: `**Unreleased** ...` in `native/automations/README.md` (it has no version entries yet: the hook's first release starts them, in the service README's form)
2. Before the PR: `git fetch origin && git rebase origin/main`, then `scripts/bump.js <part>` (a patch step) or `scripts/bump.js <part> minor`.
   It reads the part's version on `origin/main`, sets the branch to that plus one step in every file above, and turns the README's marker into the version.
   It is safe to run again: a second run, or a run after a rebase, gives main's version plus one step, never two.
3. For the app it prints the current `requires`: decide whether it changes (below).
4. Update the status texts that name versions by hand (`git grep -n '<old version>'` finds them): the top-level `README.md`'s line on what is tested off the car only, and any "works with app/service X" notes.
5. `scripts/bump.js --check` must pass (the completion criterion is below).
   CI runs it on every pull request (the `versions ahead of main` job in `.github/workflows/versions.yml`), so a PR whose version isn't ahead of `main` shows red.

**Two PRs bump to the same version:** the first to merge wins.
The other then fails `--check` (its version is no longer above `main`'s; CI shows it once the PR is updated or rerun, since a merge to `main` doesn't rerun other PRs' checks); fix it with `git rebase origin/main` and `scripts/bump.js <part>` again, which also relabels the README entry this branch added.

## Route 2: a `release/...` PR bundling several merged features

Only when features already merged on `main` are released together.
Branch from `origin/main`, run `scripts/bump.js` for each part released, replace each README's `Unreleased` markers (the script does that), and follow steps 3 to 5 above.

## The branch name

`release/` followed by each part released and its version, because each part has its own version: `release/service-0.3.4-app-0.3.2` (both), `release/service-0.3.3` (the service only), `release/hook-0.1.1`.
A feature PR (route 1) keeps its own `<type>/<topic>` name.

Name the branch right before opening the PR, after the last `bump.js` run.
Renaming a PR's branch on GitHub closes the PR (#17 was closed that way and replaced by #18).

## When `requires` changes

`requires` in `mgu-repo.json` (the app's entry) means "this service version or later" for the Store.
Raise it only when the new app needs something new from the service: a message, field or behaviour an older service doesn't have, without which the app breaks.
When the app only shows something extra with a newer service and copes with an older one (as app 0.3.2 does with its hint), it stays.
This is a human decision: `bump.js app` only prints the current value as a reminder.
Write the decision in the PR ("`requires` stays at service 0.3.0, because ...").

## The PR body

- **Summary:** "Not yet tested on a car." if so; then a tree of the changed files with a short comment each (`component.json # version 0.3.3 -> 0.3.4`), and what changes for the driver, coming from the versions on `main`.
  Say what happens to `requires` and to the parts not released.
- **Evidence:** a table of the suites (service, core, random drives, app), with their counts on the car's Node 8.16.2 (`node scripts/test-all.js`: each suite in its own container); the Mac's Node only if it was run.
  Add `scripts/bump.js --check` and, for the app, `node tools/build.js`'s output name.
  Then **Not run:** what wasn't checked and why (for example the Store install simulation when no installed file changed).
- **Merge Danger:** **Door** (one-way or two-way: can a later version undo it through the Store, and does it save anything new?) and **Blast Radius** (what goes wrong at worst), and that merging offers the update in the car's Store right away.

## Done when

- `scripts/bump.js --check` passes: every part changed on the branch has a version above `origin/main`'s, its version files agree, and its README has no `Unreleased` marker left.
  A part counts as changed only when a file the Store installs from it changed: `component.json` and the files it lists, `mgu-app.json` with the app's `package/` tree and modules, and the hook's library.
  A change to tests, READMEs or tooling alone needs no new version.
- `git grep -n '<old version>'` finds the old version only in history: the README entries of earlier versions, and notes about what earlier versions did.

## When a release counts as checked

A release counts as checked when either:

1. every behaviour it changes has a bench replay of a real car recording of the signals involved (preferred), or
2. it carries a named car check: a part in the next visit plan, or an item for the next log read.

"Not yet tested on a car" stays in the README status texts only for (2), until that check has passed.
The car-tested lines in the READMEs and the module docs (`docs/automations-*.md`, "Status") change only after a car check, by hand.
