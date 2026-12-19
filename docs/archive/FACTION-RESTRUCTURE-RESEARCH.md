# Four empire factions and specialized corporations

Research date: 2026-09-12. Source baseline: `consolidation/lane-perf-and-tests` at an earlier commit. Research branch: `research/faction-restructure`.

This proposal would make an NPC's corporation explain its job. Each empire would have five employers, one for each specialty, with several local bases sharing faction-owned resources. The existing server supplies much of the movement, industry and inventory machinery. The substantial work is changing who owns resources, who may perform each job, and where those jobs may run.

Allow roughly **22–37 focused engineering days** for the agreed station-based version with instantly shared faction resources, including migration and verification. That is about **4–8 working weeks for one engineer familiar with this server**, before scheduling delays or an in-game acceptance session. These are judgment estimates from source inspection, not measured implementation times or promises about agent-session duration.

No gameplay code or played-world data was changed. This is source research plus read-only inspection of the linked static tables. Existing baseline tests were run as recorded below; they do not verify this proposed redesign. Its runtime behavior, client presentation and performance remain untested.

## Agreed scope and remaining policy choices

The requested target is four governing empires: Amarr, Caldari, Gallente and Minmatar. Each gets exactly one mining corporation, industry corporation, defence corporation, escort corporation and patrol corporation. That is 20 specialized corporations, regardless of how many bases or pilots they operate.

The user selected these four scope choices during this session:

- Territory follows existing empire-owned systems, rather than assigning whole named regions. Implementation must verify how the targeted client's static geography represents ownership. A foreign corporation's station does not make a system part of that corporation's empire.
- Outposts initially occupy existing NPC stations. The specialized corporation operates a base there under explicit permission. It does not acquire the whole station.
- Resources enter one shared faction pool and are instantly available at every authorized outpost. There is no requirement to haul already deposited faction stock between outposts. Reservations, issued equipment and physically carried cargo still need distinct custody so the same goods cannot be spent twice.
- Pirates and independent groups remain outside this redesign. The four-faction rule applies to this empire simulation, not deletion of every other EVE faction or stock NPC corporation.

The report also assumes empire operations stay inside their allowed space, including intermediate travel systems. No new war declarations, territorial conquest or cross-border raids are included. Industry runs any remaining freight and support transport, with escorts as a separate employer. This fills the hauling role without creating a sixth corporation. Shared resources remove internal restocking as a reason to haul; mining protection and genuine physical trade remain possible escort work.

Two further decisions affect economics and rollout. “All resources” should include ore, minerals, salvage, components, hulls, fittings, ammunition, drones, blueprint access, cash and escrow. Making cash finite is a separate behavior change from recording all faction income and spending. The baseline keeps current funding behavior as explicit faction funding events; finite treasury balancing is additional policy work. Preserving a running NPC economy is more work than an operator-approved NPC rebuild. The estimate includes preservation; no reset is authorized by this report.

## What is already present, and what must change

### Faction identity and obvious corporation names

The four empire identities already exist in [livingUniverseAffiliations.js](../../server/src/space/npc/ambientTraffic/livingUniverseAffiliations.js), alongside pirate factions and ORE. The change is the simulation's roster and authority model, not inventing the four faction records.

Today the affiliation catalog lists many existing EVE corporations. More importantly, [livingUniverseCoverage.js](../../server/src/space/npc/ambientTraffic/livingUniverseCoverage.js), `listCoveredCorporations`, gives every covered empire corporation the same five activity families: shuttle, hauler, convoy, police and miner. Changing names or role pools alone would leave the broader population generator assigning the wrong jobs. [livingTerritorialPopulation.js](../../server/src/space/npc/ambientTraffic/livingTerritorialPopulation.js) also spends the remaining population budget using family templates and finally shuttles. All those paths need the specialized roster.

Use a stable registry keyed by faction and specialty. Each entry gets one persistent corporation ID, a display name, ticker, explicit faction membership and allowed activities. Repeated boot must find the same corporation, never create another because its name changed. Existing stock corporation records should remain intact for stations, agents and unrelated game services.

Suggested naming pattern:

