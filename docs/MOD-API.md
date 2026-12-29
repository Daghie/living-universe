# Engine calls for secondary mods

New secondary services use [modApi.js](../server/src/modApi.js) for engine calls.
The alliance AI, LU-Monitor and mining missions use this boundary. Existing stock
secondary imports are recorded by the fast-lane guard; a new direct engine import
fails that guard.

Port 261223.2: LU's add-ons beside stock files import engine modules directly, also where modApi has the name; they are on the guard's list, to be moved to modApi in LU 1.0.4.

Hold the API module and read its named domains inside a function or explicit
bootstrap. Its import loads no engine domains, starts no world, and starts no
workers. A domain loads on first access and retains its existing singleton.

```js
const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));

function stopShip(entityID) {
  return engine.npcService.issueManualOrder(entityID, { type: "stop" });
}
```

Destructuring a domain at module scope spends that laziness immediately. Read
functions through `engine` when called. Service factories can receive named
domains during `exec()` once the server has booted. LU-Monitor resolves optional
domains independently so losing one section does not disable hiring.

## Named domains and ownership

The declarations in the API module are the complete domain list. These groups
explain why the current consumers need them; their existing modules still own
validation, gates, persistence and mutation.

| Calls | Named domains |
| --- | --- |
| Spawn, command and inspect NPCs | `npcService`, `npcData`, `npcBehaviorLoop` |
| Declare NPC combat group relations | `npcCombatRelations` |
| Offer LU-generated agent missions and hear mission changes (b26 LU missions) | `agentMissionRuntime` (`setExternalMissionHooks`, whose offer provider gets a third argument `past = { history, lastMissionID, sequence }` from the pilot's saved state; `getMissionRecord`, `removeOfferFromJournal`, `getPendingMissionBonusDecision`; the listener also gets `accepted_expired` when an accepted mission runs out of time), `missionAuthority` (`registerExternalMissions`, LU range only), `missionRuntimeState` (read a pilot's mission history) |
| Generated LU missions (mission builder v1, `_secondary/luMissions`): the local pirate faction of an agent's system for combat missions, read once per agent into the agent index | `pirateFactionPolicy` (`resolvePirateFactionKeyForSystem`), `securityBands` (`getSecurityBand`), `agentAuthority` (`listAgents`); combat pay equal to stock: `standingRuntime` (`getCharacterDivisionConnectionsLpMultiplier`, read only) |
| LU Corp combat missions (b34, `_secondary/playerCorporations/wiring.js`): a combat pilot's mission loyalty points go to the member's own LP wallet, once per window (idempotent by key) | `lpWalletState` (`adjustCharacterWalletLPBalanceDurable`) |
| Answer a login-delivered client module's RPC (b27 LU missions client, `_secondary/luMissionsClient`): its service extends the stock base class | `baseService` |
| Register agents at boot (LU mission sample, `_secondary/luMissionSample`): whole-list `registerExternalAgents` (never a CCP agent ID), one cache drop; site templates answered for `lu-missions:` IDs; borrowed portraits | `agentAuthority` |
| Read fitted weapons, ranges, doctrine and repair totals | `npcEquipment`, `npcTackle`, `allianceWarDoctrineCatalog`, `npcCatalogRegistry`, `fittedShipProfile`, `damage`, `repairLedger` |
| Quote and settle an assigned fleet ship’s repair at a station | `stationRepairRuntime` |
| Read scenes, systems and live population | `space`, `worldData`, `livingUniverseRuntime`, `livingUniverseInspector`, `livingEconomyInspector`, `livingEconomyRuntime`, `livingFactionIndustryRequests`, `livingPilotActivity`, `livingModuleHost` |
| Resolve factory employers, allocate lendable stock and refine materials | `factionProductionOwners`, `livingLendableStock`, `livingEconomyReprocessing`, `reprocessingStaticData` |
| Plan PI operators: faction goods, planet resources and operating territory | `factionProductionGoods`, `planetStaticData`, `livingTerritories` |
| Hire crews and inspect contracts | `industrialHirelingCommand`, `industrialMiningCrewCatalog`, `industrialHirelingContracts` |
| Read or update inventory through its owner | `itemTypeRegistry`, `itemStore`, `specialShipHoldRegistry`, `liveFittingState`, `typeListAuthority` (does a type match a client type list, e.g. a mining crystal's ores) |
| Establish corporations and structures | `corporationState`, `structureState`, `structureConstants`, `structureLocation` |
| Project synthetic members into a player corporation and announce member changes | `corpReadOnlyEmployeeProjection`, `corporationNotifications` |
| Show player corporation members as capsuleers in Local and the station guest list, as the LU pilot presence does | `stationGuestLists` |
| Author ships and fits by item name; derive and train pilot skills at stock rates | `doctrineAuthoring`, `skillTrainingMath` |
| Base player corporation members at the HQ office, issue corp hangar hulls, follow HQ moves and buy hulls from LU seed stock at catalog prices | `corporationRuntimeState`, `corporationOfficeInventoryObservers`, `corporationHeadquartersListeners`, `livingEconomyCatalog`, `marketDaemonClient` |
| Recruit player corporation members: pay campaigns and join bonuses from a corp wallet division, find a join bonus refund's receipt (`findOwnerReceipt`, read only), and read the CEO's corporation management skills for the member cap | `corpWalletState`, `walletAuthorityReceiptState`, `skillState` |
| Send an automated EVE mail from a corporation, as stock sends its welcome mail (`sendMail`, `MAIL_STATUS_MASK_AUTOMATED`); recruitment tells a campaigning CEO about new applicants | `mailState` |
| Mine idle player corporation members off grid in belts near home, order roids by ore value, and post corp tax lines | `miningOffGridCycle`, `miningDogma`, `miningRuntimeState`, `livingMiningValue`, `fittedShipProfile`, `corpWalletState` |
| Build with idle player corporation industrialists from LU recipes, drawing materials from and delivering products to LU seed stock | `livingEconomyIndustry`, `livingEconomyCatalog`, `marketDaemonClient` |
| Fly player corporation op squads on grid: register member hulls as NPC profile rows, reserve physical ships, spawn and order the managed mining fleet, and keep its ore | `npcCatalogRegistry`, `npcPhysicalBudget`, `miningNpcOperations`, `space` |
| Recover a paid Corp weapon discharge and read the dungeon's exact target, accepted hit or kill | `targetDamageApplication`, `corpCombatReceipts` |
| Fight player corporation combat ops on grid: list combat anomalies and LU pirate flights, materialize a site's rats, tell pirates from other NPCs, declare the op hostile to them and credit its kills | `dungeonRuntime`, `dungeonAuthority`, `dungeonUniverseSiteService`, `livingUniverseRuntime`, `npcHostilityClasses`, `npcCombatRelations`, `npcThreatMemory`, `npcService` |
| Run a player corporation's own industry and work: plan and install corp industry and research jobs, reprocess, sell through corp sale orders, keep fuel, PI colonies and customs taxes, kit and member ship deliveries through item custody, corp bookmark folders, explorer scanning and hacking, salvage of member wrecks, corp skill plans and saved fittings for the career ladders, contracts, and who drives world state | `industryStaticData`, `industryRuntimeState`, `industryConstants`, `industryRestrictions`, `industryJobSpeed`, `researchRuntime`, `researchRuntimeState`, `researchAuthority`, `agentAuthority`, `reprocessingConstants`, `reprocessingRuntime`, `marketRules`, `structureServiceModules`, `planetRuntimeStore`, `planetOrbitalState`, `planetCostCalculator`, `walletState`, `itemCustody`, `deliveryItemCustody`, `simulationInventoryProjection`, `miningInventory`, `fleetHangarInventory`, `bookmarkRuntimeState`, `bookmarkRuntimeAccess`, `bookmarkNotifications`, `signatureRuntime`, `hackingBoardEngine`, `hackingContainerState`, `hackingMgrService`, `careerHackingEvidence`, `nativeNpcStore`, `nativeNpcWreckService`, `salvagerRuntime`, `droneRuntime`, `entityDogmaView`, `npcScenePort`, `liveModuleAttributes`, `corpSkillPlanState`, `fittingStore`, `fittingRuntime`, `contractRuntimeState`, `corpGoalsState`, `corpGoalDeliveries`, `corpGoalNotices`, `corpGoalFunding`, `asteroidData`, `asteroidService`, `referenceData`, `chatHub`, `persistenceRoles`, `syntheticPilotStandIn` (stand-in sessions for the corp's members) |
| Stack a player corporation's office division after a member drop, as the client's Stack All does (`mergeStacks`) | `invBrokerItemCustody` |
| Read a hull's capacitor and the passive shield recharge switch, to run its fitted tank and warp it off before it dies (`_secondary/pilotBrain`) | `entityCapacitor`, `runtimeState` |
| Order a player corporation op's hulls one by one from LU Command: warp a hull to a celestial or an op mate, out of the fight, or home | `npcRuntime` (`warpToPoint`), `npcService` |
| Read or generate an alliance badge | `allianceImageStore` |
| Change the owner skill-training multiplier live, preserving old-rate progress and refreshing queues/learning attributes | `skillTrainingControl.setSkillTrainingSpeed(multiplier)`; `registerTrainingSpeedOwner(name, prepare)` joins a synchronous owning-row commit/rollback and releases its snapshots before job repair |
| Resolve players and execute commands | `sessionRegistry`, `chatCommands` |
| Read killmails and name Living Universe pilots | `killmailState`, `livingUniversePilotDirectory` |
| Name a player who is not online (LU Monitor killmails): `characterState.readSharedCharacterRecord(characterID)`, the shared read-only record (LU pilots answered too); never write through it | `characterState` |
| Plan mining and run existing mining operations | `lowsecResourcePolicy`, `miningNpcOperations`, `miningResourceIntelligence`, `miningRuntimeState`, `miningOffGridCycle`, `miningDogma`, `iceSystemAuthority` |
| Create finite pirate home deposits and check their admitted systems | `dungeonRuntime`, `dungeonUniverseSiteService`, `lowsecAnomalyResources`, `livingLowsecCorridors` |
| Place LU hulls like a player gate jump-in and give them the jump cloak (`_secondary/livingGateTravel`) | `spaceTransitions` (`buildGateSpawnState`), `shipCloak` (`applyStargateJumpCloakState`), `staticSceneEntity` (`buildObserverStargateJumpFxOptions`) |
| Read world time (`livingSimClock.simNow()`) and queue on-demand work into the next pirate hunt tick (`livingPirateHunts.requestInTick`), for the Gridcheck lu plugin's `/trigger` routes | `livingSimClock`, `livingPirateHunts` |
| Move the Living Universe clock on an e2e-marked test world only: `livingSimClock.advance(ms)` (answers `{ success, simNowMs, offsetMs }`, or `NOT_E2E_WORLD` / `WARP_RUNNING` / `BAD_STEP`; a played world can never be moved) and run off-grid passes back to back with `livingSimWarp.createSimWarp(...)`, plus the economy's `getPulsePromise`, `listTelemetrySnapshots(sinceMs)`, `setWorkBudgetOverrideMs`, for the Gridcheck lu plugin's `/clock`, `/economy`, `/warp` routes | `livingSimClock`, `livingSimWarp`, `livingEconomyRuntime` |
| React to engine moments and read an LU hull's weapons timer: `livingPilotEvents.on(name, fn)` for `npcTargeted`, `npcUntargeted` (a player's lock on an NPC completes / ends), `playerLandedOnGrid` (warp ends, jump cloak ends), `playerLeftSystem`, `playerEnteredSystem` (ship, systemID, fromGateID|null, nowMs), `playerDocked`, `playerUndocked` (listeners are memory-only, O(1) per event, errors are caught; the engine only calls them), and `livingWeaponsTimer.hasWeaponsTimer(entity, nowMs)` / `weaponsTimerUntil(entity)` (60 s after an LU hull activates any offensive module on a player or player property; memory-only) | `livingPilotEvents`, `livingWeaponsTimer` |
| An LU hull that attacked an innocent player in high security is a criminal for 15 min (`crimewatchLivingPilotCriminalEnabled`): `livingCriminalTimer.isCriminal(entity, nowMs)` / `criminalUntil(entity)`, and `aggressedCharacter(entity, characterID, nowMs)` (the hull acted on that player in the last 5 min: return fire is legal); memory-only and keyed by hull itemID (lost on dematerialise or restart), written by Crimewatch | `livingCriminalTimer` |
| Plan faction market imports and escorted low-sec pick-ups: an empire's own high-sec territory and its reach in jumps (`livingEmpireTerritory.forWorld(worldData)`, `territoryReach.reach(graph, start, allow, maxJumps)`), a system's security band (`securityBands.classifySystem`, `SECURITY_BAND`) and the empire list (`empireEmployers.EMPIRES`); read-only (`_secondary/factionMarkets/imports.js`, `_secondary/marketEscortedRoutes.js`) | `livingEmpireTerritory`, `territoryReach`, `securityBands`, `empireEmployers`, `worldData` |
| Count a faction's free freight-escort wings for escorted and pirate pick-ups with the shipment escort's own employer predicate (`livingSpecialtyProtection.employer(flight)`); read-only (`_secondary/marketEscortedRoutes.js` census) | `livingSpecialtyProtection` |
| Read the gate graph: `marketTopology.getNeighborSystemIDs(systemID)` (read-only; the danger map builds its per-home distance index and detours on it) | `marketTopology` |
| Read which systems hold a live Incursion and hear when that changes: `incursionLifecycle.listTales()` (read-only; a tale with no `terminal` is live, its systems are `placement.systems[].solarSystemID`) and `incursionLifecycle.subscribe(fn)` (called after every create, phase, expiry, defeat and settlement); `_secondary/livingIncursionAvoid` rebuilds its blocked-system set there and hands it to the danger map | `incursionLifecycle` |
| Report a victim attack to the combat brain and listen for attacks on LU hulls: `livingCombatPilots.calls.report({ factionID, victimFlightID, victimRole, attackerCharacterID \| attackerFlightID, attackerShipTypeID \| mass, systemID, position, atMs })` files the victim's evidence row, opens or joins the ONE help call of the attacker's area (one call covers the attackers within 5 gates; waves, hunt, camp; memory only) and emits `calls.onAttack.subscribe(fn)` / `.unsubscribe(fn)` with `{ factionID, systemID, attackerCharacterID \| attackerFlightID, callID \| null, source: player \| npc \| virtual, atMs }` (throttled to a new attacker+system, or >= 60 s after the last emit for it; `callID` names the call when one is open; listeners are memory-only, errors are caught). `calls.licence(flightID, characterID)` is true for a wing of a live call naming that player (npc admission reads it) | `livingCombatPilots` |
| Search for a player the way a hunter hunts, for the hostile-wing hunt (`_secondary/livingGank/playerSearch.js`): `hunterIntel.scanCandidates(origin, targetPosition, locations, { order, maxCandidates })` and `hunterIntel.SENSOR` (read only; public warp destinations only, no probes) | `hunterIntel` |
| Existing table repositories, shutdown and gates | `gameStore`, `tableRepository`, `subsystemGates` |
| Confirm a queued durability handoff before acknowledging dependent work. `handoffFence` never waits on the game thread and reports `durable` or `pending` | `durableHandoff` |
| Create finite capsuleer fleet ports and bounded recovery queues | `capsuleerFleet`, `deadlineQueue` |
| Intersect the existing main-thread GC observer with diagnostic segments | `performanceTelemetry` |

