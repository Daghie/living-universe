# Virtual ships fly the ship they are fitted as

Everything in the Living Universe that depends on how fast a ship is, or how much
it holds, used to be answered from the wrong ship.

## What was wrong

`getFlightMovementProfiles` (`livingUniverseRuntime.js:753`) read
`worldData.getMovementAttributesForType(typeID)`. That is the catalogue hull row:
base mass, base inertia, base velocity, base warp multiplier. No modules, no
skills. Every align time and every warp duration in the virtual world came off it.

The skills were already there. `actor.pilotSkills` is populated at spawn from the
doctrine's derived skill closure, and `actor.doctrineID` names the fit. Nothing
between the actor row and the travel model read either one.

Hauler capacity was worse, because it was not derived from anything at all:
`logisticsProfile.capacityM3` was a number typed into the doctrine, read in six
places by the economy to decide how much a run carries and whether a shipment
fits.

And a route's price was `jumps * (18 + 25) + 180` seconds. It took a jump count
and nothing else, and that number divides the gross margin in the opportunity
ranking — so a Charon and a shuttle scored identically on the same run, and a slow
hull could never lose a route for being slow.

## The maths was never the problem

Worth stating plainly, because an earlier session guessed otherwise. The runtime
hand-rolls `kAccel = warpSpeedAU` and `kDecel = min(warpSpeedAU / 3, 2)`.
Expanding `destiny/simulation/warp.js`: warp factor is `warpSpeedAU / 0.001`,
acceleration is `factor / 1000` floored at 0.001, deceleration is `factor / 3000`
floored at 0.001 and capped at 2.0. Those reduce to exactly the two constants.
Align is `Math.log(4) * mass * inertia / 1e6` in both places.

Our warp model is the live model. It was being handed the wrong ship.

## What changed

One resolver, `server/src/space/npc/governance/fittedShipProfile.js`. It builds a
throwaway fitted state per distinct (hull, fit, skills) with
`liveFittingState.buildShipResourceState`, and reads mass, agility, velocity, warp
speed, the cargo hold, every special hold and the fleet hangar off the resulting
dogma attribute map.

Slot flags are assigned the way the native NPC spawner assigns them, through
`selectAutoFitFlagForType`, and a doctrine that authors its slots directly
(`flagIDs: [27, 28]`) has its quantity read from the flag list — the same rule
`nativeNpcService.resolveAuthoredModuleQuantity` applies. Reading that wrong
under-fits every mining doctrine in `industrialCrewDoctrineCatalog.js`.

Two details that matter and are easy to get wrong:

- Warp speed is `warpSpeedMultiplier * baseWarpSpeed` off the **fitted** attribute
  map, not the hull's multiplier alone.
- `buildShipResourceState` wants `includeActiveImplantModifiers: false` and
  `assumeActiveShipModules: false`, or an unfitted afterburner starts counting.

The warp duration model moved into the same file, and `livingUniverseRuntime`
delegates to it. The economy's route planner needs the identical answer, and a
route priced by one model and flown by another is a route whose estimate is wrong
by construction.

Cost is one build per distinct fit — 520 builds across the 656-doctrine registry
at world start, then a map lookup. Nothing rebuilds per tick.

## What it measured

Across all 656 doctrines in `npcCatalogRegistry`, fitted against the base hull row
they used to fly as:

| Ratio (fitted / base) | min | p50 | p90 | max |
| --- | --- | --- | --- | --- |
| Align time | 0.339 | 0.704 | 0.976 | 1.113 |
| Max velocity | 0.835 | 1.200 | 1.250 | 1.500 |

The p50 of 0.704 is close to the floor case of Spaceship Command V at -10% agility
times Evasive Maneuvering V at -25%, which is 0.675 before a single module
contributes. Every doctrine in the tree declares those skills already.

Note the tails go **both** ways. A fit that adds mass — a transport carrying four
cargo expanders, a plated combat hull — aligns *slower* than its catalogue row,
and 0.835 on velocity is a hull whose added mass outweighs Navigation V. The
correction is not a uniform speed-up.

The 2026-08-28 investigation reported "240 of 240 doctrines differ by more than 5%
on both axes". That was measured before the 416 imported package doctrines landed,
and against the current 656 it holds on align time but not on both: for 158 of
them the velocity ratio lands back near 1, because cargo expanders add mass at
about the rate Navigation V adds speed. Align time is the invariant worth
guarding, and it is what `tests/fittedShipProfile.test.js` guards.

