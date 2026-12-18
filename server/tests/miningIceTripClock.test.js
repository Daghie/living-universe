"use strict";

require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningMissionAuthority, DEFAULT_PHASE_TIMEOUT_MS: timeout } =
  require("../src/_secondary/miningMissions/miningMissionAuthority");
const { createKnownSpaceIceExpeditions } =
  require("../src/space/npc/ambientTraffic/livingKnownSpaceIceExpeditions");
const { createKnownSpaceIceEligibility } =
  require("../src/space/npc/ambientTraffic/livingKnownSpaceIceEligibility");
const { createKnownSpaceIceDiscovery } =
  require("../src/_secondary/miningMissions/knownSpaceIceDiscovery");

const minute = 60_000, typeID = 16_268;
const copy = value => structuredClone(value);

function fixture({ factionID = 500011, requiredIceSupply = true, requestedUnits = 2 } = {}) {
  const field = { systemID: 30_001_000, solarSystemID: 30_001_000, siteID: 900,
    instanceID: 91, rotationIndex: 0, position: { x: 1, y: 0, z: 0 },
    remainingUnitsByTypeID: { [typeID]: 1000 }, members: [{ entityID: 901, yieldTypeID: typeID, remainingQuantity: 1000 }] };
  const flight = { flightID: "ice-wing", family: "miner", phase: "docked", holdUnits: 0,
    homeFactionID: factionID, homeCorporationID: 1000136, currentSystemID: 30_000_001 };
  const spare = { ...flight, flightID: "extra-wing" };
  const population = { flights: { [flight.flightID]: flight, [spare.flightID]: spare } }, rows = new Map(), warnings = [];
  const counts = { claims: 0, claimIDs: [], claimUnits: [], reports: 0, releases: 0, deposits: 0 }, deliveries = [];
  const store = {
    listMissions: () => [...rows.values()].map(copy), getMission: id => copy(rows.get(id)),
    saveMission: row => { rows.set(row.missionID, copy(row)); return { success: true }; },
    flush: () => ({ success: true }), pruneClosedMissions: () => 0,
  };
  function journey(flightID, ownerID, destination, now) {
    population.flights[flightID].missionJourney = { ownerID, destination, status: "outbound", stage: "waiting", startedAtMs: now, cursor: 0 };
  }
  const service = createKnownSpaceIceExpeditions({
    state: () => population, candidateSystems: () => [field.systemID],
    listFleets: () => [{ flightID: counts.claims ? spare.flightID : flight.flightID, systemID: flight.currentSystemID }],
    rankSystem: () => ({ success: true, pathSystemIDs: [flight.currentSystemID, field.systemID], jumpCount: 1 }),
    ensureSystem: () => ({ success: true }), listFields: () => [field],
    rankField: () => ({ success: true, withinSystemCostMs: 1 }), qualifyFlight: () => ({ success: true }),
    destinationStation: () => ({ stationID: 60_012_904, systemID: 30_000_001 }),
    checkpoint: () => true, mark: () => {}, holdUnits: row => row.holdUnits,
    clearCargo: row => { row.holdUnits = 0; },
    journeys: {
      assign: (id, spec, now) => { journey(id, spec.ownerID, spec.destination, now); return { success: true }; },
      divert: (id, ownerID, destination, now) => { journey(id, ownerID, destination, now); return { success: true }; },
      returnHome: (id, ownerID, now) => { journey(id, ownerID, { systemID: 30_000_001, anchorID: 60_012_904 }, now); return { success: true }; },
      resumeIceCargo: (id, spec, now) => { journey(id, spec.ownerID, spec.destination, now); return { success: true }; },
    },
    beginMining: row => { row.miningManifest = { cycleID: "cycle", depositStatus: null }; },
    workDurationMs: () => 40 * minute, holdFull: () => false,
    mine: (row, _route, _now, done) => { row.holdUnits = 136; return done; },
    deposit: row => {
      counts.deposits++; deliveries.push(row.holdUnits);
      Object.assign(row.miningManifest, { depositID: "LEM-clock", depositStatus: "pending", deliveredUnits: row.holdUnits });
      return true;
    },
  });
  const fleet = {
    planKnownSpaceIce: request => service.plan(request),
    claimMiner: request => { counts.claims++; counts.claimIDs.push(request.icePlan.flightID);
      counts.claimUnits.push(request.requestedUnits); return service.claim(request); },
    reportMiner: id => { counts.reports++; return service.report(id) || { success: false, errorMsg: "MINER_LOST" }; },
    releaseMiner: (id, options) => { counts.releases++; const result = service.release(id, options.missionID, options.nowMs);
      return result === true ? { success: true } : result || { success: true }; },
  };
  const dependencies = { store, minerFleet: fleet, resourceIntelligence: {}, clock: () => 0,
    logger: { warn: line => warnings.push(line) } };
  let authority = createMiningMissionAuthority(dependencies);
  const created = authority.requestMission({ typeID, typeName: "Gelidus", resourceFamily: "ice", requiredIceSupply,
    reason: "corporation-stock-for-future-resale", factionID, corporationID: 1000136,
    stationID: 60_012_904, requestedUnits, nowMs: 1000 });
  assert.equal(created.success, true);
  const id = created.data.missionID;
  authority.tick({ nowMs: 2000 }); authority.tick({ nowMs: 3000 });
  assert.equal(store.getMission(id).phase, "assigned", JSON.stringify(store.getMission(id)));
  function arrive(now) {
    const j = flight.missionJourney;
    flight.currentSystemID = j.destination.systemID; j.status = "arrived"; j.stage = "holding";
    service.tick(now);
  }
  function returned(now) {
    const op = flight.knownSpaceIceExpedition;
    flight.lastMissionJourney = { ownerID: op.ownerID, status: "returned" };
    delete flight.missionJourney; service.tick(now);
  }
  return { service, fleet, flight, counts, warnings, deliveries, store, id, arrive, returned,
    get authority() { return authority; },
    restart() { authority = createMiningMissionAuthority(dependencies); authority.resume(); },
    mission: () => store.getMission(id) };
}