`industryRuntimeState.getManufacturingDeliveryEvidence(jobID)` reads only committed native manufacturing-job and inventory-output receipts. It returns the delivered owner, installer, product, manifest quantity and delivery identity, or an explicit absent/pending/error result. It performs no inventory migration or synchronous flush. Corporation-project recovery uses it to admit one immutable job intent; reservations and current blueprint recipes are not delivery evidence. `itemStore.getIdempotentGrantReceipt(key, { persistedOnly: true })` selects the saved receipt without creating or fencing inventory state; malformed or unavailable records remain ambiguous.

A resumable persistence owner can pass `flushTableSync(table, { syncWaitMs })`
through its table repository. The timeout leaves the batch queued and reports
`success:false, pending:true, busy:true, timedOut:true`; keep the staged receipt and
retry before dependent work. Calls without this option retain the 5 s fence.

The engine first uses `livingUniverseRuntime.getDefaultLivingUniverseRuntime({ create: false })`
to query the running default without constructing a separate universe. Its
`protection.aggression(victim, attacker, nowMs)` accepts
actual incoming aggression after NPC threat memory records it. It validates a
live pirate miner/hauler's identity and publishes bounded witnessed evidence;
`nowMs` is wall time, as used by the protection scheduler. The existing allocator
retains ownership of reach, force, reservations and dispatch limits.

