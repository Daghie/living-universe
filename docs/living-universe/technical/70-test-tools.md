# Test tools and Gridcheck: technical reference

For agents only; this area has no guide page. Full file list: [file index](90-file-index.md).

- **Baseline:** b4252629, plus the separate Gridcheck repo at its HEAD, listed in the index as `gridcheck/<path>`. Settings defaults on this page were re-checked against bundle 27 (`696a1919`) on 18 Nov 2026.
- **Source:** report by LU Test Tools Docs (5bf5a535), a read-only copy, 6 Nov 2026. Reviewed by the Documentation Orchestrator by section skim only: **no claim-by-claim sample was taken for this page**, so treat its values as specialist-reported.
- **Rule:** test rulings belong to LU Test Orchestrator. Nothing here authorises running a test.

## Second-pass corrections and additions

From the second-pass audits (`reports/second-pass/gap-a.md`, `gap-b.md`, `gap-c.md`), re-checked against the code at b4252629. The first-pass report below is unchanged; where this section disagrees with it, this section wins. Fold-in table: `reports/second-pass/fold-in.md`.

| Topic | Addition or correction | file:line |
| --- | --- | --- |
| Page line 44 (durable fence queue) | `EVEJS_DURABLE_FENCE_QUEUE=0` is at `quiet.env:29` and `world.env:77`, not `:26` and `:74`. | `server/tests/quiet.env:29`; `server/tests/world.env:77` |
| Page line 43 (logging, mutation detector, doctrine cache) | `EVEJS_LOG_LEVEL=0` is `quiet.env:16` and `world.env:64`; `EVEJS_GAMESTORE_MUTATION_DETECTOR=1` is `quiet.env:19` and `world.env:67`; `EVEJS_TEST_DOCTRINE_CACHE=1` is `quiet.env:24` and `world.env:72`. The report cited only `quiet.env:16` and `world.env:64` for all three. | `server/tests/quiet.env:16,19,24`; `server/tests/world.env:64,67,72` |
| Page line 45 | `EVEJS_TEST_WORLD=1` at `world.env:59` is correct. | `server/tests/world.env:59` |
| Sampling | The second pass sampled 21 claims of this page (node >= 24, mode auto, bridge 26052, port block 30000/20/800, watch 600 s/3600, maxConcurrent 4, budget 3000, grace 5 s, diverge 5 km/2/3 s, positions 10 s/1,000 km/150, settle 30 s/20 s/20 km, profile 50/5, lane env, retry 5, child 120 s, memory-watch 10 s/10 min and others). The two line-cite errors above were the only wrong ones, so the "no claim-by-claim sample" note at the top no longer applies to those values. | `reports/second-pass/gap-c.md` |

## Test-only environment variables (bundle 24)

| Topic | Fact | file |
| --- | --- | --- |
| One gate | `readTestOnlyEnv(name, { parse })` honours a test-only variable only in a source checkout: a real `.git` at the repository root (a directory holding `HEAD`, or a worktree file whose `gitdir:` target holds `HEAD`). A player install has none: the variable is refused with one WARN and the real behaviour stays. These are never config keys, so no profile can carry them. | `server/src/_secondary/testOnlyEnv.js`; `server/tests/testOnlyEnv.test.js` |
| Short order durations | `EVEJS_LIVING_ECONOMY_ORDER_DURATION_TEST_MINUTES` (1-1440) shortens the faction order clock for expiry runs. | `server/src/_secondary/factionMarkets/orderDuration.js`; `server/tests/factionOrderExpiryStagger.test.js` |
| Faster datacore accrual | `EVEJS_LIVING_ECONOMY_DATACORE_ACCRUAL_TEST_MULTIPLIER` (whole number 1-1000) makes the datacore lane accrue N times faster through the same review, bills-first order and lot credits; unset = 1, no log. | `server/src/_secondary/exoticMaterials/exoticPolicy.js`; `server/tests/exoticDatacoreTestAccrual.test.js` |

## Evidence for the guide page

Evidence actually read:

- `gridcheck/core/actions.js:17`, `gridcheck/core/capabilities.js:31`: player actions use existing gateway service calls.
- `gridcheck/scenarios/loadout-npc-fight.json:4`: concrete flight, weapon and drone sequence.
- `gridcheck/bridge/watch.js:290`, `gridcheck/bridge/watch.js:350`, `gridcheck/bridge/watch.js:455`: grid changes, wreck-based destruction inference and damage bands.
- `gridcheck/bridge/watch.js:776`, `gridcheck/bridge/watch.js:845`, `gridcheck/core/scenario.js:1278`, `gridcheck/core/scenario.js:1298`: quiet sampling, bounded waiting and incomplete-watch handling.

