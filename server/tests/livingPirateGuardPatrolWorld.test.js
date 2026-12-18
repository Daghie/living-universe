"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// A fresh world, planned and then run through the scheduler: the pirate police
// wings must leave their stations and patrol, and never sit in security_standby.
let fresh = null;

test("a fresh world's pirate police patrol inside their base's operating area instead of parking", { skip }, () => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
  const territories = require("../src/space/npc/ambientTraffic/livingTerritories");
  const space = { scenes: new Map() };
  const target = { tick() {}, shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
    shouldHoldMiningFlight: () => false, actorCarriesFreight: () => false, getFlightCargo: () => [],
    isFlightCargoHull: () => false, getFlightFreightRisk: () => null, registerReplacementLoss: () => [],
    notifyCapsuleerCargoLoss: () => true,
    auditReplacementActor: () => null, foldReplacementCoverage: () => ({}) };
  // Arrival notices (station, mining...) are the economy's business; this test only watches movement.
  const economy = new Proxy(target, { get: (row, name) => name in row ? row[name] :
    typeof name === "string" && name.startsWith("notify") ? () => {} : undefined });
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, livingEconomyRuntime: economy,
    config: { livingConflictEnabled: true } });
  const t0 = 1_756_400_000_000;
  const state = runtime.plan.reconcilePopulationPlan(store.buildDefaultState(), 1000, t0).state;
  runtime._testing.setRuntimeStateForTest(state, t0);
  runtime.machines.getCorporationStockLedger().clear();
  runtime.machines.ensureCorporationStockGenesis(state, t0);
  const police = Object.values(state.flights).filter(f => f.family === "police" &&
    owners.getEmployer(f.homeCorporationID)?.pirate &&
    f.actorIDs.some(id => state.actors[id].role === "police"));
  assert.ok(police.length > 0, "the fresh world has pirate police wings");
  const plan = territories.forState(state);
  let now = t0 + 1000;
  const sweep = (count = 1) => { for (let i = 0; i < count; i++) sweepOnce(); };
  const sweepOnce = () => {
    const pass = runtime.pass, { passStartedAtMs } = pass.open(now);
    pass.dispatchConflict(space, now);
    pass.runPopulation(space, now, passStartedAtMs, false, pass.runCapsuleers(space, now));
    pass.close(now, passStartedAtMs);
    runtime.protection.tick(now);
    now += 30_000;
  };
  for (let i = 0; i < 4; i++) sweep();
  assert.ok(police.every(f => f.missionJourney?.kind !== "security_standby"), "no pirate police wing is parked at creation");
  for (let i = 0; i < 200; i++) sweep();
  assert.ok(police.every(f => f.missionJourney?.kind !== "security_standby"), "none parks while patrolling");
  const departed = police.filter(f => f.phase !== "docked" && !f.missionJourney);
  assert.ok(departed.length >= police.length * 0.9, `patrolling: ${departed.length} of ${police.length} police wings left their stations`);
  for (const f of police) {
    const base = plan.base(f.homeCorporationID, f.operationalBaseStationID);
    assert.ok(base, "every wing keeps a legal base");
    assert.ok(base.operatingSystemIDs.map(Number).includes(Number(f.currentSystemID)),
      `${f.flightID} patrols inside its base's operating area`);
  }
  fresh = { runtime, state, sweep, police, now: () => now };
});

test("an attacked Guristas Production hauler draws a Guristas police wing, which resumes its patrol afterwards", { skip }, () => {
  const { runtime, state, sweep, now } = fresh;
  const GURISTAS_POLICE = 1000127, PRODUCTION = 1000141;
  const client = Object.values(state.flights).find(f => f.family === "hauler" && f.homeCorporationID === PRODUCTION &&
    !f.missionJourney && !f.freightJobID && f.actorIDs.some(id => state.actors[id].role === "hauler"));
  assert.ok(client, "the fresh world has a Production hauler");
  const wings = () => Object.values(state.flights).filter(f => f.family === "police" && f.homeCorporationID === GURISTAS_POLICE);
  // The simulated hours already produced real calls. Settle them so every wing is free.
  // Hold the Production escort reserves (#293, not under test) so the police are the only guards in reach.
  for (const f of Object.values(state.flights)) {
    if (["convoy", "escort"].includes(f.family) && f.homeCorporationID === PRODUCTION && !f.encounterID) f.encounterID = "held-for-test";
  }
  const busy = () => wings().some(f => f.missionJourney);
  for (const f of Object.values(state.flights)) {
    if (f.securityAssignment) runtime.protection.release(f, now(), "protection-withdrawn");
    for (const r of f.securityReports || []) r.expiresAtMs = 0; // the next sweep drops them
  }
  for (let i = 0; i < 300 && busy(); i++) sweep();
  assert.equal(busy(), false, "every Guristas police wing is back on patrol before the test call");
  // Out of the station and flying its route from the first gate, as a hauler in transit is.
  Object.assign(client, { phase: runtime.PHASE.VIRTUAL_TRANSIT, currentNodeIndex: 0, direction: 1,
    nextTransitionAtMs: now() + 24 * 3_600_000 });
  runtime.protection.tick(now());
  assert.equal(client.securityAssignment, undefined, "nobody is called before an attack is reported");
  runtime.protection.report(client, { id: "pirate-attack", source: "witness", systemID: client.currentSystemID,
    strength: 1 }, now());
  runtime.protection.tick(now());
  const order = client.securityAssignment;
  assert.ok(order, "the reported attack is answered");
  assert.equal(order.preventive, false);
  const called = order.flightIDs.map(id => state.flights[id]);
  assert.ok(called.every(f => f.family === "police" && f.homeCorporationID === GURISTAS_POLICE));
  assert.ok(called.every(f => f.missionJourney?.ownerID === order.ownerID && f.missionJourney.kind === "traffic_escort"));
  runtime.protection.release(client, now(), "protection-withdrawn");
  assert.equal(client.securityAssignment, null);
  for (let i = 0; i < 400 && called.some(f => f.missionJourney); i++) sweep();
  assert.ok(called.every(f => !f.missionJourney), "released wings are back on their route");
  sweep(2);
  assert.ok(called.every(f => !f.missionJourney && f.phase !== "docked"), "and carry on patrolling, not parked");
  assert.ok(wings().every(f => f.missionJourney?.kind !== "security_standby"));
});