This is an in-process compatibility boundary. Returned scenes and controllers are
live objects, not transferable snapshots. Keep mutations in the existing owning
functions. A future planner may prepare read-only proposals through a domain
interface, but only the world owner may validate and apply them at its existing
phase. The API introduces no scheduler, queue, second world store or worker.

## Events for new services

Use `runtimeContext.extensions` during secondary-service `exec()`. The context supplies the host directly. Register a listener with
`context.extensions.onNotify("space.scene.observed", listener)`. Point constants
are available from `server/src/extensions/points.js`. The host calls
listeners synchronously in registration order and catches each listener's error.
Listeners run on the world thread. Keep their work bounded; launching an async
callback does not grant permission to mutate the world after the phase has ended.

| Point | Arguments | Timing |
| --- | --- | --- |
| `SPACE_SCENE_OBSERVED` | `scene, session` | After an attach reaches its scene-observed lifecycle call, including an additional observer |
| `SPACE_SCENE_UNOBSERVED` | `scene` | Detach/disembark leaves the scene with no sessions |
| `SPACE_ENTITY_DESTROYED` | `scene, entity, options` | A combat-destruction call returns success; the entity is the removed object |
| `SPACE_SESSION_DETACHING` | `session, options` | Before a valid space session begins detaching |
| `SPACE_TICK_AMBIENT` | `runtime, nowMs` | After the existing LU module pass, before structure and scene ticks |
| `SPACE_TICK_TELEMETRY` | `runtime, nowMs` | After existing performance capture, before the runtime tick returns |