## Freight restart child heaps

`livingFullFreightRestartWorld.test.js` and `livingFreightPickupLoadsWorld.test.js`
use a 1536 MiB child heap, independently of the parent process's heap setting.
Measured child peaks after GC on 10 Nov 2026 were 1155.7 and 1132.0 MiB;
25% headroom rounded up to 256 MiB gives 1536 MiB for each fixture.
Warm and cold children run consecutively. The freight assertions are unchanged.

## 3. Settings and limits.

Values below are the effective committed defaults for the named invocation with no overriding environment or per-run options. Actual installed settings and environment are unverified. These are harness settings, not schema defaults for normal LU play.

| Plain meaning | Setting key or constant | Value in inspected source | Evidence |
| --- | --- | --- | --- |
| Required runtime | Gridcheck `engines.node` | Node >=24 | `gridcheck/package.json:8` |
| Default server ownership mode | `mode` / `DEFAULT_MODE` | `auto`: attach if up, otherwise manage | `gridcheck/core/treeConfig.js:11`, `gridcheck/core/treeConfig.js:33` |
| Bridge opt-in | `EVEJS_AGENT_BRIDGE` | Explicit true/false values win; otherwise enabled by a parsed tree config | `gridcheck/bridge/entry.js:43`, `gridcheck/bridge/entry.js:265` |
| Bridge address | `LOOPBACK_HOST`, fallback `DEFAULT_PORT` | `127.0.0.1`; fallback TCP 26052. Valid `EVEJS_AGENT_BRIDGE_PORT` wins; managed runs allocate a block | `gridcheck/bridge/http.js:13`, `gridcheck/bridge/entry.js:37`, `gridcheck/bridge/entry.js:73`, `gridcheck/core/ports.js:26` |
| Managed listener allocation | `BLOCK_BASE`, `BLOCK_SIZE`, `SLOT_COUNT` | Base 30000; 20 ports per block; 800 slots. `GRIDCHECK_PORT_SLOT` accepts 0–799; otherwise path hash selects slot | `gridcheck/core/ports.js:12`, `gridcheck/core/ports.js:60` |
| Ordinary watch duration | CLI `--for`; bridge `forSeconds` | Default 600 s; bridge accepts 1–3600 s | `gridcheck/bin/gridcheck.js:1393`, `gridcheck/bridge/routes.js:154`, `gridcheck/bridge/watch.js:531` |
| Grid sampling | `watch.every` / `everySeconds` | Default 2 s; accepted 0.5–60 s | `gridcheck/core/scenario.js:321`, `gridcheck/core/scenario.js:331`, `gridcheck/bridge/routes.js:155` |
| Broader LU context sampling | `watch.offgridEvery` | Scenario default 5 s; bridge default max(5 s, grid period); bridge accepts 0.5–60 s | `gridcheck/core/scenario.js:321`, `gridcheck/bridge/routes.js:157`, `gridcheck/bridge/watch.js:531` |
| Concurrent bridge watches | `LIMITS.maxConcurrent` | 4 watches per bridge | `gridcheck/bridge/watch.js:535`, `gridcheck/bridge/watch.js:680` |
| Scenario declared wait budget | `BUDGET_SECONDS` | 3000 s for accumulated setup waits/retries plus until timeout and grace; not a universal wall-time guarantee for arbitrary operations | `gridcheck/core/scenario.js:39`, `gridcheck/core/scenario.js:387`, `gridcheck/core/scenario.js:882`, `gridcheck/core/scenario.js:911` |
| Stop/grace defaults | `until.from`, `grace`, `DEFAULT_GRACE_MIN_SECONDS` | Stop matches after setup by default; grace defaults 0 s. Requested grace has a default minimum min(5 s, grace) | `gridcheck/core/scenario.js:53`, `gridcheck/core/scenario.js:849`, `gridcheck/core/scenario.js:867` |
| Scenario client-model mode | `watch.client` | `diverge`; ordinary bridge watch defaults `all` | `gridcheck/core/scenario.js:321`, `gridcheck/bridge/routes.js:169` |
| Divergence sensitivity | `DIVERGE_DEFAULTS` | Position threshold 5000 m; persistent mismatches need 2 samples and 3000 ms settling | `gridcheck/bridge/destiny.js:39` |
| Tactical position retention | `POSITIONS` | On grid events, or on the next sample after 10000 ms while in space; 1000000 m radius; at most 150 balls per frame | `gridcheck/bridge/watch.js:33`, `gridcheck/bridge/watch.js:176`, `gridcheck/bridge/watch.js:794` |
| Delayed arrival/kill evidence | `WARP_IN_SETTLE_MS`, `KILLMAIL_WAIT_MS`, `WRECK_MATCH_METERS` | Arrival settles up to 30000 ms; killmail lookup up to 20000 ms; wreck pairing within 20000 m | `gridcheck/bridge/watch.js:25`, `gridcheck/bridge/watch.js:350`, `gridcheck/bridge/watch.js:415`, `gridcheck/bridge/watch.js:789` |
| Performance scenarios | `PROFILE_EVERY_TICKS`, `PERF_EVERY_SECONDS` | 50 ticks per requested profile window; 5 s default PERF windows. Profiling is off unless requested | `gridcheck/core/scenario.js:46`, `gridcheck/core/scenario.js:221`, `gridcheck/core/scenario.js:319` |
| Restored LU clock | LU plugin `realClock` | Scenario default true for restored worlds: offset 0 ms. Fresh worlds do not use this restore option | `gridcheck/plugins/lu/tool/index.js:130`, `gridcheck/core/scenario.js:248`, `gridcheck/plugins/lu/tool/world.js:60` |
| LU time acceleration | `livingSimWarp.LIMITS` | Default step 1000 ms; accepted 100–10000 ms; default slice 50 ms; max request 7 days of simulated time. Requires e2e marker and no scene sessions | `server/src/space/npc/ambientTraffic/livingSimWarp.js:42`, `server/src/space/npc/ambientTraffic/livingSimWarp.js:202` |
| LU off-grid shortcut switches | `offgridTravel`, `offgridActivity` | Optional CLI/plugin values 1–100; absent by default. Smoke-only: they change timer ratios | `gridcheck/plugins/lu/tool/index.js:139`, `gridcheck/plugins/lu/tool/index.js:158` |
| Fast/world logging and write checks | lane env files | `EVEJS_LOG_LEVEL=0`; mutation detector=1; doctrine cache=1 | `server/tests/quiet.env:16`, `server/tests/world.env:64` |
| Durable fence queue in ordinary lanes | `EVEJS_DURABLE_FENCE_QUEUE` | 0 in both env files; queue-specific suites explicitly select 1 | `server/tests/quiet.env:26`, `server/tests/world.env:74`, `server/tests/helpers/testEnv.js:75`, `server/tests/helpers/testEnv.js:151` |
| Probe gank in ordinary lanes | `EVEJS_LIVING_UNIVERSE_GANK_ENABLED` | `false` in both env files (the schema default is false too), so no lane rolls a gank unless a test turns it on | `server/tests/quiet.env:32`, `server/tests/world.env:80` |
| World lane selection | `EVEJS_TEST_WORLD` | 1 in world.env; world linker is unavailable unless value is exactly 1 when imported | `server/tests/world.env:59`, `server/tests/helpers/referenceData.js:201` |
| World scheduling | `DEFAULT_PARALLEL_CONCURRENCY`, `TEST_TIMEOUT_MS` | Parallel default 4 files; positive integer `WORLD_LANE_CONCURRENCY` wins; per-test timeout 300000 ms; solo step concurrency 1 | `tools/world-lane.js:51`, `tools/world-lane.js:68`, `tools/world-lane.js:130`, `tools/world-lane.js:208` |
| Lane retry policy | `RETRY_LIMIT`, `TEST_LANE_RETRY` | Retry the failed subset once when at most 5 files failed, using the same step options. Disabled by env=0 or `--no-retry` | `tools/test-lanes.js:25`, `tools/test-lanes.js:42`, `tools/test-lanes.js:293`, `tools/test-lanes.js:339` |
| Synchronous child hang guard | `CHILD_TIMEOUT_MS` | 120000 ms where the helper is used | `server/tests/helpers/childTimeout.js:3` |
| Passive memory recorder | `intervalSeconds`, `warmupMinutes` | Poll default 10 s, minimum 5 s; trend startup exclusion 10 min; no duration limit unless requested | `tools/memory-watch.js:32`, `tools/memory-watch.js:42`, `tools/memory-watch.js:53`, `tools/memory-watch.js:308` |