| Specialty | Names across the four empires |
| --- | --- |
| Mining | Amarr Mining Company; Caldari Mining Company; Gallente Mining Company; Minmatar Mining Company |
| Industry | Amarr Industrial Company; Caldari Industrial Company; Gallente Industrial Company; Minmatar Industrial Company |
| Defence | Amarr Defence Navy; Caldari Defence Navy; Gallente Defence Navy; Minmatar Defence Navy |
| Escort | Amarr Escort Corps; Caldari Escort Corps; Gallente Escort Corps; Minmatar Escort Corps |
| Patrol | Amarr Patrol Corps; Caldari Patrol Corps; Gallente Patrol Corps; Minmatar Patrol Corps |

These are proposed names, not a claim about canonical EVE corporations. The implementation should validate name and ticker collisions.

There is a precedent for creating persistent custom corporation records in [allianceHome.js](../../server/src/_secondary/allianceAi/allianceHome.js), `ensureCorporation`. It is a useful example, but creates player-style alliance corporations with no faction. Copying those flags would be wrong for this roster. The client owner and public-info paths in [corporationState.js](../../server/src/services/corporation/corporationState.js) must resolve the same identity the NPC actor carries. A ship-name change alone does not satisfy the request.

### Normal empire space and hard borders

[livingCorporateTerritories.js](../../server/src/space/npc/ambientTraffic/livingCorporateTerritories.js), `createTerritories`, already builds a reciprocal stargate graph, chooses bases, computes operating areas and rejects malformed routes. Its default is a four-jump operating radius, a six-jump outpost support limit, and at most two outposts beyond headquarters.

There are two gaps:

1. Its faction check calls `getRegionalFaction`, which prefers the station owner's faction over the system's faction. That answers who operates the station, not who controls the surrounding space.
2. Its distance search limits pirates by security, but does not restrict empire paths to their faction's systems. A correctly placed base can therefore receive an operating area beyond the desired border.

Create one territory authority that answers whether a faction may base, work or travel in a system. Use it while searching paths, not only to reject a completed shortest path. Otherwise a foreign shortcut could hide a longer legal route. Apply it to base placement, ordinary routes, mining reassignment, freight, escorts, patrols, strategic defence, return journeys and loaded saves. The existing `allowsRoute` gate in [livingTerritorialPopulation.js](../../server/src/space/npc/ambientTraffic/livingTerritorialPopulation.js) and the strategic check in [allianceDefenceRuntime.js](../../server/src/_secondary/allianceAi/allianceDefenceRuntime.js) provide integration points.

With system ownership selected, the ownership data still needs review. The local generated data contains these faction-tagged system totals: Caldari 423, Minmatar 286, Amarr 707 and Gallente 390. Of those, 336, 235, 534 and 328 respectively have a static station. These are inventory counts, not approved territory sizes or deployment capacity.

The data includes special-space entries and mixed regions. For example, the generated rows assign 106 systems in region `10000041`, named Syndicate in the station table, to Caldari; Exordium contains seven tagged systems for each empire. Those surprising results must be reconciled against the raw target-build data before selecting boundaries. Do not silently bless every tagged system as normal empire space. [database-creator.js](../../tools/DatabaseCreator/database-creator.js), `solarSystemRecord`, inherits faction from constellation or region when the raw system lacks it, so the generated field is not solely a direct system-ownership declaration.

The reproducible count reads the `solarSystems` and `stations` arrays from the linked static JSON tables, groups systems by `factionID`, and counts unique station `solarSystemID` values intersecting each group. Region labels above are joined from station `regionID` and `regionName`. The data identifies build 3396210, generated on 2026-09-08. No runtime import or server start was needed. A complete region and gate-connectivity audit belongs in the territory work package.

Hard borders will produce disconnected pockets and systems without usable facilities. The correct first behavior is to report an unsupported area or ground a flight, rather than silently move it into foreign space. Shared inventory supplies disconnected authorized outposts, but cannot supply a legal route between disconnected pockets. Coverage of every permitted system is not implied by owning the territory.

### Specialized work and meaningful local bases

