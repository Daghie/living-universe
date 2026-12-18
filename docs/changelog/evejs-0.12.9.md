# Living Universe on EVE.js 0.12.9

Two merges. The beta went first, on 2026-09-21: `git merge upstream-beta-eol-normalised`, 1,487
upstream-changed files, 31 conflicted files. It was the fourth release carried across by merge, and
the first where the hard part was not the conflicts. The final release followed on 2026-09-24 as a
second, small merge on top, recorded in [§ The final release](#the-final-release). The recipe is
[docs/PORTING.md](../PORTING.md) and the previous port is [evejs-0.12.8.md](evejs-0.12.8.md).

`stock-0.12.9` is the byte-exact release tree. Its parent is `stock-0.12.9-beta`, whose parent is
`stock-0.12.8`, so all three are pristine and `upstream` fast-forwards through them.
`upstream-eol-normalised` is the release with the beta's normalised line endings, and it is what
the port merged. The next release measures from those two.

## What upstream changed

The headline is that 0.12.9 broke up three monoliths. That matters more to Living Universe than
any feature in the release, because LU's hooks were anchored in all three.

| Area | What moved |
| --- | --- |
| `space/runtime.js` | 56,747 lines to 1,698, split across 127 files under `space/runtime/`. The survivor is an aggregator. |
| `services/chat/chatCommands.js` | 13,064 lines to 2,409, split across ~30 files under `services/chat/commands/`. |
| `space/abyssal/` to `server/src/abyssal/` | 32 files deleted, a new 293-file top-level tree in their place, reached through `require("../../abyssal").engineSupport` and `ports/abyssalEnginePort.js`. |
| `common/numbers.js`, `common/random.js`, `common/clone.js` | New. `toFiniteNumber`, `toInt` and `cloneValue` moved out of the files that each kept a private copy. `random()` is a seeded generator, so a run replays. |
| `"use strict"` | 325 files carried it in 0.12.8, 1,582 do in 0.12.9. |
| Moon mining | New feature. `metenoxHarvest.js`, `moonMiningBindingRuntime.js`, `moonMiningSpaceRuntime.js`, `moonExtractionsService.js`, `autoMoonMiningService.js`, and the `moonExtractions` and `moonMiningFields` tables. |
| NPC combat | Entity-missile rats get an offensive effect and a red box. Entity EWAR rolls an activation chance per attempt. Remote-shield repair gained lifecycle tracing. Abyssal NPCs shoot capsules. `deactivateNpcControllerCombat` is new, and the abyssal dependant lifecycle calls it. |
| `services/inventory/invBroker/` | Eight `invbroker` handlers left the class body and are reattached with `Object.defineProperty` on the prototype. |
| `configManager` | `proxyUnhandledHostPolicy` and `proxyAllowedHosts` became `LEGACY_TOMBSTONES`, refused as unknown before any per-key validator runs. |
| `space/transitions` | New `buildSolarSystemAnchorSpawnState`. |

## The three files the merge could not resolve

28 of 31 conflicts were resolved in the merge commit, `86346950`, whose message records them and
the six breaks a clean merge would have shipped. The three left over all had the same shape:
upstream decomposed a file that LU had also decomposed, differently. Neither side is correct on
its own, and taking either silently reverts the other.

The method that worked on all three was the same. Diff LU against the last shared baseline, then
place each hunk by finding the function it changes in the new tree, not by matching its context.
A hunk's anchor is not its home, and the difference shows up most on import hunks: every one of
LU's `require` additions anchors at the old file's import block, which now belongs to a file that
no longer holds the code that uses the symbol. The honest way to place one is to find the symbol's
use site in the old file, map that line to a hunk, and follow that hunk's destination.

### `space/runtime.js`

Replaced wholesale with upstream's aggregator, then all 87 LU hunks placed into the decomposed
modules. Two were pure line-ending noise and were dropped. Until this landed,
`require("../runtime")` resolved to LU's 55,000-line monolith and all 127 of upstream's new files
were dead code.

Two circular-import traps bit, and both are worth knowing because `node --check` catches neither.
`visibility.js` lists its exports in a `module.exports = {...}` literal at the top of the file.
Function declarations hoist into that; a `const` does not, so adding one is a `ReferenceError` at
load. The reverse also happened. `describeFightCombatant` sat in `combatDestruction.js`'s trailing
`Object.assign`, and was `undefined` by the time `targetDamageApplication.js` destructured it,
because the two files are circular. It had to move into the top literal. The rule that falls out
is to run `node -e "require('<file>')"` after every edit.

Where both sides changed the same line, upstream won. `spaceRuntime/tick.js` keeps 0.12.9's
`getWallclockNowMs()` over 0.12.8's `Date.now()`, and the abyssal placeholder-maintenance section
that LU's hunk carried as context was not re-added, because 0.12.9 moved that work into the new
abyssal tree.

### `space/npc/npcBehaviorLoop.js`

The merge took `--ours`, so upstream's 26 hunks were absent entirely. LU had extracted the
affected functions into six modules, not the three the porting notes named: `npcScenePort.js`,
`npcModuleLanes.js`, `npcCombatExecution.js`, `npcOrders.js`, `npcRuntime.js` and the loop itself.

One hunk was already a live break rather than a merge decision. `npcRuntime.js` lazily requires
`npcBehaviorLoop` and calls `deactivateNpcControllerCombat(scene, entity, controller, options)`,
and `npcBehaviorLoop` did not export it. The abyssal dependant-lifecycle path would have thrown a
`TypeError` the first time a dependant NPC went inactive. Nothing static catches that, and the
fast lane does not cover it.

Two placement decisions are worth a reviewer's time. `findNearestNpcAssistanceTarget` collided on
its sixth parameter: LU had added an `options` bag for a repair order's preferred target, upstream
a positional `diagnostics` sink. LU's bag won and diagnostics travel inside it. Separately,
upstream calls `clearNpcEntityMissileOffensiveEffect` from `deactivateNpcWeapons`, which LU
delegates to `npcCombatExecution`. That module deliberately does not require `npcModuleLanes`,
because the require is what would drag `npcEquipment`'s dogma graph into the fast lane, and
`npcModuleLanes.test.js` pins `LANE_INTERFACE` at exactly five members to stop the injected
`lanes` object growing. So the function is injected as its own factory dependency, with no
default, because a silent default would leave the red box up and say nothing.

### `services/chat/chatCommands.js`

Also `--ours`, also replaced wholesale, then 353 of LU's 361 hunks re-homed across 22 files. Eight
were pure line-ending noise. Three more mixed a handful of real edits into 46 lines of the same
churn.

One LU change accounts for 325 of those hunks. LU gave `handledResult` a `success` flag and added
a `rejectedResult` helper, so a caller can tell "handled it and did it" from "handled it and said
no" without reading the message text. Every failure return in the file then changed. Those 325
swaps were applied by matching each hunk's full context block in its destination and requiring
exactly one match, rather than by hand. 34 were ambiguous at first, because `return
handledResult(chatHub, session, options,` with three lines of context repeats inside a file. They
resolved once matching was made monotonic: hunks reach a destination in the order they appear in
the old file, and a clean decomposition keeps that order.

Adding `rejectedResult` to 20 files' imports is not represented by any hunk at all. In the
monolith the helper was simply in scope. Work like that has to be derived from the call sites, and
it is the kind of thing a diff-driven port drops on the floor.

LU's `/traffic`, `/population`, `/economy` and `/event` handlers went into a new
`commands/livingUniverse.js` rather than `commands/npcCommands.js`. They sat beside
`handleMissileNpcCommand` in the monolith, so upstream's decomposition would have swept them into
a stock file. They are Living Universe operator commands, not GM NPC-spawn commands, and keeping
275 LU lines out of a stock file is the difference between re-merging them on every EVE.js release
and never touching them again. LU's `/hireling` command already has that shape.

One LU bug fix survives and should stay. `handleNpcWarpCommand`'s guard tested
`MAX_NPC_COMMAND_SPAWN_COUNT` (50) while its error message quoted
`MAX_NPC_WARP_COMMAND_SPAWN_COUNT` (25). LU corrected the guard. 0.12.9 still ships the mismatch.

## What the boundary tests caught

Three of LU's own guard tests failed in a way that was more interesting than the failure.

`modApi.test.js` pins the list of secondary mods that reach into the engine directly instead of
going through the named API. Two entries vanished rather than moved, because the boundary regex
knew `space/`, `services/`, `gameStore/` and `config/subsystemGates`, and 0.12.9 had put the
abyssal engine somewhere else. A guard that silently stops covering a whole tree when that tree is
renamed is worse than no guard, so `abyssal` joined the regex and both entries came back under
their new path. The exception count is unchanged across the rename, which is the property the test
exists to hold.

`rawStoreMutationGuard.test.js` named three modules writing the raw `gameStore`. The porting notes
called them LU's moon mining. They are not: moon mining is a 0.12.9 feature and none of the three
files exist before the merge. Upstream classifies both tables as `service:structure` in its own
ownership map, and its own `moonExtractionsService.js` already binds the strict repository for
them. The three were stragglers, so they were migrated rather than added to the allowlist. There
was no ownership question to write a reason about, and an allowlist entry without a real reason is
exactly what that test exists to prevent.

`configManagerInternals.test.js` used `proxyUnhandledHostPolicy` to demonstrate `allowedValues`.
0.12.9 tombstoned the key, and a tombstoned key is refused as unknown before any per-key validator
runs, so the fixture could no longer prove anything. It now uses `newCharacterExperienceMode`.

## Line endings

Two files are deliberate whole-file replacements and flip their endings wholesale:
`space/runtime.js` (58,003 CRLF and 33 LF to 1,772 CRLF) and `services/chat/chatCommands.js`
(13,143 CRLF and 291 LF to 2,453 CRLF). Both were committed with `EOL_GUARD=off`. Checking
`chatCommands.js` against `upstream-beta-eol-normalised` instead of `HEAD` reports every surviving
line keeping its own ending, which is the check that means anything for a replacement.

Two traps beyond the ones [docs/PORTING.md](../PORTING.md) already records. Pure-LF files under
`server/tests/` are not always healed at edit time, so check after editing rather than assuming.
And the MCP `replace_in_files` call is not covered by the edit-time hook the single-file editors
are: it flattened 16 LF-only lines in `npcBehaviorLoop.js`, and only the commit-time guard caught
it.

## Verification

| Gate | Result |
| --- | --- |
| `npm --prefix server test` | 2,946 passing, 0 failing, 243 skipped |
| `npm --prefix server run test:world` | 3,189 passing, 0 failing |
| `npm --prefix server run test:panel` | 527 passing, 0 failing |
| `verify-config.js` | 18 passed, 0 failed |
| `verify-rust.js` | 11 passed, 1 failed |
| `verify-merged.js` | 5 passed, 1 failed |
| `verify-added.js` | 7 passed, 4 failed |
| `check-dupe-keys.js` | 192 files, 0 findings |

The fast lane went 141 failures, then 23, 19, 2, 0 across the port. The first run's 141 were
almost all one cause, LU's monolith requiring `space/abyssal/*` after 0.12.9 deleted it.

The world lane earned its place. It caught the one defect nothing else did, and the section below
records it.

`verify-config` needed its `STOCK_KEY_COUNT` moved with `CURRENT_STOCK`, the same pin the porting
notes flag. 0.12.9-beta is the first release where it falls: 172 keys to 167. Three arrive
(`posConsumeFuelWhileServerOffline`, `sovereigntyOneTimeParityReset`, and `randomSeed`, the seed
behind `common/random.js`) and eight go. `localChatAuthorityEnabled` is gone outright, two are the
proxy tombstones, and five abyssal FX and debug keys moved into the new abyssal tree, which now
decides visuals in `abyssal/runtime/abyssalVisualPolicy.js`. All eight are in `manager.js`'s
`DELETE_KEYS`, and no Living Universe key is in that set, which is the thing worth checking.

The four remaining failures are not the port's:

- `verify-added` fails on `packaging/patches/` still shipping a `crewPanel` module the live tree
  no longer carries, 20 files under `tools/crew-panel/` and `server/src/_secondary/crewPanel/`.
  This predates the port and fails identically on `dev`. It also wants
  `tools/overlay/build-overlay.js` re-run for eight files none of this work touched.
- `verify-rust` fails `cargo fmt --check` on `state.rs` and `state/transaction_tests.rs`. Both are
  byte-identical to LU before the merge, so this is local rustfmt 1.9.0 being stricter than
  whatever last formatted them, not port fallout.
- `verify-merged`'s flatten check lists three files, none of them a flatten. `space/runtime.js`
  and `chatCommands.js` are the deliberate replacements. `server/index.js` reads `55 -> 12` only
  because `BASELINE_REV` in that tool is still pinned to 0.12.6, and 0.12.8 rewrote `index.js`
  from 285 lines to 26. Its minority count is 12 in LU before the merge and 12 now, so nothing was
  rewritten. That pin will keep crying wolf until someone moves it.

`verify-isolated.js` has not been run. `CONTRIBUTING.md` reserves the full isolated suite for
immediately before a PR is opened, and none was requested.

One hazard worth knowing before running any of these. `verify-config` probes the config manager,
and the manager rewrites `config/xeve.json` on load: it appended eleven `livingUniverse` keys at
their defaults and reset `ambientTrafficPoweredUndockMinimumSeconds` from 8 to 15. That is a
tracked file and a real behaviour change, arriving as a side effect of a read-only-sounding check.
It was reverted here. Check `git status` after running the verify suite.

One fast-lane run failed `sqliteCheckpoint` with `EPERM` removing its temp directory. It passes in
isolation and on re-run, so it is a Windows file-lock flake rather than a code failure.

## The one thing only the world lane caught

0.12.9 widened `executeChatCommand`'s contract. A handler may now be async, and `/npcclear` is the
first that is, because it clears NPC controllers in chunks of eight and yields between them rather
than stalling the tick. Upstream updated all three of its own callers to settle the result.

Living Universe has two callers of its own and neither learned it, which made LU-Monitor's "clear
rats" button a live break. It sends exactly `/npcclear radius <n> npc`, and `runPanelCommand` read
`.success` off the unsettled promise. That is `undefined`, so the wording fallback ran against an
empty message and the panel reported a refusal for a clear that had in fact started.

`runPanelCommand` now branches on a thenable, the same shape `lscService` uses, so a synchronous
command still answers synchronously and only `/npcclear` hands back a promise. Making it
unconditionally async was the first attempt and it broke 21 panel tests, because every other panel
route reads its result directly. [MOD-API.md](../MOD-API.md) documented the returned object with
no mention that it might be a promise, so any secondary mod written against it would have hit the
same bug; it now shows both the `await` and the `Promise.resolve` form.

Two tests were added for the branch that had none. Every chat stub in the panel suite answers
synchronously, which is precisely why nothing caught this.

## The final release

The release zip differs from the beta in 80 files, 18 added and 62 modified, with none deleted.
24 of the 62 are files Living Universe edits. The merge produced two conflicts and one break that
merged cleanly.

| Area | What 0.12.9 final changed |
| --- | --- |
| `services/dogma/dogmaService.js` | 10,947 lines to 4,232, split across ten files under `dogmaService/`. The moved methods are reattached to the prototype, so the class keeps its surface. LU never edited this file. |
| TLS certificates | Now kept in `<dataRoot>/certs`, which is `_local/certs` on a native install, through the new `config/certificateFiles.js`. On first use it copies anything in `server/certs` and `_secondary/express/certs` that the new folder lacks, so an existing client CA carries over. The old files stay where they were. |
| Chat commands | `/fit me <module>` and `/unfit me <module\|all>` in two new files. |
| Killmails | Drones no longer produce a killmail. The final-blow notification sends `victimID`. |
| Salvage | `inventory/salvageItemCustody.js` is new, and the salvager moves its loot through it. |

### Normalising the release took two passes

`upstream-eol-normalised` is built the same way as the beta's normalised tree. Its first parent is
the beta's normalised tree, and its content is the release with the beta's endings put back. It is
identical to `stock-0.12.9` under `--ignore-cr-at-eol`.

Twenty of the changed files needed their endings restored because the beta normalisation had
re-ended them. Two more needed it because the release re-ended them itself, and those were missed
at first. `killmailNotificationFanout.js` went from pure LF to pure CRLF, and `presentation/mode.js`
lost its 19 LF lines. The first pass had skipped every file where the beta and its normalised tree
agreed. Comparing raw and CR-ignored `--numstat` per file found both, and a second pass fixed them.
The only proof worth keeping is that the raw diff against the beta's normalised tree equals the
content diff, 10,362 insertions and 8,048 deletions each.

### The two conflicts

- `killmailNotificationFanout.js`. Both sides fixed the same client bug:
  `KillMailFinalBlowFormatter` reads `data['victimID']` without a guard, and the notification
  renders as "Unable to read notification" when the key is missing. LU passed an `includeVictimID`
  option into `buildKillReportNotificationData`, and 0.12.9 spreads `victimID` into the dict. The
  two behave the same. 0.12.9's file was taken whole, since the option was LU's only change there
  and nothing else used it. The file now carries no LU diff.
- `killmailTracker.js` conflicted on line endings only. LU's side re-ends the block 0.12.9 edits,
  so LU's side was kept and 0.12.9's one change, the drone guard, was placed into it.

### The break that merged cleanly

`tableOwnership.js` classified `researchFieldAuthority` and `stationDockingPlacements` twice: once
in LU's static list and again in 0.12.9's own `define()` calls. `define()` throws on a duplicate at
load, so every module that reaches `gameStore` failed to `require`. Git reported no conflict and
`check-dupe-keys` could not see it, because the duplicate is a runtime call and not a key. A
`node -e "require(...)"` of a merged module found it. LU's two list entries were dropped in favour
of 0.12.9's, which carry specific notes.

### Line endings

No file fails the guard against both parents, but the merge still needed `EOL_GUARD=off`.
`serviceManager.js` and `salvagerRuntime.js` each report one or two lines re-ended against `HEAD`.
The pre-commit repair cannot heal them, because restore-eol against `HEAD` finds nothing to restore,
and no line in git's own diff keeps its text while changing its ending. The guard pairs lines
differently from git's diff, most likely a deleted LF blank line matched with an inserted CRLF one.
`serviceManager.js` is byte-identical to the upstream parent, and `salvagerRuntime.js` differs from
it only by LU's one export line. When the hook blocks and its own repair changes nothing, compare
the file with the upstream parent before reaching for the override.

### Verification

| Gate | Result |
| --- | --- |
| `npm --prefix server test` | 2,947 passing, 0 failing, 243 skipped |
| `npm --prefix server run test:world` | 3,189 passing, 1 failing, 0 skipped |
| `npm --prefix server run test:panel` | 698 passing, 0 failing |
| `verify-config.js` | 18 passed, 0 failed. Still 167 stock keys |
| `verify-merged.js` | 5 passed, 1 failed |
| `verify-added.js` | 7 passed, 4 failed |
| `verify-rust.js` | 11 passed, 1 failed |
| `check-dupe-keys.js` | 192 files, 0 findings |

The first run skipped 397 fast-lane cases because no tree in the checkout had generated static
tables. `_local/gameStore/data` was a junction into a worktree that had since been removed, and
`node tools/worktree.js link` found no donor. `CreateDatabase.bat /force` rebuilt them only after
the dangling junction was deleted. `existsSync` reports a dangling junction as absent, so
`mkdirSync` would have written through it and recreated the removed worktree's directory. With the
tables back, the fast lane matches the beta run. It has one more passing case and the same 243
skips.

The world-lane failure is `fleetTrajectory.test.js`, "every fleet ends the flight arranged the way
it was recorded", and it is flaky on the pre-merge tree too. It replays a recorded fleet fight and
compares side separation, band adherence and re-balling against tolerances the flight sits close
to. Run alone through `world-lane.js --solo`, the pre-merge commit passed 8 of 11 runs and this tree
7 of 12. This tree's four straight failures came first, directly after the full lanes. The other
`verify*` failures name the same files as in the beta run above, apart from `verify-rust`, which
now flags only `state.rs`.

`verify-config` rewrote `config/xeve.json` again, as recorded above, and the rewrite was reverted.

## What is not done

- `fleetTrajectory.test.js` fails about a third of the time on both sides of the merge. Either its
  tolerances or the flight's determinism need work, and that is separate from the port.
- `/fit` and `/unfit` report refusals through `handledResult` with `success: true`, not through
  `rejectedResult`. No LU caller sends them, so they were left as shipped rather than turned into
  two more stock files to re-merge.
- No world has been booted on this tree. The fast lane proves the modules load and their unit
  contracts hold. It does not prove a function that kept its name and changed its contract still
  does what LU expects, which
  [docs/PORTING.md § the real risk is semantic](../PORTING.md#the-real-risk-is-semantic-and-only-the-suite-finds-it) says is
  the failure shape to expect from a release this size.
- Upstream's new NPC combat behaviour still has no LU test coverage. The entity-missile offensive
  effect, the EWAR activation roll and the remote-shield tracing were placed by reading, and a red
  box that fails to drop is invisible to every check run here.
- The `moon_ore` universe-site ID moved from `6_560e9` to `6_570e9` in the merge, because upstream's
  `ded_rated` claimed the same ID and ships a content pack referencing it. Moon-ore site IDs
  persisted by an older world will not match. A fresh install is fine; a migration needs a reseed.