test("a long ice trip keeps its order through mining, delivery and release", async t => {
  for (const factionID of [500001, 500011]) for (const requiredIceSupply of [false, true]) {
    await t.test(`${factionID}, required minimum ${requiredIceSupply}`, t => {
      const f = fixture({ factionID, requiredIceSupply });
      f.flight.missionJourney.stage = "travel";
      f.flight.missionJourney.legStartedAtMs = 4000;
      f.arrive(5 * minute);
      f.authority.tick({ nowMs: 5 * minute });
      f.service.tick(36 * minute); // Real trip owner is still mining, with cargo.
      f.authority.tick({ nowMs: 36 * minute });
      const during = f.mission();
      f.restart();
      // Finish the trip before the next authority poll, including cargo recovery
      // if the old authority cancelled it. Its own release can erase the receipt
      // before that poll; the stock deposit still exists.
      if (f.flight.knownSpaceIceExpedition.status === "returning") {
        f.returned(37 * minute); f.service.tick(38 * minute); f.arrive(39 * minute);
      } else {
        f.service.tick(46 * minute); f.arrive(86 * minute);
      }
      f.flight.miningManifest.depositStatus = "credited";
      f.service.tick(87 * minute); f.returned(88 * minute);
      f.authority.tick({ nowMs: 88 * minute });
      const after = f.mission();
      // Another planning attempt demonstrates whether completed units solicit
      // the spare docked wing.
      f.authority.tick({ nowMs: 88 * minute + 1000 });
      f.authority.tick({ nowMs: 88 * minute + 2000 });
      t.diagnostic(JSON.stringify({ during: { phase: during.phase, error: during.lastError,
        claim: during.iceClaim?.status, history: during.iceClaimHistory },
        depositUnits: f.deliveries, after: { phase: after.phase, deliveredUnits: after.deliveredUnits },
        claims: f.counts.claimIDs, warnings: f.warnings }));
      assert.equal(during.phase, "mining");
      assert.equal(during.iceClaim.status, "active");
      assert.equal(during.iceClaimHistory?.length || 0, 0);
      assert.deepEqual(f.deliveries, [136]);
      assert.equal(after.deliveredUnits, 136);
      assert.equal(after.phase, "complete");
      assert.equal(f.counts.claims, 1, "credited cargo must not dispatch another wing");
      assert.deepEqual(f.counts.claimIDs, ["ice-wing"]);
      assert.deepEqual(f.warnings, []);
    });
  }
});

