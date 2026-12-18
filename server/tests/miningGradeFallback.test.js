"use strict";
require("./helpers/testEnv")();
// b35: empire deep ores now ship ON; this file pins the OFF state it was written for.
require("../src/config").livingEconomyEmpireDeepOresEnabled = false;
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const { PHASE, createMiningMissionAuthority } = require("../src/_secondary/miningMissions/miningMissionAuthority");
const { baseGradeFor } = require("../src/_secondary/oreGradeFallback");

// Owner decision D, 24 Oct 2026: a grade nobody can find is mined as the plain grade of the same ore.
const BRIMFUL_ZEOLITES = 46280, ZEOLITES = 45490, GLISTENING_ZEOLITES = 46281, VELDSPAR = 1230, VELDSPAR_III = 17471;
const ARKONOR = 22, ARKONOR_III = 17426;

function setup({ present = [], factionID = 0, mineralTypeID = 0, requestedUnits = 100, refiningProfile, mineralForDemand } = {}) {
  const missions = new Map(), claims = [];
  const store = { listMissions: () => [...missions.values()].map(m => structuredClone(m)),
    getMission: id => missions.has(String(id)) ? structuredClone(missions.get(String(id))) : null,
    saveMission: m => { missions.set(String(m.missionID), structuredClone(m)); return { success: true }; },
    removeMission: id => missions.delete(String(id)), pruneClosedMissions: () => 0,
    listDemands: () => [], saveDemand: () => ({ success: true }), removeDemand: () => true, flush: () => ({ success: true }) };
  const fleet = { listMinableSystems: () => [{ systemID: 30_000_140, routeID: "mining_a", resourceFamily: "ore" }],
    beltCarriesType: (_route, typeID) => present.includes(typeID),
    claimMiner: request => { claims.push(request); return { success: true, data: { flightID: "flight-1" } }; },
    releaseMiner: () => ({ success: true }), reportMiner: id => id ? { success: true, data: {} } : { success: false } };
  const authority = createMiningMissionAuthority({ store, minerFleet: fleet, now: () => 1000,
    resourceIntelligence: { systemsForAsteroidType: () => [30_000_140] },
    typeName: id => `type-${id}`, refiningProfile, mineralForDemand });
  const order = typeID => authority.requestMission({ typeID, typeName: "Brimful", reason: "manufacturing-material-requirement",
    requestedUnits, mineralTypeID, factionID, nowMs: 1000 }).data.missionID;
  const run = id => { for (const now of [2000, 3000, 4000]) authority.tick({ nowMs: now }); return store.getMission(id); };
  return { order, run, claims, store, authority };
}

test("an enhanced moon grade that no belt carries is mined as the plain grade of the same ore", () => {
  const f = setup({ present: [ZEOLITES] }), mission = f.run(f.order(BRIMFUL_ZEOLITES));
  assert.equal(mission.typeID, ZEOLITES);
  // Owner's 19:30 decision also retains the original quantity for the board.
  assert.deepEqual(mission.gradeFallback, { fromTypeID: BRIMFUL_ZEOLITES, fromTypeName: "Brimful", requestedUnits: 100 });
  assert.equal(f.claims.length, 1); assert.equal(f.claims[0].typeID, ZEOLITES);
  assert.equal(mission.phase, PHASE.ASSIGNED);
});

test("the richest moon grade and III-Grade ore also fall back to their plain grade", () => {
  assert.equal(baseGradeFor(GLISTENING_ZEOLITES), ZEOLITES);
  assert.equal(baseGradeFor(VELDSPAR_III), VELDSPAR);
  const f = setup({ present: [VELDSPAR] }), mission = f.run(f.order(VELDSPAR_III));
  assert.equal(mission.typeID, VELDSPAR); assert.equal(f.claims[0].typeID, VELDSPAR);
});

test("a requested grade that can be found is never replaced", () => {
  const f = setup({ present: [BRIMFUL_ZEOLITES, ZEOLITES] }), mission = f.run(f.order(BRIMFUL_ZEOLITES));
  assert.equal(mission.typeID, BRIMFUL_ZEOLITES); assert.equal(mission.gradeFallback, undefined);
});

