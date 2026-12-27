# Releasing the service, the app or the roller hook

The repo has two branches, and the car's Store offers each as a channel:
- **`next`** is the test channel.
  Every change's pull request goes there, and merging a version change to `next` offers it right away to the cars that follow `branch:next`, the developer's car among them.
- **`main`** is stable, and GitHub's default branch, so a source added with no channel gets it.
  It moves only by a promotion: a pull request from a commit of `next`, which only the repo's owner merges (below).

A version is set once, when its change merges to `next`, and never rebuilt: stable runs exactly what the test car ran.
Three parts have their own versions: the service (`tools/automations`), the app (`apps/automations`) and the roller hook (`native/automations/prebuilt`).
`scripts/bump.js` sets a part's version everywhere it lives, and `scripts/bump.js --check` says whether the branch's versions are right.

**Agents never merge into or push to `main`,** not even with the owner's GitHub login: they open pull requests into `next` and, when asked, the promotion's pull request, and the owner merges the promotion.

## Where the versions live

`scripts/bump.js` writes all of these; you never edit them by hand.

| Part | Files |
|---|---|
| service | `tools/automations/component.json` |
| app | `apps/automations/mgu-app.json`, `apps/automations/package/package.json`, `apps/automations/package/npm-shrinkwrap.json` (the top-level `version` only), `apps/automations/package/rhmiData/application.json`, and the build line in `apps/automations/README.md` (`luca_automations@<version>.src.tgz`) |
| hook | the `automations-roller-hook` entry's `version` in `mgu-repo.json` |

The process tests read the service's version from `component.json`, so a release edits no test.

## A change that ships: one pull request into `next`

A change that ships bumps its parts' versions in its own pull request, which merges to `next` (`gh pr create --base next`).
Its branch starts from `origin/next` (from `origin/main` while the repo has no `next`).

