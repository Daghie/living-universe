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

function rearmLoopFixture(crew, { bases = [{ stationID: 100, systemID: 1, operatingSystemIDs: [1] }], live, standbySnapshot } = {}) {
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  let rearmCalls = 0;
  const issues = new Map(crew.map(actor => [actor.stockReservationID, {
    corporationID: actor.corporationID, token: actor.stockReservationID, status: "issued",
    items: [{ typeID: 3, quantity: 200 }], recoveries: {},
  }]));
  const supply = createDeploymentSupply({
    getLedger: () => ({ deployments: {
      getIssue: (_corp, token) => issues.get(token),
      rearm: () => { rearmCalls++; return { success: true }; },
    } }),
    resolveFit: () => fit,
    markActorDirty: () => {},
    requestSupply: () => {},
    inTurn: () => true,
  });
  const guard = {
    flightID: "guard", family: "police", actorIDs: crew.map(a => a.actorID), crew,
    homeCorporationID: 1, operationalBaseStationID: bases[0].stationID, currentSystemID: 1,
    phase: "in_space", materialized: false,
    missionJourney: { ownerID: "standby:guard", kind: "security_standby", status: "arrived", stage: "holding",
      destination: { systemID: 1, anchorID: bases[0].stationID } },
  };
  const state = { flights: { guard }, corporateTerritories: { corporations: [{ corporationID: 1, bases }] } };
  const claims = [];
  const makeProtection = (targetState = state) => createProtection({
    state: () => targetState, damaged, actors: f => f.crew, fit: () => fit, power: () => 1,
    available: () => true, mark() {},
    ...(live ? { live } : {}),
    ...(standbySnapshot ? { standbySnapshot } : {}),
    recoverStandby: (flight, stationID, now) => !supply.holdRecovery(flight.crew, stationID, now),
    journeys: {
      assign(_id, spec) { claims.push(spec); targetState.flights.guard.missionJourney = { ...spec, status: "outbound", stage: "travel" }; return { success: true }; },
      handoff(_id, _owner, spec) { claims.push(spec); targetState.flights.guard.missionJourney = { ...spec, status: "outbound", stage: "travel" }; return { success: true }; },
    },
  });
  const dockRearm = (flight = guard) => {
    flight.missionJourney.status = "arrived"; flight.missionJourney.stage = "holding";
    flight.phase = "docked"; flight.materialized = false;
  };
  const arriveStandby = (flight = guard) => {
    flight.missionJourney.status = "arrived"; flight.missionJourney.stage = "holding";
    flight.phase = "in_space";
  };
  return { guard, state, claims, supply, makeProtection, dockRearm, arriveStandby, getRearmCalls: () => rearmCalls };
}

test("PL-08: damaged guard at non-repair dock rearms once and does not loop, even after restart in standby", () => {
  const actor = pilot();
  actor.homeStationCorporationID = 0;
  actor.shipCondition = { damage: 0.35, armorDamage: 0.2 };
  actor.shipEquipment.charges[0].quantity = 50;
  const f = rearmLoopFixture([actor]);
  const p = f.makeProtection();

  p.park(1_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND);
  f.dockRearm();
  p.park(2_000);
  assert.equal(f.guard.missionJourney.kind, "security_standby");
  assert.equal(actor.shipEquipment.rearmed, true);
  assert.equal(damaged(actor), true, "carry-damage branch keeps damage when dock cannot repair");
  f.arriveStandby();

  // Second park in standby must NOT start a second security_rearm journey.
  p.park(3_000);
  assert.equal(f.guard.missionJourney.kind, "security_standby");
  assert.equal(f.claims.filter(c => c.kind === recovery.KIND).length, 1);
  assert.equal(f.getRearmCalls(), 1);

  // Restart in standby (JSON round-trip, fresh protection instance) still does not loop.
  const reloadedState = JSON.parse(JSON.stringify(f.state));
  const pAfterRestart = f.makeProtection(reloadedState);
  pAfterRestart.park(4_000);
  assert.equal(reloadedState.flights.guard.missionJourney.kind, "security_standby");
  assert.equal(f.claims.filter(c => c.kind === recovery.KIND).length, 1);

  // Guard damaged AGAIN after a new combat sortie (fresh capture clears rearmed) still goes to rearm.
  actor.shipCondition = { damage: 0.6, armorDamage: 0.4 };
  actor.shipEquipment = { snapshotID: "post-combat", modules: [{ moduleState: {} }],
    charges: [{ flagID: 27, typeID: 3, quantity: 100 }, { flagID: 28, typeID: 3, quantity: 100 }] };
  p.park(5_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND);
  assert.equal(f.claims.filter(c => c.kind === recovery.KIND).length, 2);
});