Precedence matters:

- Gridcheck resolves its own `gridcheck.config.json`, then applies named `EVEJS_GAMESTORE_DATA_DIR`, `EVEJS_DATA_ROOT`, and `EVEJS_AGENT_BRIDGE_HANDSHAKE` overrides. These paths are separate from LU's play-profile settings. `gridcheck/core/treeConfig.js:248`, `gridcheck/core/treeConfig.js:270`.
- Lane env files supply defaults. The test preamble then explicitly overwrites subsystem gates according to its options, before any product import. Its lane switches are changed only when requested. `server/tests/helpers/testEnv.js:40`, `server/tests/helpers/testEnv.js:130`, `server/tests/helpers/testEnv.js:147`.
- The isolated PORT lane explicitly disables the persistence worker. A passing synchronous fixture does not prove asynchronous worker handoff. `docs/ISOLATED-VERIFICATION.md:91`.

## 4. Files.

| Job | Files/groups | What they do; data read or written |
| --- | --- | --- |
| Agent entry and installation | `gridcheck/bin/`; `gridcheck/core/launcher.js`, `setup.js`, `vendor.js`, `agents.js`, `treeConfig.js`, `treeState.js`, `ports.js` | CLI/MCP entry; select tree; vendor tool and loader shim; resolve modes, paths and listeners. Config, VENDOR.json hashes, session/run metadata and agent registration files. |
| Server observation/control | `gridcheck/bridge/` except viewer assets | Loopback HTTP; live-session lookup; gateway grid projection; slash and loadout operations; watches; optional client agent and performance sampler. The handshake contains credentials: describe its shape, never publish a real token. |
| Scenario language and results | `gridcheck/core/actions.js`, `conditions.js`, `expectations.js`, `scenario.js`, `timeline.js`, `frames.js`, `runs.js`, `format.js`, `perf.js` | JSON schema, targets, actions, event matching and reports. Writes copied `scenario.json`, `timeline.jsonl`, `result.json`, `report.md` and SVG frames. |
| Optional client evidence | `gridcheck/core/client*.js`; `gridcheck/bridge/client/`; `patches/client-agent.js` | Retail-client launch/control, UI snapshots, exceptions, screenshots, image/frame comparisons. This capability is distinct from the headless notification model. |
| Disposable worlds | `gridcheck/core/worlds.js`, `recipes.js`, `worlds/starter.recipe.json` | Saved `gamestore.sqlite`, `manifest.json`, optional `market.sqlite`, and `world.json`. Snapshot code uses read-only SQLite plus VACUUM INTO; restore replaces target files. Static reference data and content-pack files are outside the snapshot. |
| LU plugin | `gridcheck/plugins/lu/` | Joins visible NPCs to actor/flight/hunt state; observes incoming flights, hunts, engagements and losses; exposes triggers and clock/economy/warp routes through modApi. World hooks read/write `npcRuntimeState` row `livingSimClock`, including e2e marker and offset metadata. Economy runs write `economy.json` and `economy.md`. |
| Optional stock patches | `gridcheck/patches/`; `gridcheck/core/patches.js` | Anchored changes for branch labels, slash outcomes, XMPP ports and optional client login. Apply/revert checks byte identity. Definitions are not evidence that a target tree has them installed. |
| Human replay | `gridcheck/bridge/viewer/`; `gridcheck/bridge/viewer.js`; `gridcheck/gui/`; `gridcheck/core/gui.js`, `commandDocs.js`, `previewSummary.js` | Standalone tactical viewer and tabbed GUI; run lists, expectations, traces, performance and change previews. Replays recorded artifacts. |
| Scenarios | `gridcheck/scenarios/`; `gridcheck/plugins/lu/scenarios/`; LU `tools/gridcheck-scenarios/` | Core smoke/fight/security/performance/client examples, LU traffic/hunts/skirmish examples, and feature-specific combat, travel, escape, mining and timer checks. Some LU files need selected flight IDs or placeholder replacement; some require an extended tool dialect. |
| Test isolation and references | `server/tests/helpers/testEnv.js`, `isolatedGameStore.js`, `referenceData.js`, `doctrineCatalogCache.js` | Set gates first; create an attested scratch data directory; link an explicit immutable reference-table allowlist; cache doctrine catalogs. Mutable SQLite state belongs to scratch. |
| State, scene and source helpers | Other listed `server/tests/helpers/` | Schema-based LU/economy builders, injected scene ports, real-scene combat fixtures, freight journeys, source-text checks, row images and crash/flush helpers. Some are deliberately synthetic and cannot prove engine movement. |
| Cold-process and data fixtures | `server/tests/fixtures/` | Durable restart workers and frozen fits, faction hull/stock/price/recipe baselines, import maps, CSV approvals and old split-row images. Workers exercise scratch `npcRuntimeState`, `livingCorporationStock`, mining state, native wreck records and capsuleer `in-space` recovery records according to the fixture. JSON/CSV are test inputs, not new production authority. |
| Scheduling and diagnostics | `tools/fast-lane*`, `world-lane.js`, `with-scratch-store.js`, `memory-watch.js`, `runtime-capability-census.js`; `server/scripts/flightHarness.js`; `server/tests/perf/` | Lane ordering and profiling; disposable standalone scripts; passive telemetry; literal capability census; real-engine trajectory measurements and persistence diagnostics. Timings and flaky records live under `_local/test-lanes/`; memory recordings under `_local/memory-runs/`. |
| Tool self-tests | `gridcheck/test/` | Fixture replay, schemas, actions, bridge, decoder, modes, GUI, setup and vendor checks. Fake tree files make LU tool registration discoverable without an actual EveJS world. Live compatibility and fixture capture are separate programs. |
| Documentation and metadata | Gridcheck README/docs, package/license/notice/git metadata; LU `docs/ISOLATED-VERIFICATION.md`, `docs/MEMORY-RUN.md` | Usage and contracts, build/runtime requirements, attribution and source-byte rules. |
| Routed elsewhere | `tools/overlay/{build-overlay.js,lib.js,overlay.config.json,verify-overlay.js}`; `tools/dev-terminal.js` | Overlay generation/verification belongs to `packaging-port`; terminal orchestration belongs to `ops-scripts`. Purposes entries carry those area values. |

