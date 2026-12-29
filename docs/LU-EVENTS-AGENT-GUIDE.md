# LU World Events and Alliances - agent guide

Status: written 19 Dec 2026, checked against an earlier dev build (1.0.1). Sections changed for 1.0.2 say so and cite a 1.0.2 build. Audience: coding agents and developers who change Living Universe
world-event seams: the deadline queue, the pilot-event and crime/weapons timers, wormhole and abyssal seams, the family-estate seams,
the alliance AI war (raids, defence, mining wings), the Imperial Procession (Amarr parade) and the lore fleet doctrine catalogs.
Read this before touching a file in section 1. Live events are not an advertised 1.0 feature; their future use is being studied
(sections 1.1, 3.4). Faction Warfare is a separate project and is not covered here.

Tags: **V** = read in code at an earlier commit, cited as `file:line`; **I** = inferred (reason given). Line numbers drift:
search by function name first, use the number only as a hint. Short names:
`LE/` = `server/src/space/liveEvents/`, `AA/` = `server/src/_secondary/allianceAi/`, `IP` = `server/src/_secondary/imperialProcession.js`,
`GOV/` = `server/src/space/npc/governance/`, `WH/` = `server/src/services/exploration/wormholes/`,
`EST/` = `server/src/services/estate/`, `XEVE` = `server/src/config/schema/xeve.js`, `WORLD` = `server/src/config/schema/world.js`,
Since the port this tree is on `stock-261223.2`; the list below was last checked against 261130.2.

`BUDGET` = `server/src/space/npc/npcPhysicalBudget.js`. "Stock" = pristine EveJS 261130.2, commit `f3db40bf9` (V `git log -1 f3db40bf9`:
"baseline: pristine EveJS 261130.2"), as checked then; diff new changes against `stock-261223.2`.


## 0. Rules before you edit

1. `LE/deadlineQueue.js` is a shared engine utility with many users (section 3.1). `Infinity` means never; NaN, negative or text
   means 0 = due now (V `LE/deadlineQueue.js:18-23`). A change there touches every user; `server/tests/deadlineQueue.test.js` pins it.
2. The alliance war switch is read once, in `exec()` at load (V `AA/server.js:231-236`). A change needs a restart. With the war off,
   `exec()` still runs `standDownDefences()` so saved defence operations are recalled (V :144-162).
3. Only the alliance defence state is saved (table `npcRuntimeState`, key `/allianceStrategy`). The write AND
   `lu.persistence.checkpoint(now)` must both succeed or `save` throws `ALLIANCE_STRATEGY_CHECKPOINT_FAILED`
   (V `AA/allianceDefenceRuntime.js:7-8,40-43`, `AA/allianceDefence.js:14-20`). Fleet records, ore and cooldowns are memory only.
4. `AA/allianceFcFleet.js` is a library for player-corp combat ops too: corp wiring imports its `external` API
   (V `server/src/_secondary/playerCorporations/wiring.js:200`, `AA/allianceFcFleet.js:3203`). A change there is a corp change:
   run the corp op tests as well (section 8).
5. Procession code takes engine pieces by injection only (V `server/src/space/runtime/scene/tick.js:354-380`). Do not add stock
   imports to `IP`.
6. Lore doctrine catalogs fail closed: a duplicate doctrine id, a missing doctrine or a duplicate cell throws on first use
    (V `GOV/loreFleetLadder.js:43-51`). The cell counts are pinned by tests (section 8): a catalog edit must update the pins on purpose.
7. A live event is saved BEFORE it is put back in the queue: `_advanceEvent` calls `stateStore.saveEvent`, then `_scheduleRecord`
   (V `LE/liveEventRuntime.js:628-637`). The queue is rebuilt from the table at start (`rebuildQueue` :189-198).
8. Live events have no "park forever": a missing or non-finite `nextTransitionAtMs` means "due now"
   (V `LE/liveEventRuntime.js:569-580`). A handler that wants to wait returns a finite time.
9. A new event type needs a registered handler: `scheduleEvent` refuses a type with none (`LIVE_EVENT_HANDLER_MISSING`,
   V `LE/liveEventRuntime.js:214-218`). Only `noop` and `industrial_mining` are registered (V :689-694);
   `battle_aftermath` and `simulated_battle` are valid catalog types with no handler (V `LE/liveEventCatalog.js:11-16`).
