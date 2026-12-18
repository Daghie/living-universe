"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createKnownSpaceIceExpeditions,
  prepareKnownSpaceIceDeposit,
  captureKnownSpaceIceCargo,
} = require("../src/space/npc/ambientTraffic/livingKnownSpaceIceExpeditions");

const WHITE_GLAZE = 16_265;

test("production ice capture preserves an unobserved hold and fences confirmed casualty clearing", () => {
  const actors = [
    { actorID: "a", flightID: "flight", liveEntityID: 11, hold: [{ typeID: WHITE_GLAZE, quantity: 800 }] },
    { actorID: "b", flightID: "flight", liveEntityID: 12, hold: [] },
  ];
  const operation = { ownerID: "ice", startedAtMs: 1, typeID: WHITE_GLAZE };
  const flight = { flightID: "flight", actorIDs: ["a", "b"], missionID: "ice", knownSpaceIceExpedition: operation,
    missionJourney: { ownerID: "ice", casualties: [] } };
  const live = new Map([[12, { ore: [{ typeID: WHITE_GLAZE, quantity: 1200 }] }]]);
  const d = { actorHolds: actor => actor.hold, entityOre: entity => entity.ore,
    setActorHold: (actor, ore) => { actor.hold = ore; } };
  assert.equal(captureKnownSpaceIceCargo(flight, actors, live, d), true);
  assert.equal(actors[0].hold[0].quantity, 800);
  assert.equal(operation.cargoLossReceipts, undefined);
  assert.equal(operation.cargoObservationUnknown.a, "entity-unavailable-last-observed-hold-only");
  actors[0].lastRecordedLossEntityID = 11;
  captureKnownSpaceIceCargo(flight, actors, live, d);
  assert.equal(actors[0].hold[0].quantity, 800);
  assert.equal(operation.cargoLossReceipts, undefined);
  assert.equal(operation.cargoLossObservedUnits.a, 800);
  assert.equal(operation.cargoLossEvidencePending, true);
  const { createKnownSpaceIceDestructionRecorder } = require("../src/_secondary/miningMissions/knownSpaceIceDestruction");
  const recorder = createKnownSpaceIceDestructionRecorder({
    state: () => ({ flights: { flight }, actors: { a: actors[0], b: actors[1] } }),
    setActorHold: d.setActorHold, mark: () => {}, checkpoint: () => false,
  });
  recorder({ itemID: 11, livingUniverseActorID: "a", livingUniverseFlightID: "flight" }, {
    kind: "destroyed-to-wreck", removalConfirmed: true, sourceEntityID: 11, wreckID: 999,
    cargo: [{ typeID: WHITE_GLAZE, quantity: 845 }],
  }, 100);
  assert.equal(actors[0].hold[0].quantity, 845);
  assert.equal(operation.pendingDurabilityBoundary, "cargo-destruction-observed");
  assert.equal(Object.values(operation.cargoLossReceipts)[0], 845);
  const reloaded = JSON.parse(JSON.stringify({ actors, flight }));
  delete reloaded.flight.knownSpaceIceExpedition.pendingDurabilityBoundary; // Successful checkpoint acknowledgment.
  captureKnownSpaceIceCargo(reloaded.flight, reloaded.actors, live, d);
  assert.deepEqual(reloaded.actors[0].hold, []);
  assert.equal(reloaded.actors[1].hold[0].quantity, 1200);
  assert.equal(Object.values(reloaded.flight.knownSpaceIceExpedition.cargoLossReceipts).length, 1);
  assert.equal(reloaded.flight.knownSpaceIceExpedition.cargoObservationUnknown.a, undefined);
});

function liveField(overrides = {}) {
  return {
    solarSystemID: 30_002_781,
    systemID: 30_002_781,
    siteID: 5_400_027_810_000,
    instanceID: 91,
    rotationIndex: 2,
    position: { x: 1, y: 2, z: 3 },
    remainingUnitsByTypeID: { [WHITE_GLAZE]: 10_000 },
    members: [{
      entityID: 8_001,
      yieldTypeID: WHITE_GLAZE,
      remainingQuantity: 10_000,
    }],
    ...overrides,
  };
}

function plan(field = liveField(), overrides = {}) {
  return {
    flightID: "ice-miner",
    supplierCorporationID: 98_190_101,
    systemID: field.systemID,
    siteID: field.siteID,
    instanceID: field.instanceID,
    rotationIndex: field.rotationIndex,
    generationKey: `${field.instanceID}:${field.rotationIndex}`,
    routeID: `known-space-ice:${field.instanceID}:${field.rotationIndex}:${WHITE_GLAZE}`,
    field,
    claim: {
      claimID: `MM-ice:${field.instanceID}:${field.rotationIndex}:${WHITE_GLAZE}`,
      missionID: "MM-ice",
      generationKey: `${field.instanceID}:${field.rotationIndex}`,
      typeID: WHITE_GLAZE,
      remainingUnits: 5_000,
      status: "active",
    },
    ...overrides,
  };
}

function request(selected = plan(), overrides = {}) {
  return {
    missionID: "MM-ice",
    typeID: WHITE_GLAZE,
    typeName: "White Glaze",
    requestedUnits: 5_000,
    corporationID: 100_000_9,
    factionID: 500_001,
    stationID: 60_000_880,
    destinationSystemID: 30_002_781,
    icePlan: selected,
    iceClaim: selected.claim,
    nowMs: 1_000,
    ...overrides,
  };
}