test("PL-08: guard at its real repair base waits for the repair timer and is fully repaired", () => {
  const actor = pilot();
  actor.homeStationCorporationID = 1;
  actor.homeStationID = 100;
  actor.shipCondition = { damage: 0.35 };
  const f = rearmLoopFixture([actor]);
  const p = f.makeProtection();

  p.park(1_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND);
  f.dockRearm();
  p.park(2_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND, "still waiting on 5-min repair timer");
  assert.equal(actor.repairReadyAtMs, 302_000);

  p.park(301_999);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND);

  p.park(302_000);
  assert.equal(f.guard.missionJourney.kind, "security_standby");
  assert.equal(actor.shipCondition, null, "repaired at real home base");
  assert.equal(actor.shipEquipment, null);
  f.arriveStandby();
  p.park(303_000);
  assert.equal(f.guard.missionJourney.kind, "security_standby");
  assert.equal(f.claims.filter(c => c.kind === recovery.KIND).length, 1);
});

test("PL-08: two-ship wing with different home stations does not loop after rearming the off-home wingmate", () => {
  const lead = pilot();
  lead.actorID = "lead"; lead.homeStationID = 100; lead.homeStationCorporationID = 1; lead.stockReservationID = "fit-lead";
  const wing = pilot();
  wing.actorID = "wing"; wing.homeStationID = 200; wing.homeStationCorporationID = 1; wing.stockReservationID = "fit-wing";
  wing.shipCondition = { damage: 0.3 };
  wing.shipEquipment.charges[0].quantity = 60;
  const f = rearmLoopFixture([lead, wing], {
    bases: [{ stationID: 100, systemID: 1, operatingSystemIDs: [1] }, { stationID: 200, systemID: 1, operatingSystemIDs: [1] }],
  });
  const p = f.makeProtection();

  p.park(1_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND);
  assert.equal(f.guard.missionJourney.destination.anchorID, 100);
  f.dockRearm();
  p.park(2_000);
  assert.equal(f.guard.missionJourney.kind, "security_standby");
  assert.equal(wing.shipEquipment.rearmed, true);
  assert.equal(damaged(wing), true, "wingmate home 200 != visited dock 100, so damage is carried");
  f.arriveStandby();

  // Wing must not re-enter security_rearm for wingmate's carried damage.
  p.park(3_000);
  assert.equal(f.guard.missionJourney.kind, "security_standby");
  assert.equal(f.claims.filter(c => c.kind === recovery.KIND).length, 1);

  // If lead later takes damage, the wing still goes to rearm/repair lead at station 100.
  lead.shipCondition = { damage: 0.25 };
  lead.shipEquipment = { snapshotID: "lead-hit", modules: [{ moduleState: {} }],
    charges: [{ flagID: 27, typeID: 3, quantity: 100 }, { flagID: 28, typeID: 3, quantity: 100 }] };
  p.park(4_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND);
  assert.equal(f.claims.filter(c => c.kind === recovery.KIND).length, 2);
});

test("PL-08: materialized guard via standbySnapshot carries rearmed damage without looping, yet rearms on new damage or spent ammo", () => {
  const actor = pilot();
  actor.homeStationCorporationID = 0;
  actor.shipCondition = { damage: 0.35, armorDamage: 0.2 };
  actor.shipEquipment.modules[0].moduleState.damage = 0.1;
  actor.shipEquipment.charges[0].quantity = 50;

  let liveCondition = { damage: 0.35, armorDamage: 0.2 };
  let liveModuleDamage = 0.1;
  let liveCharges = [100, 100];
  const entity = { itemID: actor.liveEntityID };

  const f = rearmLoopFixture([actor], {
    live: () => [entity],
    // Mirrors livingUniverseRuntime.js standbySnapshot -> deploymentCondition.capture (drops `rearmed` on snapshot).
    standbySnapshot: (saved) => ({
      ...saved,
      shipCondition: { ...liveCondition },
      shipEquipment: {
        snapshotID: "live-snap",
        modules: [{ flagID: 27, typeID: 10, moduleState: { damage: liveModuleDamage } }],
        charges: [
          { flagID: 27, typeID: 3, quantity: liveCharges[0] },
          { flagID: 28, typeID: 3, quantity: liveCharges[1] },
        ],
      },
    }),
  });
  actor.shipEquipment.modules = [{ flagID: 27, typeID: 10, moduleState: { damage: 0.1 } }];
  const p = f.makeProtection();

  // Rearm once at non-repair dock.
  p.park(1_000);
  f.dockRearm();
  p.park(2_000);
  assert.equal(f.guard.missionJourney.kind, "security_standby");
  assert.equal(actor.shipEquipment.rearmed, true);
  f.arriveStandby();
  f.guard.materialized = true;

  // Materialized with SAME carried damage + full charges: must NOT start a second rearm.
  p.park(3_000);
  assert.equal(f.guard.missionJourney.kind, "security_standby");
  assert.equal(f.claims.filter(c => c.kind === recovery.KIND).length, 1);

  // Materialized guard takes NEW hull damage -> MUST start a rearm journey.
  liveCondition = { damage: 0.55, armorDamage: 0.2 };
  p.park(4_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND);
  assert.equal(f.claims.filter(c => c.kind === recovery.KIND).length, 2);

  // Reset back to standby with same carried damage, then spend ammo while materialized -> MUST rearm.
  f.guard.missionJourney = { ownerID: "standby:guard", kind: "security_standby", status: "arrived", stage: "holding",
    destination: { systemID: 1, anchorID: 100 } };
  liveCondition = { damage: 0.35, armorDamage: 0.2 };
  liveCharges = [85, 100];
  p.park(5_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND);
  assert.equal(f.claims.filter(c => c.kind === recovery.KIND).length, 3);

  // Mutant m2: new MODULE damage alone on a rearmed visible guard -> MUST rearm.
  f.guard.missionJourney = { ownerID: "standby:guard", kind: "security_standby", status: "arrived", stage: "holding",
    destination: { systemID: 1, anchorID: 100 } };
  liveCondition = { damage: 0.35, armorDamage: 0.2 };
  liveCharges = [100, 100];
  liveModuleDamage = 0.25;
  p.park(6_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND, "new module damage alone triggers rearm");
  assert.equal(f.claims.filter(c => c.kind === recovery.KIND).length, 4);
});

