"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const logistics = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const { fixture, early, late, NOW } = require("./helpers/dispatchFreight");
const { restorePrimary } = require("../src/space/npc/governance/actorLoadout");

function waitingPilot(f, id = "waiting") {
  const actor = { actorID: id, flightID: "waiting-wing", corporationID: early.corporationID,
    factionID: early.factionID, role: "hauler", homeStationID: 20, stockDrawn: true,
    doctrineID: "small", haulerSmallDoctrineID: "small", haulerMixVersion: 1, shipTypeID: 101,
    primaryDoctrineID: "large", primaryShipTypeID: 102, primaryProfileID: "large", profileID: "small" };
  f.livingState.actors[id] = actor;
  f.livingState.flights[actor.flightID] = { flightID: actor.flightID, family: "hauler", phase: "virtual_travel", actorIDs: [id] };
  f.services.resolveFit = row => row.doctrineID === "small" ? { items: [
    { typeID: 101, quantity: 1 }, { typeID: 201, quantity: 2 }, { typeID: 301, quantity: 10 },
  ] } : row.doctrineID === "large" ? { items: [
    { typeID: 102, quantity: 1 }, { typeID: 201, quantity: 3 }, { typeID: 302, quantity: 5 },
  ] } : null;
  return actor;
}

function targets(f) { return logistics.buildTargets({ ...f, requirements: f.services.requirements(), resolveFit: f.services.resolveFit }); }
function target(f, typeID) { return targets(f).get(`${early.factionID}:20:${typeID}`); }

test("one full larger fit per waiting pilot uses home targets, subtracts inbound and ends on swap", async () => {
  const f = fixture(), actor = waitingPilot(f);
  delete f.state.mineralReservePolicy;
  for (const [typeID, quantity] of [[101, 2], [201, 4], [301, 20]]) f.credit(early, 20, typeID, quantity);
  for (const typeID of [102, 201, 302]) f.credit(early, 10, typeID, 100);
  assert.equal(target(f, 102)?.quantity, 1, "a working fallback still needs one bigger hull, even with awaitingStockShipTypeID unset");
  assert.equal(target(f, 201).quantity, 7, "two small spare fits plus the bigger fit's actual modules");
  assert.equal(target(f, 302).quantity, 5, "the complete fit includes all of its charges");
  f.services.getMaxJobsPerPulse = () => 24;
  for (let i = 0; i < 8; i++) f.crew(`extra-${i}`, early, 10);
  const coordinator = logistics.createFactionLogistics(f.services);
  await coordinator.plan(f.livingState, NOW);
  const jobs = Object.values(f.state.jobs);
  assert.deepEqual(jobs.map(job => [job.typeID, job.quantity]).sort((a, b) => a[0] - b[0]), [[102, 1], [201, 3], [302, 5]]);
  assert.ok(jobs.every(job => job.destinationStationID === 20 && job.priorityDemandClasses[0] === "moveup"));
  assert.equal(target(f, 102).shortfall, 0, "in-transit stock covers the single requested hull");
  await coordinator.plan(f.livingState, NOW + 1);
  assert.equal(Object.keys(f.state.jobs).length, jobs.length, "no second fit is sent while the first travels");
  for (const job of jobs) job.status = "delivery_pending";
  coordinator.reconcile(f.livingState, NOW + 2);
  assert.equal(target(f, 102).shortfall, 0, "delivered stock covers the same target");
  restorePrimary(actor);
  assert.equal(target(f, 102).moveupQuantity || 0, 0, "only ordinary spare-fit needs remain after the pilot swaps");
  await coordinator.plan(f.livingState, NOW + 3);
  assert.ok(Object.values(f.state.jobs).slice(jobs.length).every(job => !job.priorityDemandClasses.includes("moveup")));
});

test("waiting pilots at one home bound delivery; retired, fetching and non-hauler fallbacks add none", () => {
  const f = fixture(); waitingPilot(f, "one"); waitingPilot(f, "two");
  for (const [field, value] of [["retirementOperationID", "retiring"], ["fetch", {}], ["capsuleerRecovery", {}],
    ["haulerMoveupIntent", {}], ["role", "combat"], ["haulerMixVersion", 0]]) {
    const actor = waitingPilot(f, field); actor[field] = value;
  }
  assert.equal(target(f, 102)?.moveupQuantity, 2);
  f.state.jobs.existing = { factionLogistics: true, factionID: early.factionID, typeID: 102,
    destinationStationID: 20, status: "in_transit", quantity: 1 };
  assert.equal(target(f, 102).shortfall, 1);
  restorePrimary(f.livingState.actors.one);
  assert.equal(target(f, 102).moveupQuantity, 1);
  assert.equal(target(f, 102).quantity, 3, "the swapped pilot's ordinary two spares are separate from the remaining move-up");
});

for (const higher of ["grounded", "factory", "resupply", "working", "reserve"]) {
  test(`another faction's ${higher} delivery takes the last slot before a larger hauler fit`, async () => {
    const f = fixture(); waitingPilot(f);
    f.credit(early, 10, 102, 100);
    const mineral = ["working", "reserve"].includes(higher), typeID = mineral ? 34 : 200;
    f.credit(late, 30, typeID, 200);
    if (higher === "reserve") {
      f.state.mineralReservePolicy.factions.find(row => row.factionID === late.factionID).bases.forEach(base => { base.working[34] = 0; });
    } else if (!mineral) f.request(late, 40, typeID, higher === "factory" ? "stock" : higher,
      higher === "factory" ? "production_input" : "replacement");
    await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW);
    assert.equal(Object.values(f.state.jobs)[0]?.assignedFlightID, "b");
  });
}

test("shared equipment never loads extra upgrade units at its ordinary replacement rank", () => {
  const f = fixture(); waitingPilot(f);
  const row = target(f, 201);
  assert.equal(row.quantity, 7); assert.equal(row.shortfall, 4); assert.equal(row.moveupOnly, false);
  f.credit(early, 20, 201, 4);
  const covered = target(f, 201);
  assert.equal(covered.shortfall, 3); assert.equal(covered.moveupOnly, true);
});

test("a delivered larger hull stays at its waiting crew's home under the ordinary source keep rule", () => {
  const f = fixture(); waitingPilot(f, "home-one");
  const other = waitingPilot(f, "home-two"); other.homeStationID = 40;
  f.bases.push({ stationID: 40, systemID: 40, corporationID: early.corporationID, factionID: early.factionID });
  delete f.state.mineralReservePolicy;
  f.credit(early, 20, 102, 1);
  f.credit(early, 10, 102, 1);
  const rows = logistics.buildOpportunities({ ...f, targets: targets(f), requirements: [], nowMs: NOW });
  const hulls = rows.filter(row => row.good.typeID === 102);
  assert.ok(hulls.some(row => row.sourceStation.stationID === 10 && row.destinationStation.stationID === 40));
  assert.ok(hulls.every(row => row.sourceStation.stationID !== 20),
    "the first home already has its one requested fit; exporting it would recreate that same demand");
  assert.equal(target(f, 102).shortfall, 0);
});