Key source anchors: `gridcheck/bin/gridcheck.js:2333`, `gridcheck/bin/gridcheck.js:2421`, `gridcheck/core/treeConfig.js:103`, `gridcheck/core/vendor.js:226`, `gridcheck/core/worlds.js:153`, `gridcheck/core/worlds.js:189`, `gridcheck/plugins/lu/tool/world.js:11`, `server/tests/helpers/isolatedGameStore.js:55`, `server/tests/helpers/livingWorld.js:62`.

## 5. Known gaps and bugs.

| Gap | Evidence | Can a player notice? |
| --- | --- | --- |
| Recall tests assume legacy warp fields | [#349](https://github.com/Clogs/living-universe-dac/issues/349) records matching baseline/candidate failures. The tests inspect `pendingWarp`, `warpState`, and immediate order state. `server/tests/livingDroneRecallWorld.test.js:174`, `server/tests/livingDroneRecallWorld.test.js:199`, `server/tests/livingDroneRecallWorld.test.js:293`. | Gameplay impact is unclassified. These failures prevent a clean native recall/cancel/regroup claim. |
| Drone/player warp test reports retained targets | [#350](https://github.com/Clogs/living-universe-dac/issues/350). Its active-warp predicate uses `mode === "WARP" && !pendingWarp`; the later no-target assertion fails in retained evidence. `server/tests/livingDronesVsPlayersWorld.test.js:109`, `server/tests/livingDronesVsPlayersWorld.test.js:122`. | Potentially visible drone behavior, but the issue does not establish whether the cause is product logic or the probe. |
| Other native WORLD failures remain open | [#351](https://github.com/Clogs/living-universe-dac/issues/351) records matching failures for home duty, roaming, armed travel, fight range, escort drones, crystal mining, gates and pirate gangs. Background review explicitly preserves failures and the separate resource limitations: `internal-docs/reviewers/testing/REVIEW-H-b4252629-overall-lanes-20261106.md:13`. | Some checks describe visible play; exact root causes and impact remain unclassified. Release acceptance is not an all-green test result. |
| Freight restart proof is NO SAMPLE | [#352](https://github.com/Clogs/living-universe-dac/issues/352). Both restart tests launch a child with `--max-old-space-size=1024` MiB. A larger parent heap does not remove that argument; retained evidence stops in warm-child OOM before cold proof. `server/tests/livingDomesticFreightRestartWorld.test.js:14`, `server/tests/livingFreightSourcesRestartWorld.test.js:14`. | No freight data-loss conclusion follows from this resource failure. Restart behavior remains unproven on this base. |
| LU scenario dialect differs from external Gridcheck HEAD | LU examples name `RANGE`, `MODULE`, `ACTION`, `TIMER`, `CLOAK`, `CLOCK`, headless `jump`, `try`, and `clock: advance`. Examples: `tools/gridcheck-scenarios/c4-t1-tackler-burns-in-scrams.json:65`, `tools/gridcheck-scenarios/c4-t1-tackler-burns-in-scrams.json:71`; `tools/gridcheck-scenarios/h2-escalation-waves.json:77`. The inspected core and shipped LU plugin do not register those event kinds/steps/options. Unknown kinds and steps are rejected: `gridcheck/core/conditions.js:28`, `gridcheck/core/conditions.js:430`; `gridcheck/core/actions.js:17`; `gridcheck/core/scenario.js:67`, `gridcheck/core/scenario.js:410`, `gridcheck/core/scenario.js:430`; `gridcheck/plugins/lu/tool/index.js:25`, `gridcheck/plugins/lu/tool/index.js:110`. | Agent-visible compatibility failure before a useful play verdict. Existing historical results may use a different extended copy. |
| Headless notification fidelity is conditional | A failed layout probe disables the notification model; a warp-only probe mismatch disables the warp-landing check. `gridcheck/bridge/destiny.js:290`, `gridcheck/bridge/destiny.js:324`, `gridcheck/bridge/destiny.js:704`. A `no DIVERGE` result alone cannot prove an unavailable model observed anything. | Missing/ghost ships could matter to players; this review did not establish retail visibility. |
| Sampling is not a complete combat trace | DAMAGE is emitted on health-band drops or return to full; destruction is inferred by matching a disappeared ship to an arriving nearby wreck. `gridcheck/bridge/watch.js:57`, `gridcheck/bridge/watch.js:350`, `gridcheck/bridge/watch.js:455`. Short changes between samples can be missed; this is an inference from the sampled differ. | Limits what an agent can prove about individual hits, repair cycles, and destruction identity. |
| Default log filtering can omit relevant decisions | Without explicit grep, a line must match configured tags and mention an already-known ID. Streams are reordered over 1500 ms. `gridcheck/bin/gridcheck.js:1286`, `gridcheck/bin/gridcheck.js:1298`. Earlier or flightless lines can therefore be absent from scenario evidence. | Agent-visible missing evidence; no gameplay defect follows automatically. |
| Not every supplied scenario is headless | The weapons-timer example explicitly launches a client and uses client jump actions. `tools/gridcheck-scenarios/lu-weapons-timer-gate.json:10`, `tools/gridcheck-scenarios/lu-weapons-timer-gate.json:43`. Optional client launch is real capability, not an inert label. | Retail UI behavior is outside this review. The present task authorizes no execution. |
| Restore and acceleration have different fidelity limits | Real-clock restores reset the offset but leave old deadlines overdue. LU acceleration refuses scene sessions and runs module simulation; it is not accelerated on-grid physics. `gridcheck/plugins/lu/tool/world.js:60`; `server/src/space/npc/ambientTraffic/livingSimWarp.js:160`, `server/src/space/npc/ambientTraffic/livingSimWarp.js:202`. | Tests may start in a catch-up state. Accelerated off-grid evidence cannot establish real-time combat timing. |
| Real-engine trajectory coverage omits connected-session delivery | The flight harness measures hull movement with no connected sessions; broadcast and marshal costs are not exercised. Fixed stepping still leaves real-time NPC work budgeting. `server/scripts/flightHarness.js:31`, `server/scripts/flightHarness.js:41`, `server/scripts/flightHarness.js:51`. | A movement pass does not prove smooth client delivery or whole-session performance. |

## 6. For agents.

**How the observer connects**

- `gridcheck/bin/gridcheck.js:cmdLogin` logs a headless character in through the gateway. `gridcheck/core/actions.js:runAction` uses existing server services.
- The vendored loader shim calls `gridcheck/bridge/entry.js:createService`. This builds the grid reader, watch service, optional notification tee, perf monitor and applicable plugin hooks.
- `gridcheck/bridge/grid.js:createGridReader/readGrid` queries the same session visibility surface used by the gateway. It does not tick the scene.
- `gridcheck/bridge/watch.js:createGridDiffer` compares successive samples. `createGridWatch` runs annotation/on-grid hooks and less frequent off-grid hooks, then emits an END cost summary.
- `gridcheck/bridge/destiny.js:createDestinyTee` intercepts notifications before the gateway discards Destiny updates for browser sessions. `createClientModel` reconstructs the received balls; `createDivergenceChecker` compares them with server samples.
- `gridcheck/plugins/lu/server/index.js:createLuServer` uses modApi, LU inspect, the NPC controller registry and pirate hunt orders. `join.js` annotates `ext.lu`; `offGrid.js` tracks broader context. Triggers stage existing flights through patrol/assignment/hunt/materialization entry points; they are controls, not passive observation.

**How to write a scenario**

1. Select a disposable `world`, `"fresh"`, or a `recipe`. Use one starting-world selector.
2. Put feature setup in `setup`. Bind returned target/flight IDs with `as`; refer to them with `$name`. Use guarded retries when normal admission may be temporarily refused.
3. Put work that must continue while stop conditions are active in `during`.
4. Set `until.any`, a positive timeout, and optional grace. The watch starts after the initial login step, before the remaining setup; ordinary stop matches apply after setup. Use `from: "start"` when the outcome happens during setup.
5. State positive evidence as well as absences. Object expectations support `match`, `note`, `count`, `after`, `before`, `within` and `per`. Ordered expectations use the first matching anchor for each selected key.
6. Keep feature scenarios in the tree's `tools/gridcheck-scenarios/`, outside the vendored copy. Drafts default to `_local/gridcheck/scenarios/`. Check compatibility with the exact tool copy before relying on old examples.

Schema and execution anchors: `gridcheck/core/scenario.js:260`, `gridcheck/core/scenario.js:388`, `gridcheck/core/scenario.js:849`, `gridcheck/core/scenario.js:923`, `gridcheck/core/scenario.js:1256`; `gridcheck/core/expectations.js:25`, `gridcheck/core/expectations.js:193`; `gridcheck/docs/GUIDE.md:1046`.

Minimal format example, adapted from `gridcheck/scenarios/smoke-undock.json:1`; not executed:

```json
{
  "description": "Observe an undock in a disposable world.",
  "world": "fresh",
  "setup": ["undock"],
  "until": {"any": ["GRID"], "from": "start", "timeout": 60, "grace": 15},
  "expect": [
    "GRID",
    {"match": "GRID self.protection.active", "note": "undock protection exists"}
  ]
}
```

For combat, `gridcheck/scenarios/loadout-npc-fight.json` shows a named loadout, bound rat, gun/drone actions, damage, destruction and killmail evidence. For LU, `gridcheck/plugins/lu/scenarios/fleet-to-grid.json` shows a trigger-bound flight and incoming/arrival conditions. Neither file's presence is a test verdict.

**Reports and ownership**

- `gridcheck/core/scenario.js:runScenario` records setup/during/watch/up/down failures separately from unmet expectations. Exit 0 means no execution failure and all expectations met; 1 means unmet expectations; 2 means incomplete execution. Timeout alone is a stop reason; the verdict still depends on failure state and expectations. `gridcheck/core/scenario.js:1278`, `gridcheck/core/scenario.js:1346`, `gridcheck/core/scenario.js:1387`, `gridcheck/core/scenario.js:1391`.
- CLI `cmdRun` writes the scenario copy and timeline, then result/report/frame artifacts with the Git identity it observed. Inspect the matched events and bindings; a broad condition can match an unrelated passing ship. `gridcheck/bin/gridcheck.js:2333`, `gridcheck/bin/gridcheck.js:2421`; `gridcheck/core/expectations.js:193`.
- Managed mode boots the selected world and normally stops its owned server. Attach runs on the existing world and leaves it running. Auto chooses by server availability; scenario world/up options are not applied when attaching. `gridcheck/bin/gridcheck.js:2268`, `gridcheck/bin/gridcheck.js:2344`, `gridcheck/bin/gridcheck.js:2386`.
- MCP calls wrap the CLI. Detached scenario execution and later report reads are supported. The GUI and standalone viewer replay the same saved evidence.

**Fast lane, world lane and fixtures**

| Surface | Purpose and limits |
| --- | --- |
| LU fast lane | `tools/fast-lane.js:main` uses quiet.env and shared lane discovery. It excludes RESTART files, orders unmeasured then expensive files first, warms doctrine data and records timings. SLOW membership alone does not exclude a file from fast; world-only cases can skip there. `tools/test-lanes.js:160`. |
| LU world lane | `tools/world-lane.js:main` selects world-gated and restart files excluding the slow tier. It runs solo files first, then the parallel group, and keeps results from both steps. `--slow` selects the separate heavy tier. |
| Shared lane discovery | `tools/test-lanes.js:worldGatedFiles/lanes` follows relative helper imports, looking for world-data gates. `retryPlan/runStep` preserves first-attempt rows and logs fail-then-pass files as FLAKY. |
| Panel and aggregate | `server/package.json:15-19` maps fast/world/slow/panel and chains them in test:all. This is separate from Gridcheck and disposable PORT verification. |
| Test preamble | `server/tests/helpers/testEnv.js:setupTestEnv` rejects late calls and unknown gates. It returns scratch isolation, normally disabling unrelated subsystems. `isolatedGameStore.js:setupIsolatedGameStore` writes attestation and redirects the mutable store before product imports. |
| Immutable references | `server/tests/helpers/referenceData.js:linkReferenceData/linkWorldData/requireTables` links an explicit table allowlist, distinguishes a disabled world lane from missing data, and reports missing per-file prerequisites. `available` does not mean every optional table exists. |
| Synthetic state/ports | `server/tests/helpers/livingWorld.js` builds states from the real schema; `npcGrid.js` fakes the scene while driving the real scene-port adapter; `presenceWorld.js` uses injected recording seams. These prove their declared boundary, not complete live physics. |
| Physical fixtures | `combatGuardWorld.js` stages real scenes/controllers; `flightHarness.js:flyScenario` drives the real movement engine. Native tests must observe actual tick/state transitions, not only posted orders. |
| Restart/queued durability | Listed workers preserve scratch stores between processes, flush real tables, and check receipts/replay. `finishPending.js`, `busyFlush.js`, `crashingCommit.js`, `hardKill.js` and slow-COMMIT preloads model different failure boundaries. |
| Static guardrails | `sourceText.js` removes comments/strings for source checks; `serviceHandlerIndex.js` reads service handlers without loading the server; runtime-capability-census is a literal scan, not a full call graph. |

**Tests and binding documents**

- LU lane contracts: `server/tests/fastLane.test.js`, `worldLane.test.js`, `testLanes.test.js`, `testEnvHarness.test.js`, `referenceDataTables.test.js`, and their helper fixtures. The first two are explicitly named by the lane sources; related test paths are listed under Files not in my list.
- Gridcheck's `test/run.js:testFiles/runTests` discovers its own `test/*.test.js` and sets GRIDCHECK_TREE to the fake tree by default. `agentBridgeDestiny.test.js` replays stock encoder outputs; bridge/watch, scenario, expectation, lifecycle, loadout, warp, vendor, GUI and MCP tests cover their respective contracts.
- `gridcheck/test/fixtures/destiny.json` and `live.json` identify stock EveJS 0.12.9. These recordings are not b4252629 live proof. `test/tree.js:needsTree` skips checks needing real server modules.
- `test/compat.js` and `test/fixtures/capture.js` are live programs: they vendor, boot, log in and capture. Their existence does not authorize their execution here.
- Baseline `AGENTS.md`, `CONTRIBUTING.md`, `docs/RUNNING.md`, `docs/ISOLATED-VERIFICATION.md`, Gridcheck `docs/{GUIDE,TREES,WORLDS,PATCHES,CLI,GUI}.md` describe the workflows.

## 8. Docs that disagree with code.

| Document or descriptive claim | What the inspected code does | Evidence |
| --- | --- | --- |
| LU scenario descriptions and historical plan assume headless jump, clock-advance steps and expanded events | Gridcheck HEAD's core plus shipped LU registry lacks these parts of that dialect. The parser rejects unknown event kinds, steps and option keys. A scenario's prose is not proof it loads against this HEAD. | `tools/gridcheck-scenarios/h2-escalation-waves.json:2`, `tools/gridcheck-scenarios/h2-escalation-waves.json:77`; `tools/gridcheck-scenarios/c4-t1-tackler-burns-in-scrams.json:65`, `tools/gridcheck-scenarios/c4-t1-tackler-burns-in-scrams.json:71`; `gridcheck/core/conditions.js:430`; `gridcheck/core/scenario.js:410`; `gridcheck/plugins/lu/tool/index.js:110` |
| Testing backlog discusses RANGE/TIMER emission defects in a historical extended copy | These event kinds are not in the inspected external HEAD's core or LU registration. The old symptoms cannot be imported as the present implementation of those events. | `internal-docs/reviewers/testing/GRIDCHECK-TOOL-BACKLOG.md:21`, `internal-docs/reviewers/testing/GRIDCHECK-TOOL-BACKLOG.md:27`; `gridcheck/core/conditions.js:28`; `gridcheck/plugins/lu/tool/index.js:25` |
| Helper and harness comments say importing space/runtime constructs the world and starts a tick controlled by EVEJS_SPACE_RUNTIME_AUTOSTART | Current testEnv calls that gate a retired no-op. Runtime state is allocated on first use, construction is idle, and ticking requires an explicit startTicking call. The old warning is stale. | `server/tests/helpers/referenceData.js:191`; `tools/with-scratch-store.js:197`; `server/scripts/flightHarness.js:26`; `server/tests/helpers/testEnv.js:40`; `server/src/space/runtime.js:1052`, `server/src/space/runtime.js:1140` |
| Lane comments/output say failed files rerun “on their own” | The failed subset reruns together with the original step options. The retry call does not add serial concurrency; multiple failed files can still share the parallel step's concurrency. | `tools/test-lanes.js:25`, `tools/test-lanes.js:339`, `tools/test-lanes.js:342`, `tools/test-lanes.js:349`; `tools/test-lanes.js:238` |
| Testing role background calls Gridcheck “coming” and points at initial installation | The external source has a versioned CLI/MCP, server modes, recipes, GUI, replay and its own fixture/live test programs. Local installation readiness is still unverified here. | `internal-docs/reviewers/testing/CLAUDE.md`, “Gridcheck (coming)”; `gridcheck/package.json:2`; `gridcheck/core/treeConfig.js:11`; `gridcheck/test/compat.js:7` |