test("a plain grade has no fallback and an unfindable one still fails clearly", () => {
  assert.equal(baseGradeFor(ZEOLITES), null); assert.equal(baseGradeFor(VELDSPAR), null); assert.equal(baseGradeFor(1), null);
  const f = setup({ present: [] }), mission = f.run(f.order(BRIMFUL_ZEOLITES));
  assert.equal(mission.phase, PHASE.FAILED); assert.equal(mission.lastError, "NO_REACHABLE_CANDIDATE_SYSTEM");
  assert.equal(f.claims.length, 0);
});

test("the fallback never grants an ore the faction may not mine", () => {
  assert.equal(baseGradeFor(ARKONOR_III, 500001), null, "deep ore stays closed to the empires");
  assert.equal(baseGradeFor(ARKONOR_III, 500010), ARKONOR);
});

// Deliberately different coproduct ratios: sizing must follow the shortage,
// rather than assuming every mineral has the same grade bonus.
const refiningProfile = id => ({ portionSize: 100, materials: [
  { materialTypeID: 35, quantity: id === BRIMFUL_ZEOLITES ? 900 : 100 },
  { materialTypeID: 34, quantity: id === BRIMFUL_ZEOLITES ? 115 : 100 },
] });

test("plain-grade units cover the original shortage mineral in whole refining portions", () => {
  const f = setup({ present: [ZEOLITES], mineralTypeID: 34, requestedUnits: 600, refiningProfile });
  const mission = f.run(f.order(BRIMFUL_ZEOLITES));
  assert.equal(mission.mineralTypeID, 34, "the shortage mineral survives mission creation");
  assert.equal(mission.requestedUnits, 700, "600 Brimful gives 690 Tritanium; 700 plain gives 700");
  assert.equal(f.claims[0].requestedUnits, 700);
  assert.deepEqual(mission.gradeFallback, { fromTypeID: BRIMFUL_ZEOLITES, fromTypeName: "Brimful", requestedUnits: 600 });
  // Saved missions resume without multiplying the fallback quantity again.
  f.authority.resume();
  assert.equal(f.run(mission.missionID).requestedUnits, 700);
});

test("a tiny rare-grade order still asks for enough whole plain-grade portions", () => {
  const f = setup({ present: [ZEOLITES], mineralTypeID: 34, refiningProfile });
  const mission = f.run(f.order(BRIMFUL_ZEOLITES));
  assert.equal(mission.requestedUnits, 200, "100 plain would refine to less than 100 Brimful");
});

test("an order saved before shortage minerals were stored recovers the mineral from its existing demand once", () => {
  const lookups = [];
  const f = setup({ present: [ZEOLITES], requestedUnits: 600, refiningProfile,
    mineralForDemand: id => { lookups.push(id); return id === "saved-shortage" ? 34 : 0; } });
  const id = f.order(BRIMFUL_ZEOLITES), before = f.store.getMission(id);
  delete before.mineralTypeID;
  before.demandID = "saved-shortage";
  f.store.saveMission(before);
  f.authority.resume();
  const mission = f.run(id);
  assert.equal(mission.requestedUnits, 700);
  assert.equal(mission.mineralTypeID, 34);
  assert.deepEqual(lookups, ["saved-shortage"], "only a legacy fallback looks up its open demand");
});

test("fallback keeps prior delivery credit and covers only the missing mineral, including unrefinable remnants", () => {
  const f = setup({ present: [ZEOLITES], mineralTypeID: 34, requestedUnits: 600, refiningProfile });
  const id = f.order(BRIMFUL_ZEOLITES), before = f.store.getMission(id);
  before.deliveredUnits = 275;
  f.store.saveMission(before);
  const mission = f.run(id);
  assert.equal(mission.deliveredUnits, 275, "ore already credited is neither erased nor invented");
  assert.equal(mission.requestedUnits, 775, "200 refinable Brimful yields 230; another 500 plain covers the original 690");
  assert.equal(f.claims[0].requestedUnits, 500, "the wing is asked only for the remaining plain ore");
  assert.equal(mission.gradeFallback.requestedUnits, 600);
});