test("a partial long-trip delivery dispatches only the remainder and keeps its receipt", () => {
  const f = fixture({ requestedUnits: 200 });
  f.arrive(5 * minute); f.authority.tick({ nowMs: 5 * minute });
  f.service.tick(36 * minute); f.authority.tick({ nowMs: 36 * minute });
  f.service.tick(46 * minute); f.arrive(86 * minute);
  f.flight.miningManifest.depositStatus = "credited";
  f.service.tick(87 * minute); f.returned(88 * minute);
  f.authority.tick({ nowMs: 88 * minute });
  assert.equal(f.mission().deliveredUnits, 136);
  assert.equal(f.mission().phase, "planning");
  f.authority.tick({ nowMs: 88 * minute + 1000 });
  assert.deepEqual(f.counts.claimUnits, [200, 64]);
  assert.deepEqual(f.mission().deliveryReceipts, { "LEM-clock": 136 });
});

test("recovered ice closes a planning order before zero-unit discovery, including after restart", async t => {
  for (const factionID of [500001, 500011]) for (const expired of [false, true]) {
    await t.test(`${factionID}, planning lifetime expired ${expired}`, t => {
      const f = fixture({ factionID });
      f.arrive(5 * minute);
      f.service.tick(46 * minute); f.arrive(86 * minute);
      f.flight.miningManifest.depositStatus = "credited";
      f.service.tick(87 * minute); f.returned(88 * minute);
      // Saved state left by the old clock: planning still owns a pending
      // release. Its normal recovery pass must keep the final delivery receipt.
      const row = f.mission();
      row.phase = "planning"; row.phaseEnteredAtMs = 36 * minute;
      row.lastError = "PHASE_TIMED_OUT";
      row.pendingFlightRelease = { flightID: f.flight.flightID, missionID: f.id };
      row.iceClaimHistory = [{ ...row.iceClaim, status: "released", remainingUnits: 0,
        closeReason: "PHASE_TIMED_OUT", closedAtMs: 36 * minute }];
      delete row.iceClaim; delete row.icePlan;
      f.store.saveMission(row);
      f.restart(); f.authority.tick({ nowMs: 88 * minute });
      assert.equal(f.mission().deliveredUnits, 136);
      assert.equal(f.mission().pendingFlightRelease, undefined);
      f.restart();
      let discoveries = 0;
      const discover = f.fleet.planKnownSpaceIce;
      f.fleet.planKnownSpaceIce = request => { discoveries++; return discover(request); };
      const nowMs = (expired ? 200 : 89) * minute;
      f.authority.tick({ nowMs }); f.authority.tick({ nowMs: nowMs + 1000 });
      t.diagnostic(JSON.stringify({ phase: f.mission().phase, error: f.mission().lastError,
        deliveredUnits: f.mission().deliveredUnits, discoveries, claims: f.counts.claimIDs }));
      assert.equal(f.mission().phase, "complete");
      assert.equal(discoveries, 0, "fulfilled demand must never reach ice discovery");
      assert.equal(f.mission().deliveredUnits, 136);
      assert.deepEqual(f.mission().deliveryReceipts, { "LEM-clock": 136 });
      assert.deepEqual(f.deliveries, [136]);
      assert.deepEqual(f.counts.claimIDs, ["ice-wing"]);
      assert.deepEqual(f.warnings, []);
    });
  }
});

test("departed outbound ice stays assigned beyond the relocation clock, including restart", () => {
  const f = fixture();
  f.flight.missionJourney.stage = "travel"; f.flight.missionJourney.legStartedAtMs = 4000;
  f.restart(); f.authority.tick({ nowMs: 100 * minute });
  assert.equal(f.service.report(f.flight.flightID).data.iceTripActive, true);
  assert.equal(f.mission().phase, "assigned");
  assert.equal(f.mission().iceClaim.status, "active");
  assert.equal(f.counts.reports, 1, "the pass uses its existing report only");
  assert.equal(f.counts.releases, 0);
});

test("a wing still waiting to depart, or missing its journey, retains the departure guard", () => {
  for (const missing of [false, true]) {
    const f = fixture(); if (missing) delete f.flight.missionJourney;
    assert.equal(f.service.report(f.flight.flightID).data.iceTripActive, false);
    f.authority.tick({ nowMs: 100 * minute });
    assert.equal(f.mission().phase, "planning");
    assert.equal(f.mission().lastError, "MINER_NEVER_ARRIVED");
  }
});

