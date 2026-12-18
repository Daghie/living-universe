# Living Universe on EVE.js 0.12.8

2026-09-12. `git merge upstream-eol-normalised`, 218 upstream-changed files, 14 conflicted files,
23 conflict hunks and one modify/delete. The third release carried across by merge; the recipe is
[docs/PORTING.md](../PORTING.md) and the previous one is [evejs-0.12.7.md](evejs-0.12.7.md).

## What upstream changed

219 files against 0.12.7.1. The parts that touch Living Universe directly:

| Area | What moved |
| --- | --- |
| `server/index.js` → `server/bootstrap.js` | The whole startup sequence became `bootWorld(options)`, every stage a flag a harness can turn off. `index.js` is 26 lines that set the store role and call it. |
| `gameStore/seedStaticTables.js` → `syncStaticTables.js` | A store's static tables are reconciled at boot, stale ones as well as missing ones. New static table `moonMiningPoints`. |
| `contentPacks/autoInstallContentPacks.js` | The packs in `content-packs/` install themselves at boot; the folder is the source of truth. Nine packs ship, four of them new (booster production, gas sites, mining missions, pirate exploration). |
| `gameStore.mayMutateTable(table)` | New pre-check on read paths that bootstrap durable state, so a passive process skips the write and still returns the value. Called from corporation, sovereignty and structure state. |
| `space/runtime.js` | The singleton stays passive under a store role that may not drive world state (`OWNS_WORLD_SIMULATION`); `tick(wallclockNowMs)`; empty-scene collection (`noteSolarSystemSceneEmpty`); `tickStructures` hoisted out of the per-scene loop. 1,473 lines. |
| `space/npc/npcSentryPolicy.js`, `nativeNpcWreckService.js` | Destructible NPC sentries with their own ammo-container drop path. |
| `services/achievement/` | An achievements service and gateway, wired into the killmail tracker and market fills. |
| `services/starbase/`, `ship/controlTowerRuntime.js`, `shipMaintenanceBayRules.js` | POS GM state and chat commands, control tower runtime, ship maintenance bays. |
| `_secondary/express/gatewayServices/webChatGatewayService.js` | **Deleted.** The browser chat gateway is gone; `LSC.GetChannels` and `LSC.SendMessage` left the web bridge contract. |
| `services/chat/xmppStubServer.js` | The socketless-presence bridge (the "R7b" block) deleted with it; a periodic presence reconcile pump added. 843 lines. |
| `externalservices/market-server` | Order expiry takes a supplied clock; `rpc.rs` and `state.rs`. |
| `package.json` | `protobufjs` is a dependency now. |

## The conflicts

Most were two sides adding different things at the same anchor, resolved by taking both:
`tableOwnership.js` (upstream's `moonMiningPoints` beside LU's `liveEventDefinitions`),
`marketProxyService.js` and `nativeNpcWreckService.js` exports, the `nativeNpcService.js` requires,
`planetRuntimeStore.js` (upstream's `config` require above LU's strict repository), `state.rs` (both
sides appended tests to the same module), and `package.json` (upstream's version, LU's `prepare`
script). `README.md` is LU's own and stays so. `killmailTracker.js` was two hunks where LU's side
equalled the base, so upstream's achievement hook was taken as-is. The rest needed a decision.

### Startup moved into `bootstrap.js`

Living Universe's edits to `server/index.js` were the real-world store acknowledgement, the audited
core-service loader in place of the recursive `require`, the extension host on the runtime context,
and the live-event and X-Eve startup blocks. The acknowledgement stays in `index.js`, because it is
a process-level concern like the role it sits next to. Everything else moved into `bootstrap.js` at
the same points in the sequence, and the two runtimes became stages of their own,
`startLiveEvents` and `startXEve`, so a harness booting a world through `bootWorld` can leave the
economy off the way it can leave the TCP listener off.

### The tick loop

Upstream's role guard landed in the constructor; LU had already split the constructor into
`startTicking()` behind `EVEJS_SPACE_RUNTIME_AUTOSTART`. The guard now sits inside `startTicking()`
after the double-start check, so an explicit start from a passive reader is a no-op rather than a
tick that fails `PERSISTENCE_OWNER_STALE`. `tick()` takes upstream's `wallclockNowMs` and keeps
LU's living-module-host call and profiler sections around it; the per-scene
`syncStructureEntitiesFromState({ refresh: false })` sits inside LU's `scene.prepare` section; and
`noteSolarSystemSceneEmpty` runs beside LU's industrial-hireling unobserved hook on both detach
paths.

### `mayMutateTable` through a repository

Upstream calls `database.mayMutateTable()` in `corporationState.js`, `corporationRuntimeState.js`
and `sovStore.js`, where LU's `database` is a strict `createTableRepository(...)` rather than the raw
store. Those files merged clean and failed at runtime: four cases in
`allianceInitialization.test.js`, `TypeError: database.mayMutateTable is not a function`. The
repository now exposes it, answering with the store's role answer AND the ownership answer, because
a strict repository would refuse the write anyway and a getter that asked first should not be told
yes and then thrown at. `tableRepository.test.js` covers the four combinations.
`structureState.js` is the one caller that goes to the raw store instead, because `structureTypes`
is static data outside `service:structure`'s write set and LU's version already did so.

### The NPC sentry short-circuit