The events fire independently of Living Universe feature gates. They neither
replace existing dispatch nor replay an existing module pass. Event timestamps
are the existing wall-clock runtime time. Destruction options retain the caller's
`destructionNowMs`; do not reinterpret it as a new scheduling clock.

Register each listener independently inside `exec()`, including its module load:

```js
exec(context) {
  for (const register of listenerRegistrations) {
    try {
      register(context.extensions);
    } catch (error) {
      log.warn(`Optional listener did not start: ${error.message}`);
    }
  }
}
```

Each registration function requires only its own listener module. A shared
top-level require of all listener implementations would defeat this isolation.
The six events describe lifecycle opportunities, not an advisory-work coordinator.
New domain deadlines remain with their current owners.

## Command replies and standing orders

`chatCommands.executeChatCommand` returns `{ handled, success, message }` for a
command. A refusal or unknown command has `success: false`; successful queries
also have `success: true`. A background job's accepted reply means it was started,
not that its later work completed. Plain chat returns
`{ handled: false, success: false }`.

Since EVE.js 0.12.9 a handler may be asynchronous, in which case you get a
promise of that object rather than the object. `/npcclear` is the first one:
it clears controllers in chunks of eight and yields between them, so a large
clear does not stall the tick. Settle the return value before reading it:

```js
const result = chatCommands.executeChatCommand(session, line, chatHub, {});
const settled = result && typeof result.then === "function" ? await result : result;
```