10. A physical event fleet is spawned only after `physicalBudget.canReserve`, then reserved as `live-event:<eventID>`; every path
    out of `active` releases it (V `LE/industrialMiningEventHandler.js:295-373`, `cleanupPhysicalState` :143-178).
11. Fields in `liveEventDefinitions/data.json` do nothing unless a handler reads them: `aftermathSeconds`, `cooldownSeconds` and
    `limits.dynamicObjects` have no reader, and `discovery.mode` is only copied to the event (V `LE/liveEventRuntime.js:255-258`).


## 1. Module map (V `wc -l` at an earlier commit)

### 1.1 Deadline queue, timers and live-event code (`LE/`)
Live events are not an advertised 1.0 feature; their future use is being studied. The code is there and runs at shipped settings (section 3.4).

| File | Lines | Job |
|---|---:|---|
| `deadlineQueue.js` | 184 | Binary min-heap keyed by string. `schedule` upserts, `remove`, `popDue(now)` (only when head `dueAtMs <= now`, :112-120), `peek`, `forEachDue`. `Infinity` = never; NaN, negative or text = 0 = due now (:18-23). Shared engine utility (section 3.1). |
| `liveEventCatalog.js` | 160 | Loads and validates `server/src/gameStore/data/liveEventDefinitions/data.json` (`EVENT_TYPES` :11-16); throws on an invalid or duplicate definition. |
| `liveEventState.js` | 204 | Table `liveEventRuntime`, strict repository. |
| `liveEventRuntime.js` | 740 | `LiveEventRuntime`: phases, scheduler pass, producers, recovery. `getDefaultRuntime()` :689. |
| `liveEventOperator.js` | 207 | `/event` text commands: status, list, telemetry, definitions, spawn, advance, despawn/cleanup. |
| `industrialMiningEventHandler.js` | 637 | The only handler with gameplay: virtual mining while unwatched; a managed mining fleet while a player is in the system. |
| `livingPilotEvents.js`, `livingCriminalTimer.js`, `livingWeaponsTimer.js` | 112 / 120 / 64 | Not live events: engine-moment listeners, per-hull crime/weapons timers. Combat area. |

### 1.2 Alliance AI (`AA/`, 25 files, 8,676 lines)
| File | Lines | Job |
|---|---:|---|
| `server.js` | 250 | Secondary service `allianceAi` (`enabled: true` :229, gate inside `exec` :231-236); 5 s pulse with re-entry guard (:63-95); `stop`; `summarize`; Monitor spawn wrappers. |
| `allianceCatalog.js` | 291 | The two alliances, role caps, fleet sizes, timings (section 3.2). |
| `allianceState.js` | 361 | In-memory alliance and fleet records, `summarizeAlliance`. |
| `allianceBrain.js` | 402 | Per-pulse decisions: replenish, mining, defence trigger, raid state machine. |
| `allianceHome.js` | 301 | Bootstrap: corporation, alliance, Fortizar (`bootstrapAlliances` :242). |
| `allianceFleets.js` | 621 | Materialise hulls only while observed; virtual ore; loss reconcile. |
| `allianceCombat.js` | 262 | Team tags, behaviour overrides, `engageFleet`. |
| `allianceTravel.js` | 83 | Transit is a timer; no hulls move. |
| `allianceDefence.js` + `allianceDefenceRuntime.js` | 155 + 99 | Saved defence operations that borrow LU flights. |
| `allianceSkirmish.js` | 324 | Monitor "two wings" test fight. |
| `allianceFcFleet.js` | 3258 | Fleet-commander doctrine and supervisor, FC duel and mixed duel spawners; `external` API for corp ops (:3203). |
| `fleet*.js` (13 files) | | Pure helpers: battle line, brawler wings, doctrine orders, leadership, logi targets, movement doctrine, reach report, roster, spacing, tackle claims, target value, telemetry, scenario. |