function fixture(overrides = {}) {
  const fields = overrides.fields || new Map([[30_002_781, [liveField()]]]);
  const state = overrides.state || {
    flights: {
      "ice-miner": {
        flightID: "ice-miner",
        family: "miner",
        routeID: "ice_halaima",
        phase: "docked",
        homeCorporationID: 98_190_101,
        homeFactionID: 500_001,
        currentSystemID: 30_000_142,
        miningManifest: null,
        holdUnits: 0,
      },
    },
  };
  const events = [];
  const journeys = {
    resumeIceCargo(flightID, journey, now) {
      events.push(["resume-cargo", journey.recoveryUnits]);
      return this.assign(flightID, journey, now);
    },
    assign(flightID, journey, now) {
      const flight = state.flights[flightID];
      flight.missionJourney = { ...journey, status: "traveling", assignedAtMs: now };
      events.push(["assign", journey.destination]);
      return { success: true };
    },
    divert(flightID, ownerID, destination, now) {
      const flight = state.flights[flightID];
      if (overrides.divertFailure) {
        return { success: false, errorMsg: overrides.divertError || "DIVERT_DENIED" };
      }
      flight.missionJourney = { ownerID, destination, status: "traveling", divertedAtMs: now };
      events.push(["divert", destination]);
      return { success: true };
    },
    returnHome(flightID, ownerID, now) {
      if (overrides.returnFailure) return { success: false, errorMsg: "RETURN_DENIED" };
      const flight = state.flights[flightID];
      flight.missionJourney = {
        ownerID,
        destination: { systemID: 30_000_142, anchorID: 60_000_004 },
        status: "traveling",
        returningAtMs: now,
      };
      events.push(["return"]);
      return { success: true };
    },
  };
  const dependencies = {
    state: () => state,
    enabled: () => true,
    journeys,
    candidateSystems: () => [30_002_781],
    listFleets: () => [{
      flightID: "ice-miner",
      systemID: 30_000_142,
      corporationID: 98_190_101,
      factionID: 500_001,
    }],
    rankSystem: overrides.rankSystem || (() => ({
      success: true,
      pathSystemIDs: [30_000_142, 30_002_781],
      jumpCount: 1,
      systemCostMs: 1_000,
    })),
    ensureSystem: () => ({ success: true }),
    listFields: systemID => fields.get(Number(systemID)) || [],
    rankField: () => ({ success: true, withinSystemCostMs: 100 }),
    qualifyFlight: overrides.qualifyFlight || (() => ({ success: true })),
    destinationStation: overrides.destinationStation || (() => ({
      stationID: 60_000_880,
      systemID: 30_002_781,
    })),
    mark: flight => events.push(["mark", flight.flightID]),
    checkpoint: overrides.checkpoint || (() => true),
    holdUnits: flight => flight.holdUnits,
    clearCargo: flight => { flight.holdUnits = 0; events.push(["clear-cargo"]); },
    beginMining(flight) {
      flight.miningManifest = {
        cycleID: "cycle-1",
        completedAtMs: 0,
        depositStatus: null,
        deliveredUnits: 0,
      };
      events.push(["begin-mining"]);
    },
    mine(flight, _route, now, done) {
      if (!done) return false;
      flight.holdUnits = Math.min(overrides.tripUnits || 2_000, 5_000);
      flight.miningManifest.completedAtMs = now;
      events.push(["extract", flight.holdUnits]);
      return true;
    },
    stopMining: () => events.push(["stop-mining"]),
    workDurationMs: () => 100,
    deposit(flight, stationID) {
      if (overrides.depositFailure) return false;
      flight.miningManifest.depositID = "LEM-cycle-1";
      flight.miningManifest.depositStatus = "pending";
      flight.miningManifest.deliveredUnits = flight.holdUnits;
      events.push(["deposit", stationID, flight.holdUnits]);
      return true;
    },
  };
  return {
    state,
    fields,
    events,
    dependencies,
    service: createKnownSpaceIceExpeditions(dependencies),
  };
}

function arrive(flight, destination) {
  flight.currentSystemID = destination.systemID;
  flight.missionJourney.status = "arrived";
  flight.missionJourney.destination = { ...destination };
}

test("a temporary journey mines, physically delivers, credits once, and returns", () => {
  const f = fixture();
  const selected = plan(f.fields.get(30_002_781)[0]);
  const claimed = f.service.claim(request(selected));
  assert.equal(claimed.success, true);
  const flight = f.state.flights["ice-miner"];
  assert.equal(flight.knownSpaceIceExpedition.destinationStationID, 60_000_880);
  assert.equal(flight.knownSpaceIceExpedition.supplierCorporationID, 98_190_101);
  assert.equal(flight.routeID, "ice_halaima", "the temporary journey rewrote the duty route");
  assert.equal(flight.missionJourney.kind, "known_space_ice");

  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001);
  assert.equal(flight.knownSpaceIceExpedition.status, "mining");
  f.service.tick(1_101);
  assert.equal(flight.knownSpaceIceExpedition.status, "delivering");
  assert.equal(flight.holdUnits, 2_000, "the first hold is a partial trip");
  assert.equal(f.service.report("ice-miner").data.pendingCargoUnits, 2_000);

  arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
  f.service.tick(1_102);
  assert.equal(flight.knownSpaceIceExpedition.status, "settling");
  assert.equal(flight.holdUnits, 0, "the deposit, not the request, owns pending cargo");
  assert.equal(
    f.service.report("ice-miner").data.pendingCargoUnits,
    2_000,
    "deposit custody remains committed until a station receipt exists",
  );
  f.service.tick(1_103);
  assert.equal(f.events.filter(event => event[0] === "deposit").length, 1);
  assert.equal(flight.knownSpaceIceExpedition.status, "settling");

  flight.miningManifest.depositStatus = "credited";
  f.service.tick(1_104);
  assert.equal(flight.knownSpaceIceExpedition.status, "returning");
  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "returned" };
  f.service.tick(1_105);
  const report = f.service.report("ice-miner");
  assert.equal(report.data.delivered, true);
  assert.equal(report.data.deliveredUnits, 2_000);
  assert.equal(report.data.deliveryID, "LEM-cycle-1");
  assert.equal(report.data.pendingCargoUnits, 0);

  assert.equal(f.service.release("ice-miner", "MM-ice", 1_106), true);
  assert.equal(flight.knownSpaceIceExpedition, undefined);
});

test("restart resumes the persisted operation without assigning or depositing twice", () => {
  const f = fixture();
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001);

  const reloadedState = JSON.parse(JSON.stringify(f.state));
  const restarted = fixture({
    state: reloadedState,
    fields: f.fields,
  });
  restarted.service.tick(1_101);
  const restored = reloadedState.flights["ice-miner"];
  assert.equal(restored.knownSpaceIceExpedition.status, "delivering");
  assert.equal(restarted.events.filter(event => event[0] === "assign").length, 0);

  arrive(restored, { systemID: 30_002_781, anchorID: 60_000_880 });
  restarted.service.tick(1_102);
  restarted.service.tick(1_103);
  assert.equal(restarted.events.filter(event => event[0] === "deposit").length, 1);
});

test("a planning mission adopts its already-durable journey after restart", () => {
  const f = fixture();
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const reloadedState = JSON.parse(JSON.stringify(f.state));
  const restarted = fixture({ state: reloadedState, fields: f.fields });

  const recovered = restarted.service.plan(request(selected));
  assert.equal(recovered.success, true);
  assert.equal(recovered.data.flightID, "ice-miner");
  assert.equal(recovered.data.generationKey, selected.generationKey);
  assert.equal(recovered.data.diagnostics.recoveredJourney, true);
  assert.equal(restarted.service.claim(request(recovered.data)).success, true);
  assert.equal(
    restarted.events.filter(event => event[0] === "assign").length,
    0,
    "adoption assigned a second journey",
  );
});

