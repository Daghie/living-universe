# Porting Living Universe to a new EveJS release

Two tasks land here. Carrying the tree to a new EveJS release: start at
[Try the merge first](#try-the-merge-first--the-hard-way-is-the-fallback). Changing stock EveJS
during ordinary work: [Editing stock EveJS](#editing-stock-evejs). Line endings outside a port
are [LINE-ENDINGS.md](LINE-ENDINGS.md).

Living Universe ships to players as an overlay of exact final bytes against one baseline release.
The installer SHA-256-verifies every touched file and has no force flag, so it hard-fails on any
tree that is not that baseline. Porting is therefore done in git: a merge of the new release, with
hand reconciliation as the fallback. The first port, v0.3.0 from
EveJS 0.12.3.1 to 0.12.6, was done by hand; [PORT-NOTES.md](../PORT-NOTES.md) is its record, and
each later release has a page in [docs/changelog/](changelog/README.md).

## Try the merge first — the hard way is the fallback

Everything below describes reconciling the overlay by hand, which is what the 0.12.3.1 → 0.12.6
port had to do: the mod ships bytes against one baseline, and there was no shared history to merge
along.

**There is now, and it has been used once.** `main/` begins at tag `stock-0.12.6` — one commit of
pristine EveJS with nothing on it — and every port change sits on top. 0.12.7 was carried across
that way on 2026-09-03: 123 files, eight conflict hunks, an afternoon rather than weeks. What each
conflict was and how it was resolved is
[docs/changelog/evejs-0.12.7.md](changelog/evejs-0.12.7.md), and its § Line endings is the one case
where `EOL_GUARD=off` is the right answer rather than a shortcut.

The recipe, for the release after this one. `<prev>` is the last baseline, `stock-261223.2` today:

```bash
git checkout upstream
# replace the working tree with <new>'s files, keeping .git
git add -A -f   # -f: the release's own .gitignore must not drop any of its files
# prove every staged blob equals the zip's bytes before committing (eol=lf attributes can rewrite)
EOL_GUARD=off git commit -m "baseline: pristine EveJS <new>" && git tag stock-<new>
# upstream-eol-normalised: a merge commit onto the previous normalised tree, holding <new>'s
# content with that tree's endings put back (restore-eol.js per file against it)
git checkout dev && git merge upstream-eol-normalised
```

**A release is the zip, not a commit.** Upstream publishes release zips on its Discord and has no
GitHub releases or tags. `tools/ReleaseBuilder/build-release.js` builds each zip from the
maintainer's working tree. It drops about 3,800 tracked files and rewrites some JSON and
`package.json`. It also ships whatever line endings, and sometimes local edits, that checkout
held: 261028.1 ships `newCharacterExperienceMode: "disabled"` where its commit says `"tutorial"`.
A rebuild of 261018.1 from its bump commit had identical content but different endings in 351
files. Tag the zip's bytes, never a rebuild or a `main` commit. The baseline commit needs
`EOL_GUARD=off` because the guard's `--staged` mode re-ends files to match `HEAD` and restages
them. That would rewrite the release itself.

**Merge the normalised branch, not `upstream`.** Releases re-end files, and merging the raw tree
turns every re-ended file into a whole-file conflict. The normalised tree must be identical to
`stock-<new>` under `--ignore-cr-at-eol`, and its raw diff against the previous normalised tree
must equal its content diff. [How it is built](changelog/evejs-0.12.8.md#line-endings), and the
second pass 0.12.9 needed:
[evejs-0.12.9.md](changelog/evejs-0.12.9.md#normalising-the-release-took-two-passes).

**A beta gets its own pair.** It is tagged `stock-<v>-beta` on `upstream-beta` with its own
`upstream-beta-eol-normalised`, and the final release's baseline takes the beta tag as its parent,
so `upstream` fast-forwards through both.

Git now has all three sides it needs and reconciles the entire port in one pass. Conflicts come
back as ordinary conflict markers in the files that genuinely disagree, and the mod's
`verify*.js` scripts say whether the result works.

**Check the merge against both parents, not just `HEAD`.** `node tools/eol-guard.js --check --rev
upstream <file>` is the half the commit hook cannot do for you: a file upstream re-ended reads as a
flatten against `HEAD` and as clean against `upstream`, and only the second answer is the true one.
Run `restore-eol.js` against each parent in turn on every file you resolved by hand, before the
first commit attempt, so each unchanged line keeps the ending of whichever parent contributed it.
`restore-eol.js` defaults to `HEAD`; for the other parent, hand it that parent's copy:

```bash
git show upstream-eol-normalised:<file> > packaging/tmp/parent.txt
node tools/xeve-port/restore-eol.js <file> packaging/tmp/parent.txt
node tools/eol-guard.js --check --rev upstream-eol-normalised <file>
```

**When the commit hook blocks and its repair changes nothing**, compare the file with the upstream
parent (`git diff --cached upstream-eol-normalised -- <file>`). If that shows only real edits, the
guard has paired a deleted LF blank line with an inserted CRLF one: commit with `EOL_GUARD=off` and
name the files in the port notes. 0.12.9 hit this on two files.

**Protect the thing that makes this work.** The value is entirely in that clean baseline commit
being reachable and honest. Never commit port changes onto it, and tag every new baseline the same
way. Everything below still applies to the conflicts the merge hands you — the traps are the same
traps.

`tools/xeve-port/` holds the toolkit for when the merge is not enough. Every script derives its
paths from `__dirname`, so a clone of the tree works on itself. If you add one, keep it that way:
these scripts write to a gameStore, and an absolute path in a copied tree writes to the original.

## The 261223.2 port: what the tools did and what was still done by hand

The record is [changelog/evejs-261223.2.md](changelog/evejs-261223.2.md). Start in this order.

**Tools, in the tree:** `port-next.js make-tag` and `rehearse` (the release tag and the conflict list),
`seam-inventory.js`, `seam-census.js`, `export-check.js`, `restore-eol.js` (its `--also <file>` takes the ending of a
line copied from the other parent). Run them with a Node the machine does not stop for disk use.
**Written during this port, on their own branch until merged:** `port-merge.js` (normalise, apply line-end-only
conflicts, verify every stock path, list deleted files and their callers) and `port-callers.js` (LU callers of what
stock changed).

**Still by hand, and the trap each time:**

| By hand | Trap |
| --- | --- |
| Unpack the release and check it | the zip's layout, links and hash are not checked by any tool |
| Merge and resolve per file | a plain merge shows line-end-only differences as conflicts; `rehearse` counts them but writes no merged copy |
| Lint every merged file | **a clean three-way merge is not proof**: stock dropped names LU still used, and lost LU lines without a marker |
| Read what stock now deletes or prunes | a clean merge says nothing about a stock delete of data LU still reads |
| Check stock's new caches | two of two conflicted caches missed an LU input in the cache key |
| Callers of changed exports | LU-only files are in no conflict list and break silently |
| Stock files only LU changed | `rehearse` names files both sides changed; 126 LU-only changes sat in areas with a new rule |
| Move LU code into add-on files | census keys and tests that read a source file by path then point at the old place |
| `seam-inventory.js --write` | it does not keep a hand-set owner or reason |
| `eol-guard` at the merge commit | it blocked 33 files: stock's new lines carried the old endings |
| `verify-config.js` | it rewrites the two tracked config files of the tree it checks; revert them |
| Version pins | `paths.js`, `verify-merged.js` and the config key count; `CURRENT_STOCK` had not been moved at 261130.2 |
| `anchors.js` | not run: it is fixed to an old pair of releases |

**Outside the merge, look before the install work starts:** the setup schema number (a change makes every old game
data set stale), new one-way steps in `shared-schema/upgrades.js` (the save format number may stay the same), the
market program's source bytes, version pins in launchers, and documentation cites into moved lines.

## The baselines are tags, not directories

Pristine upstream EveJS trees used to sit in `EveJs/` as three separate copies. They are commits
now, which cannot be edited by accident and cost nothing to keep:

- **`stock-0.12.3.1`** — the release Living Universe was written against.
- **`stock-0.12.4.1`** — intermediate release. Useful for bisecting where an API moved.
- **`stock-0.12.6`** — pristine EveJS with no Living Universe on it, and an ancestor of `dev`.
- **`stock-0.12.7`, `stock-0.12.7.1`, `stock-0.12.8`, `stock-0.12.9-beta`, `stock-0.12.9`,
  `stock-261018.1`, `stock-261028.1`, `stock-261108.1`, `stock-261115.2`, `stock-261126.2`, `stock-261130.2`,
  `stock-261223.2`** — each release since, carried across by merge. Upstream
  switched to date-stamped versions after 0.12.9. `git tag --list "stock-*"` is the current list.
- **`playable-2026-08-21`** — the tree as played on that date, with a matching backup under
  `backups/`.

**Move these pins with every new baseline, in the merge branch.** Each one reads as a false failure
when stale, not as a clear error: `CURRENT_STOCK` and `TAGS` in `tools/xeve-port/paths.js`,
`STOCK_KEY_COUNT` in `verify-config.js`, and `BASELINE_REV` in `verify-merged.js` (still pinned to
0.12.6, which makes its flatten check report `server/index.js`).

"Where did this API move between releases" is `git diff stock-0.12.4.1 stock-0.12.6`. To read one
as files, `node -e "console.log(require('./tools/xeve-port/paths.js').FRESH)"` checks it out under
`packaging/tmp/baselines/` and caches it.

## Setup, when you are doing it by hand

Work in a fresh copy of the clean target release, `git init`-ed with `core.autocrlf=false` so every
step is reversible, diffable, and byte-preserving. **`core.autocrlf` matters more than it looks:**
a plain `git clone` on Windows sets it to `true` by default, which is how a copy of a tree with
mixed line endings quietly stops being byte-exact. Set it explicitly on any clone.

Keep the pristine trees pristine: you need the old baseline (what the mod was written against), the
new clean release (what you are merging into), and `patches/files/` (the mod's result) as three
separate inputs to every merge.

## Order of work

1. **Config schema.** Whatever the mod adds to config, expressed in the target's config
   architecture rather than reconstructed from the old one.
2. **Drop in every added file, byte-exact.** They collide with nothing and merge with nothing.
3. **The modified files whose hook sites all survived.** Three-way merges.
4. **The modified files with lost hook sites.** Hand work.
5. **The Rust market side, last.** LU's hunks there include the admin RPC `CheckpointWal`
   (`state.rs` `checkpoint_wal` / `checkpoint_wal_in_db`, one arm in `rpc.rs` `dispatch_request`).
   It folds the WAL into the main file so a stopped Standard Market copy is one cold file. Keep it
   when upstream reshapes the dispatch.

Steps 1–2 are nearly free. Everything real is in 3–5, and none of it is provably correct until the
`verify*.js` suite runs.

## Measure the hook sites, then ignore the ranking

`anchors.js` diffs the old baseline against the mod's bytes and reports, per hook site, whether its
surrounding context still exists in the new release. It is a **census of where the mod hooks in**.
It is not a cost estimate, and two ports' worth of evidence say so:

- The file with the single worst merge scored **1 lost anchor**. The file that scored highest was
  genuinely hardest, but for a reason no context string can see — the host function had been split
  into two sagas.
- Six of the nine hand-merged files were mechanical regardless of their score.

What actually predicts cost: whether the surrounding **structure** survived (a function split,
inlined, or moved), and **how much the mod inserts**, because insertion volume is what defeats the
merge tool. Neither is what the metric measures.

**Big files are not hard files.** 14,563 lines of baseline drift in `space/runtime.js` was 35 hooks
with zero lost, and it merged clean. The drift was in code the mod never touches.

**Check what a drift figure measures before ranking by it.** `state.rs` looked like the worst file
in the port at "7,469 lines of drift" and had none: the old baseline is pure CRLF, the new copy
pure LF, so a plain `diff` calls every line changed. The real change was 13 hunks, +418/−19. Any
cross-tree line count here needs `diff --strip-trailing-cr`. And `grep -c $'\r$'` is not a safe EOL
check — MSYS `grep` opens files in text mode and reported all 3,933 lines of an LF-only file as
CRLF. **Count bytes.**

## Two merge strategies, and picking wrong costs hours

Neither is a default. Pick by what the mod does to the file.

| Tool | Mechanism | Right when |
| --- | --- | --- |
| `merge-modified.js` | `git merge-file --diff3` — line-based, base/ours/theirs | Both sides edit the **same lines** and you need to see all three |
| `patch-modified.js` | GNU `patch` at zero fuzz — places each hunk by **context** | The mod mostly **inserts**, or has **moved** code |

On `miningNpcOperations.js` — which the mod grows from 3,121 to 9,531 lines — diff3 produced 15
conflicts, most of them false alignments between the mod's brand-new functions and the new
release's edits to unrelated ones. Context-based patching placed 31 of 39 hunks cleanly.

Watch for **false alignments** in either direction: a refactor in the new release lining up with an
unrelated mod edit. The worst case is a function the mod merely **moved** and the new release
**edited in place** — neither "ours" nor "theirs" is correct, and taking either silently reverts
one side.

`place-hunk.js` places a rejected hunk or a hand edit by anchor text and **fails unless the anchor
occurs exactly once**. That is what keeps hand-editing a 9,000-line file honest.

## When upstream splits a file you hook into

A huge one-sided conflict block, or a file that shrank by an order of magnitude, means upstream
decomposed it. In 0.12.9 upstream split `space/runtime.js` and `chatCommands.js`, and edited
`npcBehaviorLoop.js`, which LU had split differently. Neither merge strategy fits, and taking
either side silently reverts the other. What worked on all three:

1. Keep one side's structure whole: upstream's decomposed files (from the normalised branch) for
   `runtime.js` and `chatCommands.js`, LU's own modules for `npcBehaviorLoop.js`.
2. Diff the other side against the last shared baseline, and place each hunk by the **function it
   changes** in the kept structure, not by matching its context. For an import hunk, follow the
   symbol's use site to its new file.
3. Measure against the pristine new tree, never against `HEAD` after an `--ours` resolution: that
   `HEAD` is still LU's monolith.
4. Run `node -e "require('<file>')"` after each edit. Circular imports between the new modules fail
   at load, and `node --check` sees neither kind.
5. Derive imports the diff does not show: a helper that was in scope in the monolith needs a
   `require` in every file its callers moved to.

Worked example, with the placement decisions:
[evejs-0.12.9.md § The three files](changelog/evejs-0.12.9.md#the-three-files-the-merge-could-not-resolve).

## Line endings in a port

How to check and repair endings, and how the guard works: [LINE-ENDINGS.md](LINE-ENDINGS.md).
Two problems belong to a port.

### The merge tools flatten mixed files

This cost the port twice. `merge-modified.js` rewrites a file in its **dominant** convention, which
flattens the minority in any genuinely mixed file — `gameStore/index.js` lost all 912 of its LF
lines, `sqliteStore.js` all 559 of its CRLF ones, turning a 38-line change into a 1,135-line diff.
It happened in 21 of 66 files.

Two things hid it:

- **Comparing dominant conventions cannot detect it.** Both sides of a flattened mixed file are
  dominant-LF. Count *minority-convention lines* against the pristine baseline instead; a merge
  only adds lines, so that count may rise — a fall means untouched lines were rewritten.
- **A `git diff` on line content cannot see an EOL-only change at all.** A CRLF line carries its
  `CR` into the diff text, so LF→CRLF reads as an ordinary removal plus addition. An audit built
  that way reported 20 churn lines port-wide when the real figure was in the thousands.

`restore-eol.js` repairs a file by putting each unchanged line's original ending back, aligned with
GNU diff at zero context. **Do not run it as a blanket sweep** over files that were not damaged.

A file that is *pure* one convention needs the stricter check — a flipped dominant convention —
because it has no minority lines to count.

### A release can re-end files itself, and that turns the merge into the whole port again

Everything above is about *our* tools flattening a file. Upstream does it too, between releases,
and it costs far more at merge time than at edit time — enough to undo the "afternoon rather than
weeks" the shared baseline bought.

0.12.7.1 re-ended 26 of the 49 files it changed. `server/index.js` went from 221 CRLF / 108 LF to
344 / 0, `gameStore/index.js` from 1317 / 912 to 2231 / 0, `state.rs` from pure LF to pure CRLF,
`.gitignore` the other way with no content change at all. Merge those bytes and git reads every
line of each file as changed on the upstream side, so it re-litigates the entire port against
them: **9 files and 22 conflict hunks, ~1,300 conflicted lines in `gameStore/index.js` alone
against a real upstream change of two lines.**

Normalise the new baseline against the old one first, and the same merge is **4 files and 5
hunks**. `restore-eol.js` over exactly the files the release changed — this is the one place the
blanket-sweep warning above does not apply, because every one of them is known damaged:

```bash
git worktree add --detach <tmp> stock-<new>
for f in $(git diff --name-only stock-<old> stock-<new>); do
  node tools/xeve-port/restore-eol.js "$f" <old-baseline-tree>/"$f"
done
```

Two rules for the result. **Commit it on its own branch, never on `upstream`** — that branch holds
byte-exact shipped trees and is what the overlay's SHA-256 manifests verify against. Give it the
pristine tag as its parent, so the tag stays an ancestor of `dev` and the *next* release's merge
base is still pristine. And **prove it changed endings only** before merging it, by comparing every
file against the pristine tag with `CR` ignored; a merge aid that quietly edits upstream's code is
worse than the conflicts it saves.

`.gitignore` is the tell that this has happened: a whole-file conflict on a file neither side
touched semantically means the release re-ended things.

## The real risk is semantic, and only the suite finds it

**An anchor proves the hook site exists, not that the semantics hold.** A function that kept its
name and changed its contract anchors cleanly and still breaks. Every genuinely interesting problem
in the port was of that kind, invisible to any static check, and every one was found by
`server/scripts/verify*.js`:

- a persistence-worker flag that flipped default between releases
- a durable owner lease that now outlives the sqlite connection
- a function that gained a fourth argument a test spy dropped
- a new `beforeExit` hook re-running a shutdown the scripts had already done
- a validator that now rejects a field an **added** file still wrote
- handlers hardened to throw where they used to warn

**Get the suite green before believing anything.** It is the only oracle in this stack — and note
what it does *not* cover: stock EveJS behaviour the mod never exercises.

### The added files are not free after all

They drop in byte-exact and collide with nothing, which proves faithfulness to the mod and says
nothing about compatibility with the new release. **Eight of 136 needed edits**, all found by the
suite. Keep a recorded list of every deliberate edit with its reason, and make the verifier fail on
any *other* drift as well as on a listed edit silently reverting.

### Resolving a conflict as "both" produces duplicate keys

When both sides add their own version of the same thing at the same spot, "both" yields a duplicate
object key that JavaScript accepts silently — the later one wins. `node --check` does not care, and
neither does an import/export check, because the symbol exists; it is just the wrong one. Three
survived a step. `check-dupe-keys.js` is what found them.

### Compile the Rust with `--all-targets`

`#[cfg(test)] mod tests` is not built for a binary target, so a bare `cargo check` is green on a
file that cannot build its own tests. A merged-clean `main.rs` carried two test modules for two
steps — one from each side — with the mod's calling a function the new release had deleted. Nothing
noticed until the first `cargo check --all-targets`.

Also expect both sides to append their own trailing `#[cfg(test)] mod tests`. Fold them into one.

## Editing stock EveJS

Upstream ships whole trees rather than patches, so every LU line in a stock file is merged again
at each release. Keep that cost low, but use it only to choose between correct designs. When the
cheapest version leaves a defect, make the correct change and carry the extra hunk.

**Check whose lines they are.** A stock file can hold hundreds of LU lines, and LU has added
files inside stock directories:

```bash
git fetch origin upstream-eol-normalised
git cat-file -e origin/upstream-eol-normalised:<path> && echo stock || echo LU-added
git diff --ignore-cr-at-eol origin/upstream-eol-normalised -- <path>   # LU's lines in a stock file
```

- **An LU-added file** is LU code wherever it lives. Refactor it freely.
- **LU's lines inside a stock file** already conflict wherever upstream edits nearby. Reshaping
  them adds no new conflict site, and moving them out to an LU file lowers the cost. Fix
  duplication in them as you would in an LU file.
- **Upstream's lines** change when players, operators or correctness need it. Otherwise leave
  them as upstream wrote them, duplication included.

**LU features live in LU files**, cheapest first:

1. A new file under `server/src/_secondary/`. Auto-discovered, with no stock edit at all.
2. A new file elsewhere, plus one `require` in stock code.
3. An insertion into a stock file: one contiguous block at a stable anchor, whole functions
   rather than logic threaded through a host function.
4. A rewrite of upstream's lines, when behaviour needs it.

**Fixes to EveJS's own bugs** go beside the code they fix, written as upstream would write them.
Name the bug in a comment, so a porter can drop the hunk once upstream ships its own fix.

**Stock-layer code requires only stock-layer code.** A `require` from `services/` up into
`space/npc/ambientTraffic/` makes a stock service refuse to load without LU. Give the stock file
a registry it owns and let LU register into it at module load;
`services/agent/syntheticPilotResearchAuthority.js` is the worked example. Make the unregistered
state a distinct answer rather than a quiet "no", so a wiring mistake throws.

**A measurement in a stock file is one `register` line beside the thing it measures.**
`utils/holderSizes.js` (LU, no dependencies) collects `Map.size` readers for runtime-performance;
`miningRuntime.js`, `marketProxyService.js`, `characterBrainRuntime.js` and `gameStore/index.js`
each carry one such line (the market route caches report through their own `getRouteCacheStats`). `marketDaemonClient.js` reports each request and
answer to `services/market/marketCallCounters.js` (three calls), and `gameStore/index.js` passes
the written rows of a flush to the block ledger (one block). A porter can drop any of them without
changing behaviour; the counter just goes missing from the telemetry.

**Keep a stock file's formatting, indentation, wrapping and line endings as upstream wrote
them.** A whitespace pass turns a 3-line change into a whole-file conflict; a reindent of one Rust
crate had to be reconciled by hand.

**Comment why each stock hunk exists, at the hunk.** The porter sees the conflict, not `git log`.
Put a longer story in a [docs/changelog/](changelog/README.md) page and link it.

**LU's lines in `space/asteroids/asteroidService.js`** (a stock file) for the saved-belt
planning rule: `readSavedBeltGeneration` above `buildEnrichedSystemOrePool`, the `generation`
entry in `getAsteroidYieldSurveyDependencies`, and `systemOreTypeIDs` wired to
`_secondary/asteroidYieldSurvey.js`, which holds the logic. If upstream rewrites belt
generation, keep the rule that a saved generation outranks a replay of the pool;
`server/tests/ordinaryOrePresence.test.js` pins it.

**LU's hunk in `gameStore/persistenceWorker.js`** (a stock file): #503's lease-wait note,
`ownerWaitNote` with its constant above `batchesEqual`, four lines in the owner-acquire retry loop
of `acquireJournalOwnerBlocking`, and `_testing` in the exports. Drop it when upstream logs the
lease wait itself; `server/tests/persistenceOwnerWaitNote.test.js` pins the line.

### Stock hunks LU carries (running list; add yours when you add a hunk)

Each is anchored, commented at the hunk, and droppable once upstream ships its own answer.

- `server/src/config/manager.js` (b29 Sandbox pilot count, +16 lines before `saveConfig`, one export line after `saveLocalConfig`): `saveLocalProfile`
  writes a flat key into `evejs.config.x-eve.local.json` (the layer above the x-eve profile). The Monitor's player Sandbox needs it because an
  update keeps each install's profile pin of `livingUniversePopulationSize` at 5,000. `tools/xeve-port/wire-config.js` steps 9 and 10 re-apply it
  after a port; if the function is missing the Sandbox card REFUSES the change (it never writes a value the pin would silently beat).
  Drop it if upstream gains its own override-layer writer.
- `server/src/services/market/marketTopology.js` (b29 perf L8, about +25 lines: the two `new Map()` route caches become
  `createBoundedLruMap` from `_secondary/boundedLruMap.js` (100,000 jump entries, 20,000 path entries), plus
  `getRouteCacheStats` and a `_testing.resetCaches`). Stock never evicts these caches, so they grow with every distinct
  system pair asked. Drop it if upstream bounds them itself.
- `server/src/edge/chat/chatEdgeRuntime.js` (b28 #515, +7 lines at the top of `createChatEdgeRuntime`): stock 261115.2
  dropped the `xmppServerPort` key, so nothing could move the chat listener off 5222 (two trees on one machine clashed).
  `EVEJS_XMPP_SERVER_PORT` (1-65535 only; anything else is ignored) is read there; an explicit `port` option wins.
  Drop it if upstream restores a port setting.
- `server/src/services/dungeon/dungeonUniverseRuntime.js` (b28 #520, about +20 lines in
  `resetStartupOrphanedUniverseSites`): the startup orphan sweep logs each purged site (template, system, family, reason),
  capped at 25 lines plus a "N more" line, so a removed content pack stays readable. Log lines only; drop it if
  upstream names purged sites itself.
- `server/src/modApi.js` (outside PR #539, +3 lines in the domain map): `corpGoalDeliveries`, `corpGoalNotices` and
  `corpGoalFunding` point at `services/corporation/corpGoal*`, so LU Corp reaches the stock Corporation Projects code
  through the mod API (before, `runtimeAccess` reported them missing). With them, `_secondary/playerCorporations/wiring.js`
  always builds `projectProgress` (it was off, because the domain lookup always failed): LU Corp members' work moves
  Corporation Projects, at one progress read and one Projects hangar scan per corporation with a member online per
  industry pass. If a port moves or renames those stock modules, change the three paths;
  `server/tests/playerCorpGoalDomains.test.js` checks every domain path. Drop it if upstream exposes them itself.

- C50 F3, one mined rock written alone (the logic is the LU files `gameStore/shared-schema/miningRockSql.js` and
  `gameStore/rockRowKey.js`). In `gameStore/sqliteStore.js`: the require, and in `applyChangeStatements` the `rocks`
  writer in front of the ordinary upsert plus its `finish()` after the upsert loop. In `shared-schema/miningSchemas.js`
  the `resourceFields` export; in `shared-schema/subtreeDigests.js` the `digest` export. A stock change to
  `memberChild`, the rock columns or the digest keys must be followed in `miningRockSql.js`;
  `server/tests/c50RockRowSql.test.js` compares both ways of writing.
- C50 F3, the game side of the same (logic in the LU files `gameStore/rockRows.js` and `gameStore/rockRowKey.js`). In
  `gameStore/index.js`: the require and `rockRows` instance; `noteWrite` in `markRowDirty`; `capture` in the partial diff
  and in `runDiffCursorSlice` (and the rock pairs of a cursor at commit); `release` in `releaseScopedKeys`; `releaseTable`
  where `dirtyRowKeys[table]` is deleted and in `markRootWriteDirty`; the rock key in `advanceFlushBaseline` and
  `handleDirectLaneFailure`; `_rockRowEntriesForTests`. Same file, C50 F5: the row-scoped fence warning is said once per
  10 s per table. A rock key must never be a key `rowSubsplit` or another store layout writes.
  `server/tests/c50RockRowFlush.test.js` and `c50RockRowCrash.test.js` pin it.

To decline a fix or a review finding on port-cost grounds, show the measurement: whose lines
would change, how many, and which stock file would gain a new hunk.

### Stock hunks added for one WAL checkpointer and smaller caches (b29 perf L2 + L7)

All in `server/src/gameStore/`. `walCheckpoint.js` is an LU-added file, so its changes (world role only, window 90 s,
threshold 25,000 frames, new `autocheckpointPages()`) cost no port work. The stock hunks are small and are only in
`sqliteStore.js` and `persistenceWorker.worker.js`. In `sqliteStore.js`:
`wal_autocheckpoint` takes `autocheckpointPages()` (a safety net behind the world checkpointer, 10,000 elsewhere), and
`cache_size` defaults to 64 MB (main connection) and 32 MB (the persistence worker's, passed as `options.cacheSize`);
`persistenceWorker.worker.js` passes that one option. A release that changes these lines needs the same three
decisions, not the same text: one checkpoint thread per database file, SQLite's own checkpoint just above its
threshold wherever that thread covers the file, and a cache sized for the connection's job. `EVEJS_SQLITE_CACHE_SIZE`
and `EVEJS_SQLITE_WORKER_CACHE_SIZE` restore any size (`-200000` is the old 200 MB).

**What it costs, plainly.** The save journal now waits up to 90 s (was 10-30 s) before it is folded into the world file.
The database runs with `synchronous = NORMAL`, which syncs the journal at a fold. A **power loss or operating-system
crash** can therefore lose up to about 90 s of the newest saved changes. Nothing is corrupted: the file stays
consistent and the world comes back as it was at the last fold. A killed or crashed server process (`kill -9`) loses
nothing, because every committed row is already in the journal file (tests/walSingleCheckpointer.test.js).

### LU hunks in stock mission code (check at every port)

- `services/agent/missionAuthority.js`, `isRetiredOrdinaryEncounterMissionForAgent`: first statement after the
  ID is normalised, `if (isLuExternalMissionID(normalizedMissionID)) return false;` (mission builder v1, #565).
  Stock treats every `missionKind: "encounter"` mission at an ordinary Security agent as a retired legacy
  encounter unless it is golden, scripted, chained or on that agent's own list, and then drops the record
  (`missionRuntimeState.normalizeMissionRecord`) and its site (`dungeonRuntimeState`). LU combat missions
  (910,000,000-910,999,999) are offered at stock Security agents and are never legacy CCP encounters. Proof:
  `luMissionsCombatStock.test.js` (LU not retired; a stock retired encounter still is). If upstream renames or
  splits the function, keep the guard as its first check.
- `services/agent/agentMissionRuntime.js`, `buildAcceptedConversation` (+ `isLuExternalMissionID` in its `missionAuthority`
  import): right after Accept (`actionResponse`) an LU mission answers with its own `messages.mission.accepted.agentsays`
  instead of the in-progress line stock puts first (#572); stock missions keep stock order. Proof:
  `luMissionsCombatFlow.test.js` (#572 row; control: a stock mission's Accept reply equals its later visit line).
- `services/dungeon/dungeonRuntime.js`, `createInstance` spawnState (b31, R17 C1): a mission-runtime instance of an
  `lu-missions:gen:combat:` template gets `populationHints` copied from the template, next to the stock Visions/incursion
  snapshots, so a later LU catalog refresh never reshapes a live mission site. The copy is built by
  `dungeonUniverseSiteService.buildMissionPopulationHintsSnapshot` (second hunk, next to `buildSiteEntity`): the template
  path's full result incl. the derived mission hints, because the snapshot path skips that merge (R17 K1). Proof:
  `luMissionsCombatReseed.test.js` (K1 parity row, red with a raw template copy).
- `server/bootstrap.js`, after `startTCPServer(...)` and the two bootGc lines that follow it (b31, R17 K2): one call
  `require("./src/_secondary/luMissions/combatReseed").runAtBoot()`. It purges pre-b31 live LU combat mission sites once;
  it must run after `startTCPServer`, whose `dungeonUniverseSiteService.startRuntimeSync` registers the instance-removed
  listener that despawns a purged site's NPCs and wrecks (secondary services load earlier, so the luMissions service
  cannot host it). If a release moves the anchor, re-place the call after the listener starts. Drop it in b33.
- `services/agent/agentMissionRuntime.js`, new exported `rebuildAcceptedMissionSite(characterID, agentID)` (b31): re-runs the
  accept-time `ensureMissionSiteState` for an accepted mission whose site was purged and saves the new instance on the
  record (stock creates a mission site only at accept). Used by the b31 combat re-seed. Proof:
  `luMissionsB31RestartK4World.test.js` (red with a purge-only re-seed).
- `services/agent/agentMissionRuntime.js`, new exported `getPendingMissionBonusDecision(characterID, agentID,
  missionSequence)` (MW-6): the time-bonus decision frozen in the pending turn-in, or null. The supply missions
  (`luMissions/shortageDelivery.js`) call it with `?.`, so a port that drops it gives no error: the faction then judges
  the bonus by its own clock test again. Proof: the MW6 row in `luMissionsShortageDelivery.test.js`.
- `services/agent/agentMissionRuntime.js`, `expireMissionIfNeeded` (MW-4): an ACCEPTED mission that runs out of time
  also sends `accepted_expired` to the external mission listener (`notifyExternalMissionListener`, not to clients),
  after `offer_expired`. The chain recorder (`luMissions/chainProgress.js`) closes the chain on it; a port that drops
  it leaves a timed-out chain open with no error.
- `services/agent/agentMissionRuntime.js`, `resolveExternalOffer` and its call in the offer path (C25): the LU offer
  provider gets a third argument `past = { history, lastMissionID, sequence }` (`characterState.history`, the last offered
  ID for this agent, `state.nextMissionSequence`). A port that drops it silently brings back repeated missions. Proof:
  `luMissionsOfferMemory.test.js` (row R4 + R7; needs the reference data, skipped without it).

- `services/mining/miningRuntime.js` (`executeMiningCycle`, native NPC branch), `services/mining/npcMiningCargo.js`
  and `space/npc/nativeNpcStore.js` (`applyMiningCargoMutation`, `flushNativeCargoSync`), C50b: an AI miner
  (`services/mining/npcOreBatch.js`, an LU file) skips the cargo journal and its hold row carries `deferSave`, so
  no cycle waits for a save. `hasDeferredMiningOre` makes an exact grant on such a ship save the hold first. A port
  that drops `deferSave` brings the four waiting saves per cycle back; proof: `server/tests/c50OreBatch.test.js`.
  `services/mining/miningOreCustody.js` (`ensureStoreEntry`) calls `markUnsavedMiningOre` (C50b r1): without it a
  crash after a hauler's pick-up can refuse the next start (`c50OreBatchCrash.test.js`, rows PRE b).

### LU hunks around EveJS's server packages (check at every port)

- `server/.npmrc` (an LU file) says `ignore-scripts=true`. EveJS's `server/package-lock.json` marks `better-sqlite3` with
  `hasInstallScript`, so npm starts the C++ build tool for it although nothing has to be built: the package ships `prebuilds/`
  and its `binding.gyp` then has no target. On Linux that was harmless (0 files built in 7 installs; the ready-made file has
  always been loaded). On a Windows PC without Microsoft's C++ tools the build tool finds no Visual Studio and Setup stops at
  "Server packages" (real Windows 11, 29 Dec 2026). One file covers Setup, `StartServer.bat`, the update
  tool and `npm ci` by hand; the world conversion copies it beside its own package files. In `tools/Setup/Setup-EvEJS.ps1`
  only the step's sentence changed. A lock with another package that has an install script, or a `server/package.json` with
  install scripts of its own, needs a look first. Proof: `server/tests/serverPackagesReadyBuilt.test.js`.
- `StartServer.bat`, `:EnsureMarketServer`: the message of a failed market start no longer says that the first launch needs
  Rust and the C++ tools (a release brings the market program ready-built). Proof: `ensureMarketServerNoSeedBuild.test.js`.

## After a port: pay down the hook count

Every LU line in a stock file is reconciled again at each release. Measure the total with
`git diff --ignore-cr-at-eol --diff-filter=M --shortstat origin/upstream-eol-normalised -- server/src`.
Two things lower it:

- **Move LU logic out of a stock file into an LU file**, leaving one call behind. The call is still
  a hunk; the hundred lines behind it no longer are.
- **Delete hunks LU no longer needs.** At every port, check each commented EveJS fix against the
  new release and drop the ones upstream now ships.

An extension-point emission in place of a direct LU call leaves the count where it was. The
emission is still a line stock EveJS lacks, so the hunk stays: converting 5 of `space/runtime.js`'s
35 hunks moved 137 lines out and left 35 hunks
([SEAM-PILOT.md](SEAM-PILOT.md#the-one-line-result)). `secondaryServiceLoader.js` auto-discovery
is what makes `_secondary/` free, and it serves new code; the extension host serves
[new mods](MOD-API.md#events-for-new-services).

During a port, do this as a **separate phase, after the suite is green**, so the suite is a
regression net for the refactor instead of something you are trying to get passing *while*
refactoring.

### Stock hunks added for start-up memory (b29 perf L1)

Three one-line calls to `server/src/_secondary/bootGc.js`, which holds everything else: `bootstrap.js`, right after
`database.preloadAll();` (`.collect("preload")`), right after `startTCPServer(...)` (`.collectLater("boot-complete", 30_000)`) and, on the
line after that, `.setScenesSource(() => require("./src/space/runtime").scenes)`, which hands the scene map to the "player in space" probe so
the `_secondary` file imports no engine module (it reads the map 30 s later; without it the probe says nobody is in space).
A third call sits in LU's own `livingUniverseRuntime.js`. If a release moves either anchor, re-place the call after the
static preload and after the listener starts; nothing else in the tree depends on them. `EVEJS_BOOT_GC=0` turns the
collections off, so a port that cannot place them can drop the lines and lose only the lower start-up peak.

## Tooling index

`tools/xeve-port/`, in whichever worktree you are in. They no longer carry absolute paths:
`paths.js` resolves the overlay at `packaging/patches` and checks a baseline out of its
`stock-*` tag on demand, cached under `packaging/tmp/baselines/`. Nothing reaches outside the
worktree any more, so the harness works the same in `dev/` and `main/`.

**Measuring** — `anchors.js` (hook-site census → `anchors.json`; self-checks that byte-identical
files report zero lost anchors), `imports.js` (resolve every relative `require()` in the added
files against a target tree), `extract-schema.js` (parse and diff `CONFIG_ENTRY_DEFINITIONS`),
`size-hooks.js` / `classify-hooks.js` (early hook-shape passes, superseded by `anchors.js`).

**Merging** — `merge-modified.js`, `patch-modified.js`, `resolve-conflict.js` (resolve one diff3
block by strategy), `apply-conflict.js` (replace one block with hand-written text),
`place-hunk.js`, `restore-eol.js`, `gen-xeve.js` (regenerate the config schema module),
`wire-config.js` (one-shot record of the config wiring edits; asserts each match is unique so
re-running fails loudly rather than double-applying).

**Verifying** — run all of these after touching anything, as `node tools/xeve-port/<script>`.
`server/scripts/verify*.js` is a different thing, the mod's integration suite, which `run-verify.js`
drives. `verify-config.js` rewrites the tracked `config/xeve.json` as a side effect: run
`git status` afterwards and revert it.

| Script | Checks |
| --- | --- |
| `verify-config.js` | 17. All mod settings resolve, the config file generates, the shipped profile layers correctly, every stock setting still resolves as in the clean tree bar recorded changes |
| `verify-added.js` | 12. All added files present and byte-exact against the manifest bar recorded edits, parseable, every require resolving, nothing overwritten, all tracked by git |
| `verify-merged.js` | 6. All modified files present and marker-free, every patch `.js` parsing, no minority line endings flattened, every destructured import resolving to a real export, every file differing from stock bar recorded no-ops |
| `verify-patched.js` | Per file: every contiguous run of 3+ added lines in the mod's diff present verbatim. Catches a hunk at the wrong anchor, or a hand placement that transcribed 20 of 24 lines |
| `verify-rust.js` | 12. The `.rs` files merged and marker-free, no flipped endings, `rustfmt --check` clean, `cargo check --all-targets` warning-free, both sides' tests pinned by name and passing |
| `check-dupe-keys.js` | Duplicate object keys and same-scope function declarations across every patch `.js` file |
| `run-verify.js` | The mod's own suite — the oracle. See [RUNNING.md](RUNNING.md#the-verify-suite) |

Verify the verifiers: renaming one of the mod's Rust tests, mis-formatting one line, and rewriting
`state.rs` as CRLF were each checked to make `verify-rust.js` fail on the check that should catch
it. Do that for any new check you add.
