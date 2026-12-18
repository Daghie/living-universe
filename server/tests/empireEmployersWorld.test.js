"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const registry = require("../src/services/corporation/empireEmployers");

test("saved Manufacturer workplaces outside the hub catalog keep their affiliation and active work", { skip }, () => {
  const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const hubs = new Set(catalog.STATIONS.map(row => row.stationID));
  const saved = [
    [60004510, 98190202, 500002, 2],
    [60008950, 98190302, 500003, 4],
    [60011581, 98190402, 500004, 8],
    [60012859, 1000135, 500020, 8],
  ];
  const state = { industryPilots: {}, industryJobs: {} };
  saved.forEach(([stationID, corporationID, factionID, raceID], index) => {
    assert.equal(hubs.has(stationID), false, "saved operating stations are absent from the hub subset");
    const pilotID = 2120000001 + index;
    state.industryPilots[pilotID] = {
      pilotID, stationID, corporationID, factionID, raceID, career: "manufacturer",
      operatingFactionID: factionID, operatingRaceID: raceID,
      canonicalEmployerCorporationID: corporationID, canonicalEmployerFactionID: factionID,
      canonicalEmployerRaceID: raceID, employerPolicyRevision: workforce.EMPLOYER_POLICY_REVISION,
      employerPolicyGrandfathered: true, activeWorkID: `saved-job-${index}`,
      reservationID: `saved-custody-${index}`, skills: { 3380: 5 },
    };
    state.industryJobs[`saved-job-${index}`] = { pilotID, status: "running", stationID };
  });
  const pilots = structuredClone(state.industryPilots), jobs = structuredClone(state.industryJobs);
  for (let restart = 0; restart < 2; restart += 1) {
    const result = workforce.reconcileEmployerPolicy(state);
    assert.equal(result.removed, 0);
    assert.deepEqual(state.industryPilots, pilots);
    assert.deepEqual(state.industryJobs, jobs);
    assert.ok(Object.values(state.industryPilots).every(row => workforce.isEligiblePilotEmployer(row)));
  }
});