test("field generation, free supply, and permission are rechecked before extraction", () => {
  const changed = fixture();
  const selected = plan(changed.fields.get(30_002_781)[0]);
  assert.equal(changed.service.claim(request(selected)).success, true);
  changed.fields.set(30_002_781, [liveField({ instanceID: 92, rotationIndex: 0 })]);
  changed.service.tick(1_001);
  assert.equal(
    changed.state.flights["ice-miner"].knownSpaceIceExpedition.lastError,
    "ICE_FIELD_GENERATION_CHANGED",
  );
  assert.equal(changed.events.some(event => event[0] === "extract"), false);

  const depleted = fixture();
  const depletedPlan = plan(depleted.fields.get(30_002_781)[0]);
  assert.equal(depleted.service.claim(request(depletedPlan)).success, true);
  // Owner decision C: a partial field remains mineable; depletion means zero.
  depleted.fields.get(30_002_781)[0].remainingUnitsByTypeID[WHITE_GLAZE] = 0;
  depleted.service.tick(1_001);
  assert.equal(
    depleted.state.flights["ice-miner"].knownSpaceIceExpedition.lastError,
    "ICE_FIELD_SUPPLY_CHANGED",
  );

  let permitted = true;
  const revoked = fixture({
    qualifyFlight: () => permitted
      ? { success: true }
      : { success: false, errorMsg: "HOSTING_PERMISSION_REVOKED" },
  });
  const revokedPlan = plan(revoked.fields.get(30_002_781)[0]);
  assert.equal(revoked.service.claim(request(revokedPlan)).success, true);
  permitted = false;
  const revokedFlight = revoked.state.flights["ice-miner"];
  arrive(revokedFlight, { systemID: 30_002_781, anchorID: revokedPlan.siteID });
  revoked.service.tick(1_001);
  assert.equal(revokedFlight.knownSpaceIceExpedition.lastError, "HOSTING_PERMISSION_REVOKED");
  assert.equal(revoked.events.some(event => event[0] === "begin-mining"), false);

  let routePermitted = true;
  const routeRevoked = fixture({
    rankSystem: () => routePermitted
      ? {
          success: true,
          pathSystemIDs: [30_000_142, 30_002_781],
          jumpCount: 1,
          systemCostMs: 1_000,
        }
      : { success: false, errorMsg: "ICE_DELIVERY_ROUTE_NOT_PERMITTED" },
  });
  const routePlan = plan(routeRevoked.fields.get(30_002_781)[0]);
  assert.equal(routeRevoked.service.claim(request(routePlan)).success, true);
  routePermitted = false;
  const routeFlight = routeRevoked.state.flights["ice-miner"];
  arrive(routeFlight, { systemID: 30_002_781, anchorID: routePlan.siteID });
  routeRevoked.service.tick(1_001);
  assert.equal(
    routeFlight.knownSpaceIceExpedition.lastError,
    "ICE_DELIVERY_ROUTE_NOT_PERMITTED",
  );
  assert.equal(routeRevoked.events.some(event => event[0] === "begin-mining"), false);
});

test("a journey activation is refused until its flight row is durable", () => {
  let durable = false;
  const f = fixture({ checkpoint: () => durable });
  const selected = plan(f.fields.get(30_002_781)[0]);
  const result = f.service.claim(request(selected));
  const flight = f.state.flights["ice-miner"];

  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "ICE_JOURNEY_ASSIGNMENT_PERSISTENCE_PENDING");
  assert.equal(flight.knownSpaceIceExpedition.cancelRequested, true);
  assert.ok(flight.knownSpaceIceExpedition.pendingDurabilityBoundary);

  durable = true;
  // A failing boundary backs off instead of re-flushing the world every tick...
  let checkpoints = 0;
  f.dependencies.checkpoint = () => { checkpoints += 1; return true; };
  f.service.tick(1_001);
  assert.equal(checkpoints, 0, "retried a refused checkpoint before its backoff elapsed");
  assert.ok(flight.knownSpaceIceExpedition.pendingDurabilityBoundary);
  // ...and retries once it has (the refused assignment and its refused return order
  // are two failures, so the first retry waits 10 s).
  f.service.tick(1_000 + 10_000);
  assert.equal(flight.knownSpaceIceExpedition.pendingDurabilityBoundary, undefined);
  assert.equal(flight.knownSpaceIceExpedition.status, "returning");
});

test("a persistently refused checkpoint backs off exponentially, per flight, up to a cap", () => {
  const f = fixture({ checkpoint: () => false });
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, false);
  let attempts = 0;
  f.dependencies.checkpoint = () => { attempts += 1; return false; };
  const attemptTimes = [];
  for (let now = 2_000; now <= 1_000 + 10 * 60_000; now += 1_000) {
    const before = attempts;
    f.service.tick(now);
    if (attempts > before) attemptTimes.push(now);
  }
  assert.deepEqual(attemptTimes.slice(0, 6),
    [11_000, 31_000, 71_000, 131_000, 191_000, 251_000]);
  assert.ok(attempts < 14, `${attempts} attempts in ten minutes`);
});

test("service reconstruction resumes every serialized custody boundary exactly once", async t => {
  const cases = [
    {
      boundary: "mining-start",
      reach(f, flight, selected) {
        arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
        f.service.tick(1_001);
      },
      resumeAt: 1_002,
    },
    {
      boundary: "cargo-handoff",
      reach(f, flight, selected) {
        arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
        f.service.tick(1_001);
        f.service.tick(1_101);
      },
      resumeAt: 1_102,
    },
    {
      boundary: "deposit-custody",
      reach(f, flight, selected) {
        arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
        f.service.tick(1_001);
        f.service.tick(1_101);
        arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
        f.service.tick(1_102);
      },
      resumeAt: 1_103,
    },
    {
      boundary: "station-credit",
      reach(f, flight, selected) {
        arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
        f.service.tick(1_001);
        f.service.tick(1_101);
        arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
        f.service.tick(1_102);
        flight.miningManifest.depositStatus = "credited";
        f.service.tick(1_103);
      },
      resumeAt: 1_104,
    },
    {
      boundary: "return-order",
      reach(f, flight, selected) {
        arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
        f.service.tick(1_001);
        f.service.tick(1_101);
        arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
        f.service.tick(1_102);
        flight.miningManifest.depositStatus = "credited";
        f.service.tick(1_103);
      },
      resumeAt: 1_104,
    },
  ];

  for (const current of cases) {
    await t.test(current.boundary, () => {
      let refused = false;
      const f = fixture({
        checkpoint(_now, boundary) {
          if (boundary === current.boundary && !refused) {
            refused = true;
            return false;
          }
          return true;
        },
      });
      const selected = plan(f.fields.get(30_002_781)[0]);
      assert.equal(f.service.claim(request(selected)).success, true);
      const flight = f.state.flights["ice-miner"];
      current.reach(f, flight, selected);
      assert.equal(refused, true);
      assert.equal(
        flight.knownSpaceIceExpedition.pendingDurabilityBoundary,
        current.boundary,
      );

      const restoredState = JSON.parse(JSON.stringify(f.state));
      const restarted = fixture({ state: restoredState, fields: f.fields });
      restarted.service.tick(current.resumeAt);
      const restored = restoredState.flights["ice-miner"].knownSpaceIceExpedition;
      assert.equal(restored.pendingDurabilityBoundary, undefined);
      assert.ok(
        [...f.events, ...restarted.events]
          .filter(event => event[0] === "deposit").length <= 1,
        "reload duplicated the deposit handoff",
      );
    });
  }
});