### 1.3 Procession, lore catalogs, wormholes, abyssal, estate
| File | Lines | Job |
|---|---:|---|
| `IP` | 774 | `createImperialProcession` -> `tickScene` :681. |
| `GOV/imperialProcessionDoctrineCatalog.js` | 253 | 3 profiles (flagship, guard, escort), `PROCESSION_ROSTER` 1+2+4, bounty 0 with `bountyAuthored: true`. |
| `GOV/loreFleetLadder.js` | 126 | Cell index faction/role/subprofile/tier, `resolveDoctrineForActor`, tier-below, mining alternates. |
| `GOV/loreFleet/*.js` | 373-1550 each | Amarr, Caldari, Minmatar, Gallente, ORE lore doctrines + `miningAlternates.js` (87). |
| `GOV/allianceWarDoctrineCatalog.js` | 1562 | Alliance-war and duel profiles and loadouts, generated at load (exposed as `modApi.allianceWarDoctrineCatalog`, V `server/src/modApi.js:12`). |
| `server/src/_secondary/loreFleetStockTargets.js` + `.json` | 13 + data | Whole-wing stock floors per station for the economy (demand only). |
| `WH/wormholeRuntime.js`, `wormholeRuntimeState.js`, `wormholeMgrService.js`, `server/src/services/chat/wormhole/*` | 3256 / 933 / 418 / 30+860 | Stock wormhole engine with LU additions (section 9). |
| `server/src/abyssal/**` | | Stock abyssal engine. No LU logic (V `git grep -i 'living\|xeve' -- server/src/abyssal` = 0). 5 files carry LU durability/relog changes (section 9). |
| `EST/*.js` (7 files) | 4,090 total | Family estate. Ships ON (section 6). Only its seams are described here. |

## 2. Data model and persistence

| Owner | Table / key | Shape | Save rule |
|---|---|---|---|
| Live events | `liveEventRuntime`: `/meta`, `/events/<id>`, `/archive/<id>`, `/transactions/<id>` | row groups `events`, `transactions`, `archive` (V `server/src/gameStore/sqliteStore.js:197`; `tableOwnership.js:120`) | Event saved before reschedule (rule 7). The queue and producer cursor are memory only. |
| Alliance defence | `npcRuntimeState` `/allianceStrategy` | `{version:1, memberships, operations, sequence}`; version other than 1 throws (V `AA/allianceDefence.js:12-13`) | Skipped when unchanged; write + checkpoint must both succeed (rule 3). |
| Wormholes | `wormholeRuntimeState` | `WORMHOLE_RUNTIME_VERSION = 6` (V `WH/wormholeRuntimeState.js:23`); LU pair fields `persistent`, `unlimitedMass`, `estateConnectionRole`, `managedSlotKey` | Stock lifecycle slices; strict `service:exploration` repository (V :7-12). |
| Abyssal | `abyssalFilamentCompensations`, `abyssalRecoveryTombstones` | stock | LU adds sync flush + read-back (section 9). |

Not saved (V): alliance fleet records, ore ledger and cooldowns (`AA/allianceState.js` keeps memory only; its header
:8-11 says nothing is persisted, which is stale since the defence store exists), physical-budget reservations (plain Maps in `BUDGET`),
and the procession (state on `scene.imperialProcession`, hulls spawned `transient: true`, V `IP:378`).

## 3. What runs when

### 3.1 Other users of the deadline queue (V `git grep deadlineQueue -- server/src`)
`modApi.deadlineQueue` (`server/src/modApi.js:23`) is used by player corporations (`playerCorporations/wiring.js:25`,
`playerCorpMemberService.js:208`, ops), capsuleer recovery (`capsuleerRecovery/index.js:28`), xEve (`services/xEve/xEveRuntime.js:11`)
and LU runtime files (`livingUniverseRuntime.js`, `livingEconomyIndustry.js`, `livingCapsuleerRouteTasks.js`). A change to
`LE/deadlineQueue.js` touches all of them; `server/tests/deadlineQueue.test.js` pins it.

### 3.2 Alliance war (`AA/allianceCatalog.js`)
- Pulse every 5 s (`BRAIN_TICK_MS` :171), `wrapTimer("allianceAi.pulse")` (V `AA/server.js:117`).
- Per alliance per pulse (V `AA/allianceBrain.js`): reconcile losses, retire lost fleets, replenish (defence skipped, :45),
  tick mining, detect contact, dispatch defence, tick defence, tick raids. Nothing runs until `bootstrapped` is true.
- Caps mining 3 / defence 1 / raid 1 (:32-36); replacement cooldown 60 / 90 / 120 s (:39-43); transit 45 s; raid stay 240 s;
  staging 60 s; defence stand-down 90 s; defence trigger cooldown 30 s; haul at 8,000 m3; mining cycle 180 s (:176-201).
  Sizes: raid 10, defence constant 10 (unused, see 4.1), mining 3 miners + 1 hauler (:66-69).