### Travel time, before and after

Same world, same seed, same flights, resolver swapped:

| Freight run | Before | After | Change |
| --- | --- | --- | --- |
| Jita–Perimeter (1 jump) | 205.5s | 164.0s | -20.2% |
| Jita–Tama | 458.3s | 376.1s | -17.9% |

`verifyLivingUniverseTransitTiming.js` had floors of 180s and 420s on those two
runs, set against the unfitted hull. They are 140s and 330s now. The point they
defend — that a freight leg is minutes and not seconds — is unchanged.

### Cargo, before and after

32 hauler doctrines carry an authored `capacityM3`. Measured against what their
fits actually hold:

| | |
| --- | --- |
| Carrying **less** than authored | 12 |
| Carrying **more** than authored | 18 |
| Within 5% | 2 |
| Aggregate authored | 3,944,500 m3 |
| Aggregate fitted | 6,394,420 m3 (**+62%**) |

The extremes, and what they say:

| Doctrine | Authored | Fitted | Note |
| --- | --- | --- | --- |
| `industrial_crew_miasmos_hauler_v1` | 42,000 | 1,360 | plus a 63,000 m3 mining hold nothing could see |
| `regional_minmatar_haulersecure_convoy_v1` | 60,000 | 7,112 | over-stated 8.4x |
| `jita_hauler_secure_bustard_v3` | 18,000 | 70,628 | 8,128 cargo + a 62,500 m3 fleet hangar |
| `jita_hauler_trunk_charon_v2` | 650,000 | 1,156,551 | under-stated 1.8x |

The item that filed this work quoted a Tayra "claiming 2.7x the cargo its fit can
carry". That number came from a fitted state whose modules were not contributing —
the four Expanded Cargohold IIs the doctrine authors were not being applied.
Measured with the modules on, `jita_hauler_bulk_tayra_v2` holds 23,150 m3 against
24,000 authored, which is 3.5% low rather than 2.7x high. The Bustard's invisible
fleet hangar and the Miasmos's unusable declaration were both real; the Tayra was
not.

### A special hold counts towards what it may hold

Capacity is asked **per good**, not per ship. The general capacity — cargo hold
plus fleet hangar, both of which take anything — is the answer when the cargo is
not yet known. Once the good is known, `haulCapacityForTypeM3` adds any special
hold that good is legal in, asking the same two registries the live inventory
asks (`specialShipHoldRegistry`, and `miningInventory` for the mining-managed
holds).

So a Miasmos is a 64,360 m3 ship for Veldspar and a 1,360 m3 ship for ammunition.
Summing every hold unconditionally would have told the economy it could move
64,360 m3 of ammunition, which is the same class of error the authored constant
was making.

A hold managed by a subsystem we do not consult — fuel bays, for one — contributes
nothing rather than being assumed open. Over-stating a hauler is the failure that
puts a shipment on a ship that cannot hold it.

## Route cost knows what is flying it

`getEstimatedTravelMinutes(jumps, movementProfile)` takes an optional fitted
profile. With one, it prices each jump as that hull's own align time, a typical
in-system warp at that hull's warp speed, and the gate crossing. Without one it
falls back to the flat constants.

The fallback is not laziness: at the point the generic opportunity list is built,
no hull has been chosen yet, so the flat number is the honest placeholder. The
per-flight candidate re-prices the run once the hauler is known, and swaps the one
score term that depended on travel time — `estimatedGrossMargin / travelMinutes` —
leaving the dozen terms that do not alone.

Because re-pricing can reorder candidates, `chooseForFlight` now takes the best
candidate rather than the first. Returning the first would compute the honest
score and then discard it.

The typical in-system warp distance is an average, exposed as
`livingUniverseTypicalInSystemWarpAU` (default 20 AU). The exact version needs
real gate geometry per system, which is a BFS over stargates and a great deal more
than a ranking asks for. An average is enough to separate a Charon from a Badger,
which is the whole question.

## Where the hauler comes from

The economy resolves a flight's hauler from its **spawn group**, not from its actor
rows. The group is the durable identity: persisted on every flight, survives a
world reload, and names the profiles — and so the loadouts, and so the fit —
without the economy needing a handle on living-universe actor state it does not
otherwise import. It also means a flight persisted before this change resolves
correctly, with no migration.

The hauler in a group is the ship rated to carry, not the first ship in it. An
escorted freight run leads with its escort.