test("a denied station deposit remains pending and never fabricates a receipt", () => {
  const f = fixture({ depositFailure: true });
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001);
  f.service.tick(1_101);
  arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
  f.service.tick(1_102);

  assert.equal(flight.knownSpaceIceExpedition.status, "delivering");
  assert.equal(flight.knownSpaceIceExpedition.lastError, "ICE_DESTINATION_CREDIT_PENDING");
  assert.equal(flight.holdUnits, 2_000);
  assert.equal(f.service.report("ice-miner").data.deliveryID, null);
});

test("denied station credit retains recoverable custody until credit succeeds", () => {
  const f = fixture();
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001);
  f.service.tick(1_101);
  arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
  f.service.tick(1_102);
  flight.miningManifest.depositStatus = "denied";
  f.service.tick(1_103);
  assert.equal(flight.knownSpaceIceExpedition.status, "settling");
  let report = f.service.report("ice-miner");
  assert.equal(report.data.delivered, false);
  assert.equal(report.data.deliveryID, null);
  assert.equal(report.data.depositID, "LEM-cycle-1");
  assert.equal(report.data.custodyPending, true);
  assert.equal(report.data.pendingCargoUnits, 2_000);
  assert.equal(report.data.replan, false);
  assert.equal(report.data.blocker, "ICE_DESTINATION_DENIED");
  assert.equal(report.data.lostUnits, 0);
  assert.equal(report.data.lossID, null);
  assert.equal(flight.miningManifest.deliveredUnits, 2_000);
  assert.equal(flight.holdUnits, 0, "the durable deposit, not the hold, owns the cargo");

  flight.miningManifest.depositStatus = "credited";
  f.service.tick(1_104);
  assert.equal(flight.knownSpaceIceExpedition.status, "returning");
  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "returned" };
  f.service.tick(1_105);
  report = f.service.report("ice-miner");
  assert.equal(report.data.delivered, true);
  assert.equal(report.data.deliveryID, "LEM-cycle-1");
  assert.equal(report.data.deliveredUnits, 2_000);
  assert.equal(report.data.custodyPending, false);
});

test("cargo lost after extraction is cleared without a station receipt", () => {
  const f = fixture();
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001);
  f.service.tick(1_101);
  assert.equal(flight.holdUnits, 2_000);

  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "lost" };
  f.service.tick(1_102);
  const report = f.service.report("ice-miner");
  assert.equal(report.data.lost, true);
  assert.equal(report.data.lostUnits, 2_000);
  assert.match(report.data.lossID, /^ICE-LOSS:MM-ice:/);
  assert.equal(report.data.pendingCargoUnits, 0);
  assert.equal(report.data.deliveredUnits, 0);
  assert.equal(report.data.deliveryID, null);
  assert.equal(flight.holdUnits, 0);
  assert.equal(f.events.some(event => event[0] === "deposit"), false);

  f.service.tick(1_103);
  assert.equal(f.events.filter(event => event[0] === "clear-cargo").length, 1);
  assert.equal(f.service.report("ice-miner").data.lossID, report.data.lossID);
});

test("a refused delivery diversion returns surviving cargo to recoverable custody", () => {
  const f = fixture({ divertFailure: true });
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001);
  f.service.tick(1_101);
  assert.equal(flight.knownSpaceIceExpedition.status, "returning");
  assert.equal(flight.holdUnits, 2_000);

  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "returned" };
  f.service.tick(1_102);
  const report = f.service.report("ice-miner");
  assert.equal(report.data.replan, false);
  assert.equal(report.data.recoveringCargo, true);
  assert.equal(report.data.custodyPending, true);
  assert.equal(report.data.blocker, "DIVERT_DENIED");
  assert.equal(report.data.lostUnits, 0);
  assert.equal(report.data.lossID, null);
  assert.equal(report.data.deliveredUnits, 0);
  assert.equal(report.data.deliveryID, null);
  assert.equal(report.data.pendingCargoUnits, 2_000);
  assert.equal(flight.holdUnits, 2_000);
  assert.equal(f.events.some(event => event[0] === "deposit"), false);
  assert.equal(f.events.some(event => event[0] === "clear-cargo"), false);
});

test("cancellation after extraction retains cargo and releases only the field claim", () => {
  const f = fixture();
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001);
  f.service.tick(1_101);
  assert.equal(flight.holdUnits, 2_000);

  const release = f.service.release("ice-miner", "MM-ice", 1_102);
  assert.equal(release.success, false);
  assert.equal(release.errorMsg, "ICE_CARGO_RECOVERY_PENDING");
  assert.equal(flight.knownSpaceIceExpedition.claim.status, "released");
  assert.equal(flight.knownSpaceIceExpedition.status, "returning");

  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "returned" };
  f.service.tick(1_103);
  const report = f.service.report("ice-miner");
  assert.equal(report.data.recoveringCargo, true);
  assert.equal(report.data.pendingCargoUnits, 2_000);
  assert.equal(report.data.lossID, null);
  assert.ok(flight.knownSpaceIceExpedition, "release deleted the only cargo custody link");
});

test("timeout after extraction returns surviving cargo without a loss receipt", () => {
  const f = fixture();
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001);
  f.service.tick(1_101);

  f.service.tick(1_000 + 6 * 60 * 60_000 + 1);
  assert.equal(flight.knownSpaceIceExpedition.status, "returning");
  assert.equal(flight.knownSpaceIceExpedition.lastError, "ICE_TRIP_TIMED_OUT");
  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "returned" };
  f.service.tick(1_000 + 6 * 60 * 60_000 + 2);
  const report = f.service.report("ice-miner");
  assert.equal(report.data.recoveringCargo, true);
  assert.equal(report.data.pendingCargoUnits, 2_000);
  assert.equal(report.data.lostUnits, 0);
  assert.equal(flight.holdUnits, 2_000);
});

