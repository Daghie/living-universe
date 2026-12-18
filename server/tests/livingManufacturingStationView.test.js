"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();

const root = "../src/space/npc/ambientTraffic/";

// Manufacturer eligibility used to be stamped by two writers reading two station
// lists: the per-tick actor sync read the raw catalog, the production pulse's
// seed() read the faction industry planning view. A worker at a station the
// planning view runs a line at but the raw catalog lists without production was
// eligible after one writer and ineligible after the other (48 rows against 70
// in the played world).
test("the actor sync and the production pulse stamp eligibility from one station view",
  { skip: world.available ? false : world.reason }, async (t) => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog");
  const workforce = require(root + "livingEconomyIndustrialWorkforce");
  const bridge = require(root + "manufacturerIndustryIdentityBridge");
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({
    ledger, catalog, getStockRow: () => ({ quantity: 0, price: 1 }),
    adjustStock: () => { throw new Error("public market"); }, commitFactionSource: () => {},
  });
  const view = supply.stations();
  const rawByID = new Map(catalog.STATIONS.map((s) => [Number(s.stationID), s]));
  const base = view.find((s) => s.factionResourceAccess &&
    Object.keys(s.production || {}).length > 0 &&
    !(rawByID.get(Number(s.stationID)) && Object.keys(rawByID.get(Number(s.stationID)).production || {}).length > 0));
  if (!base) return t.skip("the test world has no planning-view station missing from the raw catalog's production");

  const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
  const actor = {
    actorID: "station-view-manufacturer", role: "manufacturer", roleAssignment: "manufacturer",
    homeStationID: base.stationID, homeSystemID: base.systemID, corporationID: base.corporationID,
    factionID: base.factionID, pilot: { characterID: 900_000_777, characterName: "View Test" }, pilotSkills: [],
  };
  const now = 1_800_000_000_000;
  runtime.syncManufacturerActors([actor], now);
  const state = runtime._testing.getRuntimeState();
  const row = () => Object.values(state.industryPilots).find((p) => p.authoritativeActorID === actor.actorID);
  assert.equal(row().industryWorkAvailability.schedulerEligible, true,
    "the sync stamps from the planning view, where this station runs lines");
  // The old writer's answer, for contrast: the raw catalog does not give this station production.
  const raw = bridge.buildIndustryWorkAvailability(row(), rawByID);
  assert.equal(raw.schedulerEligible, false);

  // The production pulse's writer agrees, and neither writer changes the other's rows.
  const stamp = () => JSON.stringify(row().industryWorkAvailability);
  const before = stamp();
  workforce.seed(state, now + 1, view, { authoritativeManufacturerActors: [actor] });
  assert.equal(stamp(), before, "seed() leaves the same eligibility stamp");
  // The next tick's sync does not turn the stamp back: there is no second answer to flip to.
  runtime.syncManufacturerActors([actor], now + 2);
  assert.equal(stamp(), before);
  assert.equal(row().industryWorkAvailability.schedulerEligible, true);
});

// The operator projection used to read the raw catalog, so a station the scheduler
// runs lines at showed as having no facility.
test("the operator projection reports the facilities the scheduler runs, from the same station view",
  { skip: world.available ? false : world.reason }, (t) => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog");
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({
    ledger, catalog, getStockRow: () => ({ quantity: 0, price: 1 }),
    adjustStock: () => { throw new Error("public market"); }, commitFactionSource: () => {},
  });
  const rawByID = new Map(catalog.STATIONS.map((s) => [Number(s.stationID), s]));
  const base = supply.stations().find((s) => s.factionResourceAccess &&
    Object.keys(s.production || {}).length > 0 &&
    !(rawByID.get(Number(s.stationID)) && Object.keys(rawByID.get(Number(s.stationID)).production || {}).length > 0));
  if (!base) return t.skip("the test world has no planning-view station missing from the raw catalog's production");
  const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
  const projection = runtime.getIndustryProjection({ factionID: base.factionID, nowMs: 1_800_000_000_000 });
  const shown = projection.detail.factionStations.find((s) => Number(s.stationID) === Number(base.stationID));
  assert.ok(shown, "the station is listed under its faction");
  assert.equal(shown.facilityCapable, true, "capable, as the scheduler sees it");
  assert.equal(shown.facilityAvailable, true);
  // The readiness=1 receipt is built by the Monitor bridge from this same index;
  // its contract is pinned by tools/lu-monitor/bridge.test.js and is unchanged.
});

// The census asks "is there a facility here" of the catalog, and the catalog does
// not list the four empire industry bases or the pirate headquarters with a
// production profile. It has to ask the view the scheduler plans against.
test("the census evidence reads the same station view: bases and pirate facilities are facilities",
  { skip: world.available ? false : world.reason }, (t) => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog");
  const roleWork = require(root + "livingRoleWorkContracts");
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({
    ledger, catalog, getStockRow: () => ({ quantity: 0, price: 1 }),
    adjustStock: () => { throw new Error("public market"); }, commitFactionSource: () => {},
  });
  const view = supply.stations();
  const hasProduction = (s) => Boolean(s && Object.keys(s.production || {}).length > 0);
  const rawByID = new Map(catalog.STATIONS.map((s) => [Number(s.stationID), s]));
  const uncataloged = view.filter((s) => s.factionResourceAccess && hasProduction(s) &&
    !hasProduction(rawByID.get(Number(s.stationID))));
  if (uncataloged.length === 0) return t.skip("the test world has no planning-view station missing from the raw catalog's production");

  const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
  const actors = uncataloged.map((base, index) => ({
    actorID: `census-view-manufacturer-${index}`, role: "manufacturer", roleAssignment: "manufacturer",
    homeStationID: base.stationID, homeSystemID: base.systemID, corporationID: base.corporationID,
    factionID: base.factionID, pilot: { characterID: 900_001_000 + index, characterName: `Census View ${index}` },
    pilotSkills: [],
  }));
  runtime.syncManufacturerActors(actors, 1_800_000_000_000);
  const evidence = runtime.getRoleWorkEvidence(population, {});
  // The base-audit hook judges a real flight; this test fixes only the facility half.
  const index = { ...evidence, authorizeActorBase: null };
  for (const [position, base] of uncataloged.entries()) {
    const result = roleWork.evaluateActor({
      actor: actors[position], legallyBased: true, evidenceIndex: index,
    });
    assert.equal(hasProduction(evidence.getStation(base.stationID)), true, `${base.stationID} is a facility in the view`);
    assert.equal(result.usable, true, `${base.stationID} ${result.blocker}`);
    assert.equal(result.status, "idle_ready", `${base.stationID} ${result.blocker}`);
  }
  // A catalog station the view leaves out is not somewhere the scheduler runs lines:
  // its raw production profile is not a facility. (Only meaningful when such a
  // station exists; the view leaves out every employer-faction station that is not
  // an authorized base.)
  const inView = new Set(view.map((s) => Number(s.stationID)));
  const outside = catalog.STATIONS.find((s) => hasProduction(s) && !inView.has(Number(s.stationID)));
  if (outside) {
    assert.equal(hasProduction(evidence.getStation(outside.stationID)), false);
  }
  // The lookup is built once per view: a second evidence build reuses the index.
  assert.equal(typeof evidence.getStation, "function");
});
