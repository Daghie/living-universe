# Lowsec mining and pirate warzones

Investigation started 2026-09-12, from `410f9f2` on `consolidation/lane-perf-and-tests`.
Phases 1 to 4 are now implemented. No mod loaders, population reset or live-world writes were used.
Implementation is tracked in [issue #185](https://github.com/Clogs/living-universe-dac/issues/185).

## Intended player experience

Highsec supplies basic ore. The valuable ore and moon-ore expeditions converge on
lowsec routes between empire highsec and pirate nullsec. Pirates retain their home
territories and supply bases, but deploy their offensive roams and camps into those
lowsec routes. Nullsec travel connects their bases to the fighting; it is not an
ordinary hunting assignment.

```mermaid
flowchart LR
  E[Empire highsec bases] -->|Material shortage: miner and escort| L[Lowsec ore and moon fields]
  P[Pirate nullsec homes] -->|Supplied deployment| O[Nullsec edge staging bases]
  O -->|Gate travel| L
  L -->|Surviving cargo returns physically| E
  L -->|Losses consume replacement supplies| P
```

Use actual reciprocal stargates to define "between" and "closest". Region names
describe the warzones, but only qualifying lowsec systems receive the concentrated
resources. A mixed-security region must not enrich its highsec systems by accident.
The separate [geography investigation](LOWSEC-CORRIDOR-GEOGRAPHY.md) records candidate
routes and the limits of the current map and station permissions.

## What currently prevents this

1. **Empire fleets cannot make the trip.** Normal specialist territory admits only
   same-faction highsec, including every travel hop. Mining redirection, return and
   protection depend on that authority. Removing its highsec check globally would
   also change where industrial workers and ordinary patrols operate. Introduce
   explicit expedition permission while retaining the existing home-base rules.
   Sources: [territory authority](../../server/src/space/npc/ambientTraffic/livingEmpireTerritory.js),
   [mission travel](../../server/src/space/npc/ambientTraffic/livingMissionTravel.js),
   [territory contract](../EMPIRE-TERRITORY.md), [escort contract](../EMPIRE-COOPERATION.md).

2. **Pirate placement favors nearby coverage, not a lowsec destination.** The planner
   accepts lowsec and nullsec, builds patrols within a default four-jump radius and
   chooses bases using mining and freight access. Outposts require owned or explicitly
   hosted stations and a supporting freight route. Population allocation favors unused
   systems before route traffic. A nullsec route is even labelled `lowsec`, so that
   label cannot prove a camp is in the right place.
   Sources: [corporate territories](../../server/src/space/npc/ambientTraffic/livingCorporateTerritories.js),
   [population selection](../../server/src/space/npc/ambientTraffic/livingTerritorialPopulation.js).

3. **Camp weights currently favor nullsec.** Deployment assigns weight 2.5 when the
   lower endpoint security is at most zero and 1.75 below 0.5, and enables all route
   edges. The kernel applies these weights to a base probability of 0.32. A border
   edge needs an explicit camp location in each direction, not merely an eligible
   edge shared by highsec and lowsec.
   Sources: [deployment](../../server/src/space/npc/ambientTraffic/livingRoamingDeployment.js),
   [camp kernel](../../server/src/space/npc/ambientTraffic/livingRoamingKernel.js).

4. **There are separate resource maps.** Ordinary belts merge static ore assignments
   with security enrichment. Ordinary ore anomalies use a strict-security template
   catalog. NPC resource intelligence indexes the original static table, not those
   effective pools or active anomalies. Missions then require a duty route and a
   matching mineable on its belt. Changing only what spawns leaves missions blind to it.
   Sources: [belts](../../server/src/space/asteroids/asteroidService.js),
   [ore anomalies](../../server/src/services/mining/oreAnomalySecurityAuthority.js),
   [resource intelligence](../../server/src/services/mining/miningResourceIntelligence.js),
   [mission selection](../../server/src/_secondary/miningMissions/miningMissionAuthority.js),
   [fleet adapter](../../server/src/_secondary/miningMissions/miningMissionFleetAdapter.js).

5. **The economic reason is incomplete.** The raw-ore basket contains Veldspar,
   Scordite, Pyroxeres, Plagioclase, Omber and Kernite. Refinery output calculation
   ignores products absent from the economy catalog. Existing shortage-driven mining
   therefore does not establish demand for every advanced ore and moon material.
   Public-stock intake and subsidized procurement can also satisfy demand before a
   risky expedition is needed. This must be tested with the actual configured supply
   sources; ore placement alone cannot guarantee traffic.
   Sources: [goods catalog](../../server/src/space/npc/ambientTraffic/livingEconomyCatalog.js),
   [refinery accounting](../../server/src/space/npc/ambientTraffic/livingEconomyReprocessing.js),
   [mining demand](../../server/src/space/npc/ambientTraffic/livingEconomyMiningDemand.js),
   [faction economy](../EMPIRE-ECONOMY.md).

## What to take from the supplied mods

Both archives were inspected as data and source, without executing their loaders.
Their supplied tests and compatibility claims have not been rerun against this branch.

**Four Mode Asteroid Belts** provides ore-family selection, weighted belt composition
and normal-belt refresh handling. Its four existing modes are not the requested
lowsec policy. It modifies ordinary belts only; it does not solve anomaly placement
or NPC resource discovery. Adapt its composition ideas to one effective resource
policy shared by the server's consumers.

**Moon Ore Anomalies** provides five R4-R64 families with sixteen rocks per site,
one-day lifetimes, deterministic density decisions, separate template identities,
and lifecycle retirement. These are warpable anomalies, not moon structures or
moon-extraction jobs. Spawn moon ore; reprocessing produces the moon materials.
Its defaults permit R4/R8 in highsec and all tiers in nullsec, so they need replacement.

The current moon template file uses mod-owned identities without a `sourceDungeonID`.
The older donor IDs and prose in the rules file are provenance, not instructions to
take over those ordinary ore templates. Keep that separation when adapting the content.
The template metadata names client build 3475087 while this workspace targets 3396210.
Resolve the supplied ore, entry-object and presentation references against the local
target data and client before claiming compatibility. No incompatibility is proven yet.

Prefer integrating the content and pure rules into this maintained tree, through the
existing content and module seams. Installing two runtime source-transform loaders on
top adds a second owner for resource policy. Preserve attribution when reusing code;
check redistribution terms before shipping copied content in the public installer.

Archive provenance, SHA-256:

- [FourModeAsteroidBelts-v0.12.8-v1.zip](G:/Downloads/FourModeAsteroidBelts-v0.12.8-v1.zip):
  `B025E686CD8BBB433D5D38948029D36909B9EE6995EFD8D672F385C9352C5F43`.
  Inspected README and `lib/oreDistribution.js`.
- [MoonOreAnomalies-v0.12.8-v1.zip](G:/Downloads/MoonOreAnomalies-v0.12.8-v1.zip):
  `68E7AA676CFC93472476DCC3DDB944BC2C18B458307D9A149FA636C5C241227E`.
  Inspected README, `data/moonOreSiteRules.json`, `data/moonOreTemplates.v1.json`
  and the rule validator.

## Proposed rules to implement

These rules guide the implementation; the status below distinguishes built behavior from remaining work.

- Highsec basic ore means the four families Veldspar, Scordite, Pyroxeres and
  Plagioclase, including their yield variants. Move Omber and Kernite into the
  lowsec progression along with the higher-end families. Verify actual refining
  outputs before finalizing that boundary; a valuable mineral available from a
  basic ore is an economic exception, even if its ore name sounds basic.
- Concentrate advanced deposits and all R4-R64 moon families in the selected lowsec
  systems. Start with bounded site budgets and tier rarity; do not copy the mod's
  generous probabilities across every system in a region. Keep basic ore available
  in lowsec too. Audit Mercoxit-capable equipment before including it in NPC demand.
- Retain existing nullsec natural resources initially, with no new moon or advanced
  enrichment there and no empire mining assignments there. The user's requested
  focus does not by itself require deleting every existing nullsec resource.
  If strict lowsec exclusivity is desired, make it a separate explicit policy and
  migration choice, including ordinary nullsec anomalies.
- Select a bounded set of lowsec systems reachable from a pirate home through nullsec
  transit and from an empire highsec base through its own highsec and lowsec. Exclude
  special space, wormholes and foreign highsec shortcuts. Permit several useful
  paths so one shortest-path tie does not decide an entire region's economy.
- Keep each pirate faction's home region distinct from its operational catchment.
  Select edge staging stations by shortest supported travel to the selected lowsec.
  Ownership or explicit hosting remains required. A nearer station is not automatically
  usable. A new physical outpost in a stationless system requires its own construction,
  docking, supplies and persistence work; do not disguise it as a free station ID.
- Assign all ordinary pirate offensive patrol destinations and camp locations to
  the lowsec catchment. Permit nullsec departure, transit, return and self-defence.
  Filter hunt targets as well as patrol paths, so scouts cannot pull the force back
  into routine nullsec hunting. Camps stop on the lowsec side of boundary gates.
- Empire expeditions borrow existing miners and escorts under an operation-scoped
  route permission. Home bases and industry stay in highsec. The operation owns its
  outward, work and return paths, site reservation and cargo custody. Depletion,
  cancellation, losses and restart must all release or recover that ownership.
- Bring mined cargo home before crediting the faction pool. Shared supplies are
  not a reason to credit ore while the miner is still exposed in lowsec. Return
  and reprocessing receipts must remain idempotent.
- Start with material shortfalls and bounded inventory targets for the new resources.
  Do not claim a complete T2 production loop until reaction inputs, jobs and outputs
  have been traced. Where existing supply would always erase the shortfall, reserve
  a bounded mining share for designated resources and show emergency procurement
  separately. Preserve a recovery path so one lost fleet does not permanently halt
  all replacement production.

## Status

Phases 1 to 4 are implemented; see [the corridor and resource policy](../LOWSEC-RESOURCE-POLICY.md)
for behavior, limits and checks. Phase 3 adds bounded mining reserves, supplied miner/escort
expeditions and return receipts. Phase 4 gives newly planned pirate populations lowsec work
assignments with supplied nullsec bases. Phase 5 uses the existing NPC reset and ordinary belt
reset for the local development world; in-place migration is unnecessary before LU has users.
Phase 6 has an integrated disposable-world scenario, including native escort response and durable
survivor-only delivery. Target-client flying, natural encounter frequency, sustained tick cost and
economy balance remain unqualified. No played world has been migrated.

## Implementation order and completion checks

1. **Build one corridor and resource authority.** Store versioned authored policy and
   derive gate paths from the target map. Produce an audit listing every admitted
   system, faction pairing, legal staging station, route length and rejection reason.
   Cache derived data outside the 100 ms space tick. Test boundary security, mixed
   regions, unreachable homes, route ties, directional camp locations and exclusions.

2. **Make players and NPCs see the same deposits.** Apply the policy to normal belts
   and ordinary anomalies, add the adapted moon families, and expose effective
   candidate locations plus active-site availability to mission planning. Keep the
   unmodified static-data integrity check separate from the derived policy index.
   Test that every advertised resource can be mined on its actual site, and that
   forbidden highsec ore cannot leak through enrichment, variants or anomalies.

3. **Make the trip economically real.** Register supported ore variants and material
   outputs; extend demand and refining without silent output loss. Add expedition
   travel and site duties, then authorize escorts over the same path. Test a
   shortfall through departure, mining, depleted-site replanning, return and exactly-once
   deposit, including interruption and restart. Test ordinary highsec industry still
   obeys its original territory restrictions.

4. **Move pirate activity to the same routes.** Choose supplied edge bases, build
   deployment paths separately from lowsec work paths, and restrict camps and hunts.
   Test finite issuance, real gate travel, lowsec-only offensive destinations,
   witnessed contacts, escape and return. Count lowsec work time separately from
   nullsec transit time; a long commute must not masquerade as lowsec activity.

5. **Reset the local development population.** Use the existing NPC reset workflow
   to adopt new assignments and the ordinary belt reset to apply the ore policy.
   There are no deployed LU populations to migrate. Keep normal restart recovery
   and moon depletion intact, including replacement-site lifecycle handling.

6. **Qualify one complete conflict zone before widening coverage.** Verify that a
   real shortage dispatches miners into a site pirates actually patrol, escorts
   respond, losses consume supplies, and survivors deliver only real cargo. Run the
   fast lane on edits, the world lane for spawning/travel/fits, and monitor tests if
   diagnostics change. Run focused isolated verifiers at checkpoints; run the full
   isolated suite only before an explicitly requested PR. Fly the scene in the target
   client to check scanning, warping, moon rocks, mining, combat and restart.

## Operating cost and remaining decisions

Keep the existing pilot population initially and redistribute assignments. New sites
cost generated rocks, persistent lifecycle records and mining work; longer expeditions
hold pilots and supplies unavailable for longer. Cap sites, expeditions and active
camps independently. No live tick or startup cost was measured in this investigation.

Before implementation settles the policy, confirm the basic-ore boundary, whether
nullsec resources must be removed as well as de-emphasized, and whether station-based
forward staging is sufficient. Exact site density, mining quotas and loss tolerance
need a disposable-world economy run. The initial geography audit is a candidate map,
not proof that all of its staging stations already have supplies or authorized hosting.

This investigation establishes the code paths and design gaps. It does not establish
mod compatibility, in-game acceptance, a sustainable moon-material market or performance.