test("service reconstruction resumes returned cargo only after destination access returns", () => {
  const f = fixture({
    divertFailure: true,
    divertError: "ICE_DELIVERY_ROUTE_NOT_PERMITTED",
  });
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001);
  f.service.tick(1_101);
  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "returned" };
  f.service.tick(1_102);

  const restoredState = JSON.parse(JSON.stringify(f.state));
  let authorized = false;
  const restarted = fixture({ state: restoredState, fields: f.fields,
    destinationStation: () => authorized ? { stationID: 60_000_880, systemID: 30_002_781 } : null,
  });
  restarted.service.tick(1_103);
  const restored = restoredState.flights["ice-miner"];
  let report = restarted.service.report("ice-miner");
  assert.equal(report.data.blocker, "ICE_RECOVERY_DESTINATION_NOT_AUTHORIZED");
  assert.equal(report.data.custodyPending, true);
  assert.equal(report.data.pendingCargoUnits, 2_000);
  assert.equal(report.data.lossID, null);
  assert.equal(restored.holdUnits, 2_000);

  authorized = true;
  restarted.service.tick(31_103);
  assert.equal(restored.knownSpaceIceExpedition.status, "delivering");
  assert.equal(restored.missionJourney.ownerID, "MM-ice");
  assert.equal(restored.holdUnits, 2_000);
  assert.equal(restarted.events.filter(event => event[0] === "deposit").length, 0);
  restarted.service.tick(31_104);
  assert.equal(restarted.events.filter(event => event[0] === "deposit").length, 0);
  arrive(restored, { systemID: 30_002_781, anchorID: 60_000_880 });
  restarted.service.tick(31_105);
  restored.miningManifest.depositStatus = "credited";
  restarted.service.tick(31_106);
  assert.equal(restored.knownSpaceIceExpedition.deliveryID, "LEM-cycle-1");
  assert.equal(restarted.events.filter(event => event[0] === "deposit").length, 1);
});

test("cancelled cargo recovery delivers existing cargo without restoring the released field claim", () => {
  const f = fixture();
  assert.equal(f.service.claim(request()).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: plan().siteID });
  f.service.tick(1_001);
  f.service.tick(1_101);
  assert.equal(f.service.release("ice-miner", "MM-ice", 1_102).success, false);
  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "returned" };
  f.service.tick(1_103);
  f.service.tick(1_104);
  assert.equal(flight.knownSpaceIceExpedition.status, "delivering");
  assert.equal(flight.knownSpaceIceExpedition.claim.status, "released");
  assert.equal(f.service.release("ice-miner", "MM-ice", 1_105).success, false);
  assert.equal(flight.knownSpaceIceExpedition.status, "delivering");
  arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
  f.service.tick(1_106);
  flight.miningManifest.depositStatus = "credited";
  f.service.tick(1_107);
  assert.equal(flight.knownSpaceIceExpedition.deliveryID, "LEM-cycle-1");
  assert.equal(flight.knownSpaceIceExpedition.claim.status, "released");
  assert.equal(f.events.filter(event => event[0] === "extract").length, 1);
  assert.equal(f.events.filter(event => event[0] === "deposit").length, 1);
});

test("a casualty-stamped manifest cannot destroy cargo already in destination custody", () => {
  const f = fixture();
  assert.equal(f.service.claim(request()).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: plan().siteID });
  f.service.tick(1_001);
  f.service.tick(1_101);
  arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
  f.service.tick(1_102);
  flight.miningManifest.depositStatus = "lost";
  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "lost", casualties: ["miner"] };
  f.service.tick(1_103);
  const before = f.service.report("ice-miner").data;
  assert.equal(before.lostUnits, 0);
  assert.equal(before.lossID, null);
  assert.equal(before.custodyPending, true);
  assert.equal(before.pendingCargoUnits, 2_000);
  assert.equal(before.blocker, "ICE_DESTINATION_LOSS_UNCONFIRMED");
  assert.equal(before.deliveryID, null);
  const restored = fixture({ state: JSON.parse(JSON.stringify(f.state)) });
  restored.service.tick(1_104);
  assert.equal(restored.service.report("ice-miner").data.lossID, before.lossID);
  const restoredFlight = restored.state.flights["ice-miner"];
  restoredFlight.miningManifest.depositStatus = "credited";
  restored.service.tick(1_105);
  assert.equal(restoredFlight.knownSpaceIceExpedition.deliveredUnits, 2_000);
  assert.equal(restoredFlight.knownSpaceIceExpedition.lossID, undefined);
  restored.service.tick(1_106);
  assert.equal(restored.service.report("ice-miner").data.delivered, true);
});

test("ice deposit uses surviving current holds, not a stale manifest or unrelated old casualties", () => {
  for (const [casualties, expected] of [[[], 2000], [["support"], 2000], [["miner-a"], 1200]]) {
    const actors = [
      { actorID: "miner-a", hold: [{ typeID: WHITE_GLAZE, quantity: 800, volume: 1000 }] },
      { actorID: "miner-b", hold: [{ typeID: WHITE_GLAZE, quantity: 1200, volume: 1000 }] },
      { actorID: "support", hold: [] },
    ];
    const operation = { ownerID: "current", typeID: WHITE_GLAZE,
      destinationSystemID: 30_002_781, destinationStationID: 60_000_880 };
    const flight = { currentSystemID: 30_002_781,
      miningManifest: { ore: [{ typeID: WHITE_GLAZE, quantity: 9000 }], depositStatus: "lost" },
      missionJourney: { ownerID: "current", status: "arrived", casualties,
        destination: { systemID: 30_002_781, anchorID: 60_000_880 } },
      lastMissionJourney: { ownerID: "previous", casualties: ["miner-b"] },
    };
    const d = { actors: () => actors, actorHolds: actor => actor.hold,
      clearActorHold: actor => { actor.hold = []; },
      holds: () => actors.flatMap(actor => actor.hold) };
    const before = JSON.stringify({ flight, actors, operation });
    assert.equal(prepareKnownSpaceIceDeposit(flight, 60_000_881, operation, d), false);
    assert.equal(JSON.stringify({ flight, actors, operation }), before);
    const prepared = prepareKnownSpaceIceDeposit(flight, 60_000_880, operation, d);
    if (casualties.includes("miner-a")) {
      assert.equal(prepared, false);
      assert.equal(actors[0].hold[0].quantity, 800, "cleared before loss receipt checkpoint");
      assert.equal(operation.pendingDurabilityBoundary, "cargo-casualty-loss");
      delete operation.pendingDurabilityBoundary; // Simulate the service's successful durable fence.
      assert.equal(prepareKnownSpaceIceDeposit(flight, 60_000_880, operation, d), true);
      assert.equal(Object.values(operation.cargoLossReceipts).reduce((n, units) => n + units, 0), 800);
    } else assert.equal(prepared, true);
    assert.equal(operation.minedUnits, expected);
    assert.equal(flight.miningManifest.ore.reduce((n, row) => n + row.quantity, 0), expected);
    flight.miningManifest.depositID = "accepted-deposit";
    const accepted = JSON.stringify(flight.miningManifest);
    for (const actor of actors) actor.hold = [];
    assert.equal(prepareKnownSpaceIceDeposit(flight, 60_000_880, operation, d), true);
    assert.equal(JSON.stringify(flight.miningManifest), accepted);
  }
});