Upstream inserted `if (isDestructibleNpcSentry(...)) return destroyNativeNpcSentryEntity(...)` at
the top of `destroyNativeNpcEntityWithWreck`; LU had extracted that function's wreck-context object
into `buildNativeNpcWreckContext` so the spawn-time warm and the death-time resolve share one memo
key. The 232 lines of sentry functions went in above LU's builder and the short-circuit was
re-placed inside LU's version of the destroy function, after the `SHIP_NOT_FOUND` guard.

### The chat bridge Living Universe was built on

Hired crews and ambient pilots appear in a retail client's Local and Corp rosters through
`xmppStubServer.js`'s socketless-presence bridge: `chatRuntime` emits synthetic join, leave and
refresh events and the bridge mirrors them into the MUC. That bridge was stock 0.12.7.1 code,
written for the browser chat gateway, and 0.12.8 deleted both. The bridge is kept, so it is
Living Universe's to carry from here: about 400 lines in `xmppStubServer.js`, the initial-roster
seam in `handleJoinPresence`, and two `__test__` exports. The gateway itself was not kept — nothing
in 0.12.8 calls it and its routes are gone from the contract — so
`verifySyntheticChatPresence.js` no longer asserts on the web roster and the
`stockSecondaryImports.json` fixture lost its entry and gained `achievementGatewayService.js`'s.

## Line endings

0.12.8 re-ended 119 files against the normalised 0.12.7.1 tree, `invBrokerService.js` alone
reading as 31,276 changed lines with 1,414 real ones. `upstream-eol-normalised` carries the
release with those endings put back (`restore-eol.js` over each file against the previous
normalised tree), as a merge commit so the merge base into `dev` stays the previous normalised
tree. The proof before merging: identical to `stock-0.12.8` under `--ignore-cr-at-eol`, and no
surviving line's ending changed against the previous normalised tree except a trailing newline
upstream added to two config files.

Hand-resolved files were checked against both parents. `killmailTracker.js` needed
`restore-eol.js` against `dev` afterwards, because taking upstream's hunks brought upstream's pure
LF onto 76 lines the merge did not otherwise touch. `runtime.js` reads as introducing 33 LF-only
lines against upstream, which are the 33 LU already had.

## Verification

- Fast lane: 2,262 cases, 0 failing, 135 world-backed skips. The four
  `allianceInitialization.test.js` cases above were the only red, and the fixture case in
  `modApi.test.js` until the fixture recorded the deleted and added gateway services.
- World lane: green apart from one flight of `fleetTrajectory.test.js`, where the side
  separation came out 41% off the golden against a 40% band and one fleet's spacing with it.
  Four more flights, two on this tree and three on pre-merge `dev` in a throwaway worktree, all
  passed; the file's own standard is that a regression moves the goldens by multiples, and this
  was a band edge under a loaded box. Not re-recorded.
- The market daemon: `cargo check --all-targets` clean, 23 tests passing, `cargo fmt --check`
  clean after the swap below.
- `node tools/xeve-port/verify-isolated.js --working-tree`: 57 of 57 verify scripts passed,
  none unexecuted, in a fresh install with disposable game and market databases.

## What is not done

- The socketless chat bridge is now mod-owned code inside a stock file. Moving it behind the
  `_secondary/` seam is the same paydown [docs/PORTING.md](../PORTING.md#after-a-port-pay-down-the-hook-count)
  describes, and belongs after the suite is green, not in the merge.

## Carrying it onto `consolidation/lane-perf-and-tests`

The same day, `dev` was merged into the consolidation branch. Four files conflicted, all between
that branch's own work and upstream's:

- **`evejsWebGatewayRuntime.js`.** The branch had replaced the inline allowlist with
  `webCallPolicies.js`; upstream had edited the inline list to drop `LSC.GetChannels` and
  `LSC.SendMessage`. The policies module stays and loses the same two pairs, so
  `webCallAuthorization.test.js` now expects 717, which is what the 0.12.8 contract file says.
- **`chatSocketAuthorityBridge.js`.** The branch carried a coalescing fix for chat burst
  disconnects; 0.12.8 ships its own bounded write queue for the same problem, one stanza per IPC
  write with at most eight in flight across every socket. Upstream's is taken whole and the
  branch's fix dropped, since a fix that lands upstream costs nothing to carry.
  `chatSocketAuthorityBridge.test.js` keeps its intent (a burst drains in order without stacking
  on the lane; an end is ordered behind prior writes) against the new pump.
- **`researchRuntime.js`.** The branch's authorization options on `startResearch` and
  `buyDatacores`, with upstream's `getNowMs()` default.
- **`runtime.js`.** Both sides sped up static-entity visibility: the branch memoises dungeon
  instance resolutions per reconciliation pass, upstream added `verdictOnly` and an `egoEntity`
  parameter. The memo takes precedence when a pass is active and `verdictOnly` applies otherwise;
  the branch's ordering of the checks (scope last) is kept under upstream's signature.
  `staticVisibilityPassWorld.test.js` then failed five cases for a reason that was not the
  merge: its fixtures were asteroids, and 0.12.8 makes rats and mineable rocks shared world
  targets (`interactionScope.isSharedPveTarget`) that never reach dungeon scope resolution, so
  nothing it was measuring ran. The fixtures are containers now.

Fast lane on the branch afterwards: 2,635 cases, 0 failing. World lane: green.

## One stock edit, recorded

rustfmt 1.9 at edition 2024 wants `use time::OffsetDateTime;` above
`use time::format_description::well_known::Rfc3339;` in `rpc.rs` and `state.rs`; 0.12.8 ships them
the other way round. `verify-rust.js` runs `rustfmt --check`, so the two lines are swapped in each
file and nothing else in either was touched. If a later release ships the same order it is the
same two-line swap again.
