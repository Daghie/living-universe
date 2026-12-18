"use strict";

const assert = require("assert");
const { performance } = require("perf_hooks");

const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const roamingKernel = require("../src/space/npc/ambientTraffic/livingRoamingKernel");

function percentile(values, fraction) {
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] || 0;
}

function stageCrossingFixture(state, nowMs) {
  // Territorial placement deliberately does not promise overlapping enemies.
  // Put two existing groups on one real route to exercise encounter admission
  // and stale-contact rejection independently of the geographic census.
  //
  // It used to take one deployed aggressor and one deployed defender. Police no
  // longer deploy as roaming groups -- traffic protection sends them as escorts
  // against a named request instead -- so every deployed group is a pirate, and
  // that pairing became unsatisfiable.
  //
  // Borrowing a second pirate does not work either, and the reason is worth
  // stating: hostility is decided on `metadata.family`, so two pirate groups are
  // never hostile no matter what `hostileGroupIDs` says, and no contact between
  // them can ever be admitted. The defender is therefore built here, around a
  // real police flight taken from the same population -- the flight is genuine
  // and conflict-eligible, only its deployment is staged.
  //
  // It also must not camp. Two camping groups sit on their own edges and never
  // meet; the encounter comes from one side crossing ground the other holds.
  const groups = Object.values(state.roamingConflict.groups);
  const aggressor = groups.find(group => group.engagementRole === "aggressor" &&
    group.route.systemIDs.some((id, i, ids) => i > 0 &&
      group.metadata.offensiveSystemIDs?.includes(id) && group.metadata.offensiveSystemIDs.includes(ids[i - 1])));
  const escort = Object.values(state.flights).find(flight => (
    flight.family === "police" && !flight.missionJourney && !flight.encounterID
  ));
  assert(aggressor, "The integration fixture needs a deployed aggressor");
  assert(escort, "The integration fixture needs a police flight to stage as the defender");
  // Stage contact on an actual work edge. Putting the opponent on the entire
  // nullsec commute no longer guarantees a meeting inside permitted lowsec.
  const edge = aggressor.route.systemIDs.findIndex((id, i, ids) => i < ids.length - 1 &&
    aggressor.metadata.offensiveSystemIDs.includes(id) && aggressor.metadata.offensiveSystemIDs.includes(ids[i + 1]));
  const route = { ...aggressor.route, systemIDs: aggressor.route.systemIDs.slice(edge, edge + 2),
    gateIDs: aggressor.route.gateIDs.slice(edge, edge + 1),
    reverseGateIDs: aggressor.route.reverseGateIDs.slice(edge, edge + 1),
    transitMsByEdge: aggressor.route.transitMsByEdge.slice(edge, edge + 1) };
  const defenderGroupID = "roaming_integration_escort";
  const timing = { ...aggressor.timing, initialDelay: { minMs: 1000, maxMs: 1000 } };
  roamingKernel.upsertTaskGroup(state.roamingConflict, { ...aggressor,
    route,
    timing,
    hostileGroupIDs: [defenderGroupID],
  }, nowMs);
  roamingKernel.upsertTaskGroup(state.roamingConflict, { ...aggressor,
    groupID: defenderGroupID,
    factionKey: "empire",
    coalitionKey: "empire_security",
    engagementRole: "defender",
    memberFlightIDs: [escort.flightID],
    campPolicy: { ...aggressor.campPolicy, enabled: false, probability: 0 },
    metadata: { ...aggressor.metadata, family: "police" },
    route,
    timing,
    hostileGroupIDs: [aggressor.groupID],
  }, nowMs);
}