test("fresh disposable population spends its fixed budget on specialist employers", { skip }, () => {
  const plan = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").plan;
  const state = plan.buildPopulationPlan(1000, 1700000000000);
  const coverage = require("../src/space/npc/ambientTraffic/livingEconomyRuntime")
    .auditReplacementCoverage(Object.values(state.actors));
  assert.equal(coverage.missingTypeCount, 0, JSON.stringify(coverage.missing));
  assert.equal(coverage.coveragePercent, 100);
  assert.equal(Object.keys(state.actors).length, 1000, "whole-flight quotas spend the complete budget");
  assert.ok(Object.values(state.flights).every(f => f.family !== "shuttle" &&
    f.actorIDs.length >= 1 && f.actorIDs.length <= 4));
  for (const flight of Object.values(state.flights)) {
    const actors = flight.actorIDs.map(id => state.actors[id]);
    assert.ok(actors.every(actor => actor.corporationID === flight.homeCorporationID &&
      actor.factionID === flight.homeFactionID), `${flight.flightID} changed flight allegiance`);
    assert.ok(actors.every(actor => flight.coverageRoles?.includes(actor.role)),
      `${flight.flightID} has a role outside its authored coverage`);
  }
  const salvagers=Object.values(state.flights).filter(f=>f.family==="salvage");
  assert.equal(new Set(salvagers.map(f=>f.homeFactionID)).size,9);
  for(const flight of salvagers) {
    assert.equal(flight.phase,"docked");
    assert.equal(flight.actorIDs.length,3);
    assert.equal(flight.actorIDs.filter(id=>state.actors[id].role==="salvager").length,1);
  }
  const ledger=require("../src/space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(state);
  assert.equal(new Set(ledger.factionAccess.stations("industry").map(b=>b.factionID)).size,4);
  const database = require("../src/gameStore");
  for (const employer of registry.EMPLOYERS) {
    assert.equal(database.read("corporations", `/records/${employer.corporationID}`).data.employerKey, employer.employerKey);
  }
  const seen = new Set();
  for (const flight of Object.values(state.flights)) {
    const employer = registry.getEmployer(flight.homeCorporationID);
    if (!employer) {
      assert.ok(!registry.EMPIRES.some(row => row.factionID === flight.homeFactionID), "stock employer leaked into an empire");
      continue;
    }
    seen.add(employer.corporationID);
    const placement = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy")
      .rolePolicy(flight.homeFactionID, flight.coverageRole);
    assert.ok(placement?.weights.some(row => row.corporationID === employer.corporationID),
      `${flight.flightID} is outside its validated role-employer policy`);
    assert.equal(flight.family, placement.operatingFamily);
    assert.equal(flight.homeFactionID, employer.factionID);
    for (const id of flight.actorIDs) {
      assert.equal(state.actors[id].corporationID, employer.corporationID);
      assert.equal(state.actors[id].raceID, employer.raceID);
    }
    if (employer.reserve) {
      assert.equal(flight.phase, "docked");
      assert.equal(flight.currentSystemID, flight.homeSystemID);
    }
  }
  assert.equal(seen.size, 20, `missing employers: ${registry.EMPLOYERS.filter(row => !seen.has(row.corporationID)).map(row => row.corporationName)}`);
  const audit = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation").auditTerritorialCoverage(state);
  assert.equal(audit.complete, true, JSON.stringify(audit.missing));
  assert.equal(audit.empirePopulation.shipPilots, Object.keys(state.actors).length);
  assert.equal(audit.empirePopulation.industryWorkersIncluded, false);
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    config: { ...require("../src/config"), livingUniverseCorporationStockEnabled: false,
      livingConflictEnabled: false, livingEconomyEnabled: false },
  });
  runtime._testing.setRuntimeStateForTest(state, 1700000000000);
  for (const flight of Object.values(state.flights).filter(row => registry.getEmployer(row.homeCorporationID)?.reserve)) {
    const now = flight.nextTransitionAtMs;
    runtime.machines.tickVirtual(null, runtime.plan.getRouteDefinition(flight.routeID), flight, now);
    assert.equal(flight.phase, "docked");
    assert.match(flight.lastTransitionReason, /reserve-ready/);
    assert.ok(flight.nextTransitionAtMs > now);
  }
});

test("resizing a saved legacy population keeps the legacy roster and its custody", { skip }, () => {
  const plan = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").plan;
  const before = plan.buildPopulationPlan(1000, 1700000000000, { territoryPolicy: { hosting: [], exceptions: [] } });
  assert.ok(Object.values(before.actors).every(actor => !registry.getEmployer(actor.corporationID)));
  const witness = Object.values(before.actors)[0];
  witness.stockReservationID = "existing-custody";
  const grown = plan.reconcilePopulationPlan(before, 2000, 1700000001000).state;
  assert.ok(Object.values(grown.actors).every(actor => !registry.getEmployer(actor.corporationID)));
  assert.equal(grown.corporateTerritories.rules.employerRegistryRevision, undefined);
  assert.equal(grown.actors[witness.actorID]?.stockReservationID, "existing-custody");
});