test("a mineral-backed fallback with missing yields leaves the original order intact", () => {
  const f = setup({ present: [ZEOLITES], mineralTypeID: 34, refiningProfile: () => null });
  const mission = f.run(f.order(BRIMFUL_ZEOLITES));
  assert.equal(mission.typeID, BRIMFUL_ZEOLITES);
  assert.equal(mission.requestedUnits, 100);
  assert.equal(mission.gradeFallback, undefined);
  assert.equal(f.claims.length, 0);
});

test("native moon and ordinary ore yields size a fallback without losing its shortage mineral", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const native = require("../src/modApi").reprocessingStaticData;
  for (const [rare, plain] of [[BRIMFUL_ZEOLITES, ZEOLITES], [GLISTENING_ZEOLITES, ZEOLITES], [VELDSPAR_III, VELDSPAR]]) {
    const from = native.getReprocessingProfile(rare), to = native.getReprocessingProfile(plain);
    assert.ok(from && to, "both native refining profiles are present");
    for (const mineral of from.materials) {
      const baseOutput = to.materials.find(row => row.materialTypeID === mineral.materialTypeID)?.quantity;
      assert.ok(baseOutput > 0);
      const f = setup({ present: [plain], requestedUnits: 600, mineralTypeID: mineral.materialTypeID,
        refiningProfile: id => native.getReprocessingProfile(id) });
      const mission = f.run(f.order(rare));
      assert.equal(mission.typeID, plain);
      assert.equal(mission.requestedUnits % to.portionSize, 0);
      const originalYield = 600 / from.portionSize * mineral.quantity;
      const actualYield = mission.requestedUnits / to.portionSize * baseOutput;
      assert.ok(actualYield >= originalYield, `${rare} -> ${plain} must still cover ${mineral.materialTypeID}`);
      assert.ok(actualYield - baseOutput < originalYield, "one fewer plain portion would leave the shortage uncovered");
      assert.equal(mission.gradeFallback.requestedUnits, 600);
    }
  }
});

test("the economy demand pump carries its shortage mineral into the fallback mission", t => {
  const engine = require("../src/modApi"), module = require("../src/_secondary/miningMissions/miningMissionAuthority");
  const f = setup({ present: [ZEOLITES], refiningProfile });
  let bootstrap;
  t.mock.method(module, "createMiningMissionAuthority", dependencies => { bootstrap = dependencies; return f.authority; });
  const service = require("../src/_secondary/miningMissions/server");
  service.stop();
  t.after(() => service.stop());
  const demand = { demandID: "mineral-shortage", oreTypeID: BRIMFUL_ZEOLITES, oreTypeName: "Brimful Zeolites",
    mineralTypeID: 34, requestedUnits: 600, reason: "manufacturing-material-requirement" };
  const config = require("../src/config"), previous = config.livingEconomyEnabled;
  config.livingEconomyEnabled = true;
  t.after(() => { config.livingEconomyEnabled = previous; });
  const economy = engine.livingEconomyRuntime.getDefaultLivingEconomyRuntime();
  t.mock.method(economy, "listOpenMiningDemands", () => [demand]);
  const updates = [];
  t.mock.method(economy, "resolveMiningDemands", rows => updates.push(...rows));
  assert.deepEqual(service._testing.pumpEconomyDemands(1000), { claimed: 1, closed: 0 });
  assert.equal(bootstrap.mineralForDemand(demand.demandID), 34, "legacy missions use the same demand's mineral");
  const mission = f.run(updates[0].patch.missionID);
  assert.equal(mission.mineralTypeID, 34);
  assert.equal(mission.requestedUnits, 700);
  assert.equal(mission.gradeFallback.fromTypeName, "Brimful Zeolites");
});
