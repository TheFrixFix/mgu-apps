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

1. While you work, add one entry for the change to the product's changelog, `changelogs/automations.md` (`changelogs/products.json` says which parts belong to which product), at the top, under today's date (`## YYYY-MM-DD`, added if it isn't there):
   ```markdown
   ### Roller press mutes
   Parts: service, app, hook
   A short press of the steering-wheel roller mutes and unmutes, like the volume knob.
   ```
   The `Parts:` line names each part the change ships, without versions: `bump.js` fills them in.
   The text is a sentence or two on what changed and what it works with, no ticket number (`AGENTS.md`, "Conventions"), and never that it isn't tested on the car yet: that is the list in step 4.
   Give it a heading `main`'s changelog doesn't have: that is how `bump.js` tells the branch's entry from `main`'s.
2. Before the PR: `git fetch origin && git rebase origin/main`, then `scripts/bump.js <part>` (a patch step) or `scripts/bump.js <part> minor`.
   It reads the part's version on `origin/main`, sets the branch to that plus one step in every file above, and writes the version after the part's name on the branch's entry's `Parts:` line.
   It is safe to run again: a second run, or a run after a rebase, gives main's version plus one step, never two.
   An entry `main` already has keeps its versions, also when the branch edits its text or its heading (not both its heading and its `Parts:` line), and so does any entry naming a version below `main`'s.
3. For the app it prints the current `requires`: decide whether it changes (below).
4. Add the release's lines to "Not yet tested on the car" in `docs/not-yet-tested.md`: each behaviour it brings, in the app's own words, then the part and version, as `(service 0.4.4)`.
   Leave one out only for a behaviour already seen working on the car before the release (a test build, say); a release that changes no behaviour adds none.
   A behaviour this release replaces drops its line, and a line it narrows names only what is left.
5. Update the other texts that name versions by hand (`git grep -n '<old version>'` finds them), such as any "works with app/service X" notes.
6. `scripts/bump.js --check` must pass (the completion criterion is below).
   CI runs it on every pull request (the `versions ahead of main` job in `.github/workflows/versions.yml`), so a PR whose version isn't ahead of `main` shows red.

**Two PRs bump to the same version:** the first to merge wins.
The other then fails `--check` (its version is no longer above `main`'s; CI shows it once the PR is updated or rerun, since a merge to `main` doesn't rerun other PRs' checks); fix it with `git rebase origin/main` and `scripts/bump.js <part>` again, which also sets the new version on the changelog entry this branch added.
Two branches' changelog entries don't conflict: `.gitattributes` merges `changelogs/*.md` by keeping both sides' lines.

## Route 2: a `release/...` PR bundling several merged features

Only when features already merged on `main` are released together.
Branch from `origin/main`, add a changelog entry naming the parts released (step 1), run `scripts/bump.js` for each of them, and follow steps 3 to 6 above.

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
- **Evidence:** a table of the suites (service, core, random drives, app), with their counts on the car's Node 8.16.2 (`node scripts/test-all.js`: each suite in its own container).
  Add `scripts/bump.js --check` and, for the app, `node tools/build.js`'s output name.
  Then **Not run:** what wasn't checked and why (for example the Store install simulation when no installed file changed).
- **Merge Danger:** **Door** (one-way or two-way: can a later version undo it through the Store, and does it save anything new?) and **Blast Radius** (what goes wrong at worst), and that merging offers the update in the car's Store right away.

## Done when

- `scripts/bump.js --check` passes: every part changed on the branch has a version above `origin/main`'s, its version files agree, and a changelog entry names it with that version.
  It also fails on any changelog entry without a `Parts:` line, naming a part without a version or outside its product, or naming a version its version files don't have (above them, or, on the branch's own entry, other than theirs).
  A part counts as changed only when a file the Store installs from it changed: `component.json` and the files it lists, `mgu-app.json` with the app's `package/` tree and modules, and the hook's library.
  A change to tests, READMEs, the changelog or tooling alone needs no new version.
- `git grep -n '<old version>'` finds the old version only in history: the changelog entries of earlier versions, and notes about what earlier versions did.

## When a release counts as checked

Two things are told apart: whether a release may go out, and whether what it does has been seen on the car.

**A release counts as checked**, and may merge, when either:

1. every behaviour it changes has a bench replay of a real car recording of the signals involved (preferred), or
2. it carries a named car check: a part in the next visit plan, or an item for the next log read.

**"Not yet tested on the car"**, the list in `docs/not-yet-tested.md` (the top-level `README.md` links to it), is a public statement of what the current versions do that nobody has seen working on the car yet.
- **Tested means seen on the car:** at a visit, in a log read, or the driver saying that this behaviour worked.
  A bench replay doesn't take a line off, though it lets the release count as checked.
  Neither does a week of normal use with nothing wrong: the case may never have come up.
- **A passed car check takes its line off**, or narrows it to what is left, by hand, in the next pull request or in a small `docs/<topic>` one (no version change).
  The module docs (`docs/automations-*.md`, "Status") get a line on what passed on the car and when.
- **Only what the current versions do can be on it.**
  A behaviour replaced before it was tested drops out, and its replacement is judged on its own.
  A version that failed on the car says so in its own changelog entry, with the version that fixed it.