- Hulls exist only while `scene.sessions.size > 0` in that system, polled each pulse (V `AA/allianceFleets.js:75-78`).
- FC duel: its own `setInterval(tick, 1500)`, not wrapped in `wrapTimer` (V `AA/allianceFcFleet.js:2500`), only during a Monitor duel.

### 3.3 Procession (`IP`)
No timer of its own: `tickScene` runs in every scene tick when `config.imperialProcessionEnabled === true`
(V `server/src/space/runtime/scene/tick.js:653-655`) and returns at once outside Amarr (V `IP:685`). Dwell 420 s (:54),
respawn 600 s after all hulls die (:57), empty-system grace 60 s (:61), standoff 90 km (:64), doomsday windup 6 s (:112),
2,000,000 EM (:119), cooldown 60 s (:126).

### 3.4 Live events (`LE/`)
- Boot: `server/src/_secondary/luBoot.js:44-52` (called at `server/bootstrap.js:462`) starts the runtime and logs `[LiveEvents] Scheduler ready: queued=N`; a thrown start error is
  logged and swallowed, a returned failure is silent (V). `start()` does nothing when `liveEventsEnabled` is off; else it rebuilds the queue and runs its own
  interval timer, not the 100 ms space tick (V `LE/liveEventRuntime.js:150-178`).
- Scheduler pass `runDueWork` (V :469-533): producers first, then due events up to the job cap (8) or time budget (2 ms).
- Producers (V :374-467): top each enabled producer up to `targetActiveCount`, round-robin over `targetSystemIDs`.
- Shipped definitions (V `server/src/gameStore/data/liveEventDefinitions/data.json`): `industrial.mining.highsec.small` is
  enabled with a producer (one active high-sec mining operation, up to 15 ships, 30 minute engagement); `kernel.noop` and
  `battle.aftermath.skirmish.small` are disabled. So at default settings a new world gets the mining operation on its first pass.
- Phases (V `LE/liveEventRuntime.js:12-34`, :69-75): scheduled, dormant, materializing, active, resolving, aftermath, cleanup,
  completed, plus `recovery_pending` (any failure; retried with growing delay up to 300 s, V :643-663).
- `/event` needs a GM, content or programmer role (V `server/src/services/chat/commands/livingUniverse.js:569-584`).

## 4. Main flows

### 4.1 Alliance war
- Bootstrap (V `AA/allianceHome.js:242-290`): per alliance, corporation (reused by operation id or name), alliance, Fortizar seeded
  then set `SHIELD_VULNERABLE` (:179-223). Retried every pulse until both alliances succeed.
- Alliances (V `AA/allianceCatalog.js:75-112`): key `kaalakiota_compact` = "Otosela Compact" (home Otosela, 30000196); key
  `uemon_directorate` = "Uemon Directorate" (home Uemon, 30000197). The enemy is always "the other one". Keys and display names differ:
  search code by key.
- Mining: unobserved, a wing accrues virtual Veldspar (3 x 900 m3/min, capped by 8,000 m3). Observed, it spawns a managed mining fleet
  (query `npc_mining_ops_lowsec`, operatorKind `allianceAi`) and `holdMiningGround` forces retreat states back to `mining`
  (V `AA/allianceFleets.js:441-462`). Ore credited on delivery goes to `alliance.resources`, a memory number.
  An observed wing collects nothing (flaw A2).
- Raids (V `AA/allianceBrain.js:236-334`): staging -> 45 s transit (hulls removed) -> 240 s engaging at the enemy Fortizar ->
  fight only if both sides are materialised -> home. `targetStructureID` is only a spawn anchor (V `AA/allianceFleets.js:142-145`):
  no code damages the Fortizar (flaw A4).
- Defence (V `AA/allianceDefence.js:60-124`): triggered by an enemy raid engaging at home or an attack on a member flight at home.
  Borrows up to 2 ready LU flights that belong to the configured member corporations, are police or pirate and are territorial to
  the home system; claims them with kind `alliance_defence`; saves; then engages or returns. Members come only from env
  `EVEJS_ALLIANCE_DEFENCE_MEMBERSHIPS` (V `AA/server.js:101-105`; the exported `setDefenceMembership` has no other caller).
  Without it no defence ever launches (flaw A1).

