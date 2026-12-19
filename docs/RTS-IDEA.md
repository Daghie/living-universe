# RTS idea: single-player EVE strategy on EveJS and Living Universe

Status: idea. Nothing is built. Surveyed 2026-09-29 on branch
`feat/lu-monitor-navigation-spine` at an earlier commit. Line numbers drift; treat them as starting
points. [How this was checked](#how-this-was-checked) marks which ones were confirmed in source.

## The idea

Turn EVE into a single-player real-time strategy game:

- A strategic map like the LU Monitor Atlas, where fleets are icons over systems and regions.
- Click a fleet and give it an order: move, mine, attack, take a system.
- Build fleets with real EVE industry: blueprints, materials, manufacturing jobs.
- Compete against an AI player that does the same things under the same rules.
- Take over any ship in a fleet. The player's character is teleported into that ship in game.
- Everything is simulated virtually unless the player is in the same system, as LU does today.

## Verdict

Most of the simulation exists. The game layer does not.

- **Exists:** off-screen fleets that travel real gate routes and become real hulls when the
  player arrives; real industry from SDE blueprint data; teleport and board-in-space; a canvas
  map that already draws every fleet; an in-engine order seam for movement and fights.
- **Missing:** fleets owned by a player or AI, an order API and queue, off-screen combat that
  uses fits, system capture outside nullsec, a strategic AI, and a way to board an NPC hull.

[EXTERNAL-CONTROL.md](EXTERNAL-CONTROL.md) was written for this kind of project ("Read this
before scoping an RTS layer") and proposes an `rtsBridge` beside the LU Monitor bridge.

## Proposed shape

```mermaid
flowchart LR
  UI["Atlas RTS UI<br/>tools/lu-monitor"] -->|"orders (POST), live state (SSE)"| RB["rtsBridge<br/>_secondary service"]
  AI["AI opponent<br/>_secondary service"] -->|"same order API"| CMD
  RB --> CMD["Command layer<br/>ownership, orders, queue"]
  CMD --> MOVE["Mission journeys<br/>move"]
  CMD --> ATK["scheduleEncounter / issueManualOrder<br/>attack"]
  CMD --> MINE["Mining duty<br/>mine"]
  CMD --> SOV["Sov capture<br/>take system"]
  CMD --> IND["Stock industry<br/>build"]
  CMD --> TAKE["transitions + boardSpaceShip<br/>take over"]
  MOVE --> LU["LU runtime<br/>virtual and materialized"]
  ATK --> LU
  MINE --> LU
```

The player and the AI send orders through the same command layer. That keeps the AI honest and
gives the order API a second caller from the first day.

## What exists, by feature

### Map: the LU Monitor Atlas

Two processes ([LU-MONITOR.md](LU-MONITOR.md)):

- **Panel:** `tools/lu-monitor/panel.js`, a Node server on `127.0.0.1:26050` (`panel.js:73`,
  `:652`). It reads `_local/gameStore/gamestore.sqlite` with `mode=ro` and proxies `/api/*` to
  the bridge through `tools/lu-monitor/bridge.js`.
- **Bridge:** `server/src/_secondary/luMonitor/server.js` (about 6,575 lines), on
  `127.0.0.1:26051`, loaded by the secondary-service loader with no core edits.

Front end:

- Plain ES modules, no framework: `tools/lu-monitor/app/*.js` (`main.js`, `shell.js`,
  `atlas.js`, `territoryMap.js`, `inspector.js`, `timebar.js`, `entityRouter.js`, `links.js`),
  plus `panel.html` and `panel.css`. The maps draw on a Canvas 2D context.
- HTTP polling with `fetch` every `POLL_MS`, 5 s by default (`app/core.js:10`,
  `app/shell.js:296-299`). Only the open workspace polls. No websocket or SSE.
- SQLite snapshots can be about 25 s old at 5,000 actors
  ([BOT-PANEL.md § the 25-second problem](BOT-PANEL.md#the-25-second-problem)).

What the Atlas draws:

- Systems and jumps from `map.json`, built by `build_map.js` from CCP's layout.
- Layers (`app/atlas.js:119-130`): territory claims, hunting grounds, bases and HQs, fleets,
  routes, per-gate flow, ore, activity heat, "You and your crews", hull pips.
- Presets (`atlas.js:143-160`): Overview, Territory, Traffic, Combat, Economy, My crews.
- Fleets are LU flight rows from `GET /fleets` (`server.js:2655`, row shape `:2769-2889`) with
  `currentSystemID`, `nextSystemID`, `routeSystemIDs`, `routeIndex`, `destinationSystemID`,
  `virtualTravel {startedAtMs, arrivesAtMs, durationMs}`, `phase`, `activity`, `encounter`,
  `guardFlightIDs`, `materialized`.
- Position is per system. A fleet crossing a gate (`virtual_crossing`, `mission_transit`) is
  drawn between the two stars at its `virtualTravel` progress (`territoryMap.js:1785`,
  `:2941-2957`). The panel derives fleet kind and state client-side
  (`territoryMap.js:1532-1549`, `:1768-1781`).
- Replay does not move fleets: positions are not recorded (`timebar.js:1-16`). It rebuilds
  heat from `GET /events`, which merges the loss ring, hunt ledgers, encounters, contract times
  and alliance ops when read.
- Recent work on this branch: deep links and a shared inspector (`cc0164d1`), one merged Atlas
  (`3d7be272`), workspaces (`c2d28244`, `79ed593f`), the live layer (`50afd9fd`, `bd767773`),
  quieter drawing (`5d706f15`), fleet-kind filters saved in `localStorage` under
  `luMonitor.atlas.settings` and a replay scrubber (`1bbd0601`).

Bridge routes today:

- GET (`server.js:6222-6360`): `/health`, `/context`, `/alliance`, `/universe`, `/industry`,
  `/losses`, `/events`, `/doctrines`, `/universe/settings`, `/fit`, `/fitdetail`, `/pilots`,
  `/pilots/systems`, `/fleets`, `/fleet`, `/conflicts`, `/territory`.
- Panel-local GET: `/api/map`, `/api/map/traffic`, `/api/systems`, `/api/contracts`,
  `/api/hiring`, `/api/bots`, `/api/traffic`, `/api/art`, `/api/authored/*`,
  `/api/territory/resources` (`panel.js:373-500`).
- POST (`server.js:6362-6374`), all tied to a logged-in character (`server.js:1274-1284`):
  - `/hire`, `/order`, `/dismiss`: `executeIndustrialHirelingCommand(session, ...)` for that
    character's own crews. Verbs: `mine | haul | follow | standby | home | withdraw`
    (`industrialHirelingCommand.js:65-83`).
  - `/rats`, `/ratclear`, `/wreckclear`: `/npc`, `/npcclear`, `/testclear`, `/sysjunkclear` via
    `executeChatCommand` on the character's grid.
  - `/teleport`: `/solar <systemID>` for the character (`server.js:690`).
  - `/allianceskirmish`, `/fcduel`, `/mixedduel`: staged grid fights. Not fleet records.
  - `/universe/settings`: population size, materialized cap, gate camps
    (`server.js:4269-4312`); returns 409 if settings changed under the page.
- Panel-local POST: `/api/authored/map` writes the authored-map file (`panel.js:531-536`).

Auth: loopback only. The bridge wants a Bearer token from `_local/luMonitor/bridge.json`
(`server.js:56-60`, `:4098-4102`); only `/health` skips it. `EVEJS_LU_MONITOR_BRIDGE=0` turns it
off. The panel refuses POSTs whose `sec-fetch-site` is not same-origin (`panel.js:516-524`).

The other control surface is the web gateway `server/src/_secondary/express/evejsWebGateway.js`
on port 26002 (`/_evejs-web/v1`): `/call`, `/bound/bind`, `/bound/call`, `/session/select`,
`/space/snapshot`, `/session/flight-status`, `/chat/*`, `/character-control/*`, and SSE at
`/events`. Mutations need `confirm: true`; `slash.SlashCmd` is refused
([WEB-CALL-POLICY.md](WEB-CALL-POLICY.md)). Its SSE is the only push channel in the tree.

**Gap for the RTS:** no fleet selection, no orders for ambient fleets, no session-free operator
identity, no push updates to the Atlas, no position history.

### Virtual simulation and materialization

This is the part that already works the way the RTS needs.

Data model:

- Actors (pilots) and flights (groups) are persistent rows. `mintPlannedFlight`
  (`livingUniverseRuntime.js:1671`) sets `routeID`, `currentNodeIndex`, `direction`,
  `currentSystemID`, `phase`, `nextTransitionAtMs`, `virtualTravel`, `materialized`,
  `entityIDs`.
- Routes are fixed ordered system lists (`buildRouteDefinitions`, `:1241`).

Tick:

- The `livingUniverse` module runs at 1 Hz (`livingModules/livingUniverse.js:45`) inside the
  100 ms space tick.
- `runScheduledFlights` (`livingUniverseRuntime.js:8592`) has two lanes. Observed flights, in
  systems with a player session (`listObservedFlightIDs` `:8368`, `needsObservedTick` `:8403`),
  run unbudgeted. Other flights sit in a deadline queue with an 8 ms budget and at most 64 per
  pass (`:8639-8691`).

Off-grid travel costs one timestamp per leg, no per-ship ticking:

- `setVirtualTravelPhase` (`:6094`) sets `nextTransitionAtMs`, divided by
  `livingUniverseOffGridTravelTimeMultiplier` when nobody watches.
- Legs: `scheduleVirtualDeparture`, `scheduleVirtualCrossing`,
  `scheduleVirtualStationApproach` and duty variants (`:6155-6277`). Leg time comes from
  `estimateInSystemTravel` using align time and subwarp speed (`:1122`).
- `advanceNetwork` (`:6558`) is the gate jump: advances the node, reverses at the route end,
  waits `virtualTransitSeconds` (18 s) plus a seeded post-jump delay.
- `rebaseAcceleratedVirtualTravelForObservation` (`:6124`) returns a sped-up leg to 1:1 when a
  player arrives.

Materialize and dematerialize:

- `tickNativeVirtual` (`:7360`) spawns hulls through `spawnGateArrival` (`:6400`),
  `spawnStationDeparture` (`:6378`), `materializeDuty` or `materializeDutyReturn` when the
  system is observed, after `canMaterialize` (`:3355`) checks the per-tick batch limit and
  `npcPhysicalBudget`.
- `spawnAtAnchor` (`:5912`) spawns real hulls fitted from their doctrine.
- `tickNativePhysical` (`:7225`) flies them with real warps (`buildWarpPlan` `:6468`,
  `tickWarpPlan` `:6499`) and physical gate jumps (`:7325`).
- `fallbackToVirtual` (`:7168`, reason `virtualized-empty-scene`) maps the physical phase back
  to a virtual leg. `cleanupPhysicalFlight` (`:5665`) saves hull condition and drones through
  `deploymentCondition.capture`, so damage survives the switch.

### Orders

Three seams exist. None is exposed on a route.

**Mission journeys: the move order.** `server/src/space/npc/ambientTraffic/livingMissionJourney.js`:

- `assign(flightID, spec, now)` (`:36`). `spec` is
  `{ownerID, kind, destination: {systemID, anchorID}, delayMs, holdPosition}`. It fails with
  `JOURNEY_INVALID_ASSIGNMENT` without an `ownerID` and `JOURNEY_NO_PILOTS` without actors.
- `handoff(flightID, ownerID, spec, now)` (`:78`), checked by `custody.canHandoff` and
  `custody.unreserved`.
- `redirect(flightID, ownerID, target, now, returning)` (`:119`), `JOURNEY_NOT_OWNED` unless the
  caller owns the flight.
- `returnHome(flightID, ownerID, now)` (`:134`), a redirect to `missionJourney.home`.
- Paths come from `territory.pathFor` (`livingMissionTravel.js:50`). `tickJourney` (`:194`)
  flies virtually or physically and spawns on observation (`:254`). Casualties are recorded.
- Public entry: `runtime.assignments.ready` / `claim(flight, {ownerID, kind, destination})`
  (`livingFlightAssignments.js:29`, `:34`; exposed at `livingUniverseRuntime.js:10104`).
  `_secondary/allianceAi/allianceDefence.js:76-112` claims and recalls flights this way.

**Limits:** a journey is a sortie. It must start from and return to a system on the flight's own
route, and it cannot re-home the flight (`livingMissionJourney.js:44-45`). There are no
waypoints, no queue, no completion events.

**Virtual fights: the attack order off-grid.** `scheduleEncounter` in
`livingConflictRuntime.js` takes explicit `attackerFlightIDs` and `defenderFlightIDs`. It is
the only order channel for flights without controllers. Encounters are fixed to one place and
capped at 4 flights per side (`:379`).

**Materialized hulls: the attack order on-grid.** `npcService.issueManualOrder(entityID, order)`
(implemented at `npcBehaviorLoop.js:4742`, kinds in `npcOrders.js:112`). Order shape per
`normalizeManualOrder`: `{type: attack | orbit | follow | holdFire | stop | returnHome, targetID,
movementMode, orbitDistanceMeters, followRangeMeters, allowWeapons, keepLock, allowPodKill}`.

- It promotes a `nativeAmbient` controller to `nativeCombat` and zeroes its think timer. Follow
  with `wakeNpcController(entityID, 0)`.
- One latched slot, not a queue. An accepted order returns an `orderID`; a replacement gets a new
  ID; a refusal keeps the old one. Acceptance does not mean arrival or a kill.
- `setBehaviorOverrides(entityID, overrides)` tunes a bot; LU drives it from
  `livingUniverseRuntime.js`. Commit `74700c8` let manual `attack` orders target other NPCs.
- Callers that prove it: `/capnpctarget`
  (`services/chat/capitalNpc/capitalNpcCommandHandlers.js`) and
  `services/mining/miningNpcOperations.js`.

Everything else about flight behaviour is hardcoded per phase in `tickNativeVirtual` and
`tickNativePhysical`: families on fixed routes with economy and protection holds
(`livingUniverseRuntime.js:7390-7445`).

### Combat

- **Off-grid, LU:** `chooseVirtualVictims` (`livingConflictRuntime.js:900`) is a dice table. It
  ignores fits and dogma. Inputs: system security, battle class, a campaign bonus, and each
  doctrine's `survivabilityProfile {virtualLossWeight, casualtyChanceMultiplier, combatPower}`
  (`:91`, from `regionalTrafficDoctrineCatalog.js:529`, `:683`). Police defenders always make the
  attacker lose (`:930`). Rolls use `deterministicUnit`, so they reproduce.
- **Off-grid, alliance AI:** `resolveVirtualEngagement`
  (`_secondary/allianceAi/allianceCombat.js:231`) multiplies hull count by role weight; the
  stronger side wins outright.
- **On-grid:** `configureConflictCombat` (`livingConflictRuntime.js:3985`) switches hulls to
  `nativeCombat` with behaviour overrides and drone wings. The NPC engine then fights with real
  modules, ammo and locks (`npcBehaviorLoop.js`, `npcCombatExecution.js`, `npcModuleLanes.js`).
  Hulls spawn dormant as `nativeAmbient`; `syncHostilityPostures` (`livingUniverseRuntime.js:9061`)
  wakes them.
- **Handover:** the conflict `tick` (`livingConflictRuntime.js:1100`) materializes an encounter
  when it becomes observed and collects real losses. If the player leaves, it dematerializes and
  the dice settle the rest when the window ends (`resolveEncounter`, `:1040`).
- **Other fight sources:** legacy-lane encounters every 45 min by default (`:1278`); since
  `2a63b68b` only pirate raiders within `LEGACY_MAX_JUMPS` (10, `:58`) of their hunting ground
  attack, and since `4020dd5d` they fly there by journey (`dispatchLegacyWings` `:345`,
  `dispatchConflictWing` in the runtime at `:3481`). Roaming contacts: `livingRoamingKernel.js`
  finds lane overlaps and `scheduleRoamingIntersection` (`livingUniverseRuntime.js:5354`) calls
  `scheduleEncounter`.

**Gap for the RTS:** a fight's result depends on whether the player watches it. An RTS needs an
off-grid resolver driven by each fit's DPS, EHP, range and speed, calibrated against on-grid
results.

### Mining

- NPC miners exist: the `miner` family, in wings of four.
- Off-grid: `completeVirtualMiningDuty` (`livingUniverseRuntime.js:2820`) runs real yield maths
  from each pilot's fit and skills (`buildOffGridYieldSnapshots`, `runOffGridMiningCycles`) and
  debits saved belt state through `applyPersistedMiningBatch`.
- On-grid: `registerMiningFlight` (`:6705`) runs real lasers through `miningNpcOperations`.
- Delivery: on docking, `settleAtStation` (`:6622`) calls `notifyMiningArrival`
  (`livingEconomyRuntime.js:2962`), which creates a `LEM-` deposit;
  `processPendingMiningDeposits` (`:4790`) credits station stock, which is the Rust market
  daemon's seed stock (`AdjustSeedStocks`).
- Hired crews (`industrialHirelings`) already mine and haul for a player under `/hireling`
  orders; the alliance proof of concept mines into `alliance.resources`.

**Gap for the RTS:** ore goes to the market, not to a faction stockpile that pays for ships.

### Industry

Stock EveJS runs player industry end to end on SDE data:

- Data: `tools/DatabaseCreator/database-creator.js:2816` reads
  `_local/sde/eve-online-static-data-3396210-jsonl/blueprints.jsonl` and writes the
  `industryBlueprints` table (`blueprintDefinitions`, `:2956-3051`).
  `server/src/services/industry/industryStaticData.js:67` `ensureBlueprintCache()` indexes it by
  blueprint and product.
- Services: `industryManagerService.js` (`Handle_InstallJob` `:91`, `CompleteJob`,
  `CompleteManyJobs`, `CancelJob`), `blueprintManagerService.js`, `facilityManagerService.js`,
  `industryMonitorService.js`.
- Engine: `industryRuntimeState.js` (about 5,790 lines). `quoteIndustryJob` `:2994`,
  `installIndustryJob` `:4646` (consumes materials through `selectExactIndustryMaterialInputs`
  `:4327`), `buildManufacturingMaterials` `:2592` (applies ME), `resolveJobTimeSeconds` `:2823`,
  `markIndustryJobReady` `:5341`, `deliverIndustryJob` `:5074` (output into inventory, client
  synced). Durable scheduler: `bindDurableScheduler` `:1558`, `handleDurableIndustryJobReady`
  `:1888`. `seedBlueprintForOwner` `:5570` grants BPOs.
- Activities (`industryConstants.js:9`): manufacturing, TE and ME research, copying, invention
  (`computeInventionProbability` `:333`, decryptors), reactions. Facility modifiers, cost index,
  POS and Upwell support.
- Dev commands: `/bp`, `/bpauto` (`industryChatCommands.js`: `seed`, `quote`,
  `build ready|instant`, `deliver`, `smoke`).

LU runs a separate, abstract NPC economy:

- `server/src/space/npc/ambientTraffic/livingEconomyIndustry.js` reads the same
  `industryBlueprints` table (`:290`) and falls back to invented "Foundation Assembly" recipes
  (`:321`). Jobs, blueprints and industry pilots are saved one row per entity
  ([LIVING-ECONOMY-PERSISTENCE.md](LIVING-ECONOMY-PERSISTENCE.md)).
- `completeJob` (`:1749`) calls `adjustStock` (`livingEconomyRuntime.js:4241`), which calls
  `marketDaemonClient.call("AdjustSeedStock")` on `externalservices/market-server`. NPC output
  becomes market seed stock, not inventory items.
- The economy pulse runs 30 ordered stages in `livingEconomyPulseStages/`, among them
  `12-factionShipyard.js`, `14-replacementDemand.js`, `21-industry.js`, `22-procurement.js`,
  `25-marketReprice.js` (`repriceShortages` `:6232`), plus salvage, reprocessing, mining
  settlement and freight.
- Faction production of hulls and modules for doctrines:
  [FACTION-ADVANCED-PRODUCTION.md](FACTION-ADVANCED-PRODUCTION.md). NPC T2 invention is shelved
  ([T2-INVENTION-AUTONOMY.md](T2-INVENTION-AUTONOMY.md)).
- Empire factions have a real supply chain: stock per station (`livingFactionResources.js`,
  `livingFactionEconomy.js`), hulls and fits required to deploy a flight
  (`livingFactionDeployment.js:18`, `DEPLOYMENT_HULL_REQUIRED`), and replacement demand after
  losses ([EMPIRE-ECONOMY.md](EMPIRE-ECONOMY.md)). `livingCorporationStock.js` counts issued
  hulls and fittings as a ledger.
- ISK is not finite: `livingFactionAccounts.js:24` sets `fundingPolicy: "recorded-subsidy"`.
  Pilot headcount is fixed at population build (1,000-5,000); the economy replaces hulls but never
  adds pilots.

**Gap for the RTS:** no path from a manufactured ship item to a fleet member. NPC fits are
authored doctrines (`space/npc/governance/doctrineAuthoring.js`, `defineDoctrine`;
[SHIP-DOCTRINES.md](SHIP-DOCTRINES.md)). NPC hulls live in `space/npc/nativeNpcStore.js`, apart
from `services/inventory/itemStore.js`. Hireling ships use synthetic IDs from
`SHIP_IDENTITY_BASE = 8_700_000_000_000_000` (`industrialHirelingContracts.js:52`).

### Sovereignty and territory

- Stock sovereignty is complete and saved in the `sovereignty` table (`sovConstants.js:3`,
  `sovStore.js:14-20`): alliances, systems, hubs, skyhooks.
- Ownership changes through entosis: `space/modules/entosisLinkRuntime.js` drives
  `sovCaptureState.js` (`beginEntosisScoring` `:516`, `prepareOrResumeCompletion` `:338`) and
  `sovState.js:3017` `commitInitialSovereigntyHubCapture`. Admin shortcuts:
  `captureSystemForOwner` and `loseSystemSovereignty` (`sovGmState.js:721`, `:736`).
- Only nullsec can be claimed:
  `server/src/services/sovereignty/sovSystemRules.js:71-72` returns
  `Number.isFinite(security) && security <= 0`.
- LU territory is a separate, static highsec table: `livingEmpireTerritory.js:54` `owner()`,
  computed at population build and saved as `corporateTerritories`
  (`livingUniverseRuntime.js:2253`). It never changes during play.
- Nothing in `_secondary/allianceAi/` or `space/npc/` calls sovereignty.

**Gap for the RTS:** capture outside nullsec, and any AI use of capture.

### AI opponent

[AGENT-LAYER.md](AGENT-LAYER.md) splits the server into mechanics (stock EveJS), bots (LU) and
politics. The politics layer "does not exist"; the doc proposes it as a separate service
(`:398-410`).

The one working decision-maker is `server/src/_secondary/allianceAi/`
([changelog/alliance-ai-poc.md](changelog/alliance-ai-poc.md)):

- Off unless `config.allianceWarEnabled` (`server.js:47`, `:231`).
- Two hardcoded alliances, Otosela Compact and Uemon Directorate, in adjacent lowsec systems
  (`allianceCatalog.js:17-18`, `:75-113`). The enemy is "the other one" (`getEnemyOf`, `:215`).
- `setInterval(pulse, BRAIN_TICK_MS)`, 5,000 ms (`server.js:116`, `allianceCatalog.js:171`).
- `allianceBrain.js` `tick` (`:340-386`): `replenishFleets` (`:40`) keeps mining 3, defence 1,
  raid 1 fleets (`allianceCatalog.js:32`); `tickMiningFleets` (`:98`) hauls home at 8,000 m³ or
  after a 180 s cycle; `tickRaidFleets` and `planRaid` (`:218-318`) always target the enemy's
  home Fortizar; `detectIncomingRaid` and `detectHomeAggression` feed `dispatchDefence`.
- Raid ships are spawned from nothing with `spawnNpcBatchInSystem` (`allianceFleets.js:129-147`).
  Travel is a flat 45 s timer (`allianceTravel.js:33`). On-grid fighting goes through
  `combat.engageFleet`.
- Defence borrows up to two LU flights with `lu.assignments.claim` (`allianceDefence.js:76-89`)
  and orders them with `npcOrderDispatch.engage` (`allianceDefenceRuntime.js:79-86`).
- Ore credited by `creditResources` (`allianceState.js:222`) is never spent. State is in memory
  only (`allianceState.js:8`); only defence operations are saved, under `npcRuntimeState`
  `/allianceStrategy` (`allianceDefenceRuntime.js:7-8`).
- Mining wings deliver no ore while a player watches; packaging does not gate the feature
  (`alliance-ai-poc.md:267-315`).
- Useful structure: decisions take their collaborators as arguments, so they test against stubs
  (`allianceBrain.js:10-13`). `allianceHome.js` creates alliances and corporations headlessly
  (`:78-162`) and seeds a Fortizar (`ensureFortizar`).

Scenario authoring ([MAP-AUTHORING-PLAN.md](MAP-AUTHORING-PLAN.md)): `authoredMap.js` has four
layers (territory, bases, huntingGrounds, camps) with a validator; `authored/startingMap.json`
ships empty. Changes reach a world only through `ResetNPCWorld` (`:166-170`). Claims are highsec
only and bases are hand-written (`:201`, `:245`). There are no player slots or win conditions.

**Gap for the RTS:** strategy (valuing targets, expanding, choosing wars), a relations table for
more than two sides, a finite treasury, production that spends resources, saved state, real gate
travel for AI fleets, and any use of sovereignty or structures.

### Teleport and ship takeover

Teleport exists:

- `services/chat/commands/transport.js`: `/tr` (`handleTransportCommand` `:1158`, executed by
  `executeSessionTransportTarget` `:812`), `/solar` (`:1045`), `/tele` (`:1354`).
- These call `server/src/space/transitions.js`: `jumpSessionToSolarSystem` (`:4798`),
  `jumpSessionToStation` (`:4794`), `jumpSessionToDockableLocation`, and
  `spaceRuntime.teleportSessionShipToPoint` (`space/runtime/spaceRuntime/pilotCommands.js:148`).
- LU Monitor `POST /teleport` already lands a character at a fleet's belt
  ([LU-MONITOR.md](LU-MONITOR.md)).

Boarding exists for item-backed ships only:

- `shipService.js:1904` `Handle_Board` calls `transitions.js:3653` `boardSpaceShip(session,
  shipID)`, which looks the hull up with `findShipItemById` (`:3705`).
- It requires an item-store ship, the same system and grid, an empty hull and
  `SPACE_BOARDING_RANGE_METERS`. It transfers ownership
  (`transferItemToOwnerLocation(..., {reownContents: true})`, `:3861`); `disembarkSession` leaves
  the old hull empty; `attachSessionToExistingEntity` (`space/runtime/scene/sessions.js:651`)
  attaches the session.
- Docked swap: `characterState.js:4670` `activateShipForSession`.
- Session changes: `network/clientSession.js:713` `sendSessionChange` (`shipid`,
  `solarsystemid2`); `applyCharacterToSession` (`characterState.js:4301`) re-derives the session
  after the character record changes. A same-system jump without an override sends no
  SessionChange and freezes the ship (comment near `transitions.js:4840`).

**Gap for the RTS:** NPC hulls have no item-store record, so they cannot be boarded. Nothing turns
an NPC entity into a player ship or gives an empty player hull to an NPC controller. No
"possess" or "takeover" code exists.

### Mod API

`server/src/modApi.js` ([MOD-API.md](MOD-API.md)) lazy-loads named domains: `npcService`,
`npcBehaviorLoop`, `npcOrderDispatch`, `space`, `worldData`, `itemStore`, `liveFittingState`,
`livingEconomyRuntime`, `livingUniverseRuntime`, `industrialHirelingCommand`,
`industrialHirelingContracts`, `sessionRegistry`, `chatCommands`, `gameStore` and others.

- Spawn through `/npc` with `executeChatCommand(session, text, null, {})`. The `null` chat hub
  sends the reply `{handled, success, message}` back to the caller.
- Give items with `itemStore`, `/giveitem`, `/ship` (hull lands in the hangar only,
  `itemSeeding.js:543`).
- Six events, among them `SPACE_ENTITY_DESTROYED` and `SPACE_TICK_AMBIENT`.
- `transitions` is not a named domain; moving and boarding go through chat commands or a direct
  require.

### Scale ceilings

- Population 1,000-5,000 ships (schema default 1,000, `xeve.js:1058`), about 2,700 flights at
  5,000.
- Materialized caps (schema default / play tree): 48 / 64 per system, 120 / 180 global, 2 per
  tick (`xeve.js:1207-1234`). The global cap is clamped to at least the per-system cap
  (`npcPhysicalBudget.js:51`).
- NPC thinking: 3 controllers and 2 ms per scene per 100 ms tick (`npcBehaviorLoop.js:182-183`).
  Ordered hulls react slowly in a large fight.
- Measured: 400 hulls cost about 15 ms per tick headless; a live 165-entity fight averaged about
  51 ms per tick. Materialization can spike to seconds; the worst logged was 3.7 s for a
  three-ship wing in `spawnAtAnchor` ([FLEET-SCALE.md](FLEET-SCALE.md)).
- Time dilation is bounded 0.1-1.0 (`runtime.js:1335`) and applied universe-wide from overall
  lateness. Per-system dilation is not wired.
- Not measured: the cost of one NPC think under `EVEJS_TICK_PROFILE`. Measure it before
  promising responsive orders.

## Summary by feature

| Feature | Exists | Missing |
| --- | --- | --- |
| Map | Atlas draws systems, gates and fleets, including fleets mid-jump; filters; replay bar | Selection and orders; push updates; position history |
| Off-screen fleets | Real gate routes, materialize on arrival, damage carried over | Nothing major |
| Move | Mission journeys with path planning and custody | Permanent re-homing, waypoints, queue, completion events |
| Attack | `scheduleEncounter` off-grid, `issueManualOrder` on-grid | Pursuing a moving target; more than 4 flights a side |
| Combat | Real modules on-grid | Fit-based off-grid resolver |
| Mining | Real yields, saved belts, delivery to station stock | Faction stockpile that pays for ships |
| Industry | Full stock industry on SDE data | Turning a built ship into a fleet member |
| Take system | Stock sov and entosis in nullsec | Highsec and lowsec capture; AI use |
| AI opponent | Two-alliance proof of concept | Strategy, economy, persistence, relations |
| Take over a ship | Teleport, board item-backed ships | Boarding an NPC hull; giving the old hull to an NPC |
| Scale | 1,000-5,000 simulated ships | More than 64 real ships per system |

## What has to be built

1. **Owned fleets.** A flight type owned by a player or AI identity with a home that orders can
   change and a route set by orders instead of a fixed loop. It must not need a logged-in
   session; every current write path does.
2. **Command layer and `rtsBridge`.** A `_secondary` service, a sibling of
   `_secondary/luMonitor/server.js` on loopback with the same handshake-file auth. Orders: move,
   mine, attack, capture, build, take over. Per-fleet queue, order IDs, completion events. An SSE
   stream so the Atlas stops polling. Register each hook in its own `try`/`catch`
   ([SEAM-PILOT.md](SEAM-PILOT.md)).
3. **Item-backed fleet ships.** Each fleet ship is a real item-store ship with its fitted
   modules, flown by an NPC controller. Building a ship then adds a fleet member, and takeover
   becomes teleport, board, and hand the old hull to an NPC controller. This is the hardest piece
   and has no precedent in the code. The alternative, swapping an NPC entity for a freshly
   materialized item hull at the same position, touches the same systems.
4. **Fit-based off-grid combat.** Resolve fights from DPS, EHP, range and speed derived from dogma,
   calibrated so watched and unwatched fights agree.
5. **Capture.** Either lift the `security <= 0` rule for the RTS, or make LU territory mutable and
   give it a capture mechanic.
6. **Faction economy.** A finite treasury and stockpile for each side; mined ore and built ships
   flow into it; production spends it.
7. **AI strategist.** A service that reads the same state the player sees and issues orders
   through the same command layer. Reuse the alliance brain's structure (collaborators as
   arguments).
8. **Atlas command UI.** Select a fleet, right-click a system to order, show order queues and
   progress, a "take over" action, and a production view.
9. **Scenario.** Player slots, starting systems and win conditions, authored through
   `authoredMap.js` or a new layer beside it.

## First vertical slice

Build one hull with stock industry, commission it into a fleet the player owns, move it by
clicking the Atlas, then teleport into it. That exercises pieces 1, 2, 3 and 8 before investing
in combat, capture or the AI.

## Open decisions

- **Where systems can be taken.** Nullsec only with stock sov and entosis, or a new ownership
  model that covers highsec.
- **The AI's economy.** The same stock industry pipeline as the player (fair, costly), or LU's
  abstract economy (cheap, asymmetric).
- **World.** A separate RTS scenario world, or play on top of the living universe.

## How this was checked

Four read-only surveys read the docs and code on 2026-09-29. Nothing was run end to end.

Confirmed directly in source:

- The order seams, order shape and ceilings in [EXTERNAL-CONTROL.md](EXTERNAL-CONTROL.md).
- `sovSystemRules.js:71-72`, the nullsec-only claim rule.
- `livingFactionAccounts.js:24`, `fundingPolicy: "recorded-subsidy"`.
- `livingMissionJourney.js:36`, `:78`, `:119`, `:134`: `assign`, `handoff`, `redirect`,
  `returnHome` with their owner and custody checks.
- `transitions.js:3653` `boardSpaceShip` and its `findShipItemById` lookup at `:3705`.

Every other line reference came from a survey and was not opened again. Scale figures come from
[FLEET-SCALE.md](FLEET-SCALE.md) and the config schema, not new measurements.
