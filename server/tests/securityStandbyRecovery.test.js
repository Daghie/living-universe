"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const recovery = require("../src/_secondary/securityStandbyRecovery");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const { damaged } = require("../src/space/npc/ambientTraffic/livingDeploymentCondition");

function pilot() {
  return { actorID: "pilot", role: "police", corporationID: 1, homeStationID: 100,
    stockReservationID: "issued-fit", liveEntityID: 9, shipCondition: {}, shipEquipment: {
      snapshotID: "magazines", modules: [{ moduleState: {} }],
      charges: [{ flagID: 27, typeID: 3, quantity: 100 }, { flagID: 28, typeID: 3, quantity: 100 }],
    } };
}
const fit = { chargeBindings: [27, 28].map(moduleFlagID => ({
  moduleFlagID, chargeTypeID: 3, quantityPerModule: 100,
})) };

test("recovery reads each actual charge binding and existing repair condition", () => {
  const actor = pilot(), flight = {};
  const service = recovery.createSecurityStandbyRecovery({ damaged, actors: () => [actor], fit: () => fit });
  assert.equal(service.needed(flight), false);
  actor.shipEquipment.charges[0].quantity = 85;
  actor.shipEquipment.charges[1].quantity = 115;
  assert.equal(service.needed(flight), true, "another launcher's excess cannot hide an empty magazine");
  actor.shipEquipment.charges[0].quantity = 100;
  actor.shipEquipment.charges[1].quantity = 100;
  actor.shipCondition.shieldChargeRatio = 0.1;
  assert.equal(service.needed(flight), false, "shield recharge alone does not need station repair");
  for (const field of ["damage", "armorDamage"]) {
    actor.shipCondition[field] = 0.1;
    assert.equal(service.needed(flight), true);
    delete actor.shipCondition[field];
  }
  actor.shipEquipment.modules[0].moduleState.damage = 0.1;
  assert.equal(service.needed(flight), true, "existing module damage is repaired too");
});

test("a visible standby is assessed from its current native equipment without changing its saved pilot", () => {
  const actor = pilot(), before = structuredClone(actor), entity = { itemID: actor.liveEntityID };
  let snapshots = 0;
  const service = recovery.createSecurityStandbyRecovery({ damaged, actors: () => [actor], fit: () => fit,
    live: () => [entity], standbySnapshot(saved, live) {
      assert.equal(saved, actor); assert.equal(live, entity); snapshots++;
      const fresh = structuredClone(saved); fresh.shipEquipment.charges[0].quantity -= 15; return fresh;
    } });
  assert.equal(service.needed({ materialized: true }), true);
  assert.equal(snapshots, 1);
  assert.deepEqual(actor, before);
  assert.equal(service.needed({ materialized: false }), false);
  assert.equal(snapshots, 1, "virtual wings use their persisted survivor image");
});

test("issued magazine targets are reused while live quantities, new issues and catalogs stay visible", () => {
  let actor = pilot(), revision = 1, reads = 0, expected = fit;
  const resolver = () => { reads++; return expected; };
  resolver.catalogRevision = () => revision;
  const service = recovery.createSecurityStandbyRecovery({ damaged, actors: () => [actor], fit: resolver });
  assert.equal(service.needed({}), false);
  assert.equal(service.needed({}), false);
  assert.equal(reads, 1, "unchanged issued magazines need no repeated fit-key serialization");
  actor.shipEquipment.charges[0].quantity -= 15;
  assert.equal(service.needed({}), true, "in-place survivor consumption is never cached");
  actor.shipEquipment.charges[0].quantity += 15;
  assert.equal(service.needed({}), false);
  actor.stockReservationID = "next-fit";
  assert.equal(service.needed({}), false);
  assert.equal(reads, 2);
  expected = { chargeBindings: [{ moduleFlagID: 27, chargeTypeID: 3, quantityPerModule: 101 }] };
  revision++;
  assert.equal(service.needed({}), true, "an in-place catalog revision invalidates the old targets");
  assert.equal(reads, 3);
  expected = fit; actor.profileID = "refitted-profile";
  assert.equal(service.needed({}), false);
  assert.equal(reads, 4);
  actor = structuredClone(actor);
  assert.equal(service.needed({}), false);
  assert.equal(reads, 5, "a reloaded or replacement actor owns a fresh derived target");
});