Callers that cannot await should use `Promise.resolve(result).then(...)`, which
is what the XMPP bridge does. Reading `.handled` off an unsettled promise gives
`undefined`, and an unknown-command fallback then fires for a command that ran.

The command handler decides success. LU-Monitor uses this boolean and retains a
wording fallback only for an older handler that supplies no boolean.

`npcService.issueManualOrder(entityID, order)` returns an `orderID` when accepted.
An active order stores that same ID in `data.manualOrder.orderID`. Reissuing even
an identical order gives it a fresh server-generated ID. A refused order leaves
the current ID intact. An explicit clear, resume, or the existing missing-target
policy can leave `manualOrder` null.

Compare the returned ID with the current controller's `manualOrder.orderID` to
check whether the request is still standing. Clearing an order removes that ID.
A resume request has a receipt ID but no standing manual order. IDs are opaque
and callers cannot choose them. They do not prove arrival, a kill, or completion,
and a new order still replaces the single slot. Waypoints remain the caller's job.

## Qualification

The fast lane checks import isolation and the secondary boundary. World tests
exercise command replies, order replacement and the six events through their
owning runtime paths. The panel tests check that explicit success wins over
contradictory wording. [Qualification notes](changelog/mod-engine-api.md) distinguish
automated evidence from the outstanding player-observed performance measurement.
