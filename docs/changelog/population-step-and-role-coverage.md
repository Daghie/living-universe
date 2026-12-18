# The population in thousands, and every corporation every role, 2026-09-05

Two changes settled together, because the second needed to know what it was dividing.
Issue #23 covers the population step; #22 covers role coverage.

## The population moves in thousands

`livingUniversePopulationSize` was a free integer from 1 to 5,000 with a default of 400. The
operator's proposal was a minimum of 1,000 moving in steps of 1,000: the smallest step at which
all four empire and all five pirate factions each receive a worthwhile number of pilots. They had
tried 500 and judged 1,000 better.

That is what it is now, everywhere the number can be set:

| Where | Before | After |
| --- | --- | --- |
| `config/schema/xeve.js`, `config/xeve.json` | 1..5000, default 400 | 1000..5000, `multipleOf: 1000`, default 1000 |
| `/population load <n>` | 1..5000 | refuses off-step values, usage line names the step |
| LU Monitor's "Ambient population" control | 200 / 400 / 800 / 1,500 / 3,000 / 5,000 | 1,000 / 2,000 / 3,000 / 4,000 / 5,000, payload carries `step` |
| `getPopulationTarget`, `resizePopulation` | clamp 1..5000, fallback 400 | round to the step, clamp, fallback 1,000 |