Keep corporation specialty separate from a ship's combat role and current assignment. A defence navy can contain logistics, tackle and damage ships without becoming three corporations. An escort remains employed by its escort corporation while protecting industry freight.

| Corporation | Work and placement rule |
| --- | --- |
| Mining | Operates mining flights. Prefer legal bases with nearby usable ore sources and a deposit destination. Score actual resource access rather than station name. |
| Industry | Employs manufacturing and research workers; runs remaining physical trade and support transport. Prefer production services and useful operating coverage. Shared inputs remove the need for proximity to another outpost's stock. Workers need not undock simply to count as pilots. |
| Defence | Holds response flights at border or strategically important bases. Responds to threats and returns home; does not become another routine patrol pool. |
| Escort | Protects mining operations and genuine physical transports, staged near work sites or departure points. Does not own protected cargo. Avoid generating pointless supply convoys for instantly shared stock. |
| Patrol | Repeatedly visits gates and traffic routes inside the territory, detects threats and requests defence support. Returns to a supplied base. |

Current police flights are three-ship patrols, while a convoy is one hauler plus two escorts. See the [police descriptor](../../server/src/space/npc/ambientTraffic/flightFamilies/families/police.js) and [convoy descriptor](../../server/src/space/npc/ambientTraffic/flightFamilies/families/convoy.js). The new employers do not map one-to-one onto those flight families.

The clean first implementation keeps each flight under one corporation, and associates an escort flight with an industry flight through shared assignment custody. A mixed-employer flight would require auditing assumptions such as strategic defence's check that every actor matches `homeCorporationID`. Existing movement and combat can be reused; convoy departure, waiting, separation, loss and return behavior still need integration tests.

There is persistent strategic home defence already, using borrowed Living Universe flights. [allianceDefenceRuntime.js](../../server/src/_secondary/allianceAi/allianceDefenceRuntime.js) connects assignments, journeys, territory and combat orders. Its authority is explicit alliance membership, not matching faction names. Reuse the operation lifecycle for faction defence without granting every same-faction corporation automatic alliance membership. [AGENT-LAYER.md](../AGENT-LAYER.md) records the current corporation-ownership contract; this proposal intentionally replaces its resource-ownership rule and will need to update that documentation when implemented.

Existing outposts are station-backed planning records, not newly constructed structures. Candidate selection favors mining and hauling access for every corporation. It requires station ownership or explicit hosting permission, and each extra outpost needs a supported freight connection to headquarters. New custom corps will own no stock stations, so explicit base permissions are essential or all 20 may have no eligible home.

One corporation per specialty must be allowed several bases across its empire. Leaving the existing cap unchanged permits at most 60 bases across all 20 corporations and does not establish empire-wide coverage. Replace the universal cap and single-HQ distance assumption with bounded operating clusters and a configurable coverage budget. Each travel route must be connected; separate outposts need not connect to one headquarters. Border candidates should come from gates leading out of permitted space; mining candidates from usable resources; escort candidates from actual protected work. No whole-map scan belongs on the 100 ms space tick.

The current support-freight requirement is unnecessary for instantly shared faction stock. Outposts still need a legal site and useful work, but should not be rejected merely because there is no freight connection to headquarters. Remove that assumption when changing placement.

There is an additional mining detail: current duty routes use one economy-selected station as their delivery anchor, even if the miner's base is another station in the same system. A base that is only a spawn location would not meet the deposit requirement. A miner must return to its assigned authorized outpost and deposit cargo once into the faction pool. After deposit, every outpost can use it immediately.

Visible structures are outside the selected scope. For future reference, [allianceHome.js](../../server/src/_secondary/allianceAi/allianceHome.js), `ensureFortizar`, demonstrates seeding and bringing a structure online. That does not make it an industrial outpost; docking, services, inventory locations and destruction consequences would need their own work.

### Resources owned by the faction

The proposed accounting relationship is:

