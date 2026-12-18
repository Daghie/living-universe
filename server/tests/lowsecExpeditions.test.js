"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
// b35: empire deep ores now ship ON; this file pins the OFF state it was written for.
require("../src/config").livingEconomyEmpireDeepOresEnabled = false;
const { createExpeditions } = require("../src/space/npc/ambientTraffic/livingLowsecExpeditions");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const { routesFor } = require("../src/space/npc/ambientTraffic/livingLowsecDeployments");
const kernel = require("../src/space/npc/ambientTraffic/livingRoamingKernel");

test("an unavailable escort never prepares asteroid resources", () => {
  const f = fixture();
  delete f.state.flights.escort;
  let prepared = 0;
  f.dependencies.site = () => { prepared++; return { systemID: 3, anchorID: 300 }; };
  assert.equal(f.claim().success, false);
  assert.equal(prepared, 0);
});

test("incompatible stored crystals cannot prepare a moon deposit or launch a trip", () => {
  const f = fixture(); let prepared = 0;
  f.dependencies.compatible = () => false;
  f.dependencies.site = () => { prepared++; return { systemID: 3, anchorID: 300 }; };
  assert.equal(f.operations.claim({ missionID: "moon", corporationID: 10, typeID: 45510,
    systemID: 3, requestedUnits: 100, nowMs: 1 }).success, false);
  assert.equal(prepared, 0);
  assert.equal(f.state.flights.miner.missionJourney, undefined);
  assert.equal(f.state.flights.escort.missionJourney, undefined);
});

test("moon dispatch passes the actual ore and bounded reach to the route authority", () => {
  const f = fixture(); let args;
  f.dependencies.plan = (...values) => { args = values; return [1, 2, 3]; };
  assert.equal(f.operations.claim({ missionID: "moon", corporationID: 10, typeID: 45510,
    systemID: 3, requestedUnits: 100, maxJumps: 32, nowMs: 1 }).success, true);
  assert.equal(args[4], 32); assert.equal(args[5], 45510);
  assert.equal(f.state.flights.miner.lowsecExpedition.typeID, 45510);
});

function fixture() {
  let state = { flights: {}, corporateTerritories: { corporations: [
    { corporationID: 10, factionID: 500003, specialty: "mining" },
    { corporationID: 20, factionID: 500003, specialty: "security" },
  ] } };
  for (const [flightID, family, homeCorporationID] of [["miner", "miner", 10], ["escort", "escort", 20]]) {
    state.flights[flightID] = { flightID, family, homeCorporationID, rung: 3, tier: "experienced", phase: "docked", currentSystemID: 1,
      operationalBaseStationID: 100, actorIDs: [flightID + ":pilot"], routeID: "home", currentNodeIndex: 0, direction: 1 };
  }
  const anchor = (systemID, itemID = systemID * 100) => ({ itemID, kind: "station", position: { x: systemID * 1000000, y: 0, z: 0 } });
  const pathTo = (source, target) => Array.from({ length: Math.abs(target - source) + 1 }, (_, i) => source + i * Math.sign(target - source));
  let supplied = true, remaining = 100, credits = 0, refuseDeposit = false;
  const receipts = new Set();
  const journeys = createMissionJourneys({
    getFlight: id => state.flights[id], getRoute: () => ({ systemIDs: [1] }), getSpaceRuntime: () => ({}),
    getPath: pathTo, getGate: (a, b) => Math.abs(a - b) === 1 ? anchor(a, a * 10 + b) : null,
    getAnchor: (system, id) => anchor(system, id), getHomeAnchor: () => anchor(1),
    getOrigin: () => anchor(1), liveOrigin: () => null, sync() {}, mark() {}, schedule() {}, capture() {}, detachRoaming() {},
    cleanup(f) { f.materialized = false; }, pinned: () => false, observed: () => false,
    estimate: () => 1000, transitMs: () => 1000, resume() {},
  });
  const dependencies = { state: () => state, world: {}, plan: (_w, _f, home, target) => pathTo(home, target), journeys,
    site: systemID => ({ systemID, anchorID: 300, dutyAnchorID: 300 }), mark() {},
    supplied: () => supplied, holdUnits: f => f.hold || 0, clearCargo: f => { f.hold = 0; },
    workDurationMs: () => 1000,
    beginMining(f) { f.miningManifest = { ore: [], completedAtMs: 0 }; },
    mine(f, _site, now, done, context = {}) {
      if (!done) { context.unchanged = true; return false; }   // as the real port: nothing written
      if (!f.miningManifest.completedAtMs) {
        f.hold = remaining; remaining = 0;
        f.miningManifest.ore = [{ typeID: 1229, quantity: f.hold }];
        f.miningManifest.completedAtMs = now;
      }
      return true;
    },
    deposit(f, station) {
      assert.equal(f.currentSystemID, 1); assert.equal(station, 100);
      if (refuseDeposit) return false;
      if (!receipts.has(f.lowsecExpedition.ownerID)) { receipts.add(f.lowsecExpedition.ownerID); credits += f.hold; }
      return true;
    },
  };
  let operations = createExpeditions(dependencies);
  return { get state() { return state; }, get operations() { return operations; }, journeys,
    dependencies,
    claim: () => operations.claim({ missionID: "mission", systemID: 3, corporationID: 10, typeID: 1229, requestedUnits: 100, nowMs: 1 }),
    tick(now) { for (const f of Object.values(state.flights)) journeys.tick({}, f, now); operations.tick(now); },
    get credits() { return credits; }, get remaining() { return remaining; },
    supply(value) { supplied = value; }, refuse(value) { refuseDeposit = value; },
    restart(now) { state = JSON.parse(JSON.stringify(state)); operations = createExpeditions(dependencies);
      Object.values(state.flights).forEach(f => journeys.recover(f, now)); },
  };
}

test("only tier 3 and tier 4 miners may claim an escorted lowsec request expedition", () => {
  // Owner #298, 7 October 2026: specialists are eligible as well as experienced wings.
  for (const [rung, tier] of [[1, "entry"], [2, "competent"], [5, "specialist"], [0, ""]]) {
    const f = fixture();
    Object.assign(f.state.flights.miner, { rung, tier });
    assert.equal(f.claim().success, false, `rung ${rung} must stay home`);
    assert.equal(f.state.flights.escort.missionJourney, undefined);
  }
  assert.equal(fixture().claim().success, true);
  const legacy = fixture();
  delete legacy.state.flights.miner.rung;
  assert.equal(legacy.claim().success, true, "older tier 3 saves retain eligibility");
  const specialist = fixture();
  Object.assign(specialist.state.flights.miner, { rung: 4, tier: "specialist" });
  assert.equal(specialist.claim().success, true);
  delete specialist.state.flights.miner.rung;
  assert.equal(specialist.claim().success, true, "a saved specialist keeps its existing claim");
});

test("site discovery does no world work when the corporation has no eligible request miner", () => {
  const f = fixture();
  f.state.flights.miner.rung = 2;
  const { createExpeditionRuntime } = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionRuntime");
  const world = new Proxy({}, { get() { assert.fail("ineligible miners must not query the world"); } });
  const runtime = createExpeditionRuntime({ ...f.dependencies, world });
  assert.deepEqual(runtime.listSites(1229, 10), []);
});

test("four expeditions from another faction do not block this faction's miners", () => {
  const f = fixture();
  for (let i = 0; i < 4; i++) f.state.flights[`busy-${i}`] = {
    family: "miner", lowsecExpedition: { ownerID: `other-${i}`, factionID: 500001, status: "outbound" },
  };
  assert.equal(f.claim().success, true);
});

test("the eight-expedition limit remains per faction and observes released trips", () => {
  const config = require("../src/config");
  const previous = config.livingEconomyLowsecIdleExpeditions;
  config.livingEconomyLowsecIdleExpeditions = 4;
  try {
    const f = fixture();
    for (let i = 0; i < 8; i++) f.state.flights[`busy-${i}`] = {
      family: "miner", lowsecExpedition: { ownerID: `other-${i}`, factionID: 500003, status: "returning" },
    };
    assert.equal(f.claim().errorMsg, "EXPEDITION_LIMIT");
    f.state.flights["busy-0"].lowsecExpedition.status = "complete";
    assert.equal(f.claim().success, true);
  } finally {
    config.livingEconomyLowsecIdleExpeditions = previous;
  }
});

test("saved expeditions on other tiers return without erasing a gate crossing", () => {
  const f = fixture();
  f.claim(); f.tick(1); f.tick(1001);
  f.state.flights.miner.rung = 2;
  f.tick(1501);
  assert.equal(f.state.flights.miner.lowsecExpedition.returnReason, "miner-tier-not-allowed");
  assert.equal(f.state.flights.miner.currentSystemID, 2);
  for (let now = 2001; now <= 10001; now += 1000) f.tick(now);
  assert.equal(f.state.flights.miner.currentSystemID, 1);
  assert.equal(f.state.flights.escort.currentSystemID, 1);
});

