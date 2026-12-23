# Living Universe

X-Eve Living Universe v0.3.0 — the mod that turns EveJS into a populated world. Source repo:
`packaging/`. Installed (hand-ported) into `main/`.

The mod's own docs are authoritative for behaviour and are worth reading before changing anything
in a module: `packaging/docs/` — `ARCHITECTURE.md`, `MODULES.md`,
`CONFIGURATION.md`, `X_EVE.md`, `PERFORMANCE.md`, `FAMILY_ESTATE.md`.

## It is an overlay, not a plugin

`patches/files/` holds the exact final bytes of every added or modified file — no diffs.
`patches/manifest.json` (schema v3) records expected-baseline and installed SHA-256/size per file
plus its owning module; `patches/modules.json` is the generated module index (classifier:
`internal/modules/classify.go`). `patches/docker-overlay/` is applied after. `legacy/` holds the
superseded v0.2.3 PowerShell installer.

202 files: **136 added, 66 modified**, carrying **610 hook sites** into core. That hook count is
the whole reason a version bump is expensive — see [PORTING.md](PORTING.md) — and the reason for
the [seam refactor](SEAM-REFACTOR.md).

## Modules

Each is gated by a flag in `evejs.config.x-eve.json` and has its own `verify*.js` set. All are on
in the shipped profile, including the experimental `xEve` (whose *schema* default is `false`).

| Module | Gate | What it is |
| --- | --- | --- |
| `core` | always on | Launchers, config, gameStore persistence, chat, main space tick, destiny, networking, NPC engine |
| `livingUniverse` | `livingUniverseEnabled` | Persistent NPC pilots, virtual travel, observed materialization, portraits, affiliations, ambient traffic |
| `livingEconomy` | `livingEconomyEnabled` | Regional stock, mining, hauling, procurement, production, market topology, Rust daemon changes |
| `livingConflict` | `livingConflictEnabled` | Witnessable combat, faction hostility, kill credit, replacement demand, roaming conflicts |
| `industrialHirelings` | `industrialHirelingsEnabled` | Player-hireable industrial crews, pooled drones, employee projection, contracts |
| `familyEstate` | `familyEstateEnabled` | Shared-corporation estate, restoration flow, estate wormhole conduits |
| `liveEvents` | `liveEventsEnabled` | Deadline-driven event framework and definitions |
| `xEve` | none (always on) | Experimental economic kernel — ledger, event circuit, load governor, adaptive scheduler |

`core` owns the cross-cutting files, so **module selection can never be a pure file subset.**

### How a module gets ticked

The table above is what `xeve-patch` can install. What runs on the 100 ms tick is a separate,
smaller list: the descriptors in `server/src/space/npc/ambientTraffic/livingModules/`, registered by
`livingModuleHost.js`, which owns the gate read, the tick throttle, the clamp block, the per-module
`try/catch` and the status projection so a module writes only its behaviour.

| Order | Descriptor | Gate | What it ticks |
| ---: | --- | --- | --- |
| 10 | `ambientTraffic` | `ambientTrafficEnabled` | Scripted convoy routes between stations |
| 20 | `livingEconomy` | `livingEconomyEnabled` | The economy pulse |
| 25 | `livingRoaming` | `livingConflictRoamingEnabled` | Roaming groups, their transits and gate camps |
| 30 | `livingConflict` | `livingConflictEnabled` | Encounters, materialization, distress, losses |
| 40 | `livingUniverse` | `livingUniverseEnabled` | The flight population, and the state bracket the others run inside |

**A new subsystem is a file in that directory and no core edit.** Pick an unused `order`; the host
validates the descriptor at registration.

Two things about the list are worth knowing before adding to it:

- **Order is declared, and checked.** These modules pass values to each other — the economy decides
  whether event production is paused, which gates conflict *and* the population pass, and roaming
  produces a flag conflict reads in the same tick. A descriptor declares the `produces` and
  `consumes` names for those, and `validateSlotGraph()` refuses at require time a module ordered
  before something it reads. Do not reorder by renaming a file; filenames carry no weight here.
