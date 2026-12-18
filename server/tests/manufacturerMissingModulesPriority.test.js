"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const root = "../src/space/npc/ambientTraffic/";
const catalog = require(root + "livingEconomyCatalog"), industry = require(root + "livingEconomyIndustry");
const workforce = require(root + "livingEconomyIndustrialWorkforce"), coverage = require(root + "livingEconomyDemandCoverage");
const good = catalog.GOODS.find(row => row.name === "'Arbalest' Cruise Launcher I");
const now = 1_800_000_000_000;
const producer = { stationID: 63_000_001, systemID: 32_000_001, corporationID: 1_000_001, factionID: 500001,
  raceID: 1, regionID: 10000002, hubTier: "local", security: 0.9, demand: {},
  production: { [catalog.CATEGORY.COMBAT_MODULE]: 1 }, seedBaseStock: false, factionResourceAccess: true };
function fixture() {
  const state = require(root + "livingEconomyState").buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Maker", career: "manufacturer",
    corporationID: producer.corporationID, factionID: producer.factionID, stationID: producer.stationID,
    skills: {}, identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } } };
  state.industryWorkforceSeededAtMs = 1; state.manufacturerIdentityBridge = { authoritative: true };
  const table = new Map([[good.typeID, 1_000_000]]);
  for (const input of industry.getRecipe(good).materials) table.set(input.typeID, 1_000_000);
  const reader = (_map, _stationID, typeID) => ({ quantity: table.get(typeID) || 0, price: 1 });
  const candidates = requirements => industry._testing.buildCandidates(state, new Map(), reader, now, {
    stations: [producer], allStations: [producer], priorityRequirements: requirements,
    workerIndex: workforce.createWorkerIndex(state),
  });
  const request = quantity => ({ corporationID: producer.corporationID, stationID: producer.stationID,
    typeID: good.typeID, remainingQuantity: quantity, demandKind: "replacement", requirementKind: "fitting" });
  return { state, table, reader, candidates, request };
}

test("a genuinely missing bill keeps replacement priority after existing claimed stock was already counted", async () => {
  const f = fixture(), before = [...f.table];
  assert.equal((await f.candidates([f.request(4)])).some(row => row.good.typeID === good.typeID), false,
    "ordinary full-package requests still net available stock");
  const candidate = (await f.candidates([{ ...f.request(4), stockAlreadyNetted: true }]))
    .find(row => row.good.typeID === good.typeID);
  assert.ok(candidate, "claimed stock cannot erase a bill that already counts only absent modules");
  assert.equal(candidate.demandDriven, true); assert.equal(candidate.priorityDemandUnits, 4);
  assert.deepEqual([...f.table], before, "planning moves or creates no stock");
  // A loaded job dictionary rebuilds the native active index. Real installs
  // update that index incrementally; direct in-place fixture insertion does not.
  f.state.industryJobs = { ...f.state.industryJobs, J1: { jobID: "J1", status: "running", activity: "manufacturing",
    stationID: producer.stationID, productTypeID: good.typeID, productQuantity: 4, endsAtMs: now + 60_000 } };
  assert.equal((await f.candidates([{ ...f.request(4), stockAlreadyNetted: true }]))
    .some(row => row.good.typeID === good.typeID), false, "real running output covers the missing bill");
});

test("ordinary and missing-only requests share real running output without double-subtracting held modules", async () => {
  const f = fixture();
  const requests = [f.request(4), { ...f.request(3), stockAlreadyNetted: true }];
  const candidate = (await f.candidates(requests)).find(row => row.good.typeID === good.typeID);
  assert.ok(candidate); assert.equal(candidate.priorityDemandUnits, 3);
  f.state.industryJobs = { ...f.state.industryJobs, J1: { jobID: "J1", status: "running", activity: "manufacturing",
    stationID: producer.stationID + 1, productTypeID: good.typeID, productQuantity: 2, endsAtMs: now + 60_000 } };
  const remaining = (await f.candidates(requests)).find(row => row.good.typeID === good.typeID);
  assert.ok(remaining); assert.equal(remaining.priorityDemandUnits, 1);
});

test("coverage asks for a missing-only bill's real inputs and does not report claimed stock as its delivery", async () => {
  const f = fixture();
  f.state.replacementDemands.M1 = { demandID: "M1", status: "pending", miningRefit: { family: "ore" },
    corporationID: producer.corporationID, stationID: producer.stationID,
    requirements: [{ typeID: good.typeID, quantity: 4 }] };
  for (const input of industry.getRecipe(good).materials) f.table.set(input.typeID, 0);
  const audit = async () => coverage.audit(f.state, new Map(), {
    getStockRow: f.reader, getRecipe: industry.getRecipe, stations: [producer], factionScoped: false,
    activeJobs: Object.values(f.state.industryJobs), workerIndex: workforce.createWorkerIndex(f.state),
  }, now);
  await audit();
  const supply = f.state.replacementDemands.M1.requirements[0].supply;
  assert.equal(supply.supplyStatus, "blocked_inputs");
  assert.equal(supply.localQuantity, 0); assert.equal(supply.regionalQuantity, 0);
  assert.ok(supply.inputRequirements.length > 0); assert.ok(supply.plannedOutputUnits >= 4);
  f.state.industryJobs.J1 = { jobID: "J1", status: "running", activity: "manufacturing",
    stationID: producer.stationID, productTypeID: good.typeID, productQuantity: 4 };
  await audit();
  assert.equal(f.state.replacementDemands.M1.requirements[0].supply.supplyStatus, "in_production");
  assert.equal(f.state.replacementDemands.M1.requirements[0].supply.inputRequirements.length, 0);
  delete f.state.replacementDemands.M1.miningRefit;
  await audit();
  assert.equal(f.state.replacementDemands.M1.requirements[0].supply.supplyStatus, "available_local",
    "ordinary replacement coverage retains its existing stock rules");
});