### 4.2 Monitor test fights (work with the war off)
`server/src/_secondary/luMonitor/server.js:215` loads `AA/server`; buttons call `spawnSkirmish` (:1026), `spawnFcDuel` (:1129),
`spawnMixedDuel` (:1268); sides come from `GOV/allianceWarDoctrineCatalog.js`.

### 4.3 Procession (V `IP`)
A player in Amarr -> `spawnProcession` (:417): 7 hulls in a wedge, SKINs looked up per profile, then a warp circuit between stations
every 420 s. Nobody in Amarr for 60 s -> `despawnProcession` (:518). Retaliation: `findFreshAggressor` (:570) reads the last aggressor of
any hull; the flagship plays the Amarr doomsday effect and `landDoomsday` (:630) applies 2,000,000 EM through the normal damage path
6 s later. No locks, no bounty, no pilots, not in Local. The player text is `docs/living-universe/guide/80-other-features.md`.

### 4.4 Lore fleet ladder (V `GOV/loreFleetLadder.js`)
`resolveCell` falls back from a tier to `any` (:62-67); `resolveDoctrineForActor` is used by the skill-tier hull ladder and the
population passes. Actors built on the matrix carry `loreFleetRevision === 1`; tier-below needs the same revision (:88, :121-122).
Mining alternates are built from Amarr miner cells (V `miningAlternates.js:13`, `factionID === 500001` and role miner/mining_support) and reused
for all factions (I: the ORE catalog lists all 9 factions per cell). Doctrine grades and hull ladders belong to `docs/LU-FACTIONS-AGENT-GUIDE.md`.

## 5. Money and item moves

- No ISK moves anywhere in this area (V `git grep -nE "wallet|market"` over `LE/`, `AA/` and `IP` = 0 hits).
- Alliance bootstrap writes a corporation, an alliance, a badge and a Fortizar into the normal stores (V `AA/allianceHome.js`); no
  rollback if a later step fails.
- Alliance mining: observed fleets drop real ore into jetcans through the mining service; the alliance ledger ignores it
  (flaw A2) and the jetcans go away when the fleet is removed (I: `destroyManagedMiningFleet` at dematerialise, `AA/allianceFleets.js:393-402`).
- Procession doomsday damages a real player ship through the normal damage path (killmail and wreck as for any kill; I from the
  damage choke-point comment `IP:100-106`).
- Lore stock targets are demand floors, never a stock grant (V comment `server/src/space/npc/ambientTraffic/livingEconomyCatalog.js:957-959`).

## 6. Switches (V schema lines; defaults at an earlier commit)

| Key (env) | Default | Live / restart | Notes |
|---|---|---|---|
| `liveEventsEnabled` (`EVEJS_LIVE_EVENTS_ENABLED`) | true (XEVE:850-851; also true in `config/xeve.json`) | restart (scheduler starts at boot) | `liveEventsSchedulerIntervalMs` 5000, `...BudgetMs` 2, `...MaxJobsPerPass` 8, `...MaxActiveGlobal` 2, `...MaxActivePerSystem` 1 |
| `livingUniverseMaxMaterializedPerSystem` / `...Global` | schema XEVE:1291 / :1304; code fallback 128 / 360 (`BUDGET`:7-8) | live (read per call, I: `getLimits`) | shared physical budget |
| `allianceWarEnabled` (`EVEJS_ALLIANCE_AI`) | false (XEVE:3387; `config/xeve.json` allianceAi block false) | restart (rule 2) | proof of concept |
| env `EVEJS_ALLIANCE_DEFENCE_MEMBERSHIPS` | unset | restart | JSON `{allianceKey:[corporationIDs]}`; must be an object or `start` throws (V `AA/server.js:101-105`) |
| `imperialProcessionEnabled` (`EVEJS_IMPERIAL_PROCESSION_ENABLED`) | true (XEVE:834) | live, but turning it off leaves a spawned parade in place until restart (flaw P1) | |
| `wormholesEnabled` and `wormhole*` scales | true; see WORLD:72-147 | `wormholesEnabled` restart; lifetime/respawn scales read per use (I) | stock keys |
| `familyEstateEnabled` (`EVEJS_FAMILY_ESTATE_ENABLED`) | true (XEVE:53; gate `server/src/config/subsystemGates.js:507`) | restart (gate read at boot, `server/src/network/tcp/index.js:246`) | `familyEstateLogisticsEnabled` (XEVE:171) requires it |
| abyssal | no `abyssal*` keys in the schema (V `git grep abyssal -- server/src/config/schema` = 0) | | not switchable |