- **`livingUniverse` has three phases, and it is the only one that needs them.** Its `prepare` opens
  the population state every other module reads and its `finalize` persists it, with every module's
  `prepare` running before any `tick`. A module whose `tick` throws still gets its `finalize`, so
  state opened is always state written; a module whose `prepare` throws is withdrawn from the pass
  entirely, because nothing was opened.

`livingRoaming`'s gate is genuinely two keys — `livingConflictEnabled` **and**
`livingConflictRoamingEnabled` — since roaming is a mode of the conflict engine. The host reads one
gate per descriptor, so the runtime keeps an inner check for the other half.

### The runtimes are factories, and production still gets one of each

Every runtime behind those descriptors is built by a `create…(options)` factory with a
`getDefault…()` singleton beside it — the shape
`server/src/services/industrialHirelings/industrialHirelingRuntime.js` established:

| Runtime | Factory | Singleton |
| --- | --- | --- |
| `livingEconomyRuntime.js` | `createLivingEconomyRuntime(options)` | `getDefaultLivingEconomyRuntime()` |
| `livingUniverseRuntime.js` | `createLivingUniverseRuntime(options)` | `getDefaultLivingUniverseRuntime()` |
| `livingModuleHost.js` | `createLivingModuleHost(options)` | `getDefaultLivingModuleHost()` |
| `livingConflictRuntime.js` | `resolveConfig(adapters)` seam only | — |

**Nothing about production wiring changed when the two big ones were converted on 2026-09-02.**
Each module still exports its old surface name for name, served off the default instance by
getter, so `space/runtime.js`, the module host and the 57 verify scripts reach exactly one
runtime, built on first use rather than at require time.

What changed is that a test can build its own. Before, both files kept their world in module-scope
`let` bindings — 21 in the economy runtime, 26 in the universe one — so the only way to test either
was to reach through `_testing`, mutate the single instance the process had, and put it back
afterwards. `tests/helpers/livingWorld.js` takes a `runtime` option for this: left out it installs
into the singleton, passed an instance it installs there and nothing else in the process sees it.

Two rules keep it true, both with tests in `server/tests/livingRuntimeFactories.test.js`:

- **No `let` at column 0.** A module-scope binding is shared by every instance again, and nothing
  behavioural notices until two of them disagree. The only one allowed is the singleton holder.
- **Do not destructure these modules at require time.** `const { runPass } = require(…)` resolves
  the delegating getter immediately and builds the singleton there, which spends the import
  laziness that keeps them out of the fast lane's require graph. Hold the module and call through
  it, as all thirteen existing call sites do.

A seam is injected by name: `createLivingUniverseRuntime({ config, livingEconomyRuntime })` swaps
either. The lazily-required ones — the space runtime, the game store, the market daemon, and
`services/reprocessing`, which alone is 454 of the 477 modules the economy runtime would otherwise
load — stay lazy, and a test that injects one never causes the require at all.

### Operator inspection

The monitor bridge reads `livingUniverse.inspect` after runtime bootstrap. The group is defined
in [livingUniverseRuntime.js](../server/src/space/npc/ambientTraffic/livingUniverseRuntime.js);
most projections live in [livingUniverseInspector.js](../server/src/space/npc/ambientTraffic/livingUniverseInspector.js).
Keep these reads out of the simulation tick. Copy the fields a response needs: the returned
actors and flights are live runtime objects, including those nested in pilot results, and must
not be mutated by the caller. A newly allocated array is not a snapshot of its members.