test("one claim scans the flight table and builds the corporation index once", () => {
  const f = fixture();
  delete f.state.flights.escort;
  for (let i = 0; i < 200; i++) f.state.flights[`miner-${i}`] = {
    ...f.state.flights.miner, flightID: `miner-${i}`,
  };
  for (let i = 0; i < 1500; i++) f.state.flights[`unrelated-${i}`] = { family: "hauler" };
  let scans = 0, corporationReads = 0;
  f.state.flights = new Proxy(f.state.flights, { ownKeys(target) { scans++; return Reflect.ownKeys(target); } });
  for (let i = 0; i < 30; i++) f.state.corporateTerritories.corporations.push({
    get corporationID() { corporationReads++; return 100 + i; }, bases: [],
  });
  assert.equal(f.claim().success, false);
  assert.equal(scans, 1);
  assert.equal(corporationReads, 30);
  // No long-lived cache: the next claim sees an escort becoming available.
  f.state.flights.escort = { flightID: "escort", family: "escort", phase: "docked",
    homeCorporationID: 20, currentSystemID: 1, operationalBaseStationID: 100, actorIDs: ["escort:pilot"] };
  assert.equal(f.claim().success, true);
});

test("an occupied destination is prepared once, not once per eligible miner", () => {
  const f = fixture();
  for (let i = 0; i < 200; i++) f.state.flights[`miner-${i}`] = {
    ...f.state.flights.miner, flightID: `miner-${i}`,
  };
  f.state.flights.busy = { family: "miner", lowsecExpedition: {
    ownerID: "other", factionID: 500003, status: "mining", site: { systemID: 3, anchorID: 300 },
  } };
  let prepared = 0;
  f.dependencies.site = () => { prepared++; return { systemID: 3, anchorID: 300 }; };
  assert.equal(f.claim().success, false);
  assert.equal(prepared, 1);
});

test("a supplied miner and escort cross each gate, mine once and credit only at home across restart", () => {
  const f = fixture(); assert.equal(f.claim().success, true);
  f.tick(1); f.tick(1001);
  assert.equal(f.state.flights.miner.currentSystemID, 2);
  assert.equal(f.state.flights.escort.currentSystemID, 2);
  f.restart(1501); f.tick(1999);
  assert.equal(f.state.flights.miner.currentSystemID, 2);
  for (const now of [2001, 3001, 4001, 5001, 6001]) f.tick(now);
  assert.equal(f.remaining, 0); assert.equal(f.credits, 0);
  assert.equal(f.state.flights.miner.hold, 100);
  f.restart(6002);
  for (let now = 7001; now <= 14001; now += 1000) f.tick(now);
  assert.equal(f.credits, 100);
  assert.equal(f.state.flights.miner.currentSystemID, 1);
  assert.equal(f.state.flights.escort.currentSystemID, 1);
  assert.equal(f.operations.report("miner").data.deliveredUnits, 100);
  f.restart(15001); f.tick(16001); assert.equal(f.credits, 100);
});

test("a tier 4 pirate miner travels, mines and deposits without an escort or mission gate", () => {
  const f = fixture();
  delete f.state.flights.escort;
  const miner = f.state.flights.miner;
  Object.assign(miner, { rung: 4, pirateMining: { resource: "ore" } });
  f.dependencies.enabled = () => false;
  const dispatch = require("../src/_secondary/pirateMining").createPirateMining({ ...f.dependencies,
    destinations: () => [{ systemID: 3, systemIDs: [1, 2, 3] }],
    site: () => ({ systemID: 3, anchorID: 300, dutyAnchorID: 300 }),
  });
  dispatch(1);
  assert.equal(miner.lowsecExpedition.pirate, true);
  assert.equal(miner.lowsecExpedition.escortFlightID, null);
  for (let now = 1; now <= 14001; now += 1000) f.tick(now);
  assert.equal(f.credits, 100);
  assert.equal(miner.currentSystemID, 1);
  assert.equal(miner.lowsecExpedition.status, "complete");
  assert.equal(miner.lowsecExpedition.deliveredUnits, 100);
  f.restart(15001); f.tick(16001);
  assert.equal(f.credits, 100);
});

test("a proactive pirate supply convoy needs no factory request and conserves its real return across restart", () => {
  const f = fixture();
  Object.assign(f.state.flights.miner, { homeFactionID: 500020, rung: 4, pirateMining: { resource: "ore" } });
  f.state.flights.escort.homeFactionID = 500020;
  const dispatch = () => require("../src/_secondary/pirateMining").createPirateMining({ ...f.dependencies,
    // Owner #263 (3 October 2026): supplied trips use a fitted cargo dwell.
    // Keep this fixture's millisecond-scale clock explicit on that new seam.
    supplyWorkDuration: () => f.dependencies.workDurationMs(),
    destinations: () => [{ systemID: 2, systemIDs: [1, 2] }],
    site: systemID => ({ systemID, anchorID: systemID * 100, typeID: 19 }),
    supplyTargets: () => new Map([[10, [{ systemID: 3, systemIDs: [1, 2, 3], typeID: 19,
      requestedUnits: 100, requiresEscort: true, proactive: true }]]]),
  });
  dispatch()(1);
  assert.equal(f.state.flights.miner.lowsecExpedition.proactive, true);
  assert.equal(f.state.flights.miner.lowsecExpedition.escortFlightID, "escort");
  f.restart(2);
  dispatch()(3);
  assert.equal(f.state.flights.miner.lowsecExpedition.ownerID, "pirate-mining:miner:1", "restart does not claim a second trip");
  for (let now = 1000; now <= 30000; now += 1000) f.tick(now);
  assert.equal(f.state.flights.miner.lowsecExpedition.status, "complete");
  assert.equal(f.credits, 100); assert.equal(f.remaining, 0);
  f.restart(31000); f.tick(32000);
  assert.equal(f.credits, 100, "a completed return never pays or credits twice");
});

test("finite supplies and an available escort are required; competing missions cannot take either flight", () => {
  const f = fixture(); f.supply(false); assert.equal(f.claim().success, false);
  f.supply(true); f.state.flights.escort.freightJobID = "owned";
  assert.equal(f.claim().success, false); delete f.state.flights.escort.freightJobID;
  assert.equal(f.claim().success, true);
  assert.equal(f.operations.claim({ missionID: "other", systemID: 3, typeID: 1229, nowMs: 2 }).success, false);
  assert.equal(f.claim().data.flightID, "miner");
});

test("cancelled gate travel finishes its crossing and returns both pilots", () => {
  const f = fixture(); f.claim(); f.tick(1); f.tick(1001);
  f.operations.release("miner", "mission", 1500); f.tick(1999);
  assert.equal(f.state.flights.miner.currentSystemID, 2);
  for (let now = 2001; now <= 10001; now += 1000) f.tick(now);
  assert.equal(f.state.flights.miner.currentSystemID, 1);
  assert.equal(f.state.flights.escort.currentSystemID, 1);
  assert.equal(f.credits, 0); assert.equal(f.remaining, 100);
});

test("an escort holds its assignment until the returning miners can leave its grid", () => {
  const f = fixture();
  f.claim();
  for (const now of [1, 1001, 2001, 3001, 4001, 5001]) f.tick(now);
  const miner = f.state.flights.miner, escort = f.state.flights.escort;
  assert.equal(miner.lowsecExpedition.status, "mining");
  let canLeave = false, defenses = 0;
  f.dependencies.escortMayDepart = () => canLeave;
  f.dependencies.defend = () => { defenses++; };
  f.operations.tick(6001);
  assert.equal(miner.lowsecExpedition.status, "returning");
  assert.equal(escort.missionJourney.pending, undefined, "no return warp while miners remain pinned on grid");
  f.operations.tick(7001);
  assert.equal(escort.missionJourney.pending, undefined);
  assert.equal(defenses, 2, "the rear guard still defends during the miner's departure");
  canLeave = true;
  f.operations.tick(8001);
  assert.equal(escort.missionJourney.pending.returning, true);
});

test("pirate assignment separates nullsec deployment from lowsec work and returns to its berth", () => {
  const authority = { revision: 1, graph: new Map([[1, [2, 9]], [2, [1, 3]], [3, [2, 4]], [4, [3]], [9, [1, 4]]]),
    classify: id => id === 9 ? "highsec" : id < 3 ? "nullsec" : "lowsec",
    corridors: [{ corridorID: "warzone", pirateFactionKey: "guristas", homeSystemIDs: [1],
      admitted: [{ systemID: 3 }, { systemID: 4 }], limits: { maxStagingJumps: 4 } }] };
  const rows = routesFor(authority, { pirateFactionKey: "guristas" }, { stationID: 100, solarSystemID: 1 });
  assert.deepEqual(rows[1].systemIDs, [1, 2, 3, 4, 3, 2, 1]);
  assert.deepEqual(rows[1].deploymentSystemIDs, [1, 2, 3]);
  assert.deepEqual(rows[1].workSystemIDs, [3, 4]);
  assert.deepEqual(rows[1].endpointStationIDs, [100, 100]);
  assert.equal(rows.some(r => r.systemIDs.includes(9)), false);
});