## 7. Invariants

1. Alliance fleet ids `<key>-0001...` are unique per alliance; a lost fleet holds its role slot until its cooldown ends (V `AA/allianceState.js:159-207`).
2. A defence flight is released only when its journey receipt names the operation (V `AA/allianceDefence.js:53-55,115-120`).
3. `bootstrapped` gates every brain action; Monitor skirmish refuses a half-bootstrapped war (V `AA/server.js:195-200`).
4. Procession costs one comparison per scene tick outside Amarr (V `IP:685`).
5. Lore catalogs and `FLEET_INTENT` in the alliance-war catalog throw when out of step (V `GOV/loreFleetLadder.js:43-51`, `GOV/allianceWarDoctrineCatalog.js:189`).

## 8. How to test

- Fast lane from `server/`: `npm test`; single file `node --env-file=tests/quiet.env --test tests/<file>.test.js` (same pattern as the
  corp guide, section 8). Test-queue rules live in the project's test-infra skill, not here.
- Live events: `liveEventCatalog`, `liveEventRuntime`, `liveEventState` (`.test.js`).
- Deadline queue: `deadlineQueue`, `npcPhysicalBudgetPriority`, `shippedDefaultsMatchOwner` (`.test.js`); script `server/scripts/verifyDeadlineQueue.js`.
- Alliance: `allianceAiBrain`, `allianceAiMaterialization`, `allianceDefence`, `allianceDefenceWorld`, `allianceFcFleet`,
  `allianceFcFleetOnGrid`, `fleet*` tests; scripts `verifyAllianceAi.js`, `verifyAllianceRoleAi.js`, `reportDoctrineReach.js`.
  Corp users of `allianceFcFleet.external`: run `playerCorpFleetTargetHooks`, `playerCorpCombatSquads`, `playerCorpEscapeSupervisor` too.
- Procession: `imperialProcession.test.js` (some cases skip without reference data; one case asserts no player locks).
- Lore: `loreFleetLadder.test.js` pins 443 cells, 200 primary doctrines, 29 mining alternates, 223 authored (V :492-539);
  `loreFleetPopulation`, `loreFleetStock*`, `loreFleetGenesis*World`, `npcDoctrineFitIntegrity`.
- Wormholes/abyssal/estate: `wormholeLifetimeAndMass`, `coffeeAbyssalRelog`, `abyssalRuntimeBootWarm`, `familyEstateState`, `familyEstateStore`.
- None was run for this guide. Prove a fix with a test that fails on the old code.

## 9. Seams

- Stock files touched (V a diff of stock EveJS 261130.2 against LU 1.0.1): `server/src/network/tcp/index.js` (wormhole warm, lifecycle scheduler, estate bootstrap :236-262),
  `server/src/space/runtime/scene/tick.js` (procession :354-380, :653-655), `services/chat/chatCommands.js` (wormhole commands),
  `gameStore/{index,sqliteStore,tableOwnership}.js` (tables). `server/bootstrap.js` carries the live-event start (section 3.4).
- Wormholes (V `git diff --numstat`): LU adds +618/-57 lines in `WH/wormholeRuntime.js` (lifetime/respawn scales, persistent and unlimited-mass pairs, estate
  connections in an `estate` maintenance phase), +16 in `wormholeMgrService.js` (estate jump hook), +447/-3 in `chat/wormhole/wormholeCommandHandlers.js`
  (`/estate`, `/estateprologue`), +4/-1 in `signatures/providers/wormholeSignatureProvider.js` (persistent pairs stay listed). Other wormhole files show equal add/remove counts (line-ending noise, not LU). The
  `/wormhole ensure|random|clear` verbs have no own role check; they rely on the staff-only chat gate (V `commandAccess.js`).
- Abyssal: LU changes 5 stock files, 80 added lines (10 more files show equal add/remove counts: line-ending noise): `runtime/abyssalManagerRuntimeGroup6.js` (strict repository),
  `runtime/abyssalRecoveryTombstones.js` (sync flush + read-back), `state/abyssalFilamentCompensationStore.js` (sync flush, ambiguous on
  failure), `runtime/abyssalSessionAudit.js` and `runtime/abyssalSessionDisconnect.js` (relog fix) (V diff stat).
