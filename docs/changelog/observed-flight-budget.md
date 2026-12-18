# The player-observed flight lane is time-budgeted

`PENDING`, 7-8 Dec 2026, #18. `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`,
`livingModuleClamps.js`, `server/src/config/schema/xeve.js`.

The lane that ticks the flights in systems a player is in was, live on 2026-09-03, **55-81% of all
tick work** at 104-125 ms per call, and nothing stopped it: `livingUniverseSchedulerBudgetMs`
explicitly exempted observed flights by declaring them "always processed first and not skipped by
this budget". The owner's order of 7 Dec 2026: time-budget it, with carry-over; the flights nearest
a player keep full fidelity first; no visible cap and no hidden pilots.

Measurement note (10k, 8 Dec 2026): every worst tick on both measured legs coincided with a save
flush (`npcRuntimeState` commit max 17,894 ms base / 6,249 ms head), not with this lane. A lane
figure also includes any save fence a flight tick waits on (mining cargo/depletion), so it is an
upper bound on the lane's own CPU, and the base leg ran through a mining-site fence storm; do not
read a base/head median ratio as a clean speedup. What the budget guarantees is the ceiling: the
head lane never exceeded 4.10 ms/tick or 37.75 ms/call. The hundredfold single-spawn cost behind
the worst one-flight overruns is item #16.

## What the player sees

- Ships in your system keep moving exactly as before. The lane now spends at most
  `livingUniverseObservedFlightBudgetMs` (10 ms) of a pass and stops.
- Who is ticked first while the budget is short: the flights you are involved with (you made them
  flee, they hunt you, or they just jumped off your grid), then who just jumped into your system,
  then whoever is nearest your ship. Distance is measured from your hull to theirs.
- A flight the budget left behind is not skipped and not deleted: it leads the next pass (oldest
  first), so every flight is served in turn. Nothing turns invisible, nothing stops for good, and
  the pilot count does not change.
- A flight already in the middle of something expensive - a materialisation - can still overrun the
  budget for that one flight. That hundredfold spawn cost is item #16, not this one.

## Operators

- Setting: `livingUniverseObservedFlightBudgetMs` (`EVEJS_LIVING_UNIVERSE_OBSERVED_FLIGHT_BUDGET_MS`),
  default 10 ms, range 0-50, **0 = the uncapped lane** (a rollback of the budget only: the
  class/carried/nearest order still applies and nothing is carried).
- Status: `scheduler.observedFlightBudgetMs`, `scheduler.observedCarryOver` (flights waiting for the
  next pass), and `scheduler.metrics.observedFlightsDeferred` / `lastObservedFlightsDeferred`
  (cumulative / this pass). `observedFlightsProcessed` and `observedFlightsSkipped` mean what they
  did.
- Ordering is `orderObservedFlights`: class (`presence.classOf`) first, then carried flights (oldest
  carry first), then distance to the nearest player. Distances are computed only when the queue is
  longer than one tick's placement batch (the same cost guard the old placement order used).
- The due queue is unchanged and is not charged for observed work: a flight whose deadline is now
  is still served by the due lane in the same pass even if the observed lane deferred it.
- The `livingUniverse.flights.observed` tick-profiler section now includes the budget window and the
  ordering; it remains the place to read this lane's cost.

## Coverage

`server/tests/livingUniverseObservedFlightBudget.test.js`, five cases in the fast lane, no world
needed: the budget stops the lane after one flight; a deferred flight leads the next pass; an
involved flight is ticked before an ordinary one under a one-flight budget; the nearest flight wins
over index order when only one can be ticked; budget 0 = the uncapped lane. All five fail against
the code before this change (row 5 fails on the new status fields: `observedFlightsDeferred`,
`lastObservedFlightsDeferred` and `observedCarryOver` do not exist on base).