function main() {
  const nowMs = 1_800_000_000_000;
  const state = universe.plan.buildPopulationPlan(4_000, nowMs);
  assert(state.roamingConflict, "Population plan did not create roaming state.");
  let status = roamingKernel.getStatus(state.roamingConflict, nowMs);
  // Only pirate gangs roam. Empire raider gangs became police patrols, so a
  // 4,000-pilot plan has fewer roamers than the configured cap of 96 groups.
  const roamers = Object.values(state.flights)
    .filter((flight) => flight.family === "pirate" && flight.pirateRole !== "scout").length;
  assert.strictEqual(status.groups, Math.min(96, roamers),
    "Expected one bounded task group per roaming pirate flight, capped at 96.");
  const initialDeadlines = new Set(
    Object.values(state.roamingConflict.groups).map((group) => group.nextActionAtMs),
  );
  assert(
    initialDeadlines.size >= Math.floor(status.groups * 0.75),
    `Initial operation jitter is too clustered (${initialDeadlines.size} unique deadlines).`,
  );
  const serializedBytes = Buffer.byteLength(JSON.stringify(state.roamingConflict));
  const restored = JSON.parse(JSON.stringify(state.roamingConflict));
  roamingKernel.ensureState(restored, nowMs);
  roamingKernel.rebuildIndexes(restored);
  roamingKernel.rebuildDeadlineHeap(restored);
  assert.strictEqual(
    roamingKernel.getStatus(restored, nowMs).groups,
    status.groups,
    "Roaming groups did not survive persistence.",
  );

  stageCrossingFixture(state, nowMs);
  universe._testing.setRuntimeStateForTest(state, nowMs);
  const runtime = { scenes: new Map() };
  const dispatchDurationsMs = [];
  let processed = 0;
  let maximumProcessed = 0;
  let maximumCamps = 0;
  let scheduled = 0;
  let rejected = 0;
  let expired = 0;
  let deferred = 0;
  const simulatedHours = 4;
  for (let second = 0; second <= simulatedHours * 60 * 60; second += 1) {
    const atMs = nowMs + (second * 1_000);
    const startedAtMs = performance.now();
    const result = universe.machines.tickRoamingConflict(runtime, atMs);
    dispatchDurationsMs.push(performance.now() - startedAtMs);
    processed += result.processed;
    maximumProcessed = Math.max(maximumProcessed, result.processed);
    scheduled += result.scheduled;
    rejected += result.rejected;
    expired += result.expired || 0;
    deferred += result.deferredContacts || result.deferred || 0;
    status = roamingKernel.getStatus(state.roamingConflict, atMs);
    maximumCamps = Math.max(maximumCamps, status.activeCamps);
    assert(status.activeCamps <= 6, "The global six-camp hard limit was exceeded.");
  }

  assert(maximumProcessed <= 16, "The per-pass transition cap was exceeded.");
  assert(processed > 0, "No roaming operation made progress.");
  assert(scheduled > 0, "No emergent route contact became an encounter.");
  const operationEncounters = Object.values(state.encounters || {}).filter(
    (encounter) => encounter && encounter.sourceOperationID,
  );
  assert(operationEncounters.length > 0, "Operation encounters were not retained.");
  assert(
    operationEncounters.every((encounter) => (
      encounter.playerNeutral === true &&
      encounter.attackerFlightIDs.length === 1 &&
      encounter.defenderFlightIDs.length === 1
    )),
    "An operation encounter lost explicit participants or player neutrality.",
  );
  const p95DispatchMs = percentile(dispatchDurationsMs, 0.95);
  assert(
    p95DispatchMs < 10,
    `Roaming integration p95 ${p95DispatchMs.toFixed(2)}ms is unexpectedly high.`,
  );

  const staleState = universe.plan.buildPopulationPlan(400, nowMs);
  stageCrossingFixture(staleState, nowMs);
  universe._testing.setRuntimeStateForTest(staleState, nowMs);
  const staleRuntime = { scenes: new Map() };
  const staleCatchUpAtMs = nowMs + (24 * 60 * 60_000);
  let staleProcessed = 0;
  let staleExpired = 0;
  let staleScheduled = 0;
  let stalePasses = 0;
  for (; stalePasses < 256 && staleExpired <= 0; stalePasses += 1) {
    const result = universe.machines.tickRoamingConflict(staleRuntime, staleCatchUpAtMs);
    staleProcessed += result.processed;
    staleExpired += result.expired || 0;
    staleScheduled += result.scheduled || 0;
    assert.equal(
      result.scheduled || 0,
      0,
      "A historical catch-up contact was scheduled as a current battle.",
    );
  }
  assert(staleProcessed > 0, "The stale catch-up probe processed no historical work.");
  assert(staleExpired > 0, "The stale catch-up probe produced no expired contact.");
  assert.equal(staleScheduled, 0);
  assert.equal(
    Object.values(staleState.encounters || {}).filter(
      (encounter) => encounter && encounter.sourceOperationID,
    ).length,
    0,
    "An expired catch-up contact was retained as an operation encounter.",
  );

  process.stdout.write(`${JSON.stringify({
    success: true,
    populationActors: Object.keys(state.actors).length,
    populationFlights: Object.keys(state.flights).length,
    roamingGroups: status.groups,
    serializedRoamingStateKiB: Number((serializedBytes / 1024).toFixed(1)),
    uniqueInitialDeadlines: initialDeadlines.size,
    simulatedHours,
    transitionsProcessed: processed,
    maximumTransitionsInOnePass: maximumProcessed,
    maximumSimultaneousCamps: maximumCamps,
    encountersScheduled: scheduled,
    contactsRejectedWhileEncounterCapBusy: rejected,
    contactsExpiredDuringRealtimeCadence: expired,
    contactsDeferredDuringRealtimeCadence: deferred,
    operationEncountersRetained: operationEncounters.length,
    staleCatchUp: {
      hoursLate: 24,
      passes: stalePasses,
      transitionsProcessed: staleProcessed,
      expiredContacts: staleExpired,
      encountersScheduled: staleScheduled,
    },
    dispatchTimingMs: {
      average: Number((
        dispatchDurationsMs.reduce((sum, value) => sum + value, 0) /
        dispatchDurationsMs.length
      ).toFixed(3)),
      p95: Number(p95DispatchMs.toFixed(3)),
      maximum: Number(Math.max(...dispatchDurationsMs).toFixed(3)),
      configuredBudget: 1.5,
    },
  }, null, 2)}\n`);
  process.exit(0);
}

module.exports = { stageCrossingFixture };
if (require.main === module) main();