- Since 1.0.2 X-Eve has no on/off switch (always on). A world that had it off no longer gets the estate's old hourly income
  (V `settleCommercialIncome` `EST/familyEstateProjectsRuntime.js:1621-1626` at an earlier commit; no backlog is paid).
- Family estate (ships ON): boot `ensureFamilyEstate` (V `network/tcp/index.js:246-262`), wormhole connections, jump hook, chat
  commands, and economy pulse stage `livingEconomyPulseStages/04-estateReceiptReconcile.js` (V id :7; run from `livingEconomyRuntime.js:8849`). Gameplay is out of scope here.
- Alliance AI library users: corp ops (rule 4), `ops/fleetTargetChoice.js`, `livingProtectionCombat.js` (`fleetTackleClaims`),
  combat dormancy treats `allianceAi` as an external operator (V `server/src/space/npc/npcCombatDormancy.js:28`), capsuleer recovery
  leaves alliance and procession hulls out of scope (V `server/src/_secondary/capsuleerRecovery/scope.js:4-7`).

## 10. Known flaws and alliance issues (ids from the internal flaw list; none reproduced by a test)

Known alliance issues (the war is off by default; plain words, ids for search):
- **A1** Defence never launches unless `EVEJS_ALLIANCE_DEFENCE_MEMBERSHIPS` is set; there is no in-game or Monitor way to sign corporations up,
  so every raid goes unopposed by default.
- **A2** An observed mining wing collects no ore: `collectMiningCargo` reads `data.items` / `data.volumeM3` (V `AA/allianceFleets.js:480-487`)
  but `settleManagedMiningFleetCargo` returns `transferredVolumeM3`, `jetcanCount`, `containerIDs`
  (V `server/src/services/mining/miningNpcOperations.js:6983-6988`).
- **A3** The defence fleet count shows 0 of 1 forever (V `AA/allianceState.js:320-325`).
- **A4** Raids never damage the Fortizar; unobserved fights never resolve (`resolveVirtualEngagement` has no caller).
- **A5** (rare; trigger unsure, path real) A Fortizar left unanchored by one failed state update is reused as "done" on the next boot (V `AA/allianceHome.js:164-185`).
- **A6** (minor) With the war off, `standDownDefences` retries every 5 s for the whole run if an operation never reaches returning (V `AA/server.js:144-162`).
- **A7** (real, needs 3 or more belts) After a mining wing is lost and replaced, two wings can mine the same belt (V `AA/allianceBrain.js:62-67`, `AA/allianceFleets.js:93-97`).

Procession:
- **P1** Turning the switch off leaves a spawned parade parked and attackable until restart (V `tick.js:653`, `IP:685`).
- **P2** The settings text says the parade locks players and carries no weapon (XEVE:839-841); code has no locks and does retaliate.

## 11. Other docs for this area (link, do not repeat)

- Player text: `docs/living-universe/guide/80-other-features.md` (Amarr parade and a short live-events note) and
  `docs/living-universe/guide/10-factions-and-territory.md` (optional alliance war). Both current except the lines in the doc-fix list
  (defence fleet size, raid harm).
- Technical reference: `docs/living-universe/technical/80-other-features.md` (live events: section 3.4 here) and
  `docs/living-universe/technical/10-factions-and-pilots.md` (alliance war tables and known gaps; mostly current).
- History, not current rules: `docs/changelog/alliance-ai-poc.md`, `docs/changelog/alliance-fleet-doctrine.md`, `docs/SHIP-DOCTRINES.md`.
- `packaging/docs/FAMILY_ESTATE.md`: old overlay text; the estate code that runs is `EST/`.
- Neighbours: `docs/LU-MINING-AGENT-GUIDE.md` (managed mining fleets), `docs/LU-COMBAT-AGENT-GUIDE.md` (combat tick,
  dormancy, crime timers), `docs/LU-CORP-AGENT-GUIDE.md` (corp ops that use the FC fleet), `docs/LU-MONITOR-AGENT-GUIDE.md`
  (spawn buttons), `docs/LU-FACTIONS-AGENT-GUIDE.md` (doctrine grades), `docs/LU-PERF-AGENT-GUIDE.md` (physical budget, saves).