test("new industry workers belong to their industry's employer without remapping old workers", { skip }, () => {
  const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
  // Seed the way production does: from the authoritative actor population, against the
  // faction industry view (which lists each pirate headquarters as a facility).
  const { actors, stations } = require("./helpers/authoritativeManufacturers").buildNineFactionManufacturers();
  const seedFrom = (state, nowMs) => workforce.seed(state, nowMs, stations, { authoritativeManufacturerActors: actors });
  const state = {};
  seedFrom(state, 1700000000000);
  const workers = Object.values(state.industryPilots);
  assert.ok(workers.length);
  for (const worker of workers) {
    const employer = registry.forSpecialty(worker.factionID, "industry");
    if (employer) assert.equal(worker.corporationID, employer.corporationID);
    assert.equal(workforce.isEligiblePilotEmployer(worker), true);
  }
  const careerCoverage = workforce.auditCareerCoverage(state);
  assert.equal(careerCoverage.required, 9);
  assert.equal(careerCoverage.filled, 9, JSON.stringify(careerCoverage.missing));
  assert.ok(careerCoverage.cells.every(cell => cell.pilots >= 10 && cell.productionSlots > 0));
  const serpentis = careerCoverage.cells.find(cell => cell.factionID === 500020);
  assert.equal(serpentis.pilots, 10);
  // internal-docs/DECISIONS-queue-20261002.md, #257 S2/S3 (owner, 3 Oct):
  // split existing Manufacturers half and half between HQ and the extra factory.
  const serpentisStations = workers.filter(w => w.factionID === 500020)
    .reduce((counts, worker) => {
      counts[worker.stationID] = (counts[worker.stationID] || 0) + 1;
      return counts;
    }, {});
  assert.deepEqual(serpentisStations, { 60012859: 5, 60012862: 5 });
  const snapshot = workers.map(row => [row.pilotID, row.corporationID]);
  seedFrom(state, 1700000001000);
  assert.deepEqual(Object.values(state.industryPilots).map(row => [row.pilotID, row.corporationID]), snapshot);
  assert.equal(workforce.getStatus(state).total, workers.length);
  const old = { industryPilots: { 1: { pilotID: 1, corporationID: 1000002, factionID: 500001 } },
    industryWorkforceEmployerPolicyRevision: 1, industryWorkforceSeededAtMs: 1 };
  workforce.reconcileEmployerPolicy(old);
  assert.equal(old.industryPilots[1].corporationID, 1000002);
  assert.equal(old.empireEmployerRevision, registry.REVISION);
  assert.equal(old.industryWorkforceEmployerPolicyRevision, workforce.EMPLOYER_POLICY_REVISION);
  assert.equal(old.industryPilots[1].employerPolicyGrandfathered, true);
});

test("the legacy no-actor seed leaves a pirate faction with no production-capable owned station unfilled", { skip }, () => {
  const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const affiliations = require("../src/space/npc/ambientTraffic/livingUniverseAffiliations");
  const state = {};
  workforce.seed(state, 1700000000000);
  const rows = Object.values(state.industryPilots);
  const audit = workforce.auditCareerCoverage(state);
  const serpentis = audit.cells.find(cell => cell.factionID === 500020);
  // Serpentis owns only storage and reprocessing stations in the catalog. Nothing
  // is invented for it: the cell reports zero pilots and the audit stays incomplete.
  assert.equal(serpentis.filled, false);
  assert.equal(serpentis.pilots, 0);
  assert.equal(serpentis.productionSlots, 0);
  assert.equal(serpentis.corporationID, 1000135);
  assert.deepEqual(audit.missing.map(cell => cell.factionID), [500020]);
  assert.equal(audit.complete, false);
  assert.equal(rows.filter(row => row.factionID === 500020 || row.corporationID === 1000135 ||
    row.canonicalEmployerFactionID === 500020).length, 0, "no synthetic Serpentis rows");
  // Regression: a Serpentis row once landed at 60012247, an Archangels (Angel Cartel)
  // hub, because the owner's corporation was missing from the affiliation table and
  // the system's faction stood in for it. Every row must sit at a station whose
  // owner belongs to the row's own faction, and no Serpentis row may sit at a
  // station another faction's corporation owns.
  const byID = new Map(catalog.STATIONS.map(station => [Number(station.stationID), station]));
  assert.equal(affiliations.getStationFactionID(byID.get(60012247)), 500011, "60012247 is Angel Cartel");
  for (const row of rows) {
    const station = byID.get(Number(row.stationID));
    assert.ok(station, `${row.pilotID} sits at a catalog station`);
    const employer = affiliations.getCorporationAffiliation(row.corporationID);
    // Some empire stations belong to NPC corporations the affiliation table does not
    // list; the seed falls back to the catalog's own faction for those, so does this.
    assert.equal(affiliations.getStationFactionID(station) || station.factionID, employer.factionID,
      `${row.pilotID} works for corporation ${row.corporationID} (faction ${employer.factionID}) at ${row.stationID}, owned by corporation ${station.corporationID}`);
  }
});
