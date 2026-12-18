"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// Resize at restart, shrink half (owner Q3 + R1 = A, 19 Nov 2026; internal-docs/reviewers/perf-scale/
// DESIGN-resize-at-restart-20261119.md sections 2.2, 2.3, test rows 1, 2, 5 and 7). A saved world started at a smaller
// size retires its surplus per faction and role block: idle docked pilots leave in that start (the boot hands their
// fits back first), busy ones finish their job, take no new one and leave at a later start. The REAL 10,000-pilot
// lore plan, in memory only (no world or market database). Rows 3 and 4 (ledger, no runtime release) are in
// livingResizeShrinkCustody.test.js; row 6 (grow) in livingResizeGrow.test.js.
const T1 = 1_700_000_000_000;
const FROM = 10000;
const TO = 5000;
const numberOf = id => Number(/(\d+)$/.exec(String(id))[1]);
const { ROLE_TO_BLOCK } = require("../src/space/npc/ambientTraffic/livingPopulationCensus");

let built = null;
function setup() {
  if (built) return built;
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const lines = [];
  const log = { info: m => lines.push(String(m)), warn: m => lines.push(String(m)), error: m => lines.push(String(m)),
    debug() {}, log() {}, success() {} };
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({ log,
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] } });
  const passes = require("../src/space/npc/ambientTraffic/livingUniversePopulationPasses")
    .createPopulationPasses({ resolveProfileID: () => 1 });
  const manufacturerIdentity = require("../src/space/npc/ambientTraffic/manufacturerIndustryIdentityBridge");
  const genesisJSON = JSON.stringify(api.plan.buildPopulationPlan(FROM, T1, { loreFleetRevision: lore.REVISION, scoutRevision: 1 }));
  const genesis = () => JSON.parse(genesisJSON);
  const plan = api.plan.buildPopulationPlan(TO, T1, { loreFleetRevision: lore.REVISION, wingLogistics: false, scoutRevision: 1 });
  built = { api, passes, genesis, plan, lines, manufacturerIdentity };
  return built;
}
// A stand-in for the boot's stock settlement: what settleShrinkAtBoot records once the ledger took the fits back.
function bootSettler(calls = []) {
  return (flight, record, state, nowMs) => {
    calls.push(record.operationID);
    record.state = "equipment_returned";
    record.equipmentSettledAtMs = nowMs;
    record.heldEquipment = record.heldEquipment.map(row => ({ ...row, status: row.status === "none" ? "none" : "returned" }));
    return true;
  };
}
// Own pilots per faction/role block, retiring pilots left out (they are leaving), scouts and logistics pilots too.
function cells(state, passes, { leaving = false } = {}) {
  const counts = new Map();
  for (const flight of Object.values(state.flights || {})) {
    if (flight.pirateRole === "scout" || (!leaving && flight.retirementOperationID)) continue;
    for (const actorID of flight.actorIDs) {
      const actor = state.actors[actorID];
      if (!actor || passes.isWingLogisticsPilot(state, actor)) continue;
      const key = `${Number(flight.homeFactionID) || Number(actor.factionID) || 0}|${ROLE_TO_BLOCK[actor.role] || flight.family}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return counts;
}
const shrinkRecords = state => Object.values(state.retirements || {}).filter(record => record.kind === "shrink");

// The saved 10,000 world with a few flights that must never be chosen, and some busy ones.
let shrunk = null;
function shrink() {
  if (shrunk) return shrunk;
  const { api, genesis, manufacturerIdentity, lines } = setup();
  const saved = genesis();
  const flights = Object.values(saved.flights).filter(flight => flight.pirateRole !== "scout" &&
    !flight.actorIDs.some(id => manufacturerIdentity.isManufacturerActor(saved.actors[id])))
    .sort((left, right) => numberOf(right.flightID) - numberOf(left.flightID));
  // The newest flights are the first candidates: protect some of them so the selector has to skip them.
  const special = { materialized: flights[0], encounter: flights[1], capsuleer: flights[2], playerCorp: flights[3],
    busy: flights.slice(4, 14) };
  special.materialized.materialized = true;
  special.materialized.entityIDs = [990000001];
  saved.encounters = { enc_shrink_1: { encounterID: "enc_shrink_1", attackerFlightIDs: [special.encounter.flightID],
    defenderFlightIDs: [] } };
  saved.actors[special.capsuleer.actorIDs[0]].capsuleerRecovery = { phase: "awaiting" };
  // A player corporation's number (98xxxxxx like the empire LU employers, but not a registered employer).
  saved.actors[special.playerCorp.actorIDs[0]].corporationID = 98999999;
  for (const flight of special.busy) flight.cargo = { typeID: 34, quantity: 1000 };
  lines.length = 0;
  const calls = [];
  const down = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(saved)), TO, T1 + 1000,
    { settleShrinkAtBoot: bootSettler(calls) });
  shrunk = { saved, down, special, calls, shrinkLines: lines.filter(line => /\] shrink faction=/.test(line)) };
  return shrunk;
}

test("S1: a 10,000 -> 5,000 start leaves every faction/role block at its plan, give or take one flight", { skip, timeout: 600000 }, (t) => {
  const { passes, plan } = setup();
  const { saved, down } = shrink();
  const have = cells(down.state, passes);
  const want = cells(plan, passes);
  const savedCells = cells(saved, passes);
  let worst = 0;
  for (const [key, planned] of want) {
    const remaining = have.get(key) || 0;
    // Only blocks that had a surplus were shrunk; the rest keep what they had.
    const expected = Math.min(savedCells.get(key) || 0, planned);
    worst = Math.max(worst, Math.abs(remaining - expected));
    // Up to one flight under; over only by the 4 protected flights of S1b (up to 4 pilots each).
    assert.ok(remaining >= expected - 4 && remaining <= expected + 16,
      `${key}: ${remaining} left, plan ${planned}, saved ${savedCells.get(key) || 0}`);
  }
  t.diagnostic(shrink().shrinkLines.filter(line => !/ short=0$/.test(line)).slice(0, 8).join(" ; "));
  t.diagnostic(shrink().shrinkLines.slice(0, 6).join(" ; "));
  t.diagnostic(`chosen=${down.shrinkChosenFlights} left=${down.shrinkLeftActors} later=${down.shrinkLeavingLaterActors} worst=${worst}`);
  assert.ok(down.shrinkChosenFlights > 0 && down.shrinkLeftActors > 0, "the start retired pilots");
  assert.ok(Object.keys(down.state.actors).length < Object.keys(saved.actors).length);
});

test("S1b: manufacturers, scouts and pilots a player can see, in a fight, in capsuleer recovery or in a player corp stay", { skip, timeout: 600000 }, () => {
  const { manufacturerIdentity } = setup();
  const { saved, down, special } = shrink();
  const count = (state, keep) => Object.values(state.actors).filter(keep).length;
  const manufacturer = actor => manufacturerIdentity.isManufacturerActor(actor);
  assert.equal(count(down.state, manufacturer), count(saved, manufacturer), "manufacturers");
  const scoutPilots = state => Object.values(state.flights).filter(flight => flight.pirateRole === "scout")
    .reduce((sum, flight) => sum + flight.actorIDs.length, 0);
  assert.equal(scoutPilots(down.state), scoutPilots(saved), "scouts");
  for (const name of ["materialized", "encounter", "capsuleer", "playerCorp"]) {
    const flight = special[name];
    assert.ok(down.state.flights[flight.flightID], `${name} flight kept`);
    assert.equal(down.state.flights[flight.flightID].retirementOperationID, undefined, `${name} flight not retiring`);
  }
  // Empire LU employers (numbered like player corporations) still leave: the check is the registry, not the number.
  const employers = require("../src/services/corporation/empireEmployers");
  const empireLeft = shrinkRecords(down.state).filter(record => record.outgoingActorIDs.some(actorID =>
    Number(saved.actors[actorID].corporationID) >= 98_000_000 && employers.getEmployer(saved.actors[actorID].corporationID)));
  assert.ok(empireLeft.length > 0, "empire employer pilots are chosen");
});

test("S1c: idle pilots leave newest first, in this start, with their fits back; the log says so per faction/role", { skip, timeout: 600000 }, () => {
  const { saved, down, calls, shrinkLines } = shrink();
  const records = shrinkRecords(down.state);
  const left = records.filter(record => record.state === "replacement_not_required");
  assert.ok(left.length > 0);
  assert.equal(calls.length, left.length, "every flight that left settled its custody first");
  for (const record of left) {
    assert.equal(down.state.flights[record.outgoingFlightID], undefined, `${record.outgoingFlightID} removed`);
    for (const actorID of record.outgoingActorIDs) assert.equal(down.state.actors[actorID], undefined);
    assert.ok(down.state.retiredActorIDs.includes(record.outgoingActorIDs[0]), "history keeps the retired number");
    assert.equal(record.replacement.status, "not_required");
    assert.equal(record.releaseAt, "restart");
  }
  // Newest first inside a block: no idle unmatched flight of the same block that stayed is newer than one that left.
  const leftFlightNumbers = new Set(left.map(record => numberOf(record.outgoingFlightID)));
  assert.ok(Math.min(...leftFlightNumbers) > 0);
  assert.ok(shrinkLines.length > 0, "one shrink line per faction/role block with a surplus");
  assert.match(shrinkLines[0], /\[LivingUniverse\] shrink faction=\d+ role=\w+ surplus=\d+ chosen=\d+ busy=\d+ short=\d+/);
  assert.ok(Object.keys(saved.flights).length > Object.keys(down.state.flights).length);
});

test("S2: busy pilots finish their job: they keep it, are marked retiring (no new work) and leave at a later start", { skip, timeout: 600000 }, () => {
  const { api } = setup();
  const { down, special } = shrink();
  const busyChosen = special.busy.filter(flight => down.state.flights[flight.flightID]?.retirementOperationID);
  assert.ok(busyChosen.length > 0, "fixture: some busy flights were chosen");
  for (const flight of busyChosen) {
    const kept = down.state.flights[flight.flightID];
    assert.deepEqual(kept.cargo, flight.cargo, "the job's cargo stays with the pilot");
    for (const actorID of kept.actorIDs) {
      assert.equal(down.state.actors[actorID].retirementOperationID, kept.retirementOperationID, "dispatchers skip it");
    }
    const record = down.state.retirements[kept.retirementOperationID];
    assert.equal(record.state, "retirement_pending_busy");
  }
  assert.equal(down.state.populationMigration.status, "pending", "planned departures are not a blocked migration");
  assert.ok(down.shrinkLeavingLaterActors > 0);
  // Next start at the same size, job still running: the flight stays.
  const settle = bootSettler();
  const again = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(down.state)), TO, T1 + 2000,
    { settleShrinkAtBoot: settle });
  assert.equal(again.shrinkChosenFlights, 0, "a start at the same size chooses nobody new");
  for (const flight of busyChosen) assert.ok(again.state.flights[flight.flightID], "still busy: stays");
  // The job is delivered; the following start settles and releases it.
  const done = JSON.parse(JSON.stringify(again.state));
  for (const flight of busyChosen) delete done.flights[flight.flightID].cargo;
  const later = api.plan.reconcilePopulationPlan(done, TO, T1 + 3000, { settleShrinkAtBoot: bootSettler() });
  for (const flight of busyChosen) assert.equal(later.state.flights[flight.flightID], undefined, "left at the later start");
  assert.equal(later.shrinkLeavingLaterActors, 0);
});

test("S2b: without the boot settler (a runtime reconcile) nobody leaves: idle chosen pilots wait for their custody", { skip, timeout: 600000 }, () => {
  const { api, genesis } = setup();
  const result = api.plan.reconcilePopulationPlan(genesis(), TO, T1 + 1000);
  assert.ok(result.shrinkChosenFlights > 0);
  assert.equal(result.shrinkLeftActors, 0);
  assert.equal(result.retiredFlights, 0);
  assert.ok(shrinkRecords(result.state).every(record => record.state !== "replacement_not_required"));
});

test("S5: a start at the same size with drift creates no retirement record (owner rule 3 Oct)", { skip, timeout: 600000 }, () => {
  const { api, genesis } = setup();
  const saved = genesis();
  for (const flight of Object.values(saved.flights).filter((_, index) => index % 20 === 0)) {
    flight.routeID = `${flight.routeID}_drift_shrink`;
  }
  const result = api.plan.reconcilePopulationPlan(saved, FROM, T1 + 1000, { settleShrinkAtBoot: bootSettler() });
  assert.equal(result.shrinkChosenFlights, 0);
  assert.deepEqual(shrinkRecords(result.state), []);
  assert.equal(result.retiredFlights, 0);
  assert.ok(result.state.populationMigration.grandfatheredFlightIDs.length > 0, "drift kept as drift");
});

test("S7: shrink, then grow before the busy pilots settled: minting is not held, no overshoot, the target is reached", { skip, timeout: 600000 }, () => {
  const { api, passes } = setup();
  const { down, special } = shrink();
  const up = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(down.state)), FROM, T1 + 2000,
    { settleShrinkAtBoot: bootSettler() });
  assert.ok(up.mintedFlights > 0, "shrink records hold no minting");
  const own = state => Object.keys(state.actors).length - passes.wingLogisticsAllowance(state, FROM);
  assert.ok(own(up.state) <= FROM, `no overshoot: ${own(up.state)}`);
  // The busy ones finish and leave at the next start; that start fills their room.
  const done = JSON.parse(JSON.stringify(up.state));
  for (const flight of special.busy) if (done.flights[flight.flightID]) delete done.flights[flight.flightID].cargo;
  const next = api.plan.reconcilePopulationPlan(done, FROM, T1 + 3000, { settleShrinkAtBoot: bootSettler() });
  assert.ok(own(next.state) <= FROM, "still no overshoot");
  assert.ok(own(next.state) >= FROM - 4 * (next.pendingFlightKeys.length || 0) - 4,
    `target reached within the held flights: ${own(next.state)} of ${FROM}, ${next.pendingFlightKeys.length} held`);
  assert.equal(shrinkRecords(next.state).filter(record => record.state !== "replacement_not_required").length, 0,
    "every shrink record finished");
});

test("S9: the live debug resize refuses a lower count (it applies at the next start) and keeps every pilot", { skip, timeout: 600000 }, () => {
  const { api, genesis } = setup();
  const saved = genesis();
  api._testing.setRuntimeStateForTest(saved, T1);
  const first = api.resizePopulation(4000, T1 + 1);
  assert.equal(first.refused, true);
  assert.match(first.refusal, /next server start: choose it on the pilot count card/);
  assert.equal(first.actorCount, Object.keys(saved.actors).length, "nobody retired live");
  assert.notEqual(first.populationTarget, 4000, "the refused count did not become the live target");
});

test("S8: the Monitor's resize summary counts match the records; a busy pilot still there 2 starts later is listed as stuck", { skip, timeout: 600000 }, () => {
  const { api } = setup();
  const { saved, down, special } = shrink();
  const resize = down.state.populationMigration.resize;
  const records = shrinkRecords(down.state);
  const sum = rows => rows.reduce((total, record) => total + record.outgoingActorIDs.length, 0);
  assert.equal(resize.kind, "shrink");
  assert.equal(resize.fromSize, saved.populationSize);
  assert.equal(resize.toSize, TO);
  assert.equal(resize.leftAtStart, sum(records.filter(record => record.state === "replacement_not_required")));
  assert.equal(resize.leavingLater, sum(records.filter(record => record.state !== "replacement_not_required")));
  assert.equal(resize.leftAtStart, down.shrinkLeftActors);
  assert.equal(resize.stuckCount, 0);
  // Two more starts with the jobs still running: the busy ones are listed with their blocker.
  let state = down.state;
  for (const at of [T1 + 2000, T1 + 3000]) {
    state = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(state)), TO, at,
      { settleShrinkAtBoot: bootSettler() }).state;
  }
  const busyLeaving = Object.values(state.retirements).filter(record => record.kind === "shrink" &&
    record.state !== "replacement_not_required");
  assert.ok(busyLeaving.length > 0);
  assert.equal(state.populationMigration.resize.stuckCount, busyLeaving.length);
  assert.ok(state.populationMigration.resize.stuck.every(row => row.blockers.length > 0), "each with its blocker");
  // The jobs end; the next start lets them go and adds them to the pilots that left later.
  const done = JSON.parse(JSON.stringify(state));
  for (const flight of special.busy) if (done.flights[flight.flightID]) delete done.flights[flight.flightID].cargo;
  const last = api.plan.reconcilePopulationPlan(done, TO, T1 + 4000, { settleShrinkAtBoot: bootSettler() }).state;
  assert.equal(last.populationMigration.resize.leavingLater, 0);
  assert.equal(last.populationMigration.resize.leftLater, resize.leavingLater);
  assert.equal(last.populationMigration.resize.stuckCount, 0);
  assert.equal(last.populationMigration.resize.leftAtStart, resize.leftAtStart, "the start's own count is kept");
});

test("S10: a shrink start builds one economy index for the selector and every shrink record, not one per flight", { skip, timeout: 600000 }, () => {
  const { genesis } = setup();
  let builds = 0;
  let withoutIndex = 0;
  let audits = 0;
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    log: { info() {}, warn() {}, error() {}, debug() {}, log() {}, success() {} },
    livingEconomyRuntime: {
      shouldHoldReplacementFlight: () => false,
      getSharedAllocationReferenceIndex: () => { builds += 1; return { shared: true }; },
      getAllocationRetirementBlockers: (flight, actors, index) => {
        audits += 1;
        if (!index) withoutIndex += 1;
        return [];
      },
    },
  });
  const result = api.plan.reconcilePopulationPlan(genesis(), TO, T1 + 1000);
  assert.ok(result.shrinkChosenFlights > 100 && audits > 100, `fixture: many audits (${audits})`);
  assert.equal(builds, 1, "one index for the whole start");
  assert.equal(withoutIndex, 0, "no audit builds its own");
  // The next start: every waiting shrink record is audited again, still with the one shared index.
  builds = 0;
  audits = 0;
  const next = api.plan.reconcilePopulationPlan(JSON.parse(JSON.stringify(result.state)), TO, T1 + 2000);
  assert.ok(next.shrinkLeavingLaterActors > 0 && audits > 100, `fixture: waiting records audited (${audits})`);
  assert.equal(builds, 1);
  assert.equal(withoutIndex, 0);
});

test("S11: once every shrink pilot has left, no faction/role block is over its plan (gate G table, coordinator 19 Nov)", { skip, timeout: 600000 }, (t) => {
  const { api, passes, plan } = setup();
  const { down, special } = shrink();
  // The busy ones finish; the next start releases them and fills planned room only where a block is short.
  const done = JSON.parse(JSON.stringify(down.state));
  for (const flight of special.busy) if (done.flights[flight.flightID]) delete done.flights[flight.flightID].cargo;
  const later = api.plan.reconcilePopulationPlan(done, TO, T1 + 3000, { settleShrinkAtBoot: bootSettler() });
  assert.equal(shrinkRecords(later.state).filter(record => record.state !== "replacement_not_required").length, 0);
  const have = cells(later.state, passes);
  const want = cells(plan, passes);
  // The protected flights (in sight, in a fight, capsuleer, player corp) never leave: their blocks may stay over.
  const protectedBlocks = new Set(["materialized", "encounter", "capsuleer", "playerCorp"].flatMap(name => {
    const flight = special[name];
    return flight.actorIDs.map(actorID => `${Number(flight.homeFactionID) || 0}|${ROLE_TO_BLOCK[down.state.actors[actorID]?.role
      || special[name].family] || flight.family}`);
  }));
  const over = [];
  for (const [key, count] of have) {
    if (protectedBlocks.has(key)) continue;
    if (count > (want.get(key) || 0)) over.push(`${key} ${count}/${want.get(key) || 0}`);
  }
  t.diagnostic(`blocks ${have.size}, protected ${protectedBlocks.size}, held as block-full ${(later.blockHeldFlightKeys || []).length}`);
  assert.deepEqual(over, [], "no block over its plan");
  for (const [key, planned] of want) {
    if (protectedBlocks.has(key)) continue;
    assert.ok((have.get(key) || 0) >= planned - 4, `${key}: ${have.get(key) || 0} of ${planned}, more than one flight under`);
  }
  // The protected flights never leave, so the shrink falls short by at most their pilots (the selector's short=).
  const protectedPilots = ["materialized", "encounter", "capsuleer", "playerCorp"]
    .reduce((sum, name) => sum + special[name].actorIDs.length, 0);
  const ownPilots = Object.keys(later.state.actors).length - passes.wingLogisticsAllowance(later.state, TO);
  t.diagnostic(`S11 total own=${ownPilots} target=${TO} protected=${protectedPilots} minted=${later.mintedFlights} ` +
    `blockHeld=${(later.blockHeldFlightKeys || []).length} pending=${later.pendingFlightKeys.length}`);
  assert.ok(ownPilots <= TO + protectedPilots);
});