test("PL-08 r1 A: damaged guard rearmed at far end of route (non-home) still goes home for repair", () => {
  const actor = pilot();
  actor.homeStationID = 100;
  actor.homeStationCorporationID = 1;
  actor.shipCondition = { damage: 0.35 };
  actor.shipEquipment.charges[0].quantity = 50;
  const f = rearmLoopFixture([actor], {
    bases: [{ stationID: 100, systemID: 1, operatingSystemIDs: [1] }, { stationID: 200, systemID: 1, operatingSystemIDs: [1] }],
  });
  // Rearmed at far-end station 200 (not home 100): sets rearmed = true and carries damage.
  assert.equal(f.supply.holdRecovery([actor], 200, 1_000), false);
  assert.equal(actor.shipEquipment.rearmed, true);
  assert.equal(damaged(actor), true);

  const p = f.makeProtection();
  p.park(2_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND, "must return home 100 for repair");
  assert.equal(f.guard.missionJourney.destination.anchorID, 100);
  f.dockRearm();
  p.park(3_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND, "waits on 5-min repair timer at home");
  p.park(303_000);
  assert.equal(f.guard.missionJourney.kind, "security_standby");
  assert.equal(damaged(actor), false, "repaired at home station");
});

test("PL-08 r1 B: two-ship wing with same home repairs wingmate that rearmed at another station", () => {
  const lead = pilot();
  lead.actorID = "lead"; lead.homeStationID = 100; lead.homeStationCorporationID = 1; lead.stockReservationID = "fit-lead";
  const wing = pilot();
  wing.actorID = "wing"; wing.homeStationID = 100; wing.homeStationCorporationID = 1; wing.stockReservationID = "fit-wing";
  wing.shipCondition = { damage: 0.35 };
  wing.shipEquipment.charges[0].quantity = 50;
  const f = rearmLoopFixture([lead, wing], {
    bases: [{ stationID: 100, systemID: 1, operatingSystemIDs: [1] }, { stationID: 200, systemID: 1, operatingSystemIDs: [1] }],
  });
  assert.equal(f.supply.holdRecovery([lead, wing], 200, 1_000), false);
  assert.equal(wing.shipEquipment.rearmed, true);
  assert.equal(damaged(wing), true);

  const p = f.makeProtection();
  p.park(2_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND, "wing returns home 100 to repair wingmate");
  assert.equal(f.guard.missionJourney.destination.anchorID, 100);
  f.dockRearm();
  p.park(3_000);
  p.park(303_000);
  assert.equal(f.guard.missionJourney.kind, "security_standby");
  assert.equal(damaged(lead), false);
  assert.equal(damaged(wing), false, "wingmate repaired at shared home");
});

test("PL-08 r1 F: materialized guard on grid that rearmed at another station still goes home for repair", () => {
  const actor = pilot();
  actor.homeStationID = 100;
  actor.homeStationCorporationID = 1;
  actor.shipCondition = { damage: 0.35 };
  actor.shipEquipment.charges[0].quantity = 50;
  const entity = { itemID: actor.liveEntityID };
  const f = rearmLoopFixture([actor], {
    bases: [{ stationID: 100, systemID: 1, operatingSystemIDs: [1] }, { stationID: 200, systemID: 1, operatingSystemIDs: [1] }],
    live: () => [entity],
    standbySnapshot: (saved) => ({
      ...saved,
      shipCondition: { damage: 0.35 },
      shipEquipment: {
        snapshotID: "live-snap",
        modules: [{ flagID: 27, typeID: 10, moduleState: {} }],
        charges: [{ flagID: 27, typeID: 3, quantity: 100 }, { flagID: 28, typeID: 3, quantity: 100 }],
      },
    }),
  });
  assert.equal(f.supply.holdRecovery([actor], 200, 1_000), false);
  assert.equal(actor.shipEquipment.rearmed, true);
  f.guard.materialized = true;

  const p = f.makeProtection();
  p.park(2_000);
  assert.equal(f.guard.missionJourney.kind, recovery.KIND, "materialized guard must still return home for repair");
  assert.equal(f.guard.missionJourney.destination.anchorID, 100);
});