`multipleOf` is a new validator in `config/manager.js`; it refuses by name ("must be a multiple
of 1000") rather than rounding, because 1,234 is a typo rather than a size. A 400 in an operator's
`evejs.config.x-eve.local.json` now stops the server at start-up with the accepted values named,
which is the upgrade note.

**The ceiling stays at 5,000.** Five notches is not much of a dial, but whether 10,000 is
reachable is a performance question — the boot already spends 1.6 s in `livingUniverse:prepare`
at 5,000 — and not one this change should answer by moving a number.

Covered by `configManagerInternals.test.js` (the validator), `bridge_service.test.js` (the panel
refusing 1,234 and offering the five sizes) and `tools/xeve-port/verify-config.js` (the env
override probe, which used to set 1,234 and now sets 2,000).

## Every corporation, every role

### What was wrong

The population plan split pilots by family share — 32% haulers, 24% miners, 19% pirates, 15%
police, 2% escorts, shuttles for the remainder — and then each flight's corporation fell out of
whichever station sat at the end of the route it drew. Nothing asked whether a corporation had a
miner. At 5,000 pilots the operator saw pilot shortages across the board, every pirate faction
with no miners or mining support, and only Serpentis with any escorts: convoys were 2% of the
population on low-security routes whose stations happen to be Serpentis-owned.

### What it does now

`buildPopulationPlan` mints a **coverage floor** before the shares run. `livingUniverseCoverage.js`
names who is covered and what each one is owed; the plan mints one flight per corporation per
family, then hands the remaining ships to the family shares.

The four questions the item said to write down rather than guess:

1. **Which corporations.** The authored employer table in `livingUniverseAffiliations.js`,
   restricted to the four empire and five pirate factions: 53 corporations. ORE is an employer
   with no faction to defend and stays out; so do the station-owning corporations the monitor can
   list, because owning a station does not make one an employer. Imperial Navy and Federation
   Navy were added to the table, so Amarr and Gallente have a security employer the way Caldari
   Navy and Republic Fleet always did; they also join those empires' police pools.
2. **The minimum covered set.** One flight of each family the corporation's class flies. An
   empire corporation: shuttle, hauler, escorted convoy, patrol, mining wing (12 ships). A pirate
   corporation: the same with a gang in place of the patrol (13 ships). A patrol in Guristas
   colours would hunt its own faction's gangs, and an empire gang has no doctrine. Floor: 641
   ships, 265 flights.
3. **How it meets the shares.** Floor first, shares over the remainder. At 1,000 pilots the
   shares get 359 ships; at 5,000, 4,359. The floor is **all or nothing**: applied when the
   target can hold it, and every legal config size can — `livingUniverseCoverage.test.js` pins the
   floor at or under the schema minimum, so adding a corporation to the employer table without
   raising the minimum fails a test rather than silently thinning the floor. Below the floor
   (only tests, the census tool and a developer's boot go there) the plan is the share-only shape
   it always was, so every 400-pilot test and verify script still pins the old numbers.
4. **An existing world.** Bumping `POPULATION_REVISION` is blocked (#13, #14), so the floor
   arrives through reconcile instead. `initialize`'s exact-reuse gate now also asks
   `isCoverageSatisfied`; a world that fails it takes the resize path: the share flights keep
   their pilots, the floor is minted, the shares' excess retires. Measured in the test at 1,000: a
   pre-floor world reconciles onto the floor keeping at least 80% of the pilots the floor leaves
   room for. On a played 5,000-pilot world that is roughly 640 pilots retired and replaced, once.

How a coverage flight finds its route: it starts from the corporation, the reverse of the share
draw. `chooseCoverageRouteSpec` scores the family's route pool — 2 for a route whose endpoint is
the corporation's own station, 1 for one whose endpoint answers to its faction (or, for a pirate
corporation, whose systems the belt-rat policy assigns to that faction), 0 otherwise — and draws
among the best by a hash of the corporation, so a resize that renumbers everything hands the
same corporation the same route. `chooseCoverageHomeNodeIndex` picks the matching end. A pirate
corporation's miners use the low-security mining wing, whose governance is willing to work where
that faction lives.

How a resize keeps it: a coverage flight carries `coverageCorporationID`, and `buildFlightReconcileKey`
appends `|corp:<id>` for it. Persisted flights are offered under both their plain key and their
key-plus-home-corporation, with a `consumed` set stopping one flight being kept twice; coverage
flights are planned first, so a corporation reclaims its own flight before a share flight can
take it, and a share flight can adopt a persisted coverage flight the plan no longer needs.

The guarantee is presence, not provenance: `auditCoverage` counts by home corporation and
family, so a share flight that lands on the right corporation covers the cell.

### The numbers

`node tools/living-universe/censusPopulation.js 1000` and `5000`, fixed clock:

| Faction | Corporations | Cells | Flights @1000 | Flights @5000 |
| --- | ---: | ---: | ---: | ---: |
| Caldari State | 20 | 100 | 177 | 982 |
| Minmatar Republic | 15 | 75 | 101 | 390 |
| Amarr Empire | 6 | 30 | 51 | 269 |
| Gallente Federation | 7 | 35 | 59 | 290 |
| Guristas Pirates | 1 | 5 | 10 | 63 |
| Angel Cartel | 1 | 5 | 8 | 36 |
| Blood Raider Covenant | 1 | 5 | 6 | 43 |
| Sansha's Nation | 1 | 5 | 9 | 47 |
| Serpentis | 1 | 5 | 10 | 58 |

Every cell filled at both sizes. The 5,000-pilot world is 2,700 flights where it was 2,789; the
per-family table is in [AGENT-LAYER.md](../AGENT-LAYER.md#21-population-model).

### Files

- `server/src/space/npc/ambientTraffic/livingUniverseCoverage.js` — new; the corporations, the
  flights, the floor size, the audit. No world needed.
- `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js` — `mintPlannedFlight` extracted
  from the plan loop; `buildPopulationRoutePool` split from `choosePopulationRouteSpec`;
  `chooseCoverageRouteSpec`, `routeAffinityForCorporation`, `chooseCoverageHomeNodeIndex`;
  `buildPopulationPlan(target, nowMs, { coverageFloor })`; the reconcile key and pools; the
  `initialize` gate; the population step constants.
- `server/src/space/npc/ambientTraffic/livingUniverseAffiliations.js` — two navies,
  `resolveAffiliation({ corporationID })`, `getRegionalFaction` exported.
- `tools/living-universe/censusPopulation.js` — coverage-by-faction table and the empty cells.
- Tests: `livingUniverseCoverage.test.js` (fast lane, four cases) and five cases in
  `livingUniverseGenesis.test.js` (world lane): complete at the minimum, share-only below the
  floor, stable across replans, a pre-floor world reconciled onto it, a grow keeping every
  coverage flight under its own corporation.

### What is still open

- The reconcile that lands the floor on a played world mints about 640 pilots from the current
  catalogs, so a share of them land on the imported package doctrines #13 is about. That is the
  same exposure any grow has today, not a new one, but it is the first time a world that has not
  been resized takes it.
- LU Monitor does not show the audit. The Industry tab could list a corporation's empty cells
  beside its stock shortfalls; filed as an idea.
- 5,000 remains the ceiling; see above.
