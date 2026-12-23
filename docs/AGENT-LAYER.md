# Living Universe as an agent substrate — measured analysis

## Strategic fleet ownership decision, 2026-09-08

The twenty empire specialist employers now use [shared faction supplies](EMPIRE-ECONOMY.md).
Their issued equipment and flight custody retain the corporation identity. [Faction cooperation](EMPIRE-COOPERATION.md)
authorizes defence and escorts between those employers without creating alliance membership.
The corporation-owned reserve statements below continue to apply to other NPC corporations.

Existing NPC corporations will own strategic fleets' persistent pilots and
supplies. The maintainer selected this model in issue #170. An alliance provides
command authority over explicitly affiliated corporations, rather than owning
another population or supply ledger.

Implementation of the strategic planner must follow these rules:

- A corporation keeps ownership of its actors, issued hulls, equipment,
  replacement holds and stock. A strategic order borrows an eligible flight
  through [flight assignment custody](FLIGHT-ASSIGNMENTS.md). It does not mint
  pilots or supplies to satisfy a requested fleet size.
- Alliance membership and authority must be an explicit persisted mapping of
  existing corporation IDs to an alliance. Names, matching factions and the
  proof-of-concept catalog are not membership. An unmapped corporation cannot
  be commanded by an alliance. Selecting the actual member corporations belongs
  to the strategic planner implementation and must respect their territorial bases.
- Each operation records its commanding affiliation and contributing flights.
  Claims use one operation owner ID, while losses and replacement demand remain
  charged to each contributing corporation's existing ledger. Changing alliance
  membership cannot transfer stock or erase an outstanding flight reservation.
- The client-facing pilot identity must remain the owning corporation's identity.
  Any alliance identity must follow the persisted membership mapping. It cannot
  be assigned from a fleet's display name.
- Existing saves keep their corporation populations and stock unchanged. A save
  migration may add membership and operation records; it must not copy stock into
  an alliance ledger or convert anonymous proof-of-concept hulls into free issued
  ships. Operations without valid membership must decline dispatch.

