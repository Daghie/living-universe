"use strict";
require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");
const skip = reference.available ? false : reference.reason;
const NOW = 1_700_000_000_000;

test("saved roster drift preserves employers, roles, police patrols and mixed Manufacturer workplaces", { skip }, () => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const directory = require("../src/space/npc/ambientTraffic/livingUniversePilotDirectory");
  const runtime = () => createLivingUniverseRuntime({
    config: { ...require("../src/config"), livingUniverseCorporationStockEnabled: false, livingConflictEnabled: false },
    livingEconomyRuntime: { getAllocationRetirementBlockers: () => [], shouldHoldReplacementFlight: () => false },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  let api = runtime(), before = api.plan.buildPopulationPlan(1000, NOW);
  directory.prepareActorIdentities(before.actors);
  const police = Object.values(before.flights).find(f => f.actorIDs.some(id => before.actors[id].role === "police"));
  assert.ok(police); police.routeID = "saved-police-patrol-shape";
  police.dynamicRouteSpec = { ...police.dynamicRouteSpec, routeID: police.routeID };
  const old = Object.values(before.flights).find(f => f.homeFactionID === 500001 && f !== police);
  assert.ok(old); old.homeCorporationID = 1000009;
  for (const id of old.actorIDs) before.actors[id].corporationID = 1000009;
  old.freightJobID = "saved-working-delivery"; old.cargoManifest = [{ typeID: 34, quantity: 125 }];
  const workers = Object.values(before.actors).filter(a => a.role === "manufacturer" && a.factionID >= 500010);
  assert.ok(workers.length >= 2);
  const mixed = before.flights[workers[0].flightID];
  const colleague = workers.find(a => a.corporationID === workers[0].corporationID && a.flightID !== mixed.flightID);
  assert.ok(colleague);
  const former = before.flights[colleague.flightID];
  former.actorIDs = former.actorIDs.filter(id => id !== colleague.actorID);
  if (!former.actorIDs.length) delete before.flights[former.flightID];
  mixed.actorIDs.push(colleague.actorID); colleague.flightID = mixed.flightID;
  workers[0].manufacturerWorkplaceStationID = 60012862;
  colleague.manufacturerWorkplaceStationID = 60012880;
  mixed.roleWorkContracts = { manufacturer: { byActorID: {
    [workers[0].actorID]: { stationID: 60012862 }, [colleague.actorID]: { stationID: 60012880 },
  } } };
  before.factionAllocationRevision = 1;
  const identities = state => Object.fromEntries(Object.values(state.actors).map(a => [a.actorID, {
    actorID: a.actorID, flightID: a.flightID, corporationID: a.corporationID, factionID: a.factionID,
    role: a.role, characterID: a.pilot.characterID, workplace: a.manufacturerWorkplaceStationID,
  }]));
  const expected = identities(before), patrol = JSON.parse(JSON.stringify(police)), contract = structuredClone(mixed.roleWorkContracts);
  assert.equal(store.writeState(before).success, true); assert.equal(store.flushDurably().success, true);
  api = runtime(); before = store.readState({ strict: true });
  const result = api.plan.reconcilePopulationPlan(before, 1000, NOW + 1), state = result.state;
  assert.deepEqual(identities(state), expected);
  assert.deepEqual(state.flights[police.flightID], patrol);
  assert.deepEqual(state.flights[mixed.flightID].roleWorkContracts, contract);
  assert.equal(state.flights[old.flightID].freightJobID, old.freightJobID);
  assert.deepEqual(state.flights[old.flightID].cargoManifest, old.cargoManifest);
  assert.equal(result.retiredFlights, 0); assert.deepEqual(state.retirements, {});
  assert.equal(result.mintedFlights, 0, "full authorized capacity cannot add another roster beside its workers");
  assert.equal(store.writeState(state).success, true); assert.equal(store.flushDurably().success, true);
  const reloaded = store.readState({ strict: true });
  assert.deepEqual(identities(runtime().plan.reconcilePopulationPlan(reloaded, 1000, NOW + 2).state), expected);
  const grown = runtime().plan.reconcilePopulationPlan(reloaded, 1200, NOW + 3).state;
  assert.ok(Object.keys(grown.actors).length > Object.keys(reloaded.actors).length);
  assert.ok(Object.keys(grown.actors).length <= 1200);
  assert.ok(Object.values(grown.actors).filter(a => !reloaded.actors[a.actorID])
    .every(a => a.stockGrantEligible === true), "actual new capacity receives its once-only fit entitlement");
  assert.equal(grown.stockGrantCapacityHighWater, Object.keys(grown.actors).length);
  directory.prepareActorIdentities(grown.actors, { getProfile: () => ({ corporationID: 98190101, factionID: 500001 }) });
  const grownIdentities = identities(grown);
  for (const [id, identity] of Object.entries(expected)) assert.deepEqual(grownIdentities[id], identity);
  assert.deepEqual(grown.retirements, {}, "new authorized hires do not retire existing workers");
  for (const id of old.actorIDs) {
    assert.equal(grown.actors[id].corporationID, 1000009);
    assert.equal(grown.actors[id].pilot.corporationID, 1000009, "affiliation repair follows the saved employer, not a profile or allocation");
    assert.equal(grown.actors[id].pilot.characterID, expected[id].characterID);
  }
});