| Member | Contract |
| --- | --- |
| `isReady()` | Whether this runtime has loaded population state. |
| `listFlights()` | All live flight rows, or an empty array before state loads. No filtering or pagination. |
| `getActorByID(actorID)` | Live actor, or `null` if absent. |
| `getFlightByID(flightID)` | Live flight, or `null` if absent. |
| `getFlightForActor(actor)` | Actor's live flight, or `null` if it has been removed. |
| `listPilots(options)` | Filtered, paginated pilot results. Options include `text`, `systemID`, `limit`, `offset`, `role`, `corporation`, `hullGroup`, `presence`, and `describeHullGroup`. |
| `resolveActorPresence(actor)` | Current system, station, presence, local visibility and assignment projection. |
| `resolveFlightDestination(flight)` | Journey destination or static-route endpoint, arrival flag and travel-ordered `systemIDs`; `null` without a known route. A backwards static route requires mirroring the flight's original `currentNodeIndex`. A mission journey uses its own cursor. |
| `summarizeRoutes(nowMs)` | Route topology, traffic and destinations as IDs; the caller supplies names from the SDE. |
| `listConflicts(nowMs)` | Current encounters projected from runtime status. |
| `listShipLosses(options, nowMs)` | Filtered projection of the bounded ship-loss log. |
| `listTerritorialActivity(options, nowMs)` | Activity, hunts and protection projected from flights and losses; an operator read does not feed NPC sensing. |
| `getCorporateTerritories()` | Corporate headquarters, bases and operating territories. |
| `getReplacementCoverageByCorporation(nowMs)` | Replacement-stock coverage by corporation, cached for up to 60 seconds while actor count is unchanged. |
| `getActorShipDisplayName(actor)` | Derived ship display name; there is no stored `actor.shipName` field to read. |

For flight fixtures, start with `VIRTUAL_FLIGHT` and `livingFlight` in
[bridge_service.test.js](../tools/lu-monitor/bridge_service.test.js), beside the
`BUILD FIXTURE ACTORS AND FLIGHTS THROUGH THESE` comment. Those are a minimal fixture, not a
complete schema. The actor and flight assignments in the runtime's `mintPlannedFlight` are the
authority for initial fields. Later journey and expedition fields are written by
[livingMissionJourney.js](../server/src/space/npc/ambientTraffic/livingMissionJourney.js) and
[livingLowsecExpeditions.js](../server/src/space/npc/ambientTraffic/livingLowsecExpeditions.js).
Check an override against its writer before extending a fixture.

## Config layering in the ported tree

The port moved the mod's settings — 151 then, 152 now — into a native 0.12.6 config domain — `config/schema/xeve.js`
→ `config/xeve.json` — rather than reconstructing 0.12.3.1's monolith. `buildDefinitions` honours a
schema module's declared `domain`/`section`, so the mod's settings stay together and the domain can
be added or removed as a unit.

```
schema defaults
  → config/*.json  (xeve.json included — the native 0.12.6 path)
    → evejs.config.x-eve.json        (the mod's shipped profile — verified, do not edit)
      → evejs.config.x-eve.local.json  (yours)
        → EVEJS_* env
```

The two `evejs.config.x-eve*.json` layers are a compatibility shim. No Living Universe runtime code
reads them — everything goes through `require("../src/config")` — but keeping them means the
shipped profile, `tools/ServerStack/TestLivingUniverseReady.ps1` and `docker/entrypoint.sh` work
unmodified. Values from those layers apply to resolved config only and are never written back into
`config/*.json`.

Legacy root `evejs.config.json` / `evejs.config.local.json` are still honoured
(`server/src/config/manager.js:700`).

Two stock 0.12.6 settings deliberately no longer resolve as they do in `stock-0.12.6`:
`miningNpcStartupFleetProfileOrPool` → `industrial_crew_venture` and
`miningNpcStartupHaulerProfileOrPool` → `industrial_crew_miasmos`, the mod's values. Both live in
`config/schema/mining.js` **and** `config/mining.json`, because 0.12.6 ships the JSON as part of
the stock distribution and it sits above the schema — changing the schema default alone is
invisible. `verify-config.js` check E records both and fails on any other drift, or on either
silently reverting.

## Simulation model

Pilots are **persistent**; physical ships are **temporary representations**. Unobserved travel and
work run on a deadline queue with time and item budgets instead of a per-ship 100 ms tick. When a
player can observe a flight, the runtime reserves from global and per-system physical budgets and
materializes native hulls into the scene. Economy flows conserve inputs — freight reserves cargo at
a real source and credits the destination only on completed delivery, with replay-safe settlement
receipts.