test("a camp stays on the allowed side in both directions and work excludes the commute", () => {
  for (const directionPolicy of ["forward", "reverse"]) {
    const state = kernel.createState({ seed: 1 });
    kernel.upsertTaskGroup(state, { groupID: "pirate", directionPolicy, engagementRole: "aggressor",
      route: { routeID: "roundtrip", systemIDs: [1, 2, 3, 2, 1], gateIDs: [12, 23, 32, 21], reverseGateIDs: [21, 32, 23, 12] },
      timing: Object.fromEntries(["initialDelay", "dwell", "camp", "transit", "cooldown"].map(k => [k, { minMs: 10, maxMs: 10 }])),
      campPolicy: { enabled: true, probability: 1, systemIDs: [3],
        locations: [{ systemID: 3, gateID: 39, gateToSystemID: 9 }] },
      metadata: { offensiveSystemIDs: [3], nullsecSystemIDs: [1, 2] } }, 1);
    let camps = 0;
    for (let now = 1; now < 300; now++) {
      kernel.tick(state, now);
      const group = state.groups.pirate;
      if (group.phase === "camping") { camps++; assert.equal(group.currentSystemID, 3); assert.equal(group.currentGateID, "39"); }
      assert.notEqual(group.currentSystemID, 9, "camping the highsec boundary never crosses it");
    }
    assert.ok(camps > 0); assert.ok(state.metrics.lowsecWorkMs > 0); assert.ok(state.metrics.nullsecTransitMs > 0);
  }
});

test("a refused deposit retains cargo through restart and releases the receipt after settlement", () => {
  const f = fixture(); f.refuse(true); f.claim();
  for (let now = 1; now <= 14001; now += 1000) f.tick(now);
  assert.equal(f.credits, 0); assert.equal(f.state.flights.miner.hold, 100);
  assert.equal(f.operations.report("miner").data.returning, true);
  f.restart(15000); f.refuse(false); f.tick(15001); f.tick(16001);
  assert.equal(f.credits, 100); assert.equal(f.state.flights.miner.hold, 0);
  assert.equal(f.operations.release("miner", "mission", 17001), true);
  assert.equal(f.operations.report("miner"), null, "ordinary missions cannot inherit the old delivery");
});

test("disabling new missions returns an active convoy without erasing its crossing deadline", () => {
  const f = fixture(); f.claim(); f.tick(1); f.tick(1001);
  f.dependencies.enabled = () => false; f.tick(1500);
  assert.equal(f.state.flights.miner.currentSystemID, 2);
  for (let now = 2001; now <= 14001; now += 1000) f.tick(now);
  assert.equal(f.state.flights.miner.currentSystemID, 1);
  assert.equal(f.state.flights.escort.currentSystemID, 1);
  assert.equal(f.claim().errorMsg, "MINING_MISSIONS_DISABLED");
});

test("losing the escort during site work returns the surviving miner", () => {
  const f = fixture(); f.claim();
  for (let now = 1; now <= 5001; now += 1000) f.tick(now);
  assert.equal(f.state.flights.miner.lowsecExpedition.status, "mining");
  delete f.state.flights.escort;
  f.tick(5500);
  assert.equal(f.state.flights.miner.lowsecExpedition.returnReason, "escort-lost");
  for (let now = 6001; now <= 14001; now += 1000) f.tick(now);
  assert.equal(f.state.flights.miner.currentSystemID, 1);
});

test("a shortage replans after an empty expedition and completes only after a second real return", () => {
  const { createMiningMissionAuthority } = require("../src/_secondary/miningMissions/miningMissionAuthority");
  const { createMiningMissionFleetAdapter } = require("../src/_secondary/miningMissions/miningMissionFleetAdapter");
  const f = fixture(), rows = new Map();
  const copy = value => JSON.parse(JSON.stringify(value));
  const store = { listMissions: () => [...rows.values()].map(copy), getMission: id => copy(rows.get(id)),
    saveMission: row => { rows.set(row.missionID, copy(row)); return { success: true }; }, pruneClosedMissions() {} };
  const mine = f.dependencies.mine;
  f.dependencies.mine = (flight, site, now, done) => {
    if (site.systemID !== 3) return mine(flight, site, now, done);
    if (done) Object.assign(flight.miningManifest, { completedAtMs: now, depositStatus: "empty" });
    return done;
  };
  const minerFleet = createMiningMissionFleetAdapter({ livingUniverse: { missions: {
    listDutyRoutes: () => [], listExpeditionSites: () => [3, 4].map(systemID => ({ systemID, expedition: true,
      dutyAnchorID: 300, routeID: `expedition:${systemID}` })),
    claimMiningExpedition: request => f.operations.claim(request),
    reportMiningExpedition: id => f.operations.report(id),
    releaseMiningExpedition: (...args) => f.operations.release(...args),
  } } });
  const dependencies = { store, minerFleet, resourceIntelligence: { systemsForAsteroidType: () => [3, 4] } };
  let authority = createMiningMissionAuthority(dependencies);
  const mission = authority.requestMission({ typeID: 1229, corporationID: 10, requestedUnits: 100,
    reason: "corporation-stock-for-future-resale", nowMs: 1 }).data;
  for (let now = 1; now <= 50001; now += 1000) {
    f.tick(now); authority.tick({ nowMs: now });
    if (now === 16001) { f.restart(now); authority = createMiningMissionAuthority(dependencies); }
  }
  const result = store.getMission(mission.missionID);
  assert.deepEqual(result.triedSystemIDs, [3]);
  assert.equal(result.phase, "complete"); assert.equal(result.deliveredUnits, 100);
  assert.equal(f.credits, 100); assert.equal(f.state.flights.miner.currentSystemID, 1);
});

// Escort pilots fly in convoy-family flights with coverage role "escort"; there is no
// "escort" family flight in a running world.
function convoyEscorts(f, extra = {}) {
  Object.assign(f.state.flights.escort, { family: "convoy", coverageRole: "escort",
    roleSequence: ["escort", "escort", "escort"], ...extra });
  return f;
}
const claimOre = (f, typeID) => f.operations.claim({ missionID: "mission", systemID: 3, corporationID: 10, typeID, requestedUnits: 100, nowMs: 1 });

test("an Isogen-bearing ore request launches with escort-only convoy pilots", () => {
  for (const typeID of [1227, 20, 1226, 1231, 19]) {
    const f = convoyEscorts(fixture());
    const result = claimOre(f, typeID);
    assert.equal(result.success, true, `typeID ${typeID}`);
    assert.equal(f.state.flights.miner.lowsecExpedition.escortFlightID, "escort");
    assert.equal(f.state.flights.escort.lowsecExpedition.typeID, typeID);
  }
});

test("no escort pilot available gives the clear blocker", () => {
  const f = convoyEscorts(fixture(), { coverageRole: "hauler", roleSequence: ["hauler"] });
  const result = claimOre(f, 1227);
  // Owner #298 requires the request to distinguish an unavailable escort.
  assert.deepEqual([result.success, result.errorMsg], [false, "NO_AVAILABLE_ESCORT"]);
  const g = convoyEscorts(fixture()); g.state.flights.escort.freightJobID = "owned";
  assert.equal(claimOre(g, 1227).errorMsg, "NO_AVAILABLE_ESCORT");
});

test("a convoy escort expedition survives a restart and credits once", () => {
  const f = convoyEscorts(fixture()); assert.equal(f.claim().success, true);
  f.tick(1); f.tick(1001);
  assert.equal(f.state.flights.escort.currentSystemID, 2);
  f.restart(1501); f.tick(1999);
  for (const now of [2001, 3001, 4001, 5001, 6001]) f.tick(now);
  f.restart(6002);
  for (let now = 7001; now <= 14001; now += 1000) f.tick(now);
  assert.equal(f.credits, 100);
  assert.equal(f.state.flights.escort.currentSystemID, 1);
  f.restart(15001); f.tick(16001); assert.equal(f.credits, 100);
});

// ---- idle expeditions: one at a time, small and nearby, requests first ----

const T0 = 0, T = 6 * 60_000; // warm-up is five minutes
function idleFixture(systemsByOre) {
  const f = convoyEscorts(fixture());
  f.dependencies.systemsForOre = typeID => systemsByOre[typeID] || [];
  return f;
}
const OMBER_ID = 1227, JASPET_ID = 1226, HEMORPHITE_ID = 1231;