test("an active ice report never overrides native loss or failure, and loss keeps its hour hold", () => {
  for (const lost of [false, true]) {
    const f = fixture();
    f.fleet.reportMiner = () => ({ success: true, data: { iceTripActive: true,
      lost, replan: !lost, blocker: "ICE_TRIP_FAILED" } });
    f.authority.tick({ nowMs: 4000 });
    assert.equal(f.mission().phase, "planning");
    assert.equal(f.mission().lastError, lost ? "MINER_LOST" : "ICE_TRIP_FAILED");
    if (lost) assert.equal(f.mission().nextAssignmentAtMs, 4000 + 60 * minute);
  }
});

test("pending release warns once per wing and reason, and completion allows a later warning", () => {
  const f = fixture();
  let reason = "ICE_CARGO_RECOVERY_PENDING";
  f.fleet.releaseMiner = () => reason ? { success: false, errorMsg: reason } : { success: true };
  f.authority.cancelMission(f.id, { nowMs: 4000 });
  for (let i = 0; i < 96; i++) f.authority.tick({ nowMs: 5000 + i * 5000 });
  assert.equal(f.warnings.length, 1, "an eight-minute handover keeps one warning line");
  assert.ok(f.mission().pendingFlightRelease, "logging must not release protected cargo");
  reason = "ICE_CUSTODY_DURABILITY_PENDING";
  f.authority.tick({ nowMs: 500000 }); f.authority.tick({ nowMs: 505000 });
  assert.equal(f.warnings.length, 2);
  reason = null; f.authority.tick({ nowMs: 510000 });
  assert.equal(f.mission().pendingFlightRelease, undefined);
  const row = f.mission(); row.pendingFlightRelease = { flightID: f.flight.flightID, missionID: f.id };
  f.store.saveMission(row); reason = "ICE_CARGO_RECOVERY_PENDING";
  f.authority.tick({ nowMs: 515000 });
  assert.equal(f.warnings.length, 3);
});

test("a throwing pending release is also quiet until the reason changes", () => {
  const f = fixture();
  f.fleet.releaseMiner = () => { throw Error("handover unavailable"); };
  f.authority.cancelMission(f.id, { nowMs: 4000 });
  f.authority.tick({ nowMs: 5000 }); f.authority.tick({ nowMs: 10000 });
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0], /handover unavailable/);
});

test("ice refusal reflects own wings, without qualifying thousands of foreign wings", () => {
  const own = { flightID: "own", family: "miner", homeFactionID: 500020, phase: "mission_travel", missionJourney: {} };
  const flights = { own };
  for (let i = 0; i < 5000; i++) flights[`foreign-${i}`] = { flightID: `foreign-${i}`,
    family: "miner", homeFactionID: 500001, phase: "docked" };
  let authorizations = 0, snapshots = 0, authorized = true;
  const eligibility = createKnownSpaceIceEligibility({ state: () => ({ flights }),
    authorizeDestination: (_request, wing) => { authorizations++; return wing.homeFactionID === 500020 && authorized; },
    actors: () => [{ role: "miner", shipTypeID: 1 }],
    buildSnapshots: () => { snapshots++; return [{}]; } });
  const discovery = createKnownSpaceIceDiscovery({ listFleets: request => eligibility.list(request),
    candidateSystems: () => [], rankSystem: () => {}, ensureSystem: () => {}, listFields: () => [], rankField: () => {} });
  const request = { missionID: "MM-own", factionID: 500020, typeID, requestedUnits: 2 };
  assert.equal(discovery.discover(request).errorMsg, "NO_AVAILABLE_ICE_FLEET");
  assert.equal(eligibility.list(request).rejections.length, 1);
  assert.equal(authorizations, 0); assert.equal(snapshots, 0);
  delete own.missionJourney; own.phase = "docked"; authorized = false;
  assert.equal(discovery.discover(request).errorMsg, "NO_AUTHORIZED_ICE_SUPPLIER");
  assert.equal(authorizations, 1);
  authorized = true;
  assert.deepEqual(eligibility.list(request).fleets.map(row => row.flightID), ["own"]);
  own.homeFactionID = 500001;
  assert.equal(discovery.discover(request).errorMsg, "NO_AVAILABLE_ICE_FLEET");
  assert.equal(authorizations, 2, "faction changes are visible on the next listing");
});