1. While you work, add one entry for the change to the product's changelog, `changelogs/automations.md` (`changelogs/products.json` says which parts belong to which product), at the top, under today's date (`## YYYY-MM-DD`, added if it isn't there):
   ```markdown
   ### Roller press mutes
   Parts: service, app, hook
   A short press of the steering-wheel roller mutes and unmutes, like the volume knob.
   ```
   The `Parts:` line names each part the change ships, without versions: `bump.js` fills them in.
   The text is a sentence or two on what changed and what it works with, no ticket number (`AGENTS.md`, "Conventions"), and never that it isn't tested on the car yet: that is the list in step 4.
   A fix to something already on stable reads "Fixed: …".
   Give it a heading `next`'s changelog doesn't have: that is how `bump.js` tells the branch's entry from `next`'s.
2. Before the PR: `git fetch origin && git rebase origin/next`, then `scripts/bump.js <part>` (a patch step) or `scripts/bump.js <part> minor`.
   It reads the part's version on `origin/next`, sets the branch to that plus one step in every file above, and writes the version after the part's name on the branch's entry's `Parts:` line.
   It is safe to run again: a second run, or a run after a rebase, gives `next`'s version plus one step, never two.
   An entry `next` already has keeps its versions, also when the branch edits its text or its heading (not both its heading and its `Parts:` line), and so does any entry naming a version below `next`'s.
   While the repo has no `next`, it compares with `origin/main` and says so.
3. For the app it prints the current `requires`: decide whether it changes (below).
4. Add the release's lines to "Not yet tested on the car" in `docs/not-yet-tested.md`: each behaviour it brings, in the app's own words, then the part and version, as `(service 0.4.4)`.
   Leave one out only for a behaviour already seen working on the car before the release (a test build, say); a release that changes no behaviour adds none.
   A behaviour this release replaces drops its line, and a line it narrows names only what is left.
5. Update the other texts that name versions by hand (`git grep -n '<old version>'` finds them), such as any "works with app/service X" notes.
6. `scripts/bump.js --check` must pass (the completion criterion is below).
   CI runs it on every pull request (the `versions ahead of next` job in `.github/workflows/versions.yml`, a required check of `next`), so a PR whose version isn't ahead of `next`'s shows red.

**Two PRs bump to the same version:** the first to merge wins.
The other then fails `--check` (its version is no longer above `next`'s; CI shows it once the PR is updated or rerun, since a merge doesn't rerun other PRs' checks); fix it with `git rebase origin/next` and `scripts/bump.js <part>` again, which also sets the new version on the changelog entry this branch added.
Two branches' changelog entries don't conflict: `.gitattributes` merges `changelogs/*.md` by keeping both sides' lines.

A number is never reused.
Several versions of a part can pass through `next` before a promotion; stable users skip the ones in between.

## The branch name

A pull request into `next` keeps its own `<type>/<topic>` name (`feat/roller-press-mute`), whatever it releases.
A promotion's branch is `release/stable-YYYY-MM-DD`, made by `scripts/promote.js prepare` (below).

Renaming a PR's branch on GitHub closes the PR (#17 was closed that way and replaced by #18).

## When `requires` changes

`requires` in `mgu-repo.json` (the app's entry) means "this service version or later" for the Store.
Raise it only when the new app needs something new from the service: a message, field or behaviour an older service doesn't have, without which the app breaks.
When the app only shows something extra with a newer service and copes with an older one (as app 0.3.2 does with its hint), it stays.
This is a human decision: `bump.js app` only prints the current value as a reminder.
Write the decision in the PR ("`requires` stays at service 0.3.0, because ...").

## The PR body

- **Summary:** "Not yet tested on a car." if so; then a tree of the changed files with a short comment each (`component.json # version 0.3.3 -> 0.3.4`), and what changes for the driver, coming from the versions on `next`.
  Say what happens to `requires` and to the parts not released.
- **Evidence:** a table of the suites (service, core, random drives, app), with their counts on the car's Node 8.16.2 (`node scripts/test-all.js`: each suite in its own container).
  Add `scripts/bump.js --check` and, for the app, `node tools/build.js`'s output name.
  Then **Not run:** what wasn't checked and why (for example the Store install simulation when no installed file changed).
- **Merge Danger:** **Door** (one-way or two-way: can a later version undo it through the Store, and does it save anything new?) and **Blast Radius** (what goes wrong at worst), and that merging offers the update on the test channel (`next`) right away; stable gets it only by a promotion.

## Done when

- `scripts/bump.js --check` passes: every part changed on the branch has a version above `origin/next`'s, its version files agree, and a changelog entry names it with that version.
  It also fails on any changelog entry without a `Parts:` line, naming a part without a version or outside its product, or naming a version its version files don't have (above them, or, on the branch's own entry, other than theirs).
  A part counts as changed only when a file the Store installs from it changed: `component.json` and the files it lists, `mgu-app.json` with the app's `package/` tree and modules, and the hook's library.
  A change to tests, READMEs, the changelog or tooling alone needs no new version.
- `git grep -n '<old version>'` finds the old version only in history: the changelog entries of earlier versions, and notes about what earlier versions did.

## The gates

Two things are told apart: whether a release may go to the test channel, and whether what it does has been seen on the car, which it needs to go to stable.

**Into `next`: a release counts as checked**, and may merge, when the four suites (core, random, process, app) pass on Node 8.16.2, `scripts/bump.js --check` passes, and either:

1. every behaviour it changes has a bench replay of a real car recording of the signals involved (preferred), or
2. it carries a named car check: a part in the next visit plan, or an item for the next log read.

**Into `main`: seen on the car.**
A part version may be promoted only when every behaviour it changes has been seen working on the car, so none of the promoted part versions has a line in `docs/not-yet-tested.md`.

**"Not yet tested on the car"**, the list in `docs/not-yet-tested.md` (the top-level `README.md` links to it), is a public statement of what the current versions do that nobody has seen working on the car yet.
On `next` it is the queue of car checks a promotion waits on; `main`'s copy holds only lines for versions that were on stable before the gate existed.
- **Tested means seen on the car:** at a visit, in a log read, or the driver saying that this behaviour worked.
  A bench replay doesn't take a line off, though it lets the release into `next`.
  Neither does a week of normal use with nothing wrong: the case may never have come up.
- **A passed car check takes its line off**, or narrows it to what is left, by hand, in the next pull request into `next` or in a small `docs/<topic>` one (no version change).
  That is what unblocks the part version's promotion.
  The module docs (`docs/automations-*.md`, "Status") get a line on what passed on the car and when.
- **Only what the current versions do can be on it.**
  A behaviour replaced before it was tested drops out, and its replacement is judged on its own.
  A version that failed on the car says so in its own changelog entry, with the version that fixed it.

## Promoting `next` to stable

A promotion moves every product at once, since a Store source follows one branch.
It is due when a batch on `next` has been seen on the car.

1. `scripts/promote.js prepare [<commit>]` (the commit defaults to `origin/next`).
   It checks the gate, makes the local branch `release/stable-YYYY-MM-DD` at that commit, and prints the pull request's title and body: the promoted changelog entries, a gate table with one row per promoted part version, the lines "On stable before the gate" if any, and its Merge Danger.
   It pushes nothing.
   The branch is cut from the commit being promoted, not from `next` itself, so nothing that merges to `next` while the pull request is open slips in.
2. Fill each row's "Seen on the car" cell: the visit and its part, the log read, or when the driver said it worked.
3. Push the branch and open the pull request into `main` (`gh pr create --base main`) with that title and body.
   The required check `promotion gate` (`scripts/promote.js --check`, in `.github/workflows/promotion.yml`) fails it while a promoted part version is still on the list, a cell is empty, or its head isn't a commit on `next`.
4. The owner merges it as a **merge commit**, the only method `main` allows: squash or rebase would give `main` commits `next` lacks.
   `git log --first-parent main` lists the promotions.
5. `.github/workflows/sync-next.yml` then brings `main` back into `next`: a fast-forward when `next` hasn't moved, else a merge commit, which can't conflict since `main` holds nothing `next` lacks.
   It pushes with the repo's deploy key (below).

**When untested work blocks a promotion,** wait for its car check.
Revert it on `next` only when it holds up a fix stable users need; its line leaves the list with it.

## When stable is broken

A broken stable is fixed through `next`, like any other change: there is no hotfix branch off `main`, whose version would clash with numbers `next` has already used and whose build no car could run before it shipped.
- Revert any untested work queued on `next` ahead of the fix, so the promotion can go through.
- A fix that is a revert to code already seen on the car needs only the gate into `next`, and its versions may be promoted at once.
- A new fix must be seen on the car first, like any other change.

## The repo's settings

The flow above relies on these GitHub settings; the owner changes them in the repo's settings.
A check name below that is renamed in a workflow must be renamed in its ruleset in the same go, or every pull request waits on a check that never comes.

- **Merging:** squash and merge commits allowed, rebase off; a merge commit's message is the pull request's title and body, so a promotion's merge commit carries its gate table.
- **Ruleset "Protect next"** (the branch `next`): changes only by pull request, squash only; no deletion or force push; no linear history, since the sync after a promotion can be a merge commit.
  Required checks: `core`, `random`, `process` and `app (Node 8.16.2)`, `markdown one sentence per line`, `test-all.js tests`, `promote.js tests` and `versions ahead of next`.
  Deploy keys may bypass it: that is how `sync-next.yml` pushes.
- **Ruleset "Protect Main"** (the default branch, `main`): changes only by pull request, merge commits only; no deletion or force push; nobody may bypass it, the owner included, so `main` takes no direct push and no merge past a red check.
  Required checks: the same, with `promotion gate` in place of `versions ahead of next`.
- **The deploy key:** a write deploy key whose private half is the Actions secret `SYNC_DEPLOY_KEY`.
  A repo owned by a user can't let the workflow's own token through a ruleset (GitHub refuses it as a bypass actor), so `sync-next.yml` pushes with the key.
  Without the secret the sync fails and says so; then merge `main` into `next` by hand once the key is back.