test("successive casualty receipts survive reconstruction and zero cargo returns the surviving support ship", () => {
  let fence = false;
  const f = fixture({ checkpoint: (_now, boundary) => boundary !== "cargo-casualty-loss" || fence });
  assert.equal(f.service.claim(request()).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: plan().siteID });
  f.service.tick(1_001);
  f.service.tick(1_101);
  arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
  flight.testActors = [
    { actorID: "a", hold: [{ typeID: WHITE_GLAZE, quantity: 800, volume: 1000 }] },
    { actorID: "b", hold: [{ typeID: WHITE_GLAZE, quantity: 1200, volume: 1000 }] },
    { actorID: "support", hold: [] },
  ];
  const deposit = (current, stationID, _now, operation) => {
    prepareKnownSpaceIceDeposit(current, stationID, operation, {
      actors: row => row.testActors, actorHolds: actor => actor.hold,
      clearActorHold(actor) {
        actor.hold = [];
        current.holdUnits = current.testActors.flatMap(row => row.hold)
          .reduce((sum, row) => sum + row.quantity, 0);
      },
      holds: row => row.testActors.flatMap(actor => actor.hold),
    });
    return false; // Destination credit remains refused while losses are reconciled.
  };
  f.dependencies.deposit = deposit;
  const service = createKnownSpaceIceExpeditions(f.dependencies);
  flight.missionJourney.casualties = ["a"];
  service.tick(1_102);
  service.tick(1_103);
  assert.equal(flight.holdUnits, 2000);
  assert.deepEqual(service.report("ice-miner").data.lossReceipts, {});
  const reloaded = fixture({ state: JSON.parse(JSON.stringify(f.state)) });
  reloaded.dependencies.deposit = deposit;
  const restarted = createKnownSpaceIceExpeditions(reloaded.dependencies);
  const restored = reloaded.state.flights["ice-miner"];
  restarted.tick(1_104);
  assert.equal(restored.holdUnits, 1200);
  const first = restarted.report("ice-miner").data.lossReceipts;
  assert.equal(Object.values(first).reduce((sum, units) => sum + units, 0), 800);
  restored.missionJourney.casualties.push("b");
  restarted.tick(1_105);
  assert.equal(restored.holdUnits, 1200);
  restarted.tick(1_106);
  assert.equal(restored.holdUnits, 0);
  assert.equal(restored.knownSpaceIceExpedition.status, "returning");
  const receipts = restarted.report("ice-miner").data.lossReceipts;
  assert.equal(Object.values(receipts).reduce((sum, units) => sum + units, 0), 2000);
  assert.equal(Object.keys(receipts).length, 2);
  assert.equal(restored.knownSpaceIceExpedition.extractedUnits, 2000);
  assert.equal(restored.knownSpaceIceExpedition.deliveryID, null);
});

test("whole flight disappearance cannot release unknown cargo or invent a destruction receipt", () => {
  const f = fixture();
  assert.equal(f.service.claim(request()).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: plan().siteID });
  f.service.tick(1_001);
  f.service.tick(1_101);
  flight.knownSpaceIceExpedition.cargoObservationUnknown = { pilot: "unobserved" };
  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "lost" };
  f.service.tick(1_102);
  const report = f.service.report("ice-miner").data;
  assert.equal(report.lost, false);
  assert.equal(report.custodyPending, true);
  assert.equal(report.lostUnits, 0);
  assert.equal(report.lossID, null);
  assert.deepEqual(report.lossReceipts, {});
  assert.equal(flight.holdUnits, 2000);
  assert.equal(f.service.release("ice-miner", "MM-ice", 1_103).errorMsg,
    "ICE_CARGO_LOSS_QUANTITY_UNVERIFIED");
});

test("release retries a failed return and removes the operation after it comes home", () => {
  let denyReturn = true;
  const f = fixture();
  f.dependencies.journeys.returnHome = function returnHome(flightID, ownerID, now) {
    if (denyReturn) return { success: false, errorMsg: "RETURN_DENIED" };
    const flight = f.state.flights[flightID];
    flight.missionJourney = {
      ownerID,
      destination: { systemID: 30_000_142, anchorID: 60_000_004 },
      status: "traveling",
      returningAtMs: now,
    };
    return { success: true };
  };
  const service = createKnownSpaceIceExpeditions(f.dependencies);
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  assert.equal(service.release("ice-miner", "MM-ice", 1_001), true);
  assert.equal(flight.knownSpaceIceExpedition.cancelRequested, true);
  assert.equal(flight.knownSpaceIceExpedition.lastError, "RETURN_DENIED");

  denyReturn = false;
  service.tick(1_002);
  assert.equal(flight.knownSpaceIceExpedition.status, "returning");
  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "returned" };
  service.tick(1_003);
  assert.equal(flight.knownSpaceIceExpedition, undefined);
});

test("release frees the field claim even while custody settlement is still pending", () => {
  for (const [label, arrange] of [
    ["equipment loss settlement", operation => {
      operation.equipmentLossSettlements = { pilot: { status: "pending" } };
    }],
    ["cargo loss evidence", operation => { operation.cargoLossEvidencePending = true; }],
    ["durability boundary", operation => { operation.pendingDurabilityBoundary = "cargo-handoff"; }],
  ]) {
    const f = fixture();
    assert.equal(f.service.claim(request()).success, true, label);
    const operation = f.state.flights["ice-miner"].knownSpaceIceExpedition;
    assert.equal(operation.claim.status, "active");
    arrange(operation);

    const released = f.service.release("ice-miner", "MM-ice", 1_050);
    assert.equal(released.success, false, label);
    assert.equal(operation.claim.status, "released", `${label}: claim stayed reserved`);
    assert.equal(operation.claim.remainingUnits, 0);

    // Planning for another mission no longer counts those units as committed.
    let seenClaims = null;
    const probe = createKnownSpaceIceExpeditions({
      ...f.dependencies,
      listFleets: request => { seenClaims = request.claims; return []; },
    });
    probe.plan({ missionID: "MM-other", typeID: WHITE_GLAZE, requestedUnits: 1, nowMs: 1_060 });
    assert.deepEqual(seenClaims, [], `${label}: runtimeClaims still carry the released claim`);
  }
});