test("idle expeditions fill a missing ore shelf ahead of value and refresh that stock view once per dispatch", () => {
  const f = idleFixture({ [HEMORPHITE_ID]: [4], [JASPET_ID]: [3], [OMBER_ID]: [2] });
  let rows = [{ factionID: 500003, oreTypeID: JASPET_ID, shortage: 16000 }], reads = 0;
  f.dependencies.reserveShortfalls = () => { reads++; return rows; };
  f.operations.launchIdle(T0);
  f.supply(false);
  assert.equal(f.operations.launchIdle(T), 0);
  assert.equal(reads, 1);
  rows = []; f.supply(true);
  assert.equal(f.operations.launchIdle(T + 61_000), 0,
    "no missing shelf -> no idle trip (the 6 Dec starvation bound)");
  assert.equal(reads, 2, "the next dispatch sees filled shelves");
  assert.equal(f.state.flights.miner.lowsecExpedition, undefined);
  const next = idleFixture({ [HEMORPHITE_ID]: [4], [JASPET_ID]: [3], [OMBER_ID]: [2] });
  next.dependencies.reserveShortfalls = () => [{ factionID: 500003, oreTypeID: JASPET_ID, shortage: 16000 }];
  next.operations.launchIdle(T0);
  assert.equal(next.operations.launchIdle(T), 1);
  assert.equal(next.state.flights.miner.lowsecExpedition.typeID, JASPET_ID);
  assert.equal(next.state.flights.miner.lowsecExpedition.requestedUnits, 16000);
});

test("idle selection releases only an empty miner's settled manifest before checking custody", () => {
  for (const status of ["delivered", "credited", "empty", "lost", "pending"]) {
    const f = idleFixture({ [JASPET_ID]: [3] });
    const manifest = { depositStatus: status, depositID: "existing-receipt" };
    f.state.flights.miner.miningManifest = manifest;
    f.operations.launchIdle(T0);
    assert.equal(f.operations.launchIdle(T), status === "pending" ? 0 : 1, status);
    if (status === "pending") assert.equal(f.state.flights.miner.miningManifest, manifest);
  }
  const loaded = idleFixture({ [JASPET_ID]: [3] });
  loaded.state.flights.miner.hold = 100;
  loaded.state.flights.miner.miningManifest = { depositStatus: "delivered" };
  loaded.operations.launchIdle(T0);
  assert.equal(loaded.operations.launchIdle(T), 0, "cargo still aboard prevents the handoff");
  assert.equal(loaded.state.flights.miner.hold, 100);
  assert.equal(loaded.state.flights.miner.miningManifest.depositStatus, "delivered");
});

test("empire requests and idle expeditions exclude every deep ore and Crokite grade", () => {
  for (const typeID of [22, 17425, 17426, 1223, 17428, 17429, 1225, 17432, 17433]) {
    const f = idleFixture({ [typeID]: [2] });
    let preparations = 0;
    f.dependencies.site = () => { preparations++; return { systemID: 2, anchorID: 200 }; };
    assert.equal(f.operations.claim({ missionID: "forbidden", corporationID: 10, typeID, systemID: 2, nowMs: 1 }).errorMsg, "ORE_NOT_ALLOWED");
    f.operations.launchIdle(T0);
    assert.equal(f.operations.launchIdle(T), 0);
    assert.equal(preparations, 0, "illegal ore cannot prepare a resource site");
  }
});

test("an idle miner and escort launch one idle expedition to the best ore within five jumps", () => {
  // Hemorphite is worth most but its near system is 3 jumps; the 8-jump one is out of range.
  const f = idleFixture({ [HEMORPHITE_ID]: [9, 4], [JASPET_ID]: [3], [OMBER_ID]: [2] });
  assert.equal(f.operations.launchIdle(T0), 0, "no launch while warming up");
  assert.equal(f.operations.idleReport(500003).reason, "warming-up");
  assert.equal(f.operations.launchIdle(T), 1);
  const op = f.state.flights.miner.lowsecExpedition;
  assert.equal(op.idle, true);
  assert.equal(op.typeID, HEMORPHITE_ID);
  assert.equal(op.site.systemID, 4);
  assert.deepEqual(op.systemIDs, [1, 2, 3, 4]);
  assert.equal(op.escortFlightID, "escort");
  assert.equal(f.state.flights.escort.lowsecExpedition.idle, true);
});

test("four concurrent idle expeditions for a faction, never a fifth, at the default cap", () => {
  const config = require("../src/config"), limits = require("../src/space/npc/ambientTraffic/livingLowsecExpeditions");
  const previous = config.livingEconomyLowsecIdleExpeditions;
  config.livingEconomyLowsecIdleExpeditions = 4;
  try {
    const f = idleFixture({ [OMBER_ID]: [2, 3, 4, 5, 6] });
    // Four crews: each idle trip takes one idle miner and one idle escort out of the pool.
    for (let n = 2; n <= 5; n += 1) {
      for (const [id, base] of [[`miner${n}`, "miner"], [`escort${n}`, "escort"]]) {
        f.state.flights[id] = { ...f.state.flights[base], flightID: id, actorIDs: [id + ":pilot"] };
      }
    }
    f.operations.launchIdle(T0);
    for (const now of [T, T + 61_000, T + 122_000, T + 183_000]) {
      assert.equal(f.operations.launchIdle(now), 1, `launch at ${now}`);
    }
    assert.equal(f.operations.launchIdle(T + 244_000), 0);
    assert.equal(f.operations.idleReport(500003).reason, "idle-expedition-active");
    assert.equal(Object.values(f.state.flights).filter(x => x.lowsecExpedition?.idle && x.family === "miner").length, 4);
    assert.equal(limits.maxExpeditionsPerFaction(), 8, "four idle plus four request trips");
    assert.equal(limits.idleExpeditionsPerFaction(), 4, "idle cap");
  } finally {
    config.livingEconomyLowsecIdleExpeditions = previous;
  }
});

// Owner starvation bound (coord final 6 Dec): the higher idle cap is allowed only while these
// three rows bite. (i) no missing shelf, no idle trip (unless the owner's deep-ore lane).
test("an idle expedition launches only for a missing low-sec shelf, never for untargeted ore", () => {
  const f = idleFixture({ [OMBER_ID]: [2], [HEMORPHITE_ID]: [3] });
  f.dependencies.reserveShortfalls = () => [];
  f.operations.launchIdle(T0);
  assert.equal(f.operations.launchIdle(T), 0, "no missing shelf -> no idle trip");
  assert.equal(f.operations.idleReport(500003).reason, "no-legal-belt-within-5-jumps");
  assert.equal(f.state.flights.miner.lowsecExpedition, undefined);
  const g = idleFixture({ [OMBER_ID]: [2], [HEMORPHITE_ID]: [3] });
  g.dependencies.reserveShortfalls = () => [{ factionID: 500003, oreTypeID: OMBER_ID, shortage: 100 }];
  g.operations.launchIdle(T0);
  assert.equal(g.operations.launchIdle(T), 1, "a missing shelf sends the wing");
  assert.equal(g.state.flights.miner.lowsecExpedition.typeID, OMBER_ID);
});

// (ii) the faction total is the idle setting plus four request trips, enforced by claim.
test("the total cap is idle + four request trips at the setting, not a fixed number", () => {
  const config = require("../src/config");
  const previous = config.livingEconomyLowsecIdleExpeditions;
  config.livingEconomyLowsecIdleExpeditions = 8;
  try {
    const f = fixture();
    for (let i = 0; i < 12; i++) f.state.flights[`busy-${i}`] = {
      family: "miner", lowsecExpedition: { ownerID: `other-${i}`, factionID: 500003, status: "returning" },
    };
    assert.equal(f.claim().errorMsg, "EXPEDITION_LIMIT", "12 busy = 8 idle + 4 request");
    delete f.state.flights["busy-0"];
    assert.equal(f.claim().success, true, "11 busy leaves room for the request trip");
  } finally {
    config.livingEconomyLowsecIdleExpeditions = previous;
  }
});

