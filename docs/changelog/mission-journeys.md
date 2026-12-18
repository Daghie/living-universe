# Gate journeys for dispatched flights

Security response used to reserve a police flight, wait for its ETA, then assign it directly to
the encounter's system. Encounter cleanup restored the old position. Neither trip could be
intercepted between those two systems.

The response now reserves a journey from the patrol's current system to the encounter anchor.
Every gate needs a real edge in both directions. Each crossing and jump takes time, including
when nobody is watching. A late scheduler pass advances one stage; it cannot skip intermediate
systems to catch up. The announcement's ETA is an estimate, not permission to relocate a patrol.

When a player observes a travel system, the same pilots and surviving hull profiles materialize
there. Ships align, warp, approach the gate and dwell before jumping. Warp disruption remains
effective. Combat and tackle hold a departure indefinitely, even after its timer expires.
Losing a wingmate books its loss and replacement demand once, without removing the survivors.
Loaded ammunition, loose cargo, module condition and hull damage survive dematerialization and
restart. A changed hull or fit definition causes materialization to wait with an error rather
than silently exchanging a saved ship for a different one.

Ending the response requests a return journey. Cancellation and diversion wait for an issued
warp to finish or an in-progress gate transit to expire. The reservation remains until the
survivors return to their original corridor or station. If every hull is lost, the flight releases
its reservation and the existing replacement ledger handles the pilots at their base.

## Assignment and persistence

The runtime exports `journeys.assign(flightID, spec, nowMs)`, `journeys.divert(flightID, ownerID,
destination, nowMs)`, and `journeys.returnHome(flightID, ownerID, nowMs)`. `journeys.cancel` requests
the same return as `returnHome`; it does not delete ships. `assign` takes:

```js
{
  ownerID: "dispatch-or-mission-id",
  kind: "reinforcement", // also useful for escort and return orders
  destination: { systemID, anchorID },
  delayMs: 30000
}
```

The destination must resolve to an existing anchor in that system. The API returns `success`
and, on refusal, `errorMsg`. A caller may inspect `flight.missionJourney` for `status`, `stage`,
`systemIDs`, `cursor`, the current deadline, pending diversion and casualties. Arrival is the
`arrived` status. It retains the reservation until the owner sends the flight home. Completed
and lost assignments leave a `lastMissionJourney` summary. The operator destination projection
reports the mission's actual route and status.

An assigned flight cannot be taken by a second mission, a freight route, the mining mission
claim API or a new encounter. Existing freight jobs, mining manifests and replacement holds
refuse assignment. Roaming relinquishes the flight before the journey starts; ordinary corridor
travel resumes after its return. Mission arrival and return never invoke economic station
settlement, so there is no second payment or cargo deposit to reconcile.

The flight row carries the journey, its deadlines and hull snapshots through the existing
split-row Living Universe store. No new table, background timer or database migration is needed.
Startup recovery clears transient entity IDs while retaining the gate cursor and deadline.
Old pending police responses acquire a journey from their saved location when loaded.

## Runtime cost and boundaries

Remote journeys use the existing flight deadline queue. Physical movement and hull snapshots
run only for materialized flights. A full physical budget delays an observed leg until its hulls
can be shown. Backup can arrive late, lose ships, or leave its old patrol duty uncovered.

The general travel implementation is in
[livingMissionJourney.js](../../server/src/space/npc/ambientTraffic/livingMissionJourney.js), with
[runtime wiring](../../server/src/space/npc/ambientTraffic/livingMissionTravel.js) and
[hull snapshots](../../server/src/space/npc/ambientTraffic/livingMissionHullState.js) beside it.
The police response adapter is the production caller.
Hunt-specific off-corridor pursuit remains separate work; this change supplies its travel API
without changing how hunters choose a target or decide to pursue it.

### Snapshot cost and frequency

The NPC store indexes modules and cargo by ship. A warm hull snapshot reads
only that ship's rows, and takes ownership of the detached copies the store
already returns. Normal writes maintain index membership; table revisions
invalidate it after external writes or a restored table.

An isolated benchmark on 2026-09-08 compared the prior implementation with
the index alone and then with the duplicate snapshot copies removed. Each
ship had ten module rows and eight cargo rows; results are the median of five
warm passes through every ship, using the real NPC store and hull capture.
For 128 ships, the passes took 51.913 ms, 3.160 ms and 2.010 ms respectively.
For 512 ships, they took 921.855 ms, 12.827 ms and 8.506 ms. These are synthetic
snapshot timings, not whole-tick measurements or a replay of the live stall.

Snapshot frequency remains unchanged. Inventory revisions do not cover live
damage, capacitor regeneration or movement. Skipping a capture on that signal
alone could retain stale recovery state. At the measured remaining cost, a
broader dirty-state protocol is not justified yet. Revisit it only if a live
profile still identifies capture as a significant cost; retain unconditional
captures before cleanup and gate transitions if throttling is introduced.

## Verification

[Journey tests](../../server/tests/livingMissionJourney.test.js) check gate deadlines, reservation ownership, cancellation,
diversion, restart, observed capacity, tackle and repeated return requests. The world-lane
[world tests](../../server/tests/livingMissionJourneyWorld.test.js) use native NPC hulls and the split-row store to check a
casualty, saved damage and ammunition, rematerialization after reload, and the police adapter's
arrival and return through the production flight scheduler.

Run the fast and world lanes as described in [Running](../RUNNING.md#unit-tests-the-fast-lane).
The isolated Living Universe module checkpoint covers the existing integration verifiers.
These automated checks do not replace an in-client interception playtest.
