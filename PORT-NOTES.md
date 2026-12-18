# Living Universe v0.3.0 → EveJS 0.12.6 port

The worked record: what each step did, every conflict that needed a decision, and the findings that
only came out of running it. **All five steps are done and the tree is playable.**

- To *run* this tree: [docs/RUNNING.md](docs/RUNNING.md). The launch sequence is **not** the
  stock one.
- To port Living Universe to a *future* release: [docs/PORTING.md](docs/PORTING.md), which
  carries the reusable lessons and the tooling index.

This tree is a copy of `EveJs/Fresh v0.12.6` with a git baseline, so every step is reversible
(`git diff`, `git checkout -- <path>`). Upstream mod source: `evejs-living-universe-main/patches/`
— an overlay of 202 files (136 added, 66 modified) targeting EveJS 0.12.3.1.

## Status

| Step | State |
| --- | --- |
| 1. Config schema | **Done** — 17/17 (`verify-config.js`) |
| 2. The 136 added files | **Done** — 12/12 (`verify-added.js`) |
| 3. The 55 zero-loss modified files | **Done** — folded into the whole-port check |
| 4. The 9 JS files with lost anchors | **Done** — 6/6 (`verify-merged.js`), covering all 66 |
| 5. The Rust market side | **Done** — 12/12 (`verify-rust.js`); 204 Rust tests pass |

All five static verifiers are green, and `check-dupe-keys.js` reports nothing across all 186 patch
`.js` files.