// (iii) the setting changes how many idle trips leave and nothing else: high-sec duty flights
// are not touched, and no flight beyond the launched idle pairs changes state. The fixture has
// fewer docked pairs than the cap (five < eight), so neither the idle scan nor the claim may
// reach a duty flight to make up the difference.
test("the idle setting changes only the idle trips, never a high-sec duty flight", (t) => {
  withDeepGates(t, { deepOres: true, trips: true });
  const config = require("../src/config");
  const previous = config.livingEconomyLowsecIdleExpeditions;
  t.after(() => { config.livingEconomyLowsecIdleExpeditions = previous; });
  const run = idle => {
    config.livingEconomyLowsecIdleExpeditions = idle;
    const f = idleFixture({ [ARKONOR_ID]: [2, 3, 4, 5, 6] });
    // Five docked miner pairs and eight docked escorts: after the five idle trips three escorts
    // stay free, so the last launches have a launch position and must still refuse to use a duty
    // flight. The three duty flights sit in the same system, AHEAD of the docked miners in the
    // row order: a scan or claim that drops `phase === "docked"` reaches them first.
    const flights = {};
    for (let n = 0; n < 3; n += 1) flights[`duty${n}`] = { ...f.state.flights.miner, flightID: `duty${n}`,
      phase: "duty", lowsecExpedition: undefined, actorIDs: [`duty${n}:pilot`] };
    for (let n = 0; n <= 7; n += 1) flights[`escort${n}`] = { ...f.state.flights.escort, flightID: `escort${n}`,
      actorIDs: [`escort${n}:pilot`] };
    flights.miner = f.state.flights.miner;
    for (let n = 2; n <= 5; n += 1) flights[`miner${n}`] = { ...f.state.flights.miner, flightID: `miner${n}`,
      actorIDs: [`miner${n}:pilot`] };
    f.state.flights = flights;
    const dutyBefore = ["duty0", "duty1", "duty2"].map(id => structuredClone(f.state.flights[id]));
    f.operations.launchIdle(T0);
    for (let k = 1; k <= idle; k += 1) f.operations.launchIdle(T + k * 61_000);
    const idleOps = Object.values(f.state.flights).filter(x => x.lowsecExpedition?.idle && x.family === "miner").length;
    const dutyAfter = ["duty0", "duty1", "duty2"].map(id => f.state.flights[id]);
    return { idleOps, dutyBefore, dutyAfter, reason: f.operations.idleReport(500003).reason };
  };
  const four = run(4), eight = run(8);
  assert.equal(four.idleOps, 4, "the setting spends the docked pairs up to its cap");
  assert.equal(eight.idleOps, 5, "eight is a cap, not a quota: only the five docked pairs leave");
  for (const row of [four, eight]) assert.deepEqual(row.dutyAfter, row.dutyBefore,
    "no high-sec duty flight is reassigned, refitted or touched");
  assert.equal(eight.reason, "no-idle-miner-and-escort",
    "a duty flight is never an idle miner, so the sixth launch has nothing to take");
});

test("the idle cap follows livingEconomyLowsecIdleExpeditions, and the total keeps four request trips", () => {
  const config = require("../src/config");
  const limits = require("../src/space/npc/ambientTraffic/livingLowsecExpeditions");
  const previous = config.livingEconomyLowsecIdleExpeditions;
  try {
    for (const [idle, total] of [[4, 8], [6, 10], [8, 12]]) {
      config.livingEconomyLowsecIdleExpeditions = idle;
      assert.equal(limits.idleExpeditionsPerFaction(), idle, `idle ${idle}`);
      assert.equal(limits.maxExpeditionsPerFaction(), total, `total ${total}`);
    }
    for (const bad of [0, 9, -1, NaN, "x"]) {
      config.livingEconomyLowsecIdleExpeditions = bad;
      assert.equal(limits.idleExpeditionsPerFaction(), limits.IDLE_EXPEDITIONS_DEFAULT, `bad ${bad}`);
    }
  } finally {
    config.livingEconomyLowsecIdleExpeditions = previous;
  }
});

test("a pending request pre-empts the idle expedition", () => {
  const f = idleFixture({ [OMBER_ID]: [2] });
  f.operations.launchIdle(T0);
  f.supply(false);
  assert.equal(f.operations.claim({ missionID: "m", systemID: 3, corporationID: 10, typeID: 1229, requestedUnits: 100, nowMs: T - 1000 }).success, false);
  f.supply(true);
  assert.equal(f.operations.launchIdle(T), 0);
  assert.equal(f.operations.idleReport(500003).reason, "request-pending");
  assert.equal(f.state.flights.miner.lowsecExpedition, undefined);
  assert.equal(f.operations.launchIdle(T + 6 * 60_000), 1, "it runs once no request has asked for a while");
});

test("no legal belt within five jumps launches nothing and says why", () => {
  const f = idleFixture({ [HEMORPHITE_ID]: [9], [OMBER_ID]: [8] });
  f.operations.launchIdle(T0);
  assert.equal(f.operations.launchIdle(T), 0);
  assert.equal(f.operations.idleReport(500003).reason, "no-legal-belt-within-5-jumps");
  assert.equal(f.state.flights.miner.lowsecExpedition, undefined);
});

test("no idle escort gives no idle expedition", () => {
  const f = idleFixture({ [OMBER_ID]: [2] });
  delete f.state.flights.escort;
  f.operations.launchIdle(T0);
  assert.equal(f.operations.launchIdle(T), 0);
  assert.equal(f.operations.idleReport(500003).reason, "no-idle-miner-and-escort");
});

test("an idle expedition survives restarts, credits the base once and releases itself", () => {
  const f = idleFixture({ [OMBER_ID]: [2] });
  f.operations.launchIdle(T0); assert.equal(f.operations.launchIdle(T), 1);
  f.tick(T + 1); f.tick(T + 1001);
  f.restart(T + 1501); f.tick(T + 1999);
  for (const now of [2001, 3001, 4001, 5001, 6001]) f.tick(T + now);
  f.restart(T + 6002);
  for (let now = 7001; now <= 16001; now += 1000) f.tick(T + now);
  assert.equal(f.credits, 100);
  assert.equal(f.state.flights.miner.currentSystemID, 1);
  f.restart(T + 17001); f.tick(T + 18001); f.tick(T + 19001);
  assert.equal(f.credits, 100);
  assert.equal(f.state.flights.miner.lowsecExpedition, undefined);
  assert.equal(f.state.flights.escort.lowsecExpedition, undefined);
});

test("a wing cut short while hopping to a second belt still credits the ore of the first", () => {
  const f = fixture(); assert.equal(f.claim().success, true);
  // The hold only credits from a closed cargo record, as the economy's arrival check requires.
  const deposit = f.dependencies.deposit;
  f.dependencies.deposit = (flight, station, now) => flight.miningManifest?.completedAtMs > 0 && deposit(flight, station, now);
  for (const now of [1, 1001, 2001, 3001, 4001, 5001]) f.tick(now);
  const miner = f.state.flights.miner, op = miner.lowsecExpedition;
  assert.equal(op.status, "mining");
  // The first belt is spent: the hop reopened the record and the wing is on its way out.
  Object.assign(miner, { hold: 100, miningSiteTransition: { moving: true } });
  Object.assign(miner.miningManifest, { ore: [{ typeID: 1229, quantity: 100 }], completedAtMs: 0, siteSequence: 1, siteTravelPending: true });
  op.status = "outbound";
  f.operations.release("miner", op.ownerID, 5500);
  for (let now = 6001; now <= 20001; now += 1000) f.tick(now);
  assert.equal(f.credits, 100);
  assert.equal(f.operations.report("miner").data.deliveredUnits, 100);
  assert.equal(miner.lowsecExpedition.status, "complete");
});

// ---- #330: a finished order's credit is visible, and the owner's fill-or-stop switch ----

test("#330: the escort's copy of a finished order shows the units its miner delivered", () => {
  const f = fixture(); assert.equal(f.claim().success, true);
  for (let now = 1; now <= 16001; now += 1000) f.tick(now);
  assert.equal(f.credits, 100);
  assert.equal(f.state.flights.miner.lowsecExpedition.deliveredUnits, 100);
  assert.equal(f.state.flights.escort.lowsecExpedition.status, "complete");
  assert.equal(f.state.flights.escort.lowsecExpedition.deliveredUnits, 100,
    "the Monitor shows the escort's copy once the miner's is released");
});

test("#330: an escort already on a later order keeps that order's own count", () => {
  const f = fixture(); assert.equal(f.claim().success, true);
  const escort = f.state.flights.escort, miner = f.state.flights.miner;
  let moved = false;
  f.refuse(true); // the miner's station credit waits until the escort has moved on
  for (let now = 1; now <= 20001; now += 1000) {
    f.tick(now);
    if (!moved && escort.lowsecExpedition.status === "complete") {
      assert.notEqual(miner.lowsecExpedition.status, "complete");
      escort.lowsecExpedition = { ownerID: "later", status: "complete", deliveredUnits: 0 }; moved = true; f.refuse(false);
    }
  }
  assert.equal(moved, true);
  assert.equal(miner.lowsecExpedition.deliveredUnits, 100);
  assert.equal(escort.lowsecExpedition.deliveredUnits, 0);
});

function orderSwitch(f, stop) {
  const sized = [], mined = [];
  const mine = f.dependencies.mine;
  Object.assign(f.dependencies, {
    stopAtOrderedAmount: () => stop, orderUnitsHeld: (flight, typeID) => typeID === 1229 ? flight.hold || 0 : 0,
    orderWorkDurationMs: (flight, op) => { sized.push(op.requestedUnits); return 400; },
    mine(flight, site, now, done, context) { mined.push(done); return mine(flight, site, now, done, context); },
  });
  return { sized, mined };
}
const untilMining = f => {
  for (let now = 1; f.state.flights.miner.lowsecExpedition.status !== "mining"; now += 100) {
    assert.ok(now < 20000, "the wing reaches its belt"); f.tick(now); f.lastNow = now;
  }
};