```mermaid
flowchart TD
    F[Empire faction: one shared available resource pool]
    C[Five specialized corporations: employ pilots and operate bases]
    B[Outposts: authorized access to the same pool]
    T[Mining or trade ship: physical cargo]
    J[Production or deployment: holds reserved and issued items]
    F -->|instant access| B
    C -->|operates| B
    T -->|deposit once at an outpost| F
    F -->|reserve or issue through any outpost| J
    J -->|output or return| F
```

Faction totals should distinguish shared available, reserved, physically carried, in production and issued quantities. Losses are history, not available inventory. A move between these states is not new production. Outposts show shared availability and their own deposit/withdrawal activity, not separate spendable stock balances. Simultaneous requests at two outposts must atomically reserve from the same balance.

The existing stores need different treatment:

- [livingDeploymentStock.js](../../server/src/space/npc/ambientTraffic/livingDeploymentStock.js) already tracks finite hulls and fittings at individual stations, with reservation, issue, transfer, loss and replay tokens. Change available stock to faction scope while retaining durable reservation and issue settlement. Station becomes the access point, not a separate availability limit. [livingDeploymentSupply.js](../../server/src/space/npc/ambientTraffic/livingDeploymentSupply.js) currently draws using the actor's corporation and station.
- Market stock is station/type inventory in [the market daemon](../../externalservices/market-server/src/state.rs), accessed through [livingEconomyRuntime.js](../../server/src/space/npc/ambientTraffic/livingEconomyRuntime.js). It is a different pool from issued NPC equipment. Use explicit transfers between the faction pool and physical market custody. Stock listed for sale or carried aboard a ship cannot remain freely available at every outpost. Never mirror the complete faction balance into every station's market stock. Player orders remain physical and outside faction ownership. A wholesale Rust stock-key rewrite is not established as necessary by this investigation.
- Replacement demand currently moves materials from market inventory into a complete locally staged fitting package and then into deployment stock. Adapt reservations to shared faction supply and preserve the exactly-once credit in [livingDeploymentSettlement.js](../../server/src/space/npc/ambientTraffic/livingDeploymentSettlement.js). A lost ship should produce one demand, even after a restart between stages.
- [livingEconomyProcurement.js](../../server/src/space/npc/ambientTraffic/livingEconomyProcurement.js) has per-corporation cash and escrow. Its `applyWarSubsidy` creates a shortfall; there is no debited faction treasury behind that description. Add faction accounts and an explicit funding policy. A corporation may remain the market order's client-facing issuer while the faction supplies funds.
- [livingEconomyIndustry.js](../../server/src/space/npc/ambientTraffic/livingEconomyIndustry.js) assigns jobs and blueprint copies using station corporations. [livingEconomyIndustrialWorkforce.js](../../server/src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce.js), `reconcileEmployerPolicy`, actively restores those employers. Both must use the specialized industry corporation and faction authority.
- Blueprint originals include actual corporation-owned inventory items; the economy also tracks blueprint assets, copies, installation locks and research state. Preserve those identities through [livingEconomyBlueprintHoldings.js](../../server/src/space/npc/ambientTraffic/livingEconomyBlueprintHoldings.js), [blueprint authority](../../server/src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority.js) and [blueprint genesis](../../server/src/space/npc/ambientTraffic/livingEconomyBlueprintGenesis.js). Faction-wide access needs an authorized custodian and global installation lock. It must not issue a new original to every outpost or allow one original to back incompatible simultaneous jobs.

The distinction between faction ownership and corporation operation should be explicit wherever client inventory or market APIs require a corporation ID. That ID can be an authorized custodian; it must not secretly create a second independently spendable resource pool.

There is a performance trap in pooling ownership. Deployment stock currently copies and persists an owner's row, including custody records. Four enormous faction rows could make routine departures and losses more expensive. Keep ownership separate from persistence layout, partitioning balances by faction/item and custody records by entity while preserving transactions. The consolidation branch's batching work is a reason to measure the change, not evidence that larger rows are safe. The existing persistence approach is documented in [LIVING-ECONOMY-PERSISTENCE.md](../LIVING-ECONOMY-PERSISTENCE.md).

## Five broad work packages

These are intended as five substantial implementation efforts, not dozens of tickets. Each includes focused tests and documentation of the behavior it owns. The final package covers integration, migration and operator acceptance rather than postponing all testing until the end.