The industrial workforce is a second persistent population under
`livingEconomyState.industryPilots`, not one of the flight actors described below.
The autonomous research-agent and invention chain is [shelved](T2-INVENTION-AUTONOMY.md).
[Faction replacement production](FACTION-ADVANCED-PRODUCTION.md) describes the active recipes, salvage fleets and automatic planetary supplies.

### Who owns a flight

Most flights belong to the ambient population manager: it plans them, routes them, resupplies them
and settles their losses. Some do not. A **mission journey** borrows an ambient flight for the
length of a sortie; a **manufacturer journey** mints its own flight, draws its hull from the
corporation stock ledger, and never enters the population plan at all.

An owner declares which ambient rules it turns off, in
[livingFlightAuthority.js](../server/src/space/npc/ambientTraffic/livingFlightAuthority.js), and the
runtime asks that registry rather than naming the owner. The questions are things like *is this
owner's population invisible to the planner*, *may roaming retask the flight*, *does the owner issue
its own hulls*, *does it settle its own combat losses*. An owner that stays silent on a question
gets the ambient answer, which is what an ordinary flight would have done.

Two owners can hold one flight, so answers are **combined rather than taken from whichever
registered first**: a restriction wins, and only the first owner that takes a phase transition is
asked to take it. Registration order decides nothing else.

Adding a third kind of owner — the next economy actor type — is a descriptor beside the other two,
not a fresh set of branches through `livingUniverseRuntime.js`.

Full treatment: `packaging/docs/ARCHITECTURE.md`. What the mod does and does not
simulate, measured: [AGENT-LAYER.md](AGENT-LAYER.md).

## How a pilot is assembled

Four steps, in this order, and **the order is the fact a change to this area turns on**: the
doctrine — and therefore the hull — is chosen *before* anybody knows how good the pilot is.

| # | Step | Decides | Where |
| --- | --- | --- | --- |
| 0 | **Territorial candidates** | Legal local corporation/role assignments get the first population slots | `ambientTraffic/livingUniverseCoverage.js` |
| 1 | **Flight family** | How many flights of what kind fill the rest, and each family's share of it | `ambientTraffic/flightFamilies/` |
| 2 | **Spawn group** | Which group this flight draws from, given its family, its route and its origin's faction | `regionalTrafficDoctrineCatalog.js` |
| 3 | **Profile row** | The doctrine, and so **the hull, the fit, the drones and the pilot's skills** | `buildPopulationPlan`, `livingUniverseRuntime.js` |
| 4 | **Population passes** | `skillTier`, then the hull that tier earned, then the skills to fly a fallback | `livingUniversePopulationPasses.js` |

Steps 0–3 are the minting loop, one actor per ship of the group. Step 4 runs three times over the
finished state, because each pass asks a question about the **population** that an actor minted
halfway through the loop cannot answer:

1. `applyPopulationSkillTiers` spreads every pilot across `entry` / `competent` / `experienced` /
   `specialist`, per role and faction, by weights from the `xeve` domain, so every faction flies
   each rung of its own ladder; pilots with no faction share a role-only deal. A pilot that already
   has a tier keeps it, so a resize cannot re-tier somebody who has been flying for a month.
2. `applyTierHullLadder` moves the pilot into the hull its tier earned — the correction for step 3
   having chosen a hull before the tier existed. Only the hull and the fit move; the corporation,
   faction, home station, route and flight all came from the origin and stay.
3. `applyFallbackPilotSkills` merges the fallback fit's skills into the pilot's, or it could not
   legally undock in the fit it drops to after a loss.

So: **the hull is decided twice** — provisionally at step 3, finally at step 4.2 — and **the tier is
dealt at step 4.1, between them**. A tier cannot pick a hull at minting, because it does not exist
yet; that is why the ladder is a pass over the finished world rather than a branch in the loop.

### Some fleets are tiered as a fleet