Home defence now uses this contract. The strategic operation persists its command membership and
contributing flight IDs, while Living Universe retains travel, hulls, losses and replacement stock.
Mining and raid wings remain the original proof of concept. Configuration, save compatibility and
the limits of the first defensive operation are documented under
[persistent defensive operations](changelog/alliance-ai-poc.md#persistent-defensive-operations).

## Original analysis

**Written 2026-08-21.** What Living Universe actually simulates, so that "can I build autonomous
NPC factions on this?" does not have to be re-derived. For crews that work *for the player*, see
[LU-MONITOR.md](LU-MONITOR.md).

The driving question: **how much of a full NPC-alliance simulation — bots in alliances, claiming
sov, mining, running response fleets, hot-dropping, waging wars — already exists?**

## How these numbers were produced

Everything below was read directly out of `packaging/patches/files/` (the mod's
final bytes) and `the stock-0.12.6 tagserver/src/` (clean stock server). Paths are relative to the
workspace root unless stated. Counts came from `grep -c` over the named construct; population
figures were computed by re-running LU's own formula in `node`.

Reading `patches/files/` rather than an installed tree is deliberate: it is the mod's authoritative
content, independent of port state, so this analysis does not go stale as `main/`
advances.

**Nothing here was verified at runtime.** This is a static read. Treat behavioural claims as "what
the code says it does", and `server/scripts/verify*.js` as the thing that settles it.

## Executive summary

The stack is three layers, and the top one does not exist.

| Layer | Owner | State |
| --- | --- | --- |
| **Mechanics** — sov, alliances, wars, fleets, cynos, structures | Stock EveJS 0.12.6 | **Complete and unused by LU** |
| **Bodies & logistics** — pilots, travel, materialization, industry, freight, loss replacement | Living Universe 0.3.0 | **Complete and good** |
| **Politics** — who wants what, who hates whom, why | *nobody* | **Does not exist** |

The single most important finding: **stock EveJS already implements every mechanic in the original
question.** LU does not touch any of it. What is missing is not machinery — it is an agent that
decides to use the machinery.

## Layer 1 — what stock EveJS 0.12.6 already ships

Measured in `the stock-0.12.6 tagserver/src/services/`. LU modifies **none** of these except
`structureState.js`.

| Subsystem | Evidence |
| --- | --- |
| **Sovereignty** | 25 files, **19,657 lines** in `services/sovereignty/`: `sovState.js` (3,445), `sovModernState.js`, `sovCampaignState.js`, `sovCaptureState.js`, `sovAutoState.js`, `allianceSovereigntyLifecycle.js`, `sovPlayerDeployment.js`, `sovFlexStructures.js`, `mercenaryDenState.js`. Vulnerability windows, development indices, capture timers, GM tooling. |
| **Alliances** | **15 files total**; **13 under `services/corporation/`** — `allianceRegistryService.js` + `allianceRegistryRuntime.js`, `allianceFormationEligibility.js`, `allianceFoundingState.js`, `allianceApplicationState.js` (+`…EffectiveState`, `…Eligibility`), `allianceGovernanceState.js`, `allianceMaintenanceBilling.js`, `allianceDepartureState.js`, `allianceWarInheritance.js`, `allianceViewState.js`, `allianceImageStore.js`. The other 2 are `services/fitting/allianceFittingMgrService.js` and `services/sovereignty/allianceSovereigntyLifecycle.js`. |
| **Wars** | **8 `war*.js` in `services/corporation/`** — `warRegistryService.js`, `warRuntimeState.js`, `warCostState.js`, `warPermitState.js`, `warNegotiationRuntimeState.js`, `warNotificationCenter.js`, `warStatisticMgrService.js`, `warsInfoMgrService.js` — plus `mutualWarInviteMgrService.js`. Faction warfare: `facWarMgrService.js`, `fwWarzoneSolarsystemService.js`. |
| **Fleets** | `services/fleets/` — **10 files, 4,956 lines**: `fleetMgrService.js`, `fleetObjectHandlerService.js`, `fleetHelpers.js`, `fleetConstants.js`, `fleetPayloads.js`, `fleetWarpFormation.js`, `fleetWarpCommandAssociation.js`. |
| **Capitals / hot drops** | `deployableCynoRuntime.js`, `structureCynoBeaconMgrService.js`, `mobileCynoInhibitorRuntime.js`, `mobileMicroJumpUnitRuntime.js`. |

`sovAutoState.js` is **GM/dev automation** (`captureSystemForOwner`, `fastForwardSovereigntyTimers`,
`wipeAllSovereigntyState`), not NPC AI. Do not mistake it for an existing agent.

> Corollary: an agent layer does not need to *implement* sov or wardecs. It needs to *call* them.

## Layer 2 — what Living Universe provides

### 2.1 Population model

New populations now use [phase 1 empire employers](EMPIRE-EMPLOYERS.md): five corporations per
empire, with defence and escort reserves inside the existing ship-pilot budget. Existing saved
territory plans retain the old roster. The six-family figures below describe that legacy model,
not the new population. Industry workers remain a separate count in both models.

`buildPopulationPlan`,
[livingUniverseRuntime.js:1647](packaging/patches/files/server/src/space/npc/ambientTraffic/livingUniverseRuntime.js:1647).
Six families, **hardcoded percentages of total ships**, no config knobs:

```js
const pirateShips        = Math.floor((target * 0.19) / 4) * 4;   // gangs of 4
const minerShips         = Math.floor((target * 0.24) / 4) * 4;   // wings of 4
const policeShips        = Math.floor((target * 0.15) / 3) * 3;   // patrols of 3
const desiredEscortShips = Math.floor((target * 0.02) / 2) * 2;   // -> convoys of 3
const desiredHaulers     = Math.floor(target * 0.32);             // solo
// shuttles absorb the remainder
```

Since 2026-09-05 the shares run over what the **coverage floor** leaves: one flight of every role
for each of the 53 NPC corporations the world hires from, 641 ships, minted first
([LIVING-UNIVERSE.md § the coverage floor](LIVING-UNIVERSE.md)).
Re-running the formula over the remaining 4,359 (`target` counts **ships**, not flights), floor
included in each row:

| Family | Flights @5000 | Ships @5000 | Flights @400 | Ships @400 | Composition |
| --- | ---: | ---: | ---: | ---: | --- |
| Solo hauler | 1,404 | 1,404 | 124 | 124 | Badger / Tayra / Bustard / Charon |
| Shuttle | 409 | 409 | 32 | 32 | remainder — filler traffic |
| Miner wing | 314 | 1,256 | 24 | 96 | 4x Venture, or Orca + 3x Hulk/Retriever/Mackinaw |
| Police patrol | 265 | 795 | 20 | 60 | Caracal/Ferox/Osprey; Rokh on command |
| Pirate gang | 212 | 848 | 19 | 76 | Kestrel/Merlin/Cormorant -> Drake/Blackbird/Raven |
| Freight convoy | 96 | 288 | 4 | 12 | 1 hauler + 2 escorts |
| **Total** | **2,700** | **5,000** | **223** | **400** | |

The 400 column is the share-only shape: the floor applies only when the target can hold it, and
400 is below the config minimum anyway — it survives here because the tests and the census tool
still plan at it.

`getPopulationTarget` clamps to the sizes the config schema allows on
`livingUniversePopulationSize`: **1,000..5,000 in steps of 1,000, then 10,000, 15,000 or 20,000**.
Up to 5,000 a value between sizes rounds to the nearest 1,000; above 5,000 it goes down to the size
below (12,000 runs as 10,000). Shipped config is `5000`, and the in-code fallback is **1,000** — a
tree whose config did not load runs at the minimum, quietly.

Supporting catalogs: **22 flight groups** (`ambientTrafficNpcCatalog.js`), **37 fitting doctrines**
(`governance/trafficDoctrineCatalog.js`) across 3–4 quality bands per family
(standard / veteran / elite / command), selected by `chooseBandGroup`. Group composition is explicit
and asserted — `expandGroupProfiles` **throws** if a group's ship count does not match its template
size.

**Industry pilots are not part of the 5,000.** `livingEconomyIndustrialWorkforce.js` keys
`industryPilots` by `stationID` and gives them their own `characterID` range. Factory work stays
docked. Research and datacore assignments can create temporary flights outside the ship-pilot
budget. In new phase 2 populations, those trips need an authorized industrial base and legal route.

### 2.2 Corporations and affiliations

Fresh empire populations select employers through the stable faction/specialty registry described
in [Empire employers](EMPIRE-EMPLOYERS.md#persistent-identities-and-client-presentation). The stock
catalog below remains available for legacy populations and unrelated station and agent services.
[Shared faction resources](EMPIRE-ECONOMY.md) now fund specialist deployment, production and procurement.
New plans use [empire territory and specialty outposts](EMPIRE-TERRITORY.md) for placement and travel.
Saved earlier plans retain their previous boundaries until an authorized migration.

`livingUniverseAffiliations.js` — **52 real EVE NPC corporations** across **10 factions** (4 empires,
5 pirate factions, ORE). `resolveAffiliation`:

- **Pirates** → fixed corp via `PIRATE_CORPORATION_BY_KEY`, defaulting to Guristas.
- **Everyone else** → drawn from `ROLE_POOLS[factionID][profession]`, biased so the station's owner
  corp is preferred when it matches the region's faction.
- Selection is `deterministicUnit(seed, family, stationID, "corporation")` — **stable across
  restarts**.

`getProfession` collapses six families into **four pools**: `miner`, `hauler` (hauler + convoy),
`police`, `shuttle` (everything else).

Corp membership is therefore **real, thematically correct, and permanently static**. No pilot ever
joins, leaves, is recruited, or founds anything.

**Alliances: zero.** No NPC alliance exists; nothing in the 202 patch files references the alliance
registry.

### 2.3 Aggression model — and its ceiling

Two mechanisms. **Neither is a decision.**

**(a) A global timer.** `scheduleEncounter`,
[livingConflictRuntime.js:238](packaging/patches/files/server/src/space/npc/ambientTraffic/livingConflictRuntime.js:238).
Fires every `livingConflictEncounterIntervalSeconds` — **default 2,700 s (45 min)**, first at 90 s
(`livingConflictInitialDelaySeconds`). Target selection is a filter on `family`:

```js
let pirates   = eligible.filter(f => f.family === "pirate");
let defenders = eligible.filter(f => ["hauler","convoy","miner","police"].includes(f.family));
```

Max 4 flights per side. Optionally bound to one of **3 hand-authored campaigns**
(`livingConflictCampaignCatalog.js`: `tama_border_pressure`, `lonetrek_guristas_insurgency`,
`black_rise_supply_war` — all lowsec, fixed system lists) when both sides share a `campaignID`.

**(b) Static hostility + geometry.** `livingRoamingKernel.js`. Operation groups carry `factionKey`,
`hostileFactionKeys`, `hostileGroupIDs`, assigned once at creation — pirate groups list the police
group and vice versa
([livingUniverseRuntime.js:2664](packaging/patches/files/server/src/space/npc/ambientTraffic/livingUniverseRuntime.js:2664),
[:2694](packaging/patches/files/server/src/space/npc/ambientTraffic/livingUniverseRuntime.js:2694)).
Groups advance `staging -> dwelling -> transit -> camping` on a deadline queue; `detectIntersections`
finds presence overlap in a gate lane within a time window. `npcEngagement: "hostiles_only"`.

The hostility test is a list membership check — `livingRoamingKernel.js:544-547`:

```js
if (left.hostileGroupIDs.includes(right.groupID)) return true;
if (left.hostileFactionKeys.includes(right.factionKey)) return true;
```

**Consequences a future agent must internalise:**

- Pirates never fight pirates. Police never fight police. Guristas and Angel Cartel have **no
  relationship at all** — the hostility graph is effectively two nodes wide.
- No grievance, no retaliation, no memory. Losses last hour change nothing this hour.
- No target valuation. A pirate cannot prefer a Charon over a shuttle.
- No NPC corp can ever turn on another.

The **one** genuinely reactive loop points at players: `factionHostilityRuntime.js` opens a
wall-clock hostility window after recent aggression, and standing below a threshold flips a faction
to persistent shoot-on-sight. `livingKillCreditLedger.js` connects a player's physical final blow to
loss and standing processing.

### 2.4 Economy

Genuinely simulated, not decorative.

**Industry** — `livingEconomyIndustry.js` (1,963 lines). Real blueprints (`ensureBlueprintOriginal`,
`findUsableCopy`, `createBlueprintJob`), real recipes (`getRecipe`), input reservation
(`reserveInputs`, `buildPriorityInputReservations`), timed jobs with deadline completion,
`getMaxParallelHullLines`. Metrics: `industryInputUnitsConsumed`, `industryOutputUnitsProduced`,
`industryInputValueISK`, `industryBlueprintSecondsScheduled`.

**Freight** — job records carry `sourceStationID`, `destinationStationID`, `typeID`, `quantity`,
`cargoVolume`, `logisticsClass`, `cargoCapacityM3`, `capacityUtilization`, `jumps`,
`estimatedTravelMinutes`, `riskBand`. Status begins `"reserving"`: cargo is reserved at a real source
before undock; destination credited only on arrival.

**Mining** — `notifyMiningArrival` takes a per-cycle ore manifest (`systemID`, `beltID`, ore list with
volumes), creates deposit `LEM-<cycleID>`, credits on docking.

**Loss replacement — the strongest subsystem.** `registerReplacementLoss` builds a per-victim demand
`LER-00000001` containing **hull plus complete fitting**, priced and split
`hullValueISK` / `fittingValueISK`, bound to the victim's home station. Incomplete packages are
**rejected**, not faked (`replacementDemandValidationFailures`, `replacementRequirementUnitsRejected`).
`processReplacementDemands` stages line by line; `areReplacementDemandsFulfilled` gates the pilot's
return to space; `auditReplacementCoverage` checks the books. Pirate hulls source from
`replenishFactionShipyards`, not the empire mineral basket. Wrecks become real salvage work
(`livingEconomySalvage.js`), credited on delivery.

**Stock ledger — where the goods actually live.** Stock is keyed `(stationID, typeID) ->
{quantity, price}` and **is the Rust market daemon's seed stock**, mutated via `AdjustSeedStock` /
`AdjustSeedStocks` / `GetSeedStocks` RPCs (`externalservices/market-server/src/rpc.rs:303-313`).
`bootstrapStockCache` and `initializeMissingRegionalStock` load it at boot.

> **This is the single most useful integration fact in the document.** Seeding the market *is*
> seeding the NPC economy. `tools/market-seed` with a preset (e.g. `jita_new_caldari`) supplies the
> initial goods and LU takes over from there.

**Player ↔ NPC bridge.** NPC procurement posts **real buy orders** tagged `source: "living_economy"`.
A player selling into one runs `validateProcurementFill` → `settleProcurementFill` and the goods enter
authoritative LU stock rather than a buyer hangar —
[marketProxyService.js:2370](packaging/patches/files/server/src/services/market/marketProxyService.js:2370),
[:2567](packaging/patches/files/server/src/services/market/marketProxyService.js:2567).
Real, idempotent, not a decorative payment. Note this is the **buy** side.

**Supply and demand — qualified.** It is target-stock replenishment plus event-driven demand, **not
price discovery**. `livingEconomyCatalog.js` holds **175 goods**, each with fixed `targetQuantity` /
`shipmentQuantity` / `productionBatch` / `priceAnchor`:

```
Tritanium     anchor  4.25   target 200,000   batch 100,000
Megacyte      anchor  3,140  target     800   batch     400
Hobgoblin I   anchor  8,300  target     160   batch      60
```

`livingEconomyDemandCoverage.js` runs `classifyRequirement` → `buildProductionPlan` → `audit`. Prices
move via `computePrice` / `computeCompetitivePrice`, but around the anchor.
`livingEconomyMobilization.js` is a closed-loop controller raising freight / industry / refinery /
pirate-supply capacity under replacement pressure — so war **does** ripple into production.

**Scope limits, hard-coded in `livingEconomyCatalog.js`:**

- Economy regions: **3** — The Forge (10000002), Lonetrek (10000016), Black Rise (10000069).
- Reference hubs: **5** — Jita 4-4, Amarr VIII, Dodixie IX-20, Rens VI-8, Hek VIII-12.
- Basket is deliberately T1. The source comment: a small basket, "not uncapped public-market prices".

Extending the basket is a data edit. Extending the region set is real work.

### 2.5 Time model — 1:1 by default

| Knob | Default | Clamp | Applies to |
| --- | ---: | --- | --- |
| `livingUniverseOffGridTravelTimeMultiplier` | 1 | 1–100 | unobserved travel legs |
| `livingUniverseOffGridActivityTimeMultiplier` | 1 | 1–100 | unobserved activity |
| `livingEconomyIndustryTimeScale` | 1 | 0.01–100 | manufacturing job duration |

**Direction: the multiplier divides.** Higher = faster.

```js
const appliedTimeMultiplier = !flight.materialized && runtime && !observed
  ? configuredMultiplier : 1;
const durationMs = Math.max(1_000, Math.round(baseDurationMs / appliedTimeMultiplier));
```

([livingUniverseRuntime.js:4682](packaging/patches/files/server/src/space/npc/ambientTraffic/livingUniverseRuntime.js:4682))

It is gated on **unobserved and unmaterialized** — the moment a player can see the flight it snaps
back to 1:1, so ships never visibly teleport. Out of the box a 40-minute Charon run takes 40 minutes
and a manufacturing job takes its real EVE duration. Both LU docs call the 10x a development-test
knob, not a gameplay setting.

### 2.6 Load envelope

| Knob | Default |
| --- | ---: |
| `livingUniversePopulationSize` | 10,000 since b35 (1,000..5,000 in steps of 1,000, then 10,000, 15,000 or 20,000; code fallback 1,000) |
| `livingUniverseMaxMaterializedGlobal` | 360 |
| `livingUniverseMaxMaterializedPerSystem` | 128 |
| `livingUniverseMaxDueFlightsPerTick` | 64 |
| `livingUniverseSchedulerBudgetMs` | 8 |
| `livingUniverseObservedFlightBudgetMs` | 10 (#18; 0 = uncapped) |
| `livingUniverseFlightBudgetPerThousandMs` | 15 (b29) |
| `livingUniverseTickSliceMs` | 10 (b29) |
| `livingEconomyWorkBudgetMs` | 4 |
| `xEveSchedulerBudgetMs` | 2 |
| `livingConflictRoamingGroupLimit` | 96 |

Tick targets (`docs/PERFORMANCE.md`): 100 ms baseline, 120 ms p95 warning, **130 ms p95 is the
load-test ceiling**. Single-threaded Node; `space/runtime.js` is 43,925 lines in LU's version.

**360 concurrent materialized ships globally** (`livingUniverseMaxMaterializedGlobal`) is the hard number to design against. That comfortably
covers a roam, a gate camp, or a small hot drop. A large sov brawl is out of reach without work on
the space runtime itself.

## The gaps

### 3.1 No NPC ever deploys a structure

`grep -ril "anchorStructure|deployStructure|onlineStructure"` across `space/npc/`,
`services/estate/`, and `space/liveEvents/` returns **0 files**.

The tease: `livingEconomyCatalog.js` defines `STRUCTURE_COMPONENT` and `STRUCTURE_SERVICE`
categories — but they hold exactly two tradeable goods, `Structure Construction Parts` (21947,
22.5 M ISK) and `Standup Reprocessing Facility I` (35899, 75 M ISK). They are manufactured and hauled
as **cargo**. Nothing anchors them.

Core EveJS has the full structure system (`structureState.js`, service slots, cyno beacons). There is
simply no caller.

### 3.2 No per-agent assets

An actor carries `actorID`, `corporationID`, `homeStationID`, `shipTypeID`, `doctrineID`, `role`,
`capabilities`, skills, portrait. A flight carries cargo *responsibility*. There is **no per-pilot
wallet and no per-pilot hangar**. ISK and stock are station-level.

A bot cannot get rich, go broke, or own a ship as property. For alliance AI this matters directly:
"can this corp afford a capital fleet?" has no representation.

`services/xEve/` has the right shape — double-entry ledger, zero-sum postings per currency/item,
integer ISK cents in JSON-safe decimal strings, `accountsByID` / `transactionsByID` /
`workOrdersByID`, inbox/outbox across ownership boundaries, strict startup audit with quarantine.
But it is experimental (always on since 1.0.2), and it does **not yet own the LU flows**. It is scaffolding for
exactly this problem, unfinished.

### 3.3 Scorecard against the original goal

| Capability | Status |
| --- | --- |
| Bots exist with persistent identity, corp, portrait, Local presence | LU — done |
| …but a *natively* spawned NPC carries a pilot | **Never** — `nativeNpcService` hardcodes `pilotCharacterID: 0`, so nothing from `spawnNpcBatchInSystem` is a bot. Only LU's flight model pilots a hull |
| Bots mine, manufacture, haul on real routes with real time | LU — done |
| Losses create real replacement demand through industry + freight | LU — done, best-in-class |
| Seed once, economy self-sustains | LU — done, via market-daemon seed stock |
| Players can trade into the NPC economy | LU — done (buy side) |
| Sov / alliance / war / fleet / cyno mechanics | Stock EveJS — done, **uncalled** |
| Supply & demand as price discovery | Partial — target-stock + anchors |
| Economy outside 3 regions / T1 basket | Missing |
| Per-bot or per-corp balance sheets | Missing (X-Eve is the seam) |
| NPCs anchor structures | Missing entirely |
| NPCs in alliances | Missing entirely |
| NPCs claim or defend sov | Missing entirely |
| Bots initiate conflict for their own reasons | Missing — timer + static hostility only |
| Grievance, memory, retaliation, target valuation | Missing entirely |
| **Player-hireable crews that mine/haul on command** | **LU — done**, see [LU-MONITOR.md](LU-MONITOR.md) |
| Player-owned crews that follow / fight | Missing — tiers 2–3 in [LU-MONITOR.md](LU-MONITOR.md#effort-tiers) |
| External control panel for player-owned crews | Missing — but the seam is cheap, [LU-MONITOR.md](LU-MONITOR.md#the-seam-it-was-built-on) |

## Recommended approach for an agent layer

**Do not rebuild LU.** A rebuild re-derives the same hooks against the same core files, without a
reference implementation and with zero tests, and discards ~2.7 MiB of working logic plus solved
design problems (deadline-queue simulation for unobserved travel, budget-reserved materialization,
replay-safe settlement receipts).

**Build a third layer**, mirroring the split X-Eve already documents for itself
(`packaging/docs/X_EVE.md`):

```
Living Universe   owns bodies      - pilots, ships, travel, materialization, combat, loss
X-Eve             owns budgets     - accounts, work orders, planning
NEW: agent layer  owns territory   - goals, relations, grievances, campaigns
Core services     stay authoritative for sov, alliances, wars, structures, wallets
```

The new layer **reads** sov state, killmails, structure timers, and LU flight positions; it **writes**
X-Eve work orders, LU flight tasks, and calls into core sov/war services. It never mutates another
owner's state directly — the same discipline X-Eve enforces on itself.

### Why this is cheaper than it sounds

1. **`secondaryServiceLoader.js` needs zero core edits.** Any `server.js` exporting
   `{enabled, serviceName, exec}` under `server/src/_secondary/` is auto-discovered with the runtime
   context. A mod built this way **entirely sidesteps the 610-hook-site port problem** that makes LU
   painful to carry across versions. This is the single most important architectural decision
   available here — and note what the seam does *not* give you:
   [SEAM-REFACTOR.md](SEAM-REFACTOR.md#the-seam-is-thinner-than-it-sounds).
2. **X-Eve's inbox/outbox is already the right shape** for strategic planning — durable work orders,
   idempotent requests, receipts, replay safety. Military work-order types slot in beside the
   economic ones.
3. **The roaming kernel already does the expensive part** — directional gate-lane and system indexes,
   deadline queues, presence overlap without O(n^2) scanning.

### Concrete insertion points

| Want | Touch | Why it is tractable |
| --- | --- | --- |
| Data-driven or demand-responsive population mix | `buildPopulationPlan` (livingUniverseRuntime.js:1647) | One function, six literals |
| Richer hostility than two static lists | `livingRoamingKernel.js:544-547` + group spec at :166-177 | Hostility is already a pluggable predicate over group metadata |
| Corp -> alliance membership | `resolveAffiliation` (livingUniverseAffiliations.js) | Already returns a corp per pilot; 52 corps, 10 factions in place |
| Strategic target selection instead of a 45-min timer | `scheduleEncounter` (livingConflictRuntime.js:238) | Already accepts explicit `attackerFlightIDs` / `defenderFlightIDs` — an external planner can drive it today |
| Corp treasuries | `services/xEve/xEveLedger.js` | Account model exists; needs owners below station level |
| NPC structure deployment | new caller -> core `structureState.js` | Nothing to fight; there is simply no caller yet |
| More regions / goods | `livingEconomyCatalog.js` | Goods are a data edit; regions are structural |

## Caveats

- **Static read only.** No runtime verification was performed for this document. LU's own suite
  (`server/scripts/verify*.js`) is the oracle — see
  [RUNNING.md](RUNNING.md#the-verify-suite).
- **Read against `patches/files/` (0.12.3.1 target bytes)**, not against the ported 0.12.6 tree.
  Line numbers cited have drifted. Constructs and defaults survive; re-grep before relying on a
  specific line.
- **The Rust market side was read only at the RPC surface.** `state.rs` internals, `market-common`,
  and `market-seed` were not audited.
- **Config defaults quoted from `evejs.config.x-eve.json`** (the mod's shipped verified profile).
  Runtime values can differ via `evejs.config.x-eve.local.json` or `EVEJS_*` env — precedence is in
  [LIVING-UNIVERSE.md](LIVING-UNIVERSE.md#config-layering-in-the-ported-tree).
- LU keys not present in the shipped JSON (e.g. `livingConflictEncounterIntervalSeconds`,
  `livingEconomyIndustryTimeScale`, `livingConflictRoamingGroupLimit`) were read from their in-code
  fallbacks. Those fallbacks are what an unconfigured tree actually uses.

## Reproducing the key measurements

```bash
cd packaging/patches/files

# population formula - re-run LU's own arithmetic
grep -n -A14 "function buildPopulationPlan" \
  server/src/space/npc/ambientTraffic/livingUniverseRuntime.js

# catalog sizes
sed -n '/^const CORPORATIONS/,/^});/p' \
  server/src/space/npc/ambientTraffic/livingUniverseAffiliations.js | grep -c "corporation("
sed -n '/^const GOODS/,/^]);/p' \
  server/src/space/npc/ambientTraffic/livingEconomyCatalog.js | grep -c "good({"
grep -c "doctrineID:" server/src/space/npc/governance/trafficDoctrineCatalog.js
grep -c "group(LIVING_UNIVERSE_GROUPS" server/src/space/npc/ambientTraffic/ambientTrafficNpcCatalog.js

# confirm no NPC ever anchors a structure
grep -ril "anchorStructure\|deployStructure\|onlineStructure" \
  server/src/space/npc/ server/src/services/estate/ server/src/space/liveEvents/

# stock ledger really is the Rust market seed stock
grep -n "AdjustSeedStock\|GetSeedStocks" externalservices/market-server/src/rpc.rs
```

```bash
# against stock, not the mod: check out the baseline tag in a scratch worktree first
git worktree add <scratch>/stock stock-0.12.6 && cd <scratch>/stock/server/src

# stock EveJS mechanics that LU never calls
wc -l services/sovereignty/*.js | tail -1
find . -iname '*alliance*' -name '*.js' | wc -l
ls services/fleets/
ls services/corporation/war*.js
```