**Living Universe's own suite: 51 of 53 in one run, 52 of 53 demonstrated.** No PORT failures.
`verifyLivingEconomy` passes against the ported Rust daemon — the end-to-end proof of step 5 — but
only when run on its own. `verifyLivingUniversePortraits` needs the portrait image store that only
exists after a server launch. Both are explained in
[RUNNING.md](docs/RUNNING.md#the-verify-suite).

### What was needed to make it playable

Everything the suite needed was already here; play additionally needed TLS and a client. Both were
closed by copying from the then-live `v0.12.6` tree rather than generating fresh: `server/certs/*.pem`
(CA + XMPP leaf), `server/src/_secondary/express/certs/gateway-dev-*.pem`, and
`tools/ClientSETUP/scripts/EvEJSConfig.bat` (which derives `EVEJS_REPO_ROOT` from its own location,
so it points at *this* tree's CA). Generating a second CA would have meant running the client
wizard, which writes into the **shared** client cache and the machine's root store.

## Step 1 — config schema

Living Universe carried its settings inline in the 0.12.3.1 monolith
(`server/src/config/index.js`, `CONFIG_ENTRY_DEFINITIONS`). 0.12.6 splits the schema into
per-domain modules, so the 145 new entries moved into a new domain rather than reconstructing the
monolith. LU's change to that file was **+1,589 / −8 lines** — essentially pure insertion of 145
declarative descriptor objects in exactly the shape 0.12.6's `config/schema/*.js` modules already
use. **0.12.6's config architecture suits the mod better than the monolith it was written
against**, which is the opposite of what the pre-port analysis assumed.

- **`server/src/config/schema/xeve.js`** (new) — the 145 settings, extracted byte-faithfully. Each
  entry declares `domain: "xeve"` and a `section` naming its Living Universe module.
- **`server/src/config/schema/index.js`** — registers the module (1 line).
- **`server/src/config/manager.js`** — four changes: `"xeve"` in `DOMAIN_NAMES`; `buildDefinitions`
  honours an entry's own `domain`/`section` before falling back to key-prefix routing (the seam
  that keeps the mod's settings together); `loadXEveProfiles()` reads the mod's two flat override
  files; the `sources` provenance map reports which x-eve layer supplied a value.
- **`config/xeve.json`** (generated) — all 145 settings at defaults, in 12 sections.

Total footprint: 54 insertions, 5 deletions across `manager.js` and `schema/index.js`. Precedence
and the compatibility-shim rationale are in
[LIVING-UNIVERSE.md](docs/LIVING-UNIVERSE.md#config-layering-in-the-ported-tree).

### Verified

`verify-config.js` — 17 checks: all 145 keys resolve (168 stock + 145 = 313 definitions);
`initializeConfigFiles()` generates `config/xeve.json` correctly; the shipped profile installs,
overrides defaults, and all 28 of its keys are known to the schema; `EVEJS_*` beats the profile;
provenance is right at each layer; and **all 168 stock 0.12.6 settings resolve identically to
`Fresh v0.12.6`** bar two recorded changes.

### The four settings the mod also edits

| Setting | Decision |
| --- | --- |
| `miningNpcMinerCargoCapacityM3` | **Dropped.** In 0.12.6 `DECONFIGURED_KEYS`; capacity is now dogma-derived — the direction the mod's own edit was heading. |
| `miningNpcHaulerCargoCapacityM3` | **Dropped.** In 0.12.6 `DELETE_KEYS`, same reason. |
| `miningNpcStartupFleetProfileOrPool` | **Applied in step 4.** `npc_mining_ops` → `industrial_crew_venture`. |
| `miningNpcStartupHaulerProfileOrPool` | **Applied in step 4.** → `industrial_crew_miasmos`. |

The hold-up was real. `industrial_crew_venture` and `industrial_crew_miasmos` live in the added
`space/npc/governance/industrialCrewDoctrineCatalog.js`, but that file only **exports rows**. The
one thing that feeds them to the NPC profile registry is `getIndustrialCrewGeneratedRows()`, called
from `space/npc/npcData.js` — a *modified* file, so the registration did not exist until step 3.

**Changing the schema default was not enough, and this is the part worth remembering.** On 0.12.3.1
the schema was the only layer. 0.12.6 ships `config/mining.json` as part of the stock distribution
and it sits **above** the schema, so the old value kept winning and the change was invisible. Both
files now carry the mod's value.

Two findings from reading the 0.12.6 side: `miningNpcStartupEnabled` is in `DELETE_KEYS`, but the
config-driven startup path is **not** gone — it is gated on `miningNpcStartupFleetCount`, which
defaults to `0`. The master switch became the count. And because it defaults to 0, both profile
settings are inert until an operator turns startup fleets on; nothing in the suite exercises them.

## Step 2 — the 136 added files

A byte-exact drop-in of every file the manifest marks `added`, straight from `patches/files/`. None
of the 136 paths exists in a clean 0.12.6, so nothing was overwritten and nothing had to be merged.

| Location | Files | Note |
| --- | ---: | --- |
| `server/scripts/` | 65 | the `verify*.js` suite — the oracle for steps 3–5 |
| `space/npc/ambientTraffic/` | 23 | self-contained |
| `services/industrialHirelings/` | 13 | self-contained |
| `services/estate/` | 7 | self-contained |
| `services/xEve/` | 6 | self-contained |
| `space/liveEvents/` | 6 | self-contained |
| `space/npc/governance/` | 4 | includes the industrial crew doctrine catalog |
| `tools/ServerStack/` | 4 | PowerShell launch / readiness helpers |
| loose | 8 | incl. `evejs.config.x-eve.json`, `server/tests/`, 5 single-file additions |

`evejs.config.x-eve.json` becomes a real installed artifact from this step, so step 1's
`loadXEveProfiles()` picks it up immediately and all eight module flags read `true`. Nothing acts on
them yet: no core file requires any added file until step 3, and none of the new directories sits
under a path 0.12.6 scans at boot — `_secondary/` auto-discovery, the gameStore `DATA_DIR` scan and
the SDE static-data scan were each checked. A stock boot is unaffected.

### Verified

`verify-added.js` — 12 checks: all 136 present, each matching its manifest SHA-256 and size
(2.69 MiB) bar the [eight later edits](#the-eight-deliberately-edited-added-files); none of the
paths exists in clean `Fresh v0.12.6`; all 130 added `.js` pass `node --check`; all **441** require
targets resolve, in both EveJS require styles; `git status -uall` clean; and **git tracks all 136**.

### One stock file was edited: `.gitignore`

0.12.6 ignores `/server/src/gameStore/data/*/data.json`, because for the two stock tables under
that directory the file is generated. Living Universe adds a third,
`liveEventDefinitions/data.json`, and for it the file is **shipped source** — a manifest entry with
a fixed SHA-256.

So it landed on disk, byte-correct, and stayed untracked: invisible to `git diff`, absent from the
commit, and deleted by any `git clean -xdf`. Every content check still passed, because the file
really was there and really was correct. A `.gitignore` negation now un-ignores that one path, and
check G asserts every manifest file is in `git ls-files`, so presence-on-disk can never again be
mistaken for being under version control.

What this step deliberately does **not** prove is that the added files *run*.

## Step 3 — the 55 zero-loss modified files

`patches/files/` holds the mod's **final bytes** against a 0.12.3.1 baseline, not diffs, so these
files cannot be copied — that would revert every 0.12.6 change in them. Each is a three-way merge
(`merge-modified.js`, driving `git merge-file --diff3`):

    base   = EveJs/v0.12.3.1/<path>       what the mod was written against
    ours   = this tree/<path>             0.12.6, plus earlier port steps
    theirs = patches/files/<path>         the mod's result

Of the 55: **27 merged cleanly**, **11 were adopted wholesale** (0.12.6 never touched them, so the
mod's bytes are the answer), and **17 conflicted** — 43 conflict hunks resolved by hand. A
surviving anchor says the hook site still exists; it does not say the two sides are compatible.
Those 43 conflicts are exactly that gap.

### Conflicts worth recording

Most were "both sides added something here" and resolved as *both*, which `resolve-conflict.js`
does mechanically. These needed a decision:

| File | Resolution |
| --- | --- |
| `services/market/marketDaemonClient.js` | 0.12.6 annotates connect/compatibility failures; LU retries on a lost SQLite write lock. Connect and compatibility stay **outside** the retry — they are terminal, and `database is locked` only ever comes back from `_sendRequest`. |
| `gameStore/index.js` | 0.12.6 rewrote the same flush/shutdown subsystem LU extends. LU's four new functions kept; `flushTable`'s head is LU's (suspension check, structured returns, `dirty.delete` deferred until after the prerequisite check — which is what the already-merged body expects) with 0.12.6's debounce-timer cancel folded in. |
| `gameStore/index.js` shutdown | 0.12.6 latches `shutdownFlushResult` and never resets `shutdownInProgress`; LU resets it unconditionally so a flush can be retried. Resolved as: reset **only when the flush did not succeed** — precisely LU's stated rationale (a *rejected prerequisite* is retryable) without re-flushing after a successful shutdown. |
| `gameStore/index.js` mutation bump | LU's `bumpTableMutationRevision` sits **outside** 0.12.6's transient-write guard: a transient write is still a mutation to LU's revision watchers, it just must not mark the table dirty. |
| `services/drone/droneRuntime.js` | Two **false alignments** — diff3 matched 0.12.6's new `droneCruiseCanHoldStation` against LU's edit to `persistDroneEntityState`, and 0.12.6's `buildDroneRecoveryItemPatch` refactor against LU's new `spawnTransientNpcDroneWing`. Both re-placed at their real sites; LU's copy of `recallDronesToBay` in the second hunk is byte-identical to the 3.1 baseline (verified) and was discarded as context. |
| `services/drone/droneRuntime.js` combat gate | 0.12.6's `!usesManualEngagePlan` gate stays outermost; LU's `!governedTransientNpcAssignment` wraps only the companion-permission call. |
| `space/runtime.js` effect resolution | LU factored activation-effect resolution into `resolveGenericModuleActivationEffect`; 0.12.6 instead extended the inline path with synthetic-NPC-hull binding the helper knows nothing about. Call site stays 0.12.6; the helper is kept because it is still exported as `resolveGenericModuleActivationEffectForTesting` and exercised by `verifyLivingUniversePhysicalBehavior.js`. |
| `tools/market-seed/src/main.rs` | 0.12.6 kept `stations.sort_by_key(...)`, but LU renamed the parsed vector to `topology_stations` and only derives `stations` from it further down. Keeping 0.12.6's line would have sorted a binding not yet in scope, so LU's two sorts win. |
| `market-common/src/lib.rs` | 0.12.6 reindented the crate 2-space → 4-space; LU appended fields and structs. Verified LU's side is a pure append after the baseline lines, then reindented the appended lines to match. |
| `wormholes/wormholeRuntimeState.js` | `WORMHOLE_RUNTIME_VERSION`: 3.1 = 3, 0.12.6 = 4, LU = 5. This tree carries **both** sets of schema changes, so it is neither — bumped to **6** to invalidate persisted state written by a stock 0.12.6 or an unported LU. No test pins the value; the one consumer reads the exported constant. |
| `space/npc/npcEntityEwarCatalog.js` | The single true no-op: 0.12.6 independently made LU's one-line fix (`entitycapacitatordrain` → `entityenergyneutralizerfalloff`). |

Two of step 3's own checks turned out too weak: the line-ending check compared *dominant*
conventions and missed a whole class of damage, and nothing looked for duplicate object keys. Both
are covered below.

## Step 4 — the nine JS files with lost anchors

The metric said 23 lost anchors across 10 files. What it actually cost:

| File | Lost / hooks | How it merged | Real work |
| --- | --- | --- | --- |
| `services/market/marketProxyService.js` | 8 / 30 | by hand | the function was restructured into sagas |
| `wormholes/wormholeRuntime.js` | 4 / 49 | diff3, 8 conflicts | the hook site was deleted outright |
| `gameStore/sqliteStore.js` | 3 / 8 | diff3, 1 false alignment | trivial once re-placed |
| `corporation/corporationRuntimeState.js` | 2 / 16 | patch, 1 reject | one field, mechanical |
| `services/mining/miningNpcOperations.js` | 1 / 85 | patch, 8 rejects | one real anchor, seven signature changes |
| `services/character/characterState.js` | 1 / 39 | patch, 2 rejects | added parameters, mechanical |
| `services/corporation/corpRegistryRuntime.js` | 1 / 51 | patch, 2 rejects | one hunk subsumed, one behaviour reconciled |
| `_secondary/image/imageRequestResolver.js` | 1 / 2 | patch, 1 reject | a dropped require, mechanical |
| `network/tcp/index.js` | 1 / 4 | patch, 2 rejects | mechanical |

**The anchor count did not predict the work** — in either direction. `marketProxyService.js` ranked
hardest and is genuinely hard, but for a reason the metric cannot see: the mod's change to it is
only **180 diff lines** against 0.12.3.1 while 0.12.6 rewrote **3,794**. `miningNpcOperations.js`
at 1 lost anchor took the most hand work of any file, because the mod grows it from 3,121 to 9,531
lines and diff3 could not align it: **15 conflicts, most of them false alignments** between the
mod's new managed-defense functions and 0.12.6's edits to unrelated ones. The worst was
`buildFleetMineableClaimCounts`, which the mod merely **moved** and 0.12.6 **edited in place**
(`getMiningFleetsForSystem(scene && scene.systemID)` → `getMiningFleetsForScene(scene)`) — neither
side was a correct resolution.

`patch-modified.js` places each hunk by **context**, which survives both the move and 6,400 lines
of insertion drift: 31 of 39 hunks landed on that file at zero fuzz. Across the five files it was
used on, **43 of 63 hunks placed automatically, 20 rejected**.

### What the rejects actually were

Only **one** of the 20 was the lost anchor the metric flagged. The rest were 0.12.6 signature and
structure changes around a hook site that was otherwise fine:

| Where | What 0.12.6 changed |
| --- | --- |
| `characterState.js` | added an `options` parameter to `getCharacterRecord` / `updateCharacterRecord` |
| `imageRequestResolver.js` | dropped the `getFactionRecord` require the hook anchored on |
| `network/tcp/index.js` | added `startLifecycleScheduler()` to the wormhole warm block |
| `corporationRuntimeState.js` | added `authorityReceipts` to the same wallet literal |
| `miningNpcOperations.js` (5) | `sceneKey` / `sceneKind` / `instanceID` in the fleet record, `sceneDescriptor` in the spawn call, a dead cargo map, new exports |
| `corpRegistryRuntime.js` | stronger CEO validation, and a reordered require block |

The one true lost anchor: 0.12.6 re-keyed `startupKey` from `scene.systemID` to `sceneKey`, because
one numeric system can host several instanced scenes. The mod's new `operatorID` used the same
numeric key, so **it is re-keyed on `sceneKey` too** — leaving it numeric would let two scenes
sharing a host system release each other's managed resources.

### Hooks that had to be re-expressed, not re-placed

**`wormholeRuntime.js` — the estate ensure.** The mod ensures family-estate wormhole connections
from `tickScene`. 0.12.6 gutted `tickScene` to a single `syncSceneEntities` call and moved all
lifecycle work into the time-sliced `runLifecycleMaintenanceSlice` cycle (`statics`, `pairs`,
`polarizations`, `profiles`, `finish`). The ensure is global rather than per-scene, so it became a
new **`estate` phase** between `statics` and `pairs`, guarded by the mod's own
`familyEstateConnectionsNeedEnsure` and calling its `ensureFamilyEstateConnections`.
`ensureSystemStatics` keeps 0.12.6's per-slot row transactions and runs the estate ensure as a
second whole-table `mutateState` step; the mod's `universeSeededAtMs` precondition is dropped
because 0.12.6 deliberately removed it.

**`sqliteStore.js` — the pragma block.** diff3 matched 0.12.6's new
`normalizePersistenceOwnerFence` against the mod's edit to `init()`. Took 0.12.6's side and
re-placed the four tuning pragmas (`cache_size`, `mmap_size`, `wal_autocheckpoint`,
`journal_size_limit`) in the real `init()`, after `foreign_keys` and before the `_migrations` DDL —
the write path only, since 0.12.6's read-only mode returns before it and the mod has no such mode.
The `ROW_GROUPS` additions merged cleanly and are what `verifyXEveCore` and
`verifyLivingUniverseIncrementalPersistence` were blocked on.

**`marketProxyService.js` — living-economy procurement.** All of the mod's change lives in
`matchBuyOrdersForSeller`, and 0.12.6 split that into `buildPlayerBuyFillSaga` and
`buildSeedBuyFillSaga`, moving the inline item movement and wallet credit the edits anchored on.
Reconciled by intent: `orderSource` / `isLivingEconomyBuyOrder` / `npcCounterpartyOrder` replace the
plain `isSeedBuyOrder` test, and both `if (!isSeedBuyOrder)` gates become `!npcCounterpartyOrder`,
so a `living_economy` order takes the seed saga path. `validateProcurementFill` runs before
anything moves and bounds the fill; `settleProcurementFill` runs after the saga.

> The mod **also** called the daemon's `FillOrder` here, before touching the seller's items, so
> that `filled_quantity` was authoritative. 0.12.6's `executeSeedBuyFillSaga` reserves the items,
> calls `FillOrder` with an idempotency key, then consumes — the same guarantee, journaled and
> replay-safe. Calling it here as well would **double-fill the order**, so the saga owns the daemon
> call and only the validation is kept.

**`corpRegistryRuntime.js` — read-only synthetic employees.** The mod projects synthetic employees
into the corporation member list as a read-only view, and expects a governance mutation aimed at
one to be a harmless no-op — the client can see them, so it can click them. On 0.12.3.1 that was
free: `Handle_ExecuteActions` only logged a warning and `Handle_ResignFromCEO` had **no authority
check at all**. 0.12.6 hardened both. Resolved on both sides:

- Both handlers now no-op for a target that is a projected synthetic employee, and still throw
  `CrpAccessDenied` for a real non-member. This is the mod's own pattern — `_MoveShares` carries
  exactly this guard, applied straight from `patches/files/`.
- One mod hunk was **dropped**: its `if (!getCorporationMember(...)) return null;` in
  `Handle_ResignFromCEO` is subsumed by 0.12.6's stronger validation, which also rejects a deleted
  character and a member of another corporation. Keeping the mod's early return would have
  *bypassed* those checks.

### Three duplicate keys step 3 left behind

When 0.12.6 and the mod each added their **own version of the same thing** at the same spot,
resolving as "both" produces a duplicate JavaScript accepts silently — the later key wins.
`node --check` does not flag it, and neither does the import/export check, because the symbol
exists; it is just the wrong one.

| File | The duplicate |
| --- | --- |
| `space/worldData.js` | `celestialsById` shorthand listed twice in the returned index bundle |
| `gameStore/tableRepository.js` | 0.12.6's unguarded `flushTableAsync` plus the mod's guarded one |
| `services/structure/structureState.js` | 0.12.6's `normalizePersistedMoonID` plus the mod's copy |

The third turned `structureState.js` into a **second genuine no-op**: the mod's entire change to
that file is one line, and 0.12.6 independently added the same field under its own helper applying
the same rule. Removing the duplicate returned the file to stock, which is correct.
`check-dupe-keys.js` exists because of these and now reports none across all 186 patch `.js` files.

### An added file 0.12.6 rejects

`services/estate/familyEstateRuntime.js` needed a change despite being an *added* file. 0.12.6
introduced `services/structure/moonStructureBinding.js`, and `persistStructures` now runs
`validateBindingTransition` against it: a structure carrying a bare `moonID` with no canonical
binding fails as `MOON_STRUCTURE_BINDING_LEGACY_REQUIRES_MIGRATION`. The estate is a *damaged*
refinery whose moon extraction "awaits restoration", and nothing reads `structure.moonID` for it —
only `profile.moonID` — so the top-level key is dropped. `devFlags.moonID` is unchanged, and
restoring extraction would go through `structureState.bindStructureToMoon`, the sanctioned path.

This is the shape of the remaining risk: **the added files were dropped in byte-exact and never
reconciled against 0.12.6 at all.**

### Verified, for steps 3 and 4 together

`verify-merged.js` — 6 checks over all **66** modified files: all present, no conflict markers; all
186 patch `.js` pass `node --check`; **no file had its minority line endings flattened**;
**1,415 destructured imports across 520 modules all resolve to a real export** — the check that
catches a hook landing but calling something the other side renamed away; and 63 of 66 differ from
stock, the three that do not being recorded no-ops (`npcEntityEwarCatalog.js`, `structureState.js`,
and `config/index.js`, replaced by the step-1 schema module).

Plus `verify-patched.js <path>`, which checks every contiguous run of three or more added lines in
the mod's own diff against the merged file — what catches a hunk applied at the wrong anchor or a
hand placement that transcribed 20 of 24 lines. Every added block is present verbatim except the
four deliberately re-expressed, and four on the Rust side accounted for in step 5. **A run's-worth
of lines is the wrong granularity** for a reindent or a folded test module, which is why
`verify-rust.js` check E pins both sides' test names instead.

## Step 5 — the Rust market side

`externalservices/market-server/src/state.rs`, the last of the four `.rs` files the mod modifies.
The mod's change is **6 hunks, +624 / −34**, all seed-stock subsystem:

- two new runtime methods, `adjust_seed_stocks` (batch) and `get_seed_stocks`, which `rpc.rs` had
  been dispatching to since step 3 **against functions that did not exist**. Checked rather than
  assumed: restoring `state.rs` from the step-3 baseline and running `cargo check` gives three
  errors. **The crate did not compile between steps 3 and 5.**
- `adjust_seed_stock_in_db` split into a transaction-scoped `adjust_seed_stock_in_transaction`,
  which is where the mod's real work is: `adjustment_id` replay (return the original receipt, do
  not re-apply), `allow_create` / `create_only`, checked arithmetic in place of
  `unwrap_or(i64::MAX)`, an `initial_quantity` high-water mark, and a `seed_stock_adjustments`
  audit row.

### The 7,469-line drift figure was an artifact

`state.rs` was carried as "7.5k lines drift, unread" and ranked accordingly.

| Copy | Lines | Endings |
| --- | ---: | --- |
| 0.12.3.1 baseline | 3,534 | **pure CRLF** |
| 0.12.6 | 3,933 | **pure LF** |
| the mod | 4,124 | **pure CRLF** |

A plain `diff` therefore reports one hunk of `1,3534c1,3933` — every line changed. With
`--strip-trailing-cr` the real change is **13 hunks, +418 / −19**, none of it in the seed-stock
code the mod touches. This is also the file where `grep -c $'\r$'` lies: MSYS `grep` opens files in
text mode and reported 3,933 CRLF lines in a file that has none. **Count bytes.**

Because the two sides barely overlap, the merge produced **two conflicts**, not a reconstruction:

| Conflict | Resolution |
| --- | --- |
| the `market_common` import list | Union. 0.12.6 adds `try_decode_seed_sell_order_id`; the mod adds `AdjustSeedStocksRequest`, `GetSeedStocksRequest`, `SeedStockRow`. Both sides reflowed the whole list, so diff3 could not see they are disjoint. |
| the trailing `#[cfg(test)] mod tests` | **Both sides append one.** Folded into a single module: 0.12.6's keeps its position and header, and the mod's four tests go inside it. |

Full accounting: **the merge adds 619 of the mod's 624 lines and adds nothing the mod does not.**
The five it drops are exactly the folded module's wrapper. `state.rs` must stay **pure LF** — both
other inputs are CRLF, and a merge in the wrong convention would rewrite all 3,933 lines and bury
the real 653-line diff inside a 4,500-line one. `verify-rust.js` check B rejects a flipped dominant
convention outright, because the minority-line rule cannot see it in a file with no minority.

### What compiling for the first time found

Nothing had ever built the Rust half of this port. The moment `cargo check --all-targets` did, it
found a **step-3 defect invisible for two steps**: `tools/market-seed/src/main.rs` carried **two
`#[cfg(test)] mod tests` blocks**, one from each side, and the mod's called
`build_region_seed_plans` — a function 0.12.6 **deleted** when it replaced region-plan seeding with
station-id chunks:

| 0.12.3.1 and the mod | 0.12.6 |
| --- | --- |
| `build_region_seed_plans(&input) -> Vec<RegionSeedPlan>` | `build_station_seed_chunks(&input.stations, type_count, target_rows)` |
| `materialize_seed_stock(.., region_plans, ..)` | `materialize_seed_stock(.., station_chunks, ..)`, `WHERE station_id BETWEEN ?6 AND ?7` |
| priced from `market_types` inline | priced from a `seed_pricing_types` temp table built by `prepare_seed_pricing_types` |

Step 3 took 0.12.6's production side, which is correct, and left the mod's test calling the old
API. **Only the test target sees any of this** — a bare `cargo check` is green on a file that
cannot build its own tests.

Reconciled by intent: three lines of the mod's 120-line block changed, **every assertion untouched,
and it passes**. That is the finding worth keeping — `input.stations` is still the selected scope
under 0.12.6's chunk model, so
`scoped_seed_keeps_unselected_station_topology_without_stocking_it` still proves exactly what the
mod wrote it to prove.

### Verified, and it runs

`verify-rust.js` — 12 checks: all four `.rs` present, marker-free and differing from stock; no
flipped or flattened endings; `rustfmt --check` clean on all four (both upstreams are
rustfmt-clean at defaults, so drift means an unformatted hand edit); `cargo check --all-targets`
warning-free; both sides' tests pinned by name and passing; and `market-seederv2` / `market-seederv3`
still building against the mod's rewritten `market-common`. **204 tests across five crates, 0
failures** (`market-server` 9, `market-common` 3, `market-seed` 2, `market-seederv2` 3,
`market-seederv3` 187). The three negative cases were checked rather than assumed: renaming one of
the mod's tests, mis-formatting one line, and rewriting `state.rs` as CRLF each fail the script on
the check that should catch it.

The compiler does not prove the daemon serves the mod's RPCs. `verifyLivingEconomy.js` does, and it
had been failing as ENV since the suite first ran. The ported seeder builds a Jita-only market in
**1.9 s** (18 stations, 19,352 market types, 348,336 seed rows, 133 MB) and writes all **5,210**
topology stations — the mod's scoped-seeding behaviour on real data rather than in a unit test. The
ported daemon opens it and the verifier passes:

```json
"market": { "stationID": 60003760, "typeID": 34,
            "startingQuantity": 9999999, "reservedQuantity": 9999998,
            "duplicateApplied": false,   "restoredQuantity": 9999999 }
```

That is `GetSeedStocks` and `AdjustSeedStock` over the wire: the delta applies once, the replay of
the same `adjustment_id` returns the original receipt without re-applying, and the refund restores
it. The mod's replay semantics, end to end, through the merged Rust.

## Line endings, in this port specifically

The general rule is in [LINE-ENDINGS.md](docs/LINE-ENDINGS.md). What
happened here:

`merge-modified.js` normalizes the three inputs to LF and rewrites the result in the target file's
**dominant** convention. For a file that is 55,100 CRLF of 55,133 that is harmless; for anything
genuinely mixed it flattens the minority everywhere. It did, in **21 of the 66** modified files:
`server/index.js` lost all 55 of its LF lines, `gameStore/index.js` all 912,
`chat/chatCommands.js` all 248. `sqliteStore.js` is the extreme — 559 CRLF of 1,630 lines, so
"dominant" is LF and the merge flipped all 559, turning a 38-line change into a **1,135-line diff**.

Two earlier bugs preceded that one, both caught by verification rather than by reading: conflicted
output written to a scratch directory *already in the target EOL* and then converted a second time
on copy, turning every `CR LF` into `CR CR LF` across 8 files; and `eolOf` calling a file CRLF only
if *every* newline was one, so `space/runtime.js`'s 33 stray LF lines classified it LF and rewrote
all 55,100.

`restore-eol.js` repairs a file by putting each unchanged line's original ending back. Alignment
comes from **GNU diff at zero context** — everything outside a hunk maps one-to-one in order, so
each surviving line's origin is known exactly. (An LCS did this at first and was both ambiguous on
repeated lines and quadratic: it could not size `space/runtime.js`, 54,884 by 55,737, at all.)
`patch-modified.js` and `place-hunk.js` both run it over their own output automatically.

All 66 files are now at or above their baseline minority count, except five where the merge
genuinely **replaced** minority-ending lines — `marketDaemonClient.js` loses 14 of 155 to step 3's
connect/retry rework, the other four lose 1 to 8. Each was checked line by line; none is damage.

> **Do not run `restore-eol.js` as a blanket sweep** over files that were not damaged. Nothing good
> comes of it, and while the LCS version was in use it actively made things worse.

## Four 0.12.6 behaviours the mod's suite predates

None is a merge defect, and none is fixed by touching ported logic. They are the same family as the
`world` owner role: 0.12.6 changed something underneath a suite written for 0.12.3.1.

**The persistence worker flipped default.** 0.12.3.1 is default-**off**
(`process.env.EVEJS_PERSISTENCE_WORKER === "1"`); 0.12.6 is default-**on** (`!== "0"`). With the
worker on, a flush leaves an unacknowledged in-flight operation and the next is single-flighted,
returning `blocked` / `pendingDirty`. These scripts drive persistence synchronously on a **fake
clock**, so the mod's stall detector saw 6,000 ms elapse with no acknowledgment possible and
hard-failed with `X_EVE_DURABLE_HANDOFF_STALLED`. `run-verify.js` restores the 0.12.3.1 default,
which three of the mod's own scripts already set for themselves. **The suite therefore does not
exercise the worker handoff path.**

**The durable owner lease outlives the connection.** `verifyLivingUniverseIncrementalPersistence`
hands its store to a child process. Closing sqlite does not release the 30 s `world` lease, and a
production owner role **waits** for a live lease rather than failing, so the child blocked until
expiry and the script's own 30 s `spawnSync` timeout killed it — surfacing as `status: null` with
no output, which looks like nothing at all. `closeStore()` now releases the fence first.

**`enqueuePersistenceOperation` gained a fourth argument.** The same script spies on it and
forwarded three parameters by name, dropping the `ownerFence` 0.12.6 added, so every write through
the spy fell back to `ensureStandalonePersistenceOwner` — which refuses the configured store. It
now forwards whatever it is called with.

**`beforeExit` runs a shutdown the scripts already did.** Five scripts passed and then reported exit
code 1: 0.12.6 added a `beforeExit` hook running `gameStore.shutdown()`, which finds the handle the
script already closed and dies on *"sqliteStore.init(dbPath) must be called before use"*. The hook
honours `Symbol.for("evejs.testStore.cleanupHooksInstalled")` for exactly this case, and the mod's
own `verifyLivingUniverseIncrementalPersistence` already set it. The other five now do too — fixed
at the source rather than classified away, so `xeve-patch verify --tests` benefits as well.

## A mod defect the client found: the bounty payload shape

Not a port defect, and no verifier found it. The client did, four times in five seconds, on grid
load in Jita:

```
EXCEPTION #3583 ... TypeError: 'int' object is not iterable
  /eve/client/script/ui/shared/bountySvc.py(320) FetchBountiesAndKillRightsFromServer
  /eve/client/script/ui/shared/bountySvc.py(207) _DoBallsAdded
```

Line 320 is the cache write, and it unpacks pairs:

```python
myKillRights, (bounties, killRights) = uthread.parallel([...])
bountyUtil.CacheBounties(self.bounties, [bounty for targetID, bounty in bounties])
```

`buildBountyEntry` returns a `[targetID, payload]` pair and stock wraps the pairs in `buildList`,
which that comprehension unpacks. Living Universe's entire change to `bountyProxyService.js` is to
wrap them in `buildDict` instead, on both `Handle_GetBounties` and `Handle_GetBountiesAndKillRights`.
Iterating a Python dict yields its **keys**, so the client tries to unpack an int and throws. It
throws on every ball added to the grid, forever, because the throw lands before `CacheBounties` and
`CacheKillRights` run. Nothing is ever cached, so bounty and kill-right state on grid never works.

**The change is the mod's own, not a merge artifact.** The ported file's diff against stock 0.12.6 is
character-identical to the mod's diff against its 0.12.3.1 baseline, `buildBountyEntry` is unchanged
between the two baselines, and `encodeDict` is identical in both, so a stock 0.12.3.1 + LU 0.3.0
install throws it too. The mod's own `verifyLivingUniversePilots.js` asserts
`bountyResult.type === "dict"`, which is why 53 scripts had no opinion: the suite tests the shape the
mod intended, never the shape the client parses. `verify-patched.js` has no opinion either, because
all three of the mod's hunks here are single lines, below its 3-line floor.

**`bountyProxyService.js` is reverted to stock 0.12.6 bytes**, all three hunks including the
now-unused `buildDict` import, and the assertion moved to `"list"` / `.items`. Reverting the whole
file rather than the two calls drops it out of the port's modified set, so it costs nothing at the
next release; `verify-merged.js` check E carries it as a known no-op with the reason, and 62 of 66
modified files now differ from stock.

The stock handler has a second problem, recorded here first as "silent rather than fatal, and
unfixed". **It was neither, and it is fixed now.** A Python `set` reduces to `(set, (items,))`, so
the client's `bountiesToFetch` reaches the decoder as a `PyObjectEx` carrying its ids in the
**header**; `collectRequestedIds` walked only the objectex list section, which is empty, so
`extractIdList` returned nothing and `resolveRequestedBountyIds` fell back to
`buildKnownBountyOwnerIds(session)` — every known owner instead of the ones asked for.

That fallback happens to contain a real player's id, which is why it read as silent. It does not
contain a Living Universe bot pilot's, and `bountySvc.GetBounty` indexes the reply by id without
checking, so selecting any bot ship threw `KeyError` inside `SelectedItemWnd.UpdateAll` — before the
icon, before the action buttons, and before the panel armed its 500 ms refresh timer. The panel
showed a name and a distance and then ignored every later selection. Seen live on 2026-08-28 in
Jita; the client's own stack traces are in `server/logs/server.log` under `SendClientStackTraceAlert`.

`collectRequestedIds` now walks the objectex header as well as its list, and reads `tuple` the same
way it reads `list` and `set`; a non-empty request that decodes to no ids warns instead of silently
answering with the board. `server/tests/bountyProxyRequestedIds.test.js` pins one row per requested
id across all four shapes. **This puts `bountyProxyService.js` back into the port's modified set**,
so the next release hand-merges it; `verify-merged.js` check E stays green either way.

## The nine deliberately edited added files

Step 2 dropped all 136 in byte-exact. Nine no longer match their manifest SHA-256, each for a
reason above. `verify-added.js` check A carries the list with its rationale and fails on any
**other** drift, as well as on a listed edit that has silently reverted.

| Added file | Why |
| --- | --- |
| `familyEstateRuntime.js` | the legacy `moonID` rejection |
| `verifyLivingUniverseIncrementalPersistence.js` | `ownerFence` forwarding, and the lease release |
| `verifyCorporationSyntheticEmployeeProjection.js` | tolerates `CrpAccessDenied` |
| `verifyFamilyEstateClaim.js` | `cleanupHooksInstalled` |
| `verifyFamilyEstateProjects.js` | `cleanupHooksInstalled` |
| `verifyFamilyEstatePrologue.js` | `cleanupHooksInstalled` |
| `verifyFamilyEstateWormholeSignatures.js` | `cleanupHooksInstalled` |
| `verifyLiveEventsCore.js` | `cleanupHooksInstalled` |
| `verifyLivingUniversePilots.js` | the bounty payload shape, above |

One of these edits the **oracle**, which deserves saying plainly.
`verifyCorporationSyntheticEmployeeProjection` called three mutation handlers bare and then asserted
nothing had changed. Its session is a plain member of a static NPC corporation, so 0.12.6 correctly
denies `ResignFromCEO` regardless of the target. The calls are now wrapped to accept either outcome
— ignored or refused — and **every assertion is kept**. Refusal satisfies the invariant at least as
strongly as ignoring did.

## The metric correction

`anchors.js` had a bug, and the headline moved from **83 lost anchors to 44**, zero-loss files from
**34 to 55 of 66**. It took the last three *substantial* context lines and matched them against the
0.12.6 file, and (1) scored a hunk with **no** substantial context as "lost" — precisely the case
where nothing can be concluded — while (2) capping context at the four lines `diff -U4` prints, so
for a hook just after a closing brace all four were punctuation and case 1 fired constantly.

The fix reads real context out of the 0.12.3.1 file at the hunk's own line number and walks
backwards until it has three substantial lines. Hunk boundaries stay on `-U4`, so the 610 total is
unchanged and old and new numbers are comparable. **287 of the 610** hunks needed the widening.

The bug is provable rather than a judgement call: 11 of the 66 files are **byte-identical** between
3.1 and 0.12.6, so every one of their anchors must survive by construction — and the old script
reported 7 lost across them. `anchors.js` now asserts that invariant on every run, plus that the
three buckets sum to 610.

| Measure | Was | Now |
| --- | ---: | ---: |
| LU hook sites across the 66 modified files | 610 | 610 |
| Exact anchor in 0.12.6 | 220 | 255 |
| Partial anchor | 307 | 311 |
| **Anchor lost** | **83 (13.6%)** | **44 (7.2%)** |
| Modified files with zero lost anchors | 34 | **55** |

**Then the corrected metric turned out not to rank the work either.** Six of the nine step-4 files
were mechanical regardless of score; the file with the worst merge scored 1. What predicts cost is
whether the surrounding **structure** survived and how much the mod **inserts**. Treat the anchor
count as a census of hook sites, never as an estimate — the reasoning is carried forward in
[PORTING.md](docs/PORTING.md#measure-the-hook-sites-then-ignore-the-ranking).

## Tooling

`tools/xeve-port/` — analysis, merge and verification scripts, kept so every measurement is
reproducible and every step re-runnable against a future baseline. Indexed with what each is for in
[PORTING.md](docs/PORTING.md#tooling-index).

Two port-specific notes: all of them take **absolute paths as constants at the top of the file**,
and nine hardcode this tree's path — make them path-relative before cloning the tree for any
sandbox work. `wire-config.js` is a one-shot record of the eight config wiring edits and asserts
each match is unique, so re-running against an already-wired tree fails loudly rather than
double-applying.

## Native removal fences with transient projections — October 2026

`server/src/gameStore/index.js` retains localized SQLite dirty-row diffs when transient markers
exist. Previously every safe-return removal cloned the native table and serialized all unrelated
live transient ships before excluding them, then performed a full diff. The generic stock-owned
`gameStore/transientRows.js` helper resolves exclusions within one stored row; marker changes
update its derived index and localized dirty keys at the existing marker-mutation anchors.
Root/group writes remain full diffs. Keep the original transaction/outbox/owner fences when
porting this change; transient exclusion is an optimization inside their existing durability
contract, and stock code has no Living Universe dependency. The two permanent regression files
are `gameStoreTransientRows.test.js` and `nativeSafeReturnRemovalCost.test.js`; conservation and
cold-reader checks accompany the zero-unrelated-row serialization assertion. Measurements and
the safe-return sequence are in [the persistence guide](docs/LIVING-ECONOMY-PERSISTENCE.md#capsuleer-recovery-records).

## Current actor profiles at group materialization — October 2026

`nativeNpcService.spawnNativeNpcGroupInSystem` accepts optional indexed
`profileIDOverrides`. Its small anchored insertion calls the dependency-injected
`_secondary/npcGroupProfiles.js` factory to replace definitions with exact authored
profiles after group selection. Group identity, member count, placement and all
indexed identity/cargo overrides retain the existing batch path; missing profiles
or a different roster length refuse the spawn. Calls without the option retain
stock behavior. Living Universe supplies its current sortie profiles so an issued
tier hull or replacement cannot materialize from the original group's old fit.
Keep this insertion with the recovery world's ordinary-departure regression.

## Save layer, 261126.2 port (P2a): refused rows

LU's direct lane (the default) is STRICT: a row the schema refuses fails its whole batch, the lane holds, and the
error line names table, row key and schema error (one line per table + error); the table appears on the NOT SAVING
health line and the Monitor field. The outbox lane (EVEJS_PERSISTENCE_WORKER=0, EVEJS_PERSISTENCE_DIRECT=0 or the
legacy recovery of an upgrade boot) keeps stock's set-aside BY DESIGN: the batch is retried row by row, a loud error
is logged per refused row and the row is kept in `_persistence_rejected_rows`. Reason for the split: an LU split save
is rows + manifest and a partial write is refused as torn at boot, so the strict lane never half-commits.

## Skill-state commit, 261126.2 port (exports check, F1): ordered per-table batches, not one atomic batch

Stock `flushTablesAsync([skills, characters, skillQueues])` (skillQueueRuntime.commitDurableSkillState) is ONE `submitDeferred` batch.
LU's direct lane has no multi-table atomic submit (`submitDirect` = one table per worker transaction, persistenceWorker.js:1456; stock's
`submitDeferred` path is merged but unwired: it needs finishDeferredFlush/deferredReceipts plumbing and a cross-lane design). The port keeps
LU's lane and makes any crash PREFIX safe instead: DURABLE_SKILL_TABLES = skills (trained result), characters (history), skillQueues (the entry that
produced it). A prefix {skills} or {skills,characters} repairs on load (settleQueueTraining drops a queue entry whose skill is already satisfied,
no second grant); the stock order could persist the shifted queue WITHOUT the skill = a completed skill lost.
Known limits, accepted for the port:
- `flushTablesAsync` re-arms a blocked table and orders the later tables' DEBOUNCE TIMERS after it (gameStore/index.js flushOrderedAfter,
  runFlushTimer). The wait is bounded at 30 s: if the source is slow (not failed) for longer, a later table may commit ahead of it. A FAILED source
  already holds the lane's FIFO.
- Forced and shutdown flushes are never refused. The shutdown flush (flushAllSync, which flushDirtyTablesForShutdown calls: index.js:3654-3661, ownerProcessShutdown.js:71) honours the same order for these three tables only:
  registerTableFlushOrder pairs (skillQueueRuntime registers DURABLE_SKILL_TABLES) move a source before its sink, every other table keeps
  its dirty-insertion order. It is synchronous, one table at a time; a crash inside that loop can still persist a prefix of the list.
- Not covered by a stock-style all-or-nothing replay. For a durable ack use `flushTableDurable` per table.

## B-b: startup wallet-authority preflight waits for a slow first save (blocker 11)
- `productionWalletAuthorityRuntime.start()` calls `flushAllSync({ retryBudgetMs, retryLabel })`: a boot-time save that outlasts the 5 s per-wait sync fence is retried by the shutdown flush's machinery (`shutdownCommit.retryFailedTables`) for up to `EVEJS_STARTUP_FLUSH_RETRY_MS` (default 300000; 0 = old behaviour). One line per round: `[Startup] preflight flush retry K: waiting on <table>, N s elapsed`; a total line `[Startup] preflight flush took N s (...)` when it took >= 1 s.
- The budget is STARTUP-ONLY. In-game sync fences keep the 5 s deadline (`SYNC_WAIT_DEADLINE_MS`, persistenceWorker.js). A save that never lands inside the budget still fails startup (WALLET_AUTHORITY_PREFLIGHT_FLUSH_FAILED) and the authority is not enabled.
- Why: the startup belt reset (bootstrap.js, `asteroidBeltStartupReset`) restores depleted rocks in every mined system; the preflight flush rewrites those rows (G1-B filled store: 187 systems / 196,174 rocks, 3.1 MB, 14 s on a quiet disk). The digest fill cannot skip them: they really changed.
- Not progress-aware: a worker inside one transaction reports nothing, and the main thread cannot read the worker's phase. Follow-up (mining builder): persist a reset epoch instead of rewriting each depleted rock row, or flush after boot.