Mining, patrol and defence wings climb a ladder of their own at step 2, on the same four weights
the pilots get. A descriptor declares `tiers` instead of percentile `bands`
(`flightFamilies/families/miner.js`, `police.js`), and the wing is dealt `entry`, `competent`,
`experienced` or `specialist` from its place in its family:

| Rung | Mining wing | Patrol and defence wing |
| --- | --- | --- |
| `entry` | Four Ventures | Destroyer and two frigates |
| `competent` | Four mining barges | Three cruisers, one a remote repairer |
| `experienced` | Four exhumers | Battlecruiser and two cruisers |
| `specialist` | Three exhumers under an Orca running foreman bursts | Battleship, battlecruiser and a logistics cruiser |

**The wing's pilots are minted carrying its tier**, so step 4.1 reconciles against them rather than
dealing them a second, unrelated one — the same guarantee it already gave a pilot kept across a
resize. A Venture wing is therefore crewed by rookies, and a patrol wing climbs step 4.2 together
instead of one ship at a time.

Ice and low-security ore wings are **reserved bands**: they come off the top of the mining family
before the ladder is dealt, because a Mackinaw is not a better Hulk, it cuts a different rock.
Escort reserves inherit the patrol table, as they have always inherited the patrol descriptor.

**Mining is one operation to a system.** Wings fill every system a corporation can legally work a
belt in before any system takes a second, which is the rule `livingTerritorialPopulation.js`
applies before employer balance rather than after.