// Owner decision B: retain all eligibility/route checks, claim the whole field.
test("two ice wings claim different fields in one system and reject a third on either field", () => {
  const first = liveField(), second = liveField({ instanceID: 92, siteID: first.siteID + 100,
    members: [{ entityID: 8002, yieldTypeID: WHITE_GLAZE, remainingQuantity: 1 }],
    remainingUnitsByTypeID: { [WHITE_GLAZE]: 1 } });
  const f = fixture({ fields: new Map([[first.systemID, [first, second]]]) });
  const original = f.state.flights["ice-miner"];
  for (const id of ["second", "third"]) f.state.flights[id] = { ...structuredClone(original), flightID: id };
  assert.equal(f.service.claim(request(plan(first))).success, true);
  const two = request(plan(second, { flightID: "second" }), { missionID: "two" });
  assert.equal(f.service.claim(two).success, true, "one positive unit justifies a second, separate field");
  for (const field of [first, second]) {
    const three = request(plan(field, { flightID: "third" }), { missionID: "three" });
    assert.equal(f.service.claim(three).errorMsg, "ICE_FIELD_SUPPLY_CHANGED");
  }
  assert.equal(f.state.flights.second.knownSpaceIceExpedition.site.siteID, second.siteID);
  assert.equal(original.knownSpaceIceExpedition.site.siteID, first.siteID);
});

// The gas expedition runs through this same loop (family "gas"). Owner decision 30 Oct 2026: no gas
// while the wing hides; the trip must not end during the hide and its work window moves forward.
test("gas family: shelter 10 min earns nothing, the trip does not end during the hide, window +hidden time, credited once", () => {
  const { createMiningAccrualPause } = require("../src/_secondary/miningAccrualPause");
  const f = fixture(), MIN = 60_000;
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  flight.missionJourney.stage = "holding";
  f.service.tick(1_001);
  assert.equal(flight.knownSpaceIceExpedition.status, "mining");
  // Same operation, seen as a gas trip by the gas family of the loop.
  flight.gasExpedition = flight[ "knownSpaceIceExpedition" ]; delete flight.knownSpaceIceExpedition;
  const episodes = new Map(), logs = [];
  const gas = createKnownSpaceIceExpeditions({ ...f.dependencies, resourceFamily: "gas",
    accrualPause: createMiningAccrualPause({ episodeStartedAt: id => episodes.get(id), mark() {}, log: l => logs.push(l) }) });
  const op = flight.gasExpedition, before = op.miningStartedAtMs, extracts = () => f.events.filter(e => e[0] === "extract").length;
  flight.missionJourney.stage = "waiting";            // docked in refuge: the journey keeps "arrived"
  episodes.set("ice-miner", 1_050);
  for (let t = 5_000; t <= 10 * MIN; t += MIN) gas.tick(t);   // the 100 ms window is long over
  assert.equal(extracts(), 0, "no gas while hiding");
  assert.equal(op.status, "mining", "the trip did not end during the hide");
  assert.equal(op.miningStartedAtMs, before, "no window move while paused");
  episodes.delete("ice-miner");
  flight.missionJourney.stage = "travel";
  gas.tick(11 * MIN);
  assert.equal(extracts(), 0, "no gas while re-flying");
  flight.missionJourney.stage = "holding";
  gas.tick(12 * MIN);
  assert.equal(op.miningStartedAtMs, before + 12 * MIN - 1_050, "window moved by the hidden time, once");
  assert.equal(extracts(), 0, "the moved window is not over yet");
  assert.equal(logs.length, 1);
  gas.tick(12 * MIN + 101);
  assert.equal(extracts(), 1, "it mines at the belt again");
  assert.equal(op.status, "delivering");
  arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
  gas.tick(12 * MIN + 102);
  gas.tick(12 * MIN + 103);
  assert.equal(f.events.filter(e => e[0] === "deposit").length, 1, "credited once");
});

// b26 #371: ice trip outcomes were invisible in server logs (the codes lived only on the op record), so a world run
// could not count timed-out or delivered pirate ice trips. One line per op outcome, one per timeout, one per refused
// return while mining; never one per tick.
function loggedService(f) {
  const lines = [];
  const log = { info: line => lines.push(["info", line]), warn: line => lines.push(["warn", line]) };
  f.service = createKnownSpaceIceExpeditions({ ...f.dependencies, log });
  return lines;
}

test("#371 a delivered trip logs one outcome line with its units", () => {
  const f = fixture();
  const lines = loggedService(f);
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001); f.service.tick(1_101);
  arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
  f.service.tick(1_102); f.service.tick(1_103);
  flight.miningManifest.depositStatus = "credited";
  f.service.tick(1_104);
  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "returned" };
  for (let n = 0; n < 5; n++) f.service.tick(1_105 + n);
  const outcomes = lines.filter(([, line]) => line.includes("outcome="));
  assert.equal(outcomes.length, 1, JSON.stringify(lines));
  assert.equal(outcomes[0][0], "info");
  assert.match(outcomes[0][1], /\[IceExpedition\] ice op MM-ice flight=ice-miner outcome=complete delivered=2000/);
});

test("#371 a timeout logs ICE_TRIP_TIMED_OUT once", () => {
  const f = fixture();
  const lines = loggedService(f);
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001); f.service.tick(1_101);
  for (let n = 1; n <= 5; n++) f.service.tick(1_000 + 6 * 60 * 60_000 + n);
  const timeouts = lines.filter(([, line]) => line.includes("ICE_TRIP_TIMED_OUT"));
  assert.equal(timeouts.length, 1, JSON.stringify(lines));
  assert.equal(timeouts[0][0], "warn");
  assert.match(timeouts[0][1], /ice op MM-ice flight=ice-miner ICE_TRIP_TIMED_OUT/);
});

test("#371 a return refused while still mining warns once, however many ticks it stays refused", () => {
  const f = fixture();
  f.dependencies.finishMining = () => false;
  f.dependencies.mine = () => false; // never done: the op stays "mining" until the trip clock runs out
  const lines = loggedService(f);
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001);
  assert.equal(flight.knownSpaceIceExpedition.status, "mining");
  for (let n = 1; n <= 20; n++) f.service.tick(1_000 + 6 * 60 * 60_000 + n);
  assert.equal(flight.knownSpaceIceExpedition.status, "mining", "finishMining keeps refusing: still mining");
  assert.equal(flight.knownSpaceIceExpedition.cancelRequested, true);
  const refused = lines.filter(([, line]) => line.includes("return refused"));
  assert.equal(refused.length, 1, JSON.stringify(lines));
  assert.equal(refused[0][0], "warn");
  assert.match(refused[0][1], /ice op MM-ice flight=ice-miner return refused while mining \(ICE_TRIP_TIMED_OUT\)/);
});