test("#330 switch A (default, fill the hold): an order wing works its usual time; the hold decides", () => {
  const { orderFilled } = require("../src/space/npc/ambientTraffic/livingLowsecExpeditions");
  const f = fixture(); const { sized, mined } = orderSwitch(f, false);
  assert.equal(f.claim().success, true); untilMining(f);
  const miner = f.state.flights.miner, op = miner.lowsecExpedition;
  assert.equal(op.status, "mining");
  assert.equal(op.workDurationMs, undefined, "A keeps the ordinary work time");
  assert.deepEqual(sized, []);
  miner.hold = 500; mined.length = 0; f.tick(f.lastNow + 1);
  // b30 item 1: a pass whose work is not due no longer calls the mine step at all.
  assert.deepEqual(mined.filter(Boolean), [], "units past the order do not end the work under A");
  assert.equal(op.status, "mining");
  assert.equal(orderFilled(f.dependencies, miner), false);
  delete f.dependencies.stopAtOrderedAmount;
  assert.equal(orderFilled(f.dependencies, miner), false, "no switch at all is A");
});

test("#330 switch B (stop at the ordered amount): work time is sized to the order and the wing stops once it holds it", () => {
  const { orderFilled } = require("../src/space/npc/ambientTraffic/livingLowsecExpeditions");
  const f = fixture(); const { sized, mined } = orderSwitch(f, true);
  assert.equal(f.claim().success, true); untilMining(f);
  const miner = f.state.flights.miner, op = miner.lowsecExpedition;
  assert.equal(op.status, "mining");
  assert.equal(op.workDurationMs, 400, "B sizes the work to the ordered units");
  assert.deepEqual(sized, [100]);
  miner.hold = 99;
  assert.equal(orderFilled(f.dependencies, miner), false);
  miner.hold = 100; mined.length = 0; f.tick(f.lastNow + 1);
  assert.deepEqual(mined, [true], "holding the ordered units ends the work at once");
  assert.equal(op.status, "returning");
  for (const other of [{ ...op, idle: true }, { ...op, empireRequest: undefined, pirate: true }, { ...op, requestedUnits: 0 }]) {
    assert.equal(orderFilled(f.dependencies, { ...miner, lowsecExpedition: other }), false,
      "idle, pirate and unsized trips keep filling their holds");
  }
});

// T3d v3 (perf): the store saves a JSON copy of each flight and rewrites a row whose live value differs from it;
// d.mark saves the flight AND all its pilots. These rows pin "mark only on a real change" for the expedition sites.
const roundTrip = value => JSON.parse(JSON.stringify(value));
function countMarks(f) {
  const marks = {};
  f.dependencies.mark = flight => { marks[flight.flightID] = (marks[flight.flightID] || 0) + 1; };
  return marks;
}

test("T3d v3: every new expedition operation equals its saved JSON copy (empire, idle and pirate trips)", () => {
  const f = fixture(); assert.equal(f.claim().success, true);
  for (const id of ["miner", "escort"]) {
    const op = f.state.flights[id].lowsecExpedition;
    assert.deepStrictEqual(op, roundTrip(op), `${id}: an undefined key makes the store rewrite the flight every checkpoint`);
  }
  const idle = idleFixture({ [JASPET_ID]: [3] });
  idle.operations.launchIdle(T0); assert.equal(idle.operations.launchIdle(T), 1);
  for (const id of ["miner", "escort"]) {
    const op = idle.state.flights[id].lowsecExpedition;
    assert.equal(op.idle, true);
    assert.deepStrictEqual(op, roundTrip(op), `idle ${id}`);
  }
  const p = fixture(); delete p.state.flights.escort;
  Object.assign(p.state.flights.miner, { rung: 4, pirateMining: { resource: "ore" } });
  require("../src/_secondary/pirateMining").createPirateMining({ ...p.dependencies,
    destinations: () => [{ systemID: 3, systemIDs: [1, 2, 3] }], site: () => ({ systemID: 3, anchorID: 300, dutyAnchorID: 300 }) })(1);
  const op = p.state.flights.miner.lowsecExpedition;
  assert.equal(op.pirate, true);
  assert.deepStrictEqual(op, roundTrip(op), "pirate miner");
});

test("T3d v3: a wing working at the belt is marked when work starts and ends, not on the passes between", () => {
  const f = fixture(); f.claim();
  let workMs = 1e9;
  f.dependencies.workDurationMs = () => workMs;
  for (const now of [1, 1001, 2001, 3001, 4001]) f.tick(now);
  const miner = f.state.flights.miner;
  assert.equal(miner.lowsecExpedition.status, "outbound");
  const marks = countMarks(f);
  f.tick(5001);
  assert.equal(miner.lowsecExpedition.status, "mining");
  assert.ok(marks.miner >= 1, "positive control: arriving and starting work saves the miner");
  marks.miner = 0;
  for (let now = 5101; now <= 6001; now += 100) f.operations.tick(now);
  assert.equal(marks.miner || 0, 0, "ten passes that change nothing mark nothing");
  workMs = 1000; f.operations.tick(6101);
  assert.equal(miner.lowsecExpedition.status, "returning");
  assert.ok(marks.miner >= 1, "positive control: ending the work saves the miner");
});

test("T3d v3: an escort whose miner is going home is marked once, not on every pass", () => {
  const f = fixture(); f.claim();
  for (const now of [1, 1001, 2001, 3001, 4001, 5001]) f.tick(now);
  const miner = f.state.flights.miner, escort = f.state.flights.escort;
  assert.equal(miner.lowsecExpedition.status, "mining");
  const marks = countMarks(f);
  f.operations.tick(6001);
  assert.equal(miner.lowsecExpedition.status, "returning");
  assert.equal(escort.lowsecExpedition.status, "returning");
  assert.ok(marks.escort >= 1, "positive control: the escort's first return is saved");
  marks.escort = 0;
  for (let now = 6101; now <= 7001; now += 100) f.operations.tick(now);
  assert.equal(escort.lowsecExpedition.status, "returning");
  assert.equal(marks.escort || 0, 0, "ten repeat passes of the escort branch mark nothing");
  // A pass that does change the escort's operation is still saved.
  escort.lowsecExpedition.escortHomebound = false; escort.lowsecExpedition.empireRequest = true;
  escort.lowsecExpedition.rendezvousSystemIDs = [1]; escort.lowsecExpedition.tripStartedAtMs = undefined;
  f.operations.tick(7101);
  assert.equal(escort.lowsecExpedition.escortHomebound, true);
  assert.ok(marks.escort >= 1, "positive control: a changed operation on a repeat pass is saved");
});

// b30 item 1 (perf, 10k): an off-grid wing used to call the mine step on every 1 s pass only to learn its work was
// not due (13,500 calls/min at 10k). These rows pin the gate: no call while nothing can end the work, and the
// wing still mines, leaves and settles exactly as before.
function countMined(f) {
  const calls = [], mine = f.dependencies.mine;
  f.dependencies.mine = (flight, site, now, done, context) => { calls.push({ now, done }); return mine(flight, site, now, done, context); };
  return calls;
}

test("b30 lowsec gate: an off-grid wing is not handed to the mine step before its work is due", () => {
  const f = fixture(); f.dependencies.workDurationMs = () => 60_000;
  const calls = countMined(f);
  assert.equal(f.claim().success, true); untilMining(f);
  const miner = f.state.flights.miner, op = miner.lowsecExpedition, start = op.miningStartedAtMs;
  assert.equal(start, f.lastNow);
  const marks = countMarks(f); calls.length = 0;
  for (let now = start + 1000; now < start + 60_000; now += 1000) f.operations.tick(now);
  assert.deepEqual(calls, [], "59 passes before the work is due call the mine step 0 times (was 59)");
  assert.equal(marks.miner || 0, 0, "and save nothing");
  assert.equal(op.status, "mining");
  f.operations.tick(start + 60_000);
  assert.deepEqual(calls, [{ now: start + 60_000, done: true }], "positive control: the due pass mines");
  assert.equal(op.status, "returning", "positive control: the wing leaves on the same pass as before");
  assert.equal(miner.hold, 100);
  assert.ok(marks.miner >= 1, "positive control: ending the work saves the miner");
});