Both `buildPopulationPlan` (a fresh world) and `reconcilePopulationPlan` (a resize) end by running
all three. What each doctrine declares, and what the tier and the band each mean:
[SHIP-DOCTRINES.md](SHIP-DOCTRINES.md#the-tier-is-who-may-fly-it-the-band-is-only-a-guardrail).

`node tools/living-universe/censusPopulation.js 1000` prints what a population of that size comes
out as — the tier spread per role, the hulls flown at each tier, how many pilots carry a
fallback, and which corporation-and-role cells the coverage floor filled. It plans a population
in a throwaway store and spawns nothing.

Role work is counted separately from placement. The live census reports allocated,
legally based, capable, usable and operational pilots for every faction/role cell,
then divides operational pilots into active and idle-but-ready. Freight requires
finite cargo custody and delivery, collection roles require their market and return
settlement, Manufacturers require an authorized facility and a real job with inputs
and output, salvage requires a recoverable wreck and return, and combat roles require
authored duty or an encounter. Missing live evidence stays blocked or unknown; a
legal patrol route alone never establishes economic work. The full contract is in
[the faction population policy](ISSUE-188-189-FACTION-POPULATION.md#role-work-contracts).

Saved work declarations are refreshed from the flight's current route during recovery
and after dynamic route changes. They are routing metadata, not proof of work. Mining
also checks the issued hull, the assigned duty anchor and the persisted remaining
resource; only extraction, return cargo or settlement receipts make it active. A
docked supplied wing with a usable source is idle-ready. Collection reports reservation,
assigned pickup, cargo custody, return and settlement as separate stages, and a pending
or zero-quantity purchase cannot count as active work.

The legal-base audit first proves the flight's home, employer, faction and whole-flight
custody, then asks the same authority used by travel about its current assignment. This
keeps the bounded public high-security collection exception and the owned low-security
expedition exception available without treating either as an ordinary base-area route.
War, security, hosting, endpoint and job-claim restrictions still apply. During one
status read, persisted mining resources are indexed once per shared system; the index is
discarded with the read so depletion and assignment changes are visible next time.

### Corporate headquarters and operating territories

New populations deploy from stable owned or explicitly hosted bases. Mining, transport, guards
and pirate forces use suitable local routes. Missing roles and quiet areas are allowed.
Freight flies with two escorts and waits for actual work. The population setting is a ceiling;
unused places never become filler shuttles. All new fleets begin at their assigned berth.
Revision 21 requires the operator's [NPC reset](NPC-WORLD-RESET.md); a saved world with another revision refuses startup (the revision lives in `livingUniverseCompatibility.json`).
See [working fleets](changelog/working-fleets.md) for composition, purpose and freight capacity costs.

The [placement rules and audit](changelog/corporate-territories.md) document station scores,
travel bounds, outpost support records and the operational-versus-registered HQ distinction.

## `xeve-patch`

The Go installer, at `X-Eve-Living-Universe-0.3.0-windows-amd64/xeve-patch.exe`.

```
xeve-patch install <evejs-path>
xeve-patch verify  <evejs-path> [--integrity | --module <name> | --tests | --filter <substr>]
xeve-patch status  <evejs-path>
xeve-patch repair | uninstall | modules | audit
```

**It targets a clean 0.12.3.1 baseline and hard-fails anything else.** `install` SHA-256-verifies
every touched file before writing and has no force or skip flag (`VerifyBaselineState`,
`internal/installer/install.go:174`). Against `main/` use `status` and `modules`
only — never `install` or `repair`.

`audit` checks the release package itself and needs no server tree. `verify --tests` runs the
bundled `verify*.js` scripts in isolated `node` processes, but sets none of the environment the
suite needs on 0.12.6 — use `tools/xeve-port/run-verify.js` instead, see
[RUNNING.md](RUNNING.md#the-verify-suite).

`--data-root <dir>` points the CLI at a different `patches/` tree (default: next to the executable,
then `./patches`). That is the seam for building an overlay against a new baseline without
disturbing the shipped one.

### Building it from source

From `packaging/`:

```bash
make build       # -> dist/xeve-patch (no .exe; Git Bash runs it fine)
make audit       # build + validate the release package
make check       # fmt-check + vet + test + audit — see the known failure below
make build-all   # cross-compile all 6 platforms
make release     # build-all + package dist/X-Eve-Living-Universe-0.3.0-<os>-<arch>.zip
make manifest    # modules generate, then manifest generate --baseline tmp/EveJS-v0.12.3.1
```

`make manifest` **overwrites `patches/manifest.json`** and still hardcodes the 0.12.3.1 baseline
path, which is not the baseline this tree is built against.

**Use the overlay generator instead** — it materializes the right baseline from its git tag,
regenerates the overlay content as well as the manifest, and can prove the result reproduces the
server. From the worktree root:

```bash
node tools/overlay/build-overlay.js
node tools/overlay/verify-overlay.js
```

See [PACKAGING.md](PACKAGING.md). To drive the CLI directly against some other baseline, check
one out first and pass its path:

```bash
go run ./cmd/xeve-patch modules generate --from-overlay
go run ./cmd/xeve-patch manifest generate --baseline ../packaging/tmp/baselines/stock-0.12.6
```

**Known: `go test ./...` fails 2 tests on Windows, so `make check` exits 2 after fmt-check and vet
have passed. It is a test-fixture bug, not a defect.** `internal/verify.TestRunTests` and
`TestRunTestsAllPass` create a fake `node` as an extensionless `#!/bin/sh` script; Windows
`exec.Command` rejects it because Go requires a PATHEXT extension. The production path works with
real `node.exe`. Don't chase it — a green run needs a `.cmd` stub or a Windows skip.

### Toolchain

The versions this was built and verified against: Node 24.19.0 / npm 11.17.0, Go 1.26.7, GNU Make
4.4.1, Info-ZIP 3.0, Rust 1.98.0, Python 3.13.14.

The Makefile sets `SHELL := /bin/bash`, so on Windows it wants Git Bash and `make` on PATH — the
ezwinports build is what `make audit` and `make release` were verified with. **A shell started
before an install will not see it**; check with `go version && make --version && zip -v | head -1`
before assuming the PATH is wrong somewhere subtler.

## Upstream

- EveJS: <https://github.com/JohnElysian/evejs> — stale; releases ship via Discord.
- Living Universe (parent): <https://github.com/kaiwren986/evejs-living-universe>
- Living Universe (this fork): `github.com/AosakiReiya/evejs-living-universe`