### 1. Establish the four factions and twenty employers: 3–5 days

Define the stable faction/specialty registry, create valid client-visible corporation identities, restrict the population planner to the correct employers and allocate the existing pilot budget deliberately. Settle freight and shuttle ownership and keep non-empire groups outside the new registry. Preserve faction-appropriate doctrine selection without inventing a new fitting system.

Done means a fresh disposable world has exactly five specialized employers for each empire, repeated startup creates no duplicates, and in-game corporation information agrees with actor identity. Industry worker counts must be reported separately from undocking ships. A lower corporation count does not automatically reduce the configured population or CPU cost.

### 2. Establish legal territory and operational outposts: 5–8 days

Audit the target-build system-ownership data and special-space entries, build the shared territory/path authority, and replace generic station scoring with specialty placement. Add explicit hosting and persistent base assignments, suitable resource and border candidates, and operating clusters. Remove the requirement for physical supply routes between outposts. Carry the boundary through new and resumed routes.

Done means every base and every hop belongs to its permitted faction area. Mining pilots deposit at their assigned base. Illegal or unsupported placements produce visible reasons. A foreign station owner cannot authorize expansion. The report distinguishes claimed geography from the systems actually served by pilots.

### 3. Move economic ownership to factions: 6–10 days

Introduce shared faction accounts and access rules across deployment stock, procurement, replacement, production and blueprint custody. Remove station-local stock gates for faction activity. Record current subsidies explicitly, keeping finite treasury balancing separate. Preserve the distinction between shared availability, reserved items, issued equipment and genuine physical cargo. Keep persistence partitioned and bounded.

Done means ore deposited at one mining outpost is immediately usable by a sister industry corporation elsewhere, and the resulting equipment is available to defence at any authorized base. Two outposts cannot spend the same resources. A faction-wide shortage grounds deployment; an empty local ledger does not. No new grant appears because corporation IDs changed. Market order ownership still resolves correctly for players.

### 4. Make the specialties cooperate in play: 4–6 days

Separate routine patrol from defensive response, stage response flights at appropriate bases, attach escort assignments to mining and remaining physical trade, and enforce common faction permission without merging employers. Reuse flight custody, journey tracking and combat. Retire artificial restocking convoys for pooled resources. Add faction totals and specialty/base views to the existing monitor, including faction shortages, grounding and uncovered areas.

Done means a player can distinguish a patrol from a responding defence fleet through both corporation identity and behavior. Escorts follow real work, release their assignments safely and return for supplies. A flight cannot be assigned simultaneously to patrol, escort and strategic defence.

### 5. Preserve the world and qualify the complete loop: 4–8 days

Build a restart-safe migration for actor employers, base assignments, inventory, active operations, industry workers, blueprints, reservations, transit cargo and market escrow. Sum old available reserves into each faction exactly once, preserving outstanding custody instead of pooling it twice. Reconcile before/after balances, preserve player property, and prepare an operator backup/rollback procedure. Update existing ownership documentation and the monitor's grouping assumptions.

Rehearse using disposable copies, then run the repository's fast lane, world lane, monitor suite and isolated feature verification. Run full isolated verification immediately before any requested PR. Measure startup, deployment writes, steady simulation and monitor refresh at the same population as the consolidation baseline. Finish with in-game identity and end-to-end behavior checks.

Done means an old world can restart into the new model without duplicating resources or losing issued ships, and a second migration makes no additional changes. The rollback restores the pre-upgrade backup rather than attempting to reinterpret newly written ownership records using old code.

## Sequence, cost choices and limits

The user has settled territory, outpost type and instant resource sharing. Build package 1, then package 2. Package 3 follows the identity and base contracts. Package 4 can be designed alongside the economy work but needs it for complete supply behavior. Package 5's migration mapping should start during packages 1–3, with final rehearsal and acceptance after package 4.

The 22–37 day total is the sum of the five ranges. The lower end assumes existing movement/combat reuse and a straightforward preservation migration. The upper end allows for cross-employer escort integration, identity compatibility and migration repairs. It excludes redesigning fleet combat, finite-treasury balancing, a new logistics simulator, territorial conquest and a new market matching engine.