`logisticsClass`, `lowSecurityAccess`, `shipmentMultiplier` and the ISK cap stay
authored. Those are routing intent and risk policy, not measurements. Only
`capacityM3` was pretending to be one.

## A hauler packs a manifest, 2026-08-29

Capacity was a per-good maximum: the cargo hold, plus the fleet hangar, plus every
special hold that one item type is legal in, added into one number. That number is
right about whether a good can ride at all and wrong about how much of it fits,
because **a unit does not straddle two holds**. A Miasmos has 63,000 m³ of ore hold
beside 1,360 m³ of general cargo, and against a 1,000 m³ unit the sum claims 64 and
the ship carries 63.

`fittedShipProfile.planManifest` places each line of a shipment into the holds it is
legal in — largest special hold first, then the cargo hold, then the fleet hangar —
and rolls whatever will not fit into another trip, so a run too big for the ship
comes back as a trip count instead of being silently clamped to one. Its shape is
Dhaginator's `planManifest` (`law33DogmaTravelCargoAuthority.js:440`).

The two sizing sites — `findFreightCandidate` in `livingEconomyRuntime.js` and
`buildCandidateForProfile` in `livingEconomyRoutePlanner.js` — size against it now
rather than against one division. The 10% packing headroom moved with them: it was
applied to the summed volume and is applied per hold, which is the same number on a
single-hold hauler and a slightly smaller, truer one on a Miasmos.

A freight run still carries one good, so today the manifest has one line. What it
buys is that a second line is a data change rather than a rewrite, and that a
candidate now records which hold its cargo rides in and how many runs the
destination's whole shortfall would take.

## What is not done

A hauler is still allowed to depart with a special hold it has no goods for —
nothing prefers a hauler whose holds match the cargo over one carrying 63,000 m³ of
empty ore hold on an ammunition run. That is a policy question rather than a defect
(`2026-08-29-should-a-haulers-holds-have-to-match-its-cargo`).

## A route is priced on the gates it actually flies, 2026-08-29

`getEstimatedTravelMinutes` priced every jump as one warp of
`livingUniverseTypicalInSystemWarpAU`, 20 AU. Measured across 400 real routes
through this universe, **the mean gate-to-gate leg is 34.7 AU and the median 33.7**,
with 6% of legs inside gate clusters under 0.05 AU and the longest at 164 AU. The
average was not close, and the opportunity ranking divides gross margin by the
number it produces.

`livingEconomyRouteGeometry.js` resolves the real distances. The path was never
missing — `buildRouteSpec` already turns a station pair into a system list — so what
this adds is the in-system distance between the gates the route enters and leaves
by: leg *i* runs inside system *i*, from the source station on the first jump and
from the gate flown in through on every later one, to the gate leading onward. One
warp per jump, exactly as the average model had it; the final approach from the
arrival gate to the destination station is deliberately still not counted, because
adding a warp the old model did not have would mix a model change into a geometry
change.

### What it costs and what it moved

Two caches, because the ranking prices the same routes across every flight in the
world. Gate positions are indexed per system on first use (724 of 8,490 systems for
a 400-route sample), and the leg list is computed once per station pair and frozen
onto the route spec, which was already cached. Warp seconds are then cached per
(hull, route) on a `WeakMap` keyed by the fitted profile, so the warp model runs
once per route per hull rather than once per candidate per tick.

Travel estimates over 250 routes, three real haulers:

| Hull | Average model | Gate geometry | Ratio, min → median → max |
| --- | --- | --- | --- |
| Charon | 44.9 min | 47.5 min | 0.918 → 1.057 → 1.157 |
| Bustard | 24.5 min | 25.6 min | 0.947 → 1.045 → 1.120 |
| Miasmos | 21.4 min | 22.5 min | 0.943 → 1.051 → 1.136 |

The mean leg being 74% longer than assumed moves the estimate only about 5%, because
warp time is dominated by acceleration and deceleration rather than cruise, and
because align, the gate session and the docked dwell make up most of a jump. **The
spread is the point**: routes now differ from the flat model by −8% to +16%
individually, so a run through tight systems stops being over-priced and one through
sprawling systems stops being under-priced.

`livingUniverseRouteGateGeometryEnabled` puts the average back. A route whose
geometry cannot be resolved falls back to the average rather than to a partial
answer — a partial geometry is worse than a consistent estimate — though across 400
sampled routes none did.