test("b30 lowsec gate: an order wing (switch B) still checks its fill every pass and leaves on the pass it fills", () => {
  const f = fixture(); const { mined } = orderSwitch(f, true);
  f.dependencies.orderWorkDurationMs = () => 60_000;
  assert.equal(f.claim().success, true); untilMining(f);
  const miner = f.state.flights.miner, op = miner.lowsecExpedition;
  assert.equal(op.workDurationMs, 60_000);
  mined.length = 0; miner.hold = 99;
  for (let now = f.lastNow + 1000; now <= f.lastNow + 5000; now += 1000) f.operations.tick(now);
  assert.deepEqual(mined, [], "short of the order and not due: no mine call");
  miner.hold = 100; f.operations.tick(f.lastNow + 6000);
  assert.deepEqual(mined, [true], "positive control: filling the order ends the work on that pass");
  assert.equal(op.status, "returning");
});

test("b30 lowsec gate: a wing that appears on grid mid-work is handed to the mine step on every pass", () => {
  const f = fixture(); f.dependencies.workDurationMs = () => 60_000;
  const calls = countMined(f);
  assert.equal(f.claim().success, true); untilMining(f);
  const miner = f.state.flights.miner, start = f.lastNow;
  calls.length = 0;
  f.operations.tick(start + 1000); f.operations.tick(start + 2000);
  assert.equal(calls.length, 0);
  miner.materialized = true;
  for (let now = start + 3000; now <= start + 7000; now += 1000) f.operations.tick(now);
  assert.deepEqual(calls.map(c => c.now - start), [3000, 4000, 5000, 6000, 7000], "on-grid capture stays per pass");
  miner.materialized = false; calls.length = 0;
  f.operations.tick(start + 8000);
  assert.equal(calls.length, 0, "back off grid: gated again");
});

// The gate's off switch (test and rollback only) gives these rows their "before b30" leg.
function withGate(on, run) {
  const saved = process.env.EVEJS_LU_LOWSEC_MINE_GATE;
  if (on) delete process.env.EVEJS_LU_LOWSEC_MINE_GATE; else process.env.EVEJS_LU_LOWSEC_MINE_GATE = "0";
  try { return run(); } finally {
    if (saved === undefined) delete process.env.EVEJS_LU_LOWSEC_MINE_GATE; else process.env.EVEJS_LU_LOWSEC_MINE_GATE = saved;
  }
}

test("b30 lowsec gate: golden - gate on and off give the same trip, pass by pass, with and without a restart", () => {
  const run = restartAfterMs => {
    const f = fixture(); f.dependencies.workDurationMs = () => 60_000;
    const calls = countMined(f);
    assert.equal(f.claim().success, true); untilMining(f);
    const start = f.state.flights.miner.lowsecExpedition.miningStartedAtMs, trace = [];
    calls.length = 0;
    for (let now = start + 1000; now <= start + 90_000; now += 1000) {
      if (now - start === restartAfterMs) f.restart(now);
      f.tick(now);
      trace.push(JSON.stringify([now - start, f.state.flights.miner, f.state.flights.escort]));
    }
    return { trace, credits: f.credits, remaining: f.remaining, calls: calls.length };
  };
  for (const restartAfterMs of [null, 30_000]) {
    const before = withGate(false, () => run(restartAfterMs)), after = withGate(true, () => run(restartAfterMs));
    assert.ok(before.calls >= 60, `positive control: without the gate every pass calls the mine step (${before.calls})`);
    assert.ok(after.calls < 5, `with the gate only due passes do (${after.calls})`);
    assert.deepEqual(after.trace, before.trace, "both flights equal on every pass");
    assert.equal(after.credits, 100); assert.equal(after.credits, before.credits);
  }
});

test("b30 lowsec gate: an instanced site is looked at every pass, once per system and ore, and its expiry seen on that pass", () => {
  const run = gate => withGate(gate, () => {
    const f = fixture(); let live = true; const looks = [];
    f.dependencies.site = systemID => ({ systemID, anchorID: 300, dutyAnchorID: 300, instanceID: 77 });
    f.dependencies.workDurationMs = () => 600_000;
    f.dependencies.liveSiteInstances = (systemID, typeID) => { looks.push([systemID, typeID]); return live ? [77] : [12]; };
    const mine = f.dependencies.mine;
    // As the runtime port: an expired instanced site ends the work; virtual ore is booked only at the end,
    // so the duty earns nothing it had not settled (#330).
    f.dependencies.mine = (flight, site, now, done, context) => {
      if (!live) { flight.miningManifest.completedAtMs ||= now; flight.miningManifest.lastError = "SITE_EXPIRED_OR_DEPLETED"; return true; }
      return mine(flight, site, now, done, context);
    };
    const calls = countMined(f);
    assert.equal(f.claim().success, true); untilMining(f);
    const start = f.lastNow, twin = structuredClone(f.state.flights.miner);
    twin.flightID = "twin"; f.state.flights.twin = twin;
    calls.length = 0; looks.length = 0;
    for (let now = start + 1000; now <= start + 10_000; now += 1000) f.operations.tick(now);
    const live10 = { calls: calls.length, looks: looks.length };
    live = false; f.operations.tick(start + 11_000);
    const wings = ["miner", "twin"].map(id => f.state.flights[id]);
    return { live10, looks: looks.length, calls: calls.length, statuses: wings.map(w => w.lowsecExpedition.status),
      manifests: wings.map(w => w.miningManifest), holds: wings.map(w => w.hold || 0) };
  });
  const before = run(false), after = run(true);
  assert.deepEqual(before.live10, { calls: 20, looks: 0 }, "positive control: two live wings called the mine step 20 times");
  assert.deepEqual(after.live10, { calls: 0, looks: 10 }, "one shared look per pass for both wings, no mine call");
  assert.deepEqual(after.statuses, ["returning", "returning"], "the expiry is seen on the pass it happens");
  assert.deepEqual(after.statuses, before.statuses);
  assert.deepEqual(after.manifests, before.manifests, "same manifest, lastError and completion time as before");
  assert.equal(after.manifests[0].lastError, "SITE_EXPIRED_OR_DEPLETED");
  assert.deepEqual(after.holds, [0, 0]); assert.deepEqual(after.holds, before.holds);
});

test("b30 lowsec gate: a due wing that empties the site mid-pass is seen by the next gated wing on that pass", () => {
  // Order in the pass: gated wing (looks, site live), due wing (its mine call empties the site), gated wing.
  const run = gate => withGate(gate, () => {
    const f = fixture(); let live = true; const looks = [];
    f.dependencies.site = systemID => ({ systemID, anchorID: 300, dutyAnchorID: 300, instanceID: 77 });
    f.dependencies.workDurationMs = flight => flight.flightID === "due" ? 5_000 : 600_000;
    f.dependencies.liveSiteInstances = () => { looks.push(1); return live ? [77] : [12]; };
    const mine = f.dependencies.mine;
    f.dependencies.mine = (flight, site, now, done, context) => {
      if (!live) { flight.miningManifest.completedAtMs ||= now; flight.miningManifest.lastError = "SITE_EXPIRED_OR_DEPLETED"; return true; }
      const result = mine(flight, site, now, done, context);
      if (done && flight.flightID === "due") live = false;
      return result;
    };
    assert.equal(f.claim().success, true); untilMining(f);
    const start = f.lastNow;
    for (const id of ["due", "late"]) {
      const twin = structuredClone(f.state.flights.miner); twin.flightID = id; f.state.flights[id] = twin;
    }
    assert.deepEqual(Object.keys(f.state.flights).filter(id => ["miner", "due", "late"].includes(id)), ["miner", "due", "late"]);
    const passes = [];
    for (let now = start + 1000; now <= start + 5_000; now += 1000) {
      f.operations.tick(now);
      passes.push(["miner", "due", "late"].map(id => f.state.flights[id].lowsecExpedition.status));
    }
    const wings = ["miner", "due", "late"].map(id => f.state.flights[id]);
    return { passes, looks: looks.length, manifests: wings.map(w => w.miningManifest) };
  });
  const before = run(false), after = run(true);
  assert.deepEqual(before.passes.at(-1), ["mining", "returning", "returning"], "positive control: off, the late wing ends on the emptying pass");
  assert.deepEqual(after.passes, before.passes, "gate on equals gate off on every pass, the emptying pass included");
  assert.deepEqual(after.manifests, before.manifests);
  assert.equal(after.manifests[2].lastError, "SITE_EXPIRED_OR_DEPLETED");
  assert.ok(after.looks >= 5, "the late wing looked again after the due wing's mine call");
});