function protectionFixture(guard) {
  const claims = [];
  const state = { flights: { guard }, corporateTerritories: { corporations: [{ corporationID: 1,
    bases: [{ stationID: 100, systemID: 1, operatingSystemIDs: [1] },
      { stationID: 200, systemID: 1, operatingSystemIDs: [1] }] }] } };
  const d = { state: () => state, damaged, actors: f => f.crew, fit: () => fit, power: () => 1,
    available: () => true, mark() {}, journeys: {
      assign(id, spec) { claims.push(spec); return { success: true }; },
      handoff(id, ownerID, spec) { claims.push(spec); return { success: true }; },
    } };
  return { p: createProtection(d), d, claims, state };
}
function standby() {
  const actor = pilot(); actor.shipEquipment.charges[0].quantity -= 15;
  return { flightID: "guard", family: "police", actorIDs: [actor.actorID], crew: [actor],
    homeCorporationID: 1, operationalBaseStationID: 100, currentSystemID: 1,
    missionJourney: { ownerID: "standby:guard", kind: "security_standby", status: "arrived", stage: "holding" } };
}

test("only a free ordinary standby can begin recovery at its pilots' home station", () => {
  const guard = standby(), f = protectionFixture(guard);
  guard.operationalBaseStationID = 200;
  f.p.park(1000);
  assert.equal(f.claims.length, 1);
  assert.equal(f.claims[0].kind, recovery.KIND);
  assert.equal(f.claims[0].destination.anchorID, 100, "service is at the pilot's supported home, not another staging base");
  for (const reserved of [
    { missionID: "task" }, { encounterID: "combat" }, { shipmentEscort: {} },
    { freightJobID: "freight" }, { retirementOperationID: "retirement" },
    { replacementDemandIDs: ["replacement"] }, { miningManifest: {} },
    { lowsecExpedition: { status: "outbound" } },
    { lowsecExpedition: { empireRequest: true, status: "complete", ownerID: "standby:guard" } },
  ]) {
    const other = standby(); Object.assign(other, reserved);
    const held = protectionFixture(other); held.p.park(1000);
    assert.deepEqual(held.claims, [], JSON.stringify(reserved));
  }
  for (const kind of ["security_response", "traffic_escort", "shipment_escort", "mining_escort", "mining_expedition"]) {
    const other = standby(); other.missionJourney.kind = kind;
    const held = protectionFixture(other); held.p.park(1000);
    assert.deepEqual(held.claims, [], kind);
  }
  const pinned = protectionFixture(standby()); pinned.d.pinned = () => true; pinned.p.park(1000);
  assert.deepEqual(pinned.claims, []);
});

test("parking retains one flight walk and reads only the standby crews in a 5,000-pilot population", () => {
  const first = standby(), f = protectionFixture(first), flights = {}, counters = { flightWalks: 0, crew: 0, fits: 0 };
  let actorCount = 0, guardPilots = 0;
  for (let i = 0; i < 1559; i++) {
    const guard = standby(), count = i < 323 ? 4 : 3;
    guard.flightID = String(i); guard.family = i < 512 ? "police" : "hauler";
    guard.crew = Array.from({ length: count }, () => { actorCount++; return pilot(); });
    guard.actorIDs = guard.crew.map((actor, j) => `${i}:${j}`);
    if (i < 512) guardPilots += count;
    else delete guard.missionJourney;
    flights[guard.flightID] = guard;
  }
  f.state.flights = new Proxy(flights, { ownKeys(target) { counters.flightWalks++; return Reflect.ownKeys(target); } });
  f.state.actors = new Proxy({}, { ownKeys() { assert.fail("parking must never enumerate all actors"); } });
  f.d.actors = guard => { counters.crew++; return guard.crew; };
  f.d.fit = () => { counters.fits++; return fit; };
  createProtection(f.d).park(1000);
  assert.equal(actorCount, 5000);
  assert.equal(counters.flightWalks, 1);
  assert.equal(counters.crew, 512);
  assert.equal(counters.fits, guardPilots);
  assert.deepEqual(f.claims, []);
});