Station-based outposts avoid structure placement, destruction, rebuilding, fuel supply and asset-safety work. Instant resource sharing avoids new internal supply routing and local stock rebalancing. It also removes local scarcity as a reason to defend a supply line. Escorts should protect mining activity or goods that are actually in transit, rather than simulate deliveries the accounting does not require.

An approved NPC rebuild could reduce preservation work, but would sacrifice existing NPC history and economic continuity. The existing [NPC reset procedure](../NPC-WORLD-RESET.md) has backup and settlement requirements for a reason. It is not a shortcut to take by bumping a population revision: [livingTerritorialPopulation.js](../../server/src/space/npc/ambientTraffic/livingTerritorialPopulation.js), `prepareStartupPopulation`, can call a reset for mismatched saved populations, so that path needs deliberate treatment.

The largest remaining uncertainties are anomalies in the ownership data, client compatibility for new NPC employers and remote blueprint access, and the condition of the world being migrated. Fewer employers will improve readability. It will not by itself make the server cheaper to run; broad geographic deployment and oversized faction persistence records could increase cost.

## Verification that would make this ready to play

- All 20 employers resolve correctly in corporation information and NPC identity, including after reconnect and restart. Existing stock station and agent identities still work.
- Every role has at least one legal operating base where geography permits and can draw from its faction pool; absent coverage is reported. Fixed pilot budgets do not quietly starve one faction or specialty.
- Base creation, normal work, defensive response, escort travel and return routes refuse outside territory, including illegal intermediate hops and saved routes.
- Ore deposited once at a mining base becomes usable immediately at a distant industry outpost. Production consumes it once, and defence can reserve the output at another outpost. Interrupt each handoff with a restart and test simultaneous requests from different outposts.
- Destroying a loaded hauler loses only its cargo; destroying a fitted ship produces one replacement demand. An empty reserve stays empty through restart and population resizing.
- Existing blueprint originals, research, active jobs and escrow survive migration. Resources belonging to players or excluded NPC groups are not pooled into empires.
- Patrol and defence assignments remain distinct, and escorts keep their own corporation identity while protecting another corporation's transport.
- Existing-world balances reconcile by faction, item and custody state. A repeated migration does not mint supplies or remap an already settled order.
- Startup and steady operation are measured against the consolidation baseline at equal population and comparable observation load. No claimed speedup comes from silently skipping deployment or test coverage.

Useful existing tests include [territory tests](../../server/tests/livingCorporateTerritories.test.js), [world territory tests](../../server/tests/livingCorporateTerritoriesWorld.test.js), [population coverage tests](../../server/tests/livingUniverseCoverage.test.js), [deployment stock tests](../../server/tests/livingDeploymentStock.test.js), [deployment persistence tests](../../server/tests/livingDeploymentPersistence.test.js), [blueprint holdings tests](../../server/tests/livingEconomyBlueprintHoldings.test.js), [blueprint ownership gates](../../server/tests/livingEconomyBlueprintOwnershipGate.test.js), and [defence tests](../../server/tests/allianceDefence.test.js). These are starting points for implementation coverage, not tests of the proposed model.

The next implementation effort should be the faction/employer registry using the selected territory and shared-resource contracts. Renaming corporations in isolation would produce the appearance of specialization while leaving the old mixed jobs and corporation economy underneath.

## Research-session checks

The new worktree was created from the requested consolidation branch using the repository's worktree setup tool, including dependencies and linked generated reference tables. The document's 36 local source links resolve, and its line-ending check passed.

The existing fast lane completed with 2,455 passes, zero failures and 180 skips. The existing world lane completed with 2,628 passes, zero failures and one skip. The remaining skipped case checks raw SDE map-file resolution: no raw SDE was found in this worktree's search locations. Generated reference tables were available for the read-only geography inventory; the raw ownership anomalies were not resolved during this session.

No monitor implementation changed, so its separate suite was not run. Full isolated verification and in-game acceptance were not run; this session produces a research document, not an implemented feature or a PR.