test("b30 lowsec gate: a wing sent home mid-pass whose settlement empties the site is seen by the next gated wing", () => {
  // Order in the pass: gated wing (looks, site live), cancelled wing (returnHome settles off-grid and
  // empties the site), gated wing. Every mine call path, not only the main step, makes the look stale.
  const run = gate => withGate(gate, () => {
    const f = fixture(); let live = true;
    f.dependencies.site = systemID => ({ systemID, anchorID: 300, dutyAnchorID: 300, instanceID: 77 });
    f.dependencies.workDurationMs = () => 600_000;
    f.dependencies.liveSiteInstances = () => live ? [77] : [12];
    const mine = f.dependencies.mine;
    f.dependencies.mine = (flight, site, now, done, context) => {
      if (!live) { flight.miningManifest.completedAtMs ||= now; flight.miningManifest.lastError = "SITE_EXPIRED_OR_DEPLETED"; return true; }
      const result = mine(flight, site, now, done, context);
      if (context?.returning && flight.flightID === "home") live = false;
      return result;
    };
    assert.equal(f.claim().success, true); untilMining(f);
    const start = f.lastNow;
    for (const id of ["home", "late"]) {
      const twin = structuredClone(f.state.flights.miner); twin.flightID = id; f.state.flights[id] = twin;
    }
    const ids = ["miner", "home", "late"];
    assert.deepEqual(Object.keys(f.state.flights).filter(id => ids.includes(id)), ids);
    const passes = [];
    for (let now = start + 1000; now <= start + 3_000; now += 1000) {
      if (now === start + 2_000) f.state.flights.home.lowsecExpedition.cancelRequested = true;
      f.operations.tick(now);
      passes.push(ids.map(id => f.state.flights[id].lowsecExpedition.status));
    }
    return { passes, manifests: ids.map(id => f.state.flights[id].miningManifest) };
  });
  const before = run(false), after = run(true);
  assert.deepEqual(before.passes[1], ["mining", "returning", "returning"], "positive control: off, the late wing ends on the cancel pass");
  assert.deepEqual(after.passes, before.passes, "gate on equals gate off on every pass, the cancel pass included");
  assert.deepEqual(after.manifests, before.manifests);
  assert.equal(after.manifests[2].lastError, "SITE_EXPIRED_OR_DEPLETED");
});

test("b30 lowsec gate: work that falls due is handed to the full mine step on that pass, site look included", () => {
  const f = fixture(); const looks = [];
  f.dependencies.site = systemID => ({ systemID, anchorID: 300, dutyAnchorID: 300, instanceID: 77 });
  f.dependencies.workDurationMs = () => 5_000;
  f.dependencies.liveSiteInstances = () => { looks.push(1); return [77]; };
  const calls = countMined(f);
  assert.equal(f.claim().success, true); untilMining(f);
  const start = f.lastNow; calls.length = 0;
  for (let now = start + 1000; now <= start + 5_000; now += 1000) f.operations.tick(now);
  assert.deepEqual(calls, [{ now: start + 5_000, done: true }]);
  assert.equal(looks.length, 4, "the due pass does not use the gate's look; the mine step looks itself");
  assert.equal(f.state.flights.miner.lowsecExpedition.status, "returning");
});

test("A: one [IdleExpedition] line per faction per ten minutes names the last idle reason and counts the checks", () => {
  const f = idleFixture({ [HEMORPHITE_ID]: [9], [OMBER_ID]: [8] }); // nothing within five jumps
  let lines = [];
  f.dependencies.log = line => lines.push(line);
  const operations = require("../src/space/npc/ambientTraffic/livingLowsecExpeditions").createExpeditions(f.dependencies);
  for (let now = T0; now <= T0 + 11 * 60_000; now += 61_000) operations.launchIdle(now);
  assert.deepEqual(lines.map(line => /faction=(\d+)/.exec(line)[1]).sort(), ["500001", "500002", "500003", "500004"], "one line per empire faction in the window");
  lines = lines.filter(line => line.includes("faction=500003"));
  assert.equal(lines.length, 1, "one line for the faction in the first ten-minute window");
  assert.match(lines[0], /^\[IdleExpedition\] faction=500003 last10min: checks=\d+ launched=0 deepOreTrips=0 lastReason=no-legal-belt-within-5-jumps$/);
  assert.ok(Number(/checks=(\d+)/.exec(lines[0])[1]) >= 9, "every 60 s check counted");
});

// ---- B: empire deep-ore trips on purpose (owner request 24 Nov; own switch, default ON) ----
const ARKONOR_ID = 22;
function withDeepGates(t, { deepOres, trips }) {
  const config = require("../src/config");
  const before = [config.livingEconomyEmpireDeepOresEnabled, config.livingEconomyEmpireDeepOreTripsEnabled];
  t.after(() => { [config.livingEconomyEmpireDeepOresEnabled, config.livingEconomyEmpireDeepOreTripsEnabled] = before; });
  config.livingEconomyEmpireDeepOresEnabled = deepOres;
  config.livingEconomyEmpireDeepOreTripsEnabled = trips;
}
function launchedIdle(systemsByOre, shelfRows) {
  const f = idleFixture(systemsByOre);
  if (shelfRows) f.dependencies.reserveShortfalls = () => shelfRows;
  f.operations.launchIdle(T0);
  const launched = f.operations.launchIdle(T);
  return { f, launched, op: f.state.flights.miner.lowsecExpedition };
}

test("B: deep ores ON, no shelf open: the idle trip goes for Arkonor 7 jumps away instead of the nearer Omber", (t) => {
  withDeepGates(t, { deepOres: true, trips: true });
  const { launched, op } = launchedIdle({ [ARKONOR_ID]: [8], [OMBER_ID]: [2] });
  assert.equal(launched, 1);
  assert.equal(op.typeID, ARKONOR_ID, "Arkonor first, regardless of shelves");
  assert.equal(op.site.systemID, 8);
});

test("B: Arkonor 9 jumps away is beyond the corridor reach of 8: the trip takes the near Omber", (t) => {
  withDeepGates(t, { deepOres: true, trips: true });
  const { launched, op } = launchedIdle({ [ARKONOR_ID]: [10], [OMBER_ID]: [2] });
  assert.equal(launched, 1);
  assert.equal(op.typeID, OMBER_ID);
  assert.equal(require("../src/space/npc/ambientTraffic/livingLowsecExpeditions").IDLE_DEEP_MAX_JUMPS, 8);
});

test("B: the longer reach is for deep ores only: an ordinary ore 7 jumps away still launches nothing", (t) => {
  withDeepGates(t, { deepOres: true, trips: true });
  const { launched, f } = launchedIdle({ [HEMORPHITE_ID]: [8] });
  assert.equal(launched, 0);
  assert.equal(f.operations.idleReport(500003).reason, "no-legal-belt-within-5-jumps");
});

test("B: the switch OFF (deep ores still ON) restores the old pick: no shelf, no deep-ore trip, 5 jumps", (t) => {
  withDeepGates(t, { deepOres: true, trips: false });
  const { launched, op } = launchedIdle({ [ARKONOR_ID]: [8], [OMBER_ID]: [2] });
  assert.equal(launched, 1);
  assert.equal(op.typeID, OMBER_ID, "Arkonor is allowed but nothing asks for it");
  const far = launchedIdle({ [ARKONOR_ID]: [7] }, [{ factionID: 500003, oreTypeID: ARKONOR_ID, shortage: 5000 }]);
  assert.equal(far.launched, 0, "an open Arkonor shelf at 6 jumps is out of the 5-jump idle reach with the switch off");
});

test("B: deep ores OFF (the shipped default): the trips switch changes nothing, no deep ore is ever picked", (t) => {
  withDeepGates(t, { deepOres: false, trips: true });
  const { launched, op } = launchedIdle({ [ARKONOR_ID]: [3], [OMBER_ID]: [2] });
  assert.equal(launched, 1);
  assert.equal(op.typeID, OMBER_ID);
});

test("B: the deep-ore trip counts in the ten-minute line (deepOreTrips=1)", (t) => {
  withDeepGates(t, { deepOres: true, trips: true });
  const f = idleFixture({ [ARKONOR_ID]: [8] });
  const lines = [];
  f.dependencies.log = line => lines.push(line);
  const operations = require("../src/space/npc/ambientTraffic/livingLowsecExpeditions").createExpeditions(f.dependencies);
  for (let now = T0; now <= T0 + 11 * 60_000; now += 61_000) operations.launchIdle(now);
  const mine = lines.filter(line => line.includes("faction=500003"));
  assert.equal(mine.length, 1);
  assert.match(mine[0], /launched=1 deepOreTrips=1 /);
});

test("B: Mercoxit first, but a miner with no deep-core fit cannot take it: the next target (Omber) is launched", (t) => {
  withDeepGates(t, { deepOres: true, trips: true });
  const MERCOXIT = 11396;
  const f = idleFixture({ [MERCOXIT]: [3], [OMBER_ID]: [2] });
  const asked = [];
  f.dependencies.compatible = (_miner, typeID) => { asked.push(typeID); return typeID !== MERCOXIT; };
  f.operations.launchIdle(T0);
  assert.equal(f.operations.launchIdle(T), 1);
  assert.ok(asked.includes(MERCOXIT), "Mercoxit was tried first");
  assert.equal(f.state.flights.miner.lowsecExpedition.typeID, OMBER_ID, "no deep-core fit: no empty Mercoxit trip");
});
