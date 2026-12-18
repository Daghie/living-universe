# The flight scheduler reaches the flights a player is looking at

`PENDING`, 2026-09-03. `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`.

Two independent defects in `runScheduledFlights`, both silent, both present since the mod was
ported in on 2026-08-21 and both in every playable build since. Neither threw, logged, or moved a
counter anyone was watching. Together they meant a flight's state machine ran minutes behind the
world it was supposed to be driving.

## What you saw

Ambient traffic in your own system looked half-asleep. A hauler would warp to a station, land, and
then sit motionless for a minute or more before docking. One undocking would burn in a straight
line far past the point it should have aligned and warped. Both are single transitions that the
scheduler is meant to notice within a second.

## The first defect: the observed lane matched nothing

Flights in a system that has a player in it are supposed to be ticked every pass, uncapped, ahead
of everything else — that is what `listObservedFlightIDs` is for, and
`livingUniverseSchedulerBudgetMs` says so in its own description: *"Player-observed flights are
always processed first and are not skipped by this budget."*

It selected on the wrong value:

```js
for (const [systemID, scene] of runtime.scenes) {
  ...
  for (const flightID of flightIDsBySystem.get(toPositiveInt(systemID, 0)) || []) {
```

`runtime.scenes` is a `SceneRegistry extends Map` (`server/src/space/runtime.js`), and it files
scenes under the descriptor string `buildSolarSystemSceneKey` produces — `"solar-system:30000142"`,
not `30000142`. The registry normalizes a numeric system ID into that form inside `get`, `has` and
`set`, but **iteration is plain `Map` iteration and bypasses the overrides**, so `systemID` here was
the string. `toPositiveInt` turned it into `0`, the lookup missed, and the function returned an
empty set on every pass for the life of the process.

`SceneRegistry` and its descriptor keys come from pristine EveJS 0.12.6; the mod's flight scheduler
was written against the assumption of raw numeric keys and was wrong the day it landed.

The reason nothing else broke, and the reason this went unnoticed for so long, is that the
neighbouring `getSceneWithPlayers` does `runtime.scenes.get(flight.currentSystemID)` — through the
normalizing `get`. So scenes resolved correctly everywhere else, ships still materialized, and the
phase machines still ran. Only the priority lane was dead.

Measured on a live server, 1,608 passes in, with a player sitting at the Jita undock and 125 ships
materialized in the same system: `observedFlightsProcessed` was exactly `0`.

The fix iterates values and asks the scene for its own `systemID`, which `SolarSystemScene` sets in
its constructor, rather than trusting the key it happens to be filed under.

## The second defect: the flight budget was spent before the flight loop ran

With the priority lane dead, every flight in the player's system fell into the general due queue —
which was not draining either.

The due loop's soft budget was measured against a clock stamped in `openPass`:

```js
if (dueProcessed > 0 && performance.now() - passStartedAtMs >= budgetMs) break;
```

`openPass` is the *first* thing in the pass. The documented order after it is `dispatchEconomy`,
`dispatchRoaming`, `dispatchConflict`, and only then `runPopulation`. So economy, roaming and
conflict all spent the flights' 8 ms before the flight loop was reached, and the loop's very first
budget check was already over.

The `dueProcessed > 0` guard is what kept the world moving at all: it forces one flight through
before the budget can stop anything. That is exactly what the loop was doing.

Two consecutive samples off the live server, from
`_local/runtime-performance/latest.json`:

| | economy dispatch | flight work | due flights processed |
| --- | --- | --- | --- |
| a pass where the economy woke | 12.5 ms | 12.5 ms | **1** |
| a pass where it did not | 0.0007 ms | 6.4 ms | **50** |

`economyWakeups` was 492 of 2,142 passes, so roughly a quarter of all passes processed a single
flight. The mean was 18.5 against a `livingUniverseMaxDueFlightsPerTick` of 64.

The consequence, from the same snapshot: `deferredDuePasses` equal to `passes` — 2,142 of 2,142,
meaning the queue had never once drained since startup — and `oldestDueFlightOverdueMs` of
**255,378**. The oldest flight waiting for a transition was four and a quarter minutes late.

The budget is now stamped where the due loop begins, after the observed lane. That is what the
config key describes: a budget for due flights, with observed flights exempt.

## Why both had to be fixed

They are not alternatives. Derived from the live phase histogram and the configured dwells, demand
was about **152 flight ticks per second** against **18.5 served**:

| Phase group | Count | Ticks/sec |
| --- | --- | --- |
| Physical (1 Hz each) | 111 | 111 |
| Docked (180 s dwell) | 1,623 | 9.0 |
| Virtual transit (18 s) | 200 | 11.1 |
| Virtual crossing (25 s) | 246 | 9.8 |
| Other virtual legs | 440 | ~11 |
| Duty (300 s) | 169 | 0.6 |

Fixing the observed lane alone moves the dominant 111/sec physical term off the budgeted queue
entirely, leaving ~41/sec — still more than the 18.5/sec that was actually being served, so gate
jumps and docked turnarounds would have stayed minutes late even with Jita looking healthy. Fixing
the budget alone raises throughput toward the 64/sec cap, but the ships in front of the player stay
queued behind 2,789 others. Together, ~41/sec of demand against a 64/sec cap has real headroom.

Neither `livingUniverseSchedulerBudgetMs` (8) nor `livingUniverseMaxDueFlightsPerTick` (64) was
changed. Both are correctly sized once the accounting is right, and raising them would have papered
over the defect.

## What this does not fix

The powered-undock clearance gate is a separate, deliberate cost and was left alone. A flight may
not warp off an undock until its lead ship has physically covered `clearanceMeters`, which
`buildPoweredUndockEnvelope` in `ambientTrafficGeometry.js` computes as 5,000 m plus
`maxVelocity * alignTime * 1.25` — the arc a slow-turning hull needs so it cannot curve back through
the station model. For a freighter that is roughly 9 km at 55 m/s, so about 166 seconds of straight
flight, and it is meant to be there. Station arrivals also land 26 km off the station's surface with
no approach leg and an 8 s `ARRIVAL_DWELL_MS` before the ships despawn into the docked state.

Both are worth revisiting on their own merits. Neither was measurable while the scheduler was
running four minutes behind.

## Coverage

`server/tests/livingUniverseFlightScheduler.test.js`, five cases in the fast lane, no world needed.
Four of the five fail against the code before this change, including the `only 1 of 40 due flights
were processed` signature above.

The scene-key case is the one worth knowing about: it builds its stand-in registry with the real
`"solar-system:<id>"` key format, spelled out as a constant rather than imported, because importing
it means requiring the 56,000-line tick authority. If that key format ever changes, that constant is
what needs updating and that test is what will fail first.