test("#371 a return refused while mining recovers on the first tick finishMining accepts: returning, then failed home", () => {
  const f = fixture();
  let refuse = true;
  f.dependencies.finishMining = () => !refuse;
  f.dependencies.mine = () => false;
  const lines = loggedService(f);
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001);
  const t = 1_000 + 6 * 60 * 60_000;
  for (let n = 1; n <= 10; n++) f.service.tick(t + n);
  assert.equal(flight.knownSpaceIceExpedition.status, "mining");
  refuse = false; // the fence/busy refusal clears (every non-true finishMining answer is transient)
  f.service.tick(t + 11);
  assert.equal(flight.knownSpaceIceExpedition.status, "returning");
  assert.equal(flight.knownSpaceIceExpedition.lastError, "ICE_TRIP_TIMED_OUT");
  delete flight.missionJourney;
  flight.lastMissionJourney = { ownerID: "MM-ice", status: "returned" };
  f.service.tick(t + 12);
  assert.equal(flight.knownSpaceIceExpedition.status, "failed");
  const outcome = lines.filter(([, line]) => line.includes("outcome="));
  assert.equal(outcome.length, 1);
  assert.match(outcome[0][1], /outcome=failed delivered=0 lastError=ICE_TRIP_TIMED_OUT/);
});

test("#371 review M1: a timeout whose return route is refused warns once, not every tick", () => {
  const f = fixture();
  f.dependencies.journeys.returnHome = () => ({ success: false, errorMsg: "ICE_RETURN_ROUTE_UNAVAILABLE" });
  const lines = loggedService(f);
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  f.service.tick(1_001); // still outbound: never arrived, so not mining
  for (let n = 1; n <= 5; n++) f.service.tick(1_000 + 6 * 60 * 60_000 + n);
  assert.notEqual(flight.knownSpaceIceExpedition.status, "returning", "the refused route keeps it where it was");
  const timeouts = lines.filter(([, line]) => line.includes("ICE_TRIP_TIMED_OUT after"));
  assert.equal(timeouts.length, 1, JSON.stringify(lines));
});

// b31 ice-expedition fence (R20 MUST-1/2): the bounded checkpoint makes a pending answer common, so the crash window is pinned for the
// two boundaries that follow an effect. The "economy" below is keyed by the manifest cycleID like the real deposit
// (livingEconomyRuntime.js:4241-4242 `LEM-<cycleID>` created only if absent); each row reloads the LAST DURABLE state (the copy taken
// BEFORE the step), replays, and must end with exactly one deposit and one set of credit fields.
function economyDeposit(economy) {
  return function deposit(flight, stationID) {
    const id = `LEM-${flight.miningManifest.cycleID}`;
    if (!economy.has(id)) economy.set(id, { stationID, units: flight.holdUnits });
    flight.miningManifest.depositID = id;
    flight.miningManifest.depositStatus = "pending";
    flight.miningManifest.deliveredUnits = economy.get(id).units;
    return true;
  };
}

test("b31 ice crash window: pending at deposit-custody, reload the last durable state, replay -> exactly one deposit and the cargo cleared", () => {
  const economy = new Map();
  let refused = false;
  const f = fixture({ checkpoint(_now, boundary) { if (boundary === "deposit-custody" && !refused) { refused = true; return false; } return true; } });
  f.dependencies.deposit = economyDeposit(economy);
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001); f.service.tick(1_101);
  arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
  const lastDurable = JSON.parse(JSON.stringify(f.state)); // the state the disk still has while the checkpoint is pending
  f.service.tick(1_102);
  assert.equal(refused, true);
  assert.equal(flight.knownSpaceIceExpedition.pendingDurabilityBoundary, "deposit-custody");
  assert.equal(economy.size, 1, "the effect ran once before the crash");
  const restarted = fixture({ state: lastDurable, fields: f.fields });
  restarted.dependencies.deposit = economyDeposit(economy);
  restarted.service.tick(1_103);
  const reloaded = lastDurable.flights["ice-miner"];
  assert.equal(economy.size, 1, "the replayed deposit found the existing deposit: exactly one per cycle");
  assert.equal(reloaded.knownSpaceIceExpedition.depositID, "LEM-cycle-1");
  assert.equal(reloaded.knownSpaceIceExpedition.pendingDurabilityBoundary, undefined, "the replay checkpointed the boundary");
  assert.equal(reloaded.holdUnits, 0, "cargo cleared once");
});

test("b31 ice crash window: pending at station-credit, reload the last durable state, replay -> the same credit fields and one completion", () => {
  const economy = new Map();
  let refused = false;
  const f = fixture({ checkpoint(_now, boundary) { if (boundary === "station-credit" && !refused) { refused = true; return false; } return true; } });
  f.dependencies.deposit = economyDeposit(economy);
  const selected = plan(f.fields.get(30_002_781)[0]);
  assert.equal(f.service.claim(request(selected)).success, true);
  const flight = f.state.flights["ice-miner"];
  arrive(flight, { systemID: 30_002_781, anchorID: selected.siteID });
  f.service.tick(1_001); f.service.tick(1_101);
  arrive(flight, { systemID: 30_002_781, anchorID: 60_000_880 });
  f.service.tick(1_102);
  flight.miningManifest.depositStatus = "credited";
  const lastDurable = JSON.parse(JSON.stringify(f.state));
  f.service.tick(1_103);
  assert.equal(refused, true);
  assert.equal(flight.knownSpaceIceExpedition.pendingDurabilityBoundary, "station-credit");
  const first = { deliveredUnits: flight.knownSpaceIceExpedition.deliveredUnits, deliveryID: flight.knownSpaceIceExpedition.deliveryID };
  const restarted = fixture({ state: lastDurable, fields: f.fields });
  restarted.dependencies.deposit = economyDeposit(economy);
  restarted.service.tick(1_104);
  const operation = lastDurable.flights["ice-miner"].knownSpaceIceExpedition;
  assert.equal(operation.deliveredUnits, first.deliveredUnits, "same delivered units (a function of the durable manifest)");
  assert.equal(operation.deliveryID, first.deliveryID, "same delivery id");
  assert.equal(economy.size, 1, "no second deposit");
  assert.equal(operation.pendingDurabilityBoundary, undefined);
});
