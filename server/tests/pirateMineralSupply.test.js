"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningSupply } = require("../src/_secondary/pirateMiningSupply");

function planner(overrides = {}) {
  let trees = 0, reads = 0;
  const destinations = Array.from({ length: 40 }, (_, i) => i + 2);
  const d = {
    shortfalls: () => [{ factionID: 500020, mineralTypeID: 34, shortfall: 500000000, factoryShortfall: 0 }],
    corridor: () => ({ homeSystemIDs: [1], admitted: destinations.map(systemID => ({ systemID })) }),
    ores: [{ typeID: 19, volume: 16, priceAnchor: 100 }], spawnable: () => true,
    hasSource: () => true,
    portion: () => ({ portionSize: 100, perPortion: new Map([[34, 24000]]) }),
    systems: () => { reads++; return [...destinations, ...Array.from({ length: 5000 }, (_, i) => i + 1000)]; },
    paths: () => { trees++; return new Map(destinations.map(systemID => [systemID,
      systemID === 41 ? [1, 41] : [1, 500, 501, systemID]])); },
    ...overrides,
  };
  const miner = { pirateMining: { resource: "ore" }, homeFactionID: 500020,
    homeCorporationID: 10, currentSystemID: 1, operationalBaseStationID: 100 };
  return { d, miner, select: createMiningSupply(d), get trees() { return trees; }, get reads() { return reads; } };
}

test("nearest legal source wins before the source and offered-choice limits", () => {
  const f = planner();
  const rows = f.select([f.miner], 0).get("10:1");
  assert.equal(rows[0].systemID, 41, "the nearest source is after 32 system IDs");
  assert.ok(rows.length <= 8); assert.equal(f.trees, 1); assert.equal(f.reads, 1);
});

test("a currently empty nearest survey offers the next lawful source even with existing supply wings", () => {
  const f = planner({ unavailable: (_typeID, systemID) => systemID === 41,
    hasSource: systemID => systemID !== 41 });
  assert.equal(f.select([f.miner]).get("10:1")[0].systemID, 2);
  const full = planner();
  const result = full.select([full.miner], 0, new Map([[500020, 4]]));
  // Owner decision, 14 Oct 2026: no trip caps; four active wings cannot suppress planning.
  assert.equal(result.size, 1); assert.equal(full.trees, 1); assert.equal(full.reads, 1);
  assert.equal(result.get("10:1")[0].systemID, 41);
});

test("one dispatch shares geography reads and ranks no more than 32 source systems per origin", () => {
  const f = planner();
  const miners = Array.from({ length: 5000 }, () => ({ family: "hauler" }));
  miners.push(...Array.from({ length: 40 }, (_, i) => ({ ...f.miner, currentSystemID: i + 100 })));
  const result = f.select(miners, 0);
  assert.equal(result.size, 16); assert.equal(f.trees, 16); assert.equal(f.reads, 1);
  assert.equal(result.work.origins, 16); assert.ok(result.work.sourceSystems <= 512);
  assert.ok(result.work.offered <= 128);
});

test("mineral needs rotate without allowing an impossible large need to starve a legal source", () => {
  const f = planner({
    shortfalls: () => [34, 36, 37, 38, 39, 40, 11399].map(mineralTypeID => ({ factionID: 500020,
      mineralTypeID, shortfall: 500000000, factoryShortfall: 0 })),
    ores: [19, 1223].map(typeID => ({ typeID, priceAnchor: 100 })),
    portion: typeID => ({ portionSize: 100, perPortion: new Map([[typeID === 19 ? 34 : 37, 24000]]) }),
  });
  const types = new Set();
  for (let minute = 0; minute < 8; minute++) for (const row of f.select([f.miner], minute * 60000).get("10:1")) types.add(row.typeID);
  assert.deepEqual([...types].sort((a, b) => a - b), [19, 1223]);
});

test("a measured mineral deficit takes precedence until supply catches use", () => {
  const f = planner({
    shortfalls: () => [34, 37].map(mineralTypeID => ({ factionID: 500020,
      mineralTypeID, shortfall: 1000, factoryShortfall: 1000,
      measuredSupplyBehindUse: mineralTypeID === 34 })),
    ores: [{ typeID: 19 }, { typeID: 1223 }],
    portion: typeID => ({ portionSize: 100, perPortion: new Map([[typeID === 19 ? 34 : 37, 100]]) }),
  });
  assert.equal(f.select([f.miner], 60000).get("10:1")[0].typeID, 19,
    "rotation cannot defer the mineral whose measured flow is already behind consumption");
  f.d.shortfalls = () => [34, 37].map(mineralTypeID => ({ factionID: 500020,
    mineralTypeID, shortfall: 1000, factoryShortfall: 1000 }));
  assert.equal(f.select([f.miner], 60000).get("10:1")[0].typeID, 1223,
    "ordinary mineral rotation resumes after the measured deficit clears");
});

const { createPirateMining } = require("../src/_secondary/pirateMining");
function dispatchFixture(factions = [500020]) {
  const state = { flights: {} }, flights = state.flights;
  let suppliedReads = 0, assignments = 0, siteReads = 0;
  for (const faction of factions) for (let index = 0; index < 8; index++) {
    const miner = `m-${faction}-${index}`, escort = `e-${faction}-${index}`;
    flights[miner] = { flightID: miner, family: "miner", rung: 3, homeFactionID: faction,
      homeCorporationID: faction, currentSystemID: faction, operationalBaseStationID: faction * 10,
      phase: "docked", pirateMining: { resource: "ore" } };
    flights[escort] = { ...flights[miner], flightID: escort, family: "escort", pirateMining: undefined };
  }
  const d = { state: () => state, mark() {}, markMeta() {}, holdUnits: () => 0,
    supplied: () => { suppliedReads++; return true; }, destinations: () => [],
    supplyTargets: () => {
      const result = new Map(factions.map(faction => [faction,
        Array.from({ length: 8 }, (_, i) => ({ systemID: faction * 100 + i + 100, systemIDs: [faction, faction * 100 + i + 100],
          typeID: 19, requestedUnits: 20000, proactive: true }))]));
      return result;
    },
    site(systemID, _moon, typeID, selection) {
      const site = { systemID, anchorID: systemID * 100, typeID };
      if (!selection.pass.canUse(site, selection.miner)) { selection.reason = "occupied"; return null; }
      siteReads++; return site;
    },
    supplyWorkDuration: () => 40 * 60000,
    journeys: {
      assign(id, spec) { assignments++; flights[id].missionJourney = { ...spec, status: "outbound", home: flights[id].operationalBaseStationID }; flights[id].phase = "mission_waiting"; return { success: true }; },
      handoff(id, ownerID, spec) { assert.equal(ownerID, flights[id].missionJourney.ownerID); assert.equal(spec.preserveHome, true);
        Object.assign(flights[id].missionJourney, spec, { status: "outbound" }); return { success: true }; },
      returnHome(id) { flights[id].missionJourney.status = "returning"; return { success: true }; },
    },
  };
  return { state, flights, d, dispatch: createPirateMining(d), get assignments() { return assignments; },
    get siteReads() { return siteReads; }, get suppliedReads() { return suppliedReads; } };
}
const activeMiners = f => Object.values(f.flights).filter(row => row.family === "miner" && row.lowsecExpedition?.supply);

test("all eligible existing supply wings launch without faction, worldwide or dispatch trip caps", () => {
  for (const factions of [[500020], [500010, 500011, 500012, 500019, 500020]]) {
    const total = factions.length * 8, f = dispatchFixture(factions);
    for (let i = 0; i < 5000; i++) f.flights[`background-${i}`] = { family: "hauler", phase: "docked" };
    for (let minute = 0; minute < 15; minute++) {
      const before = activeMiners(f).length;
      f.dispatch(1 + minute * 60000);
      // Owner decision, 14 Oct 2026: no trip caps; launch every eligible crew on the first pass.
      assert.equal(activeMiners(f).length - before, minute === 0 ? total : 0);
    }
    assert.equal(activeMiners(f).length, total);
    assert.equal(f.siteReads, total, "blocked candidates never prepare finite sites");
    assert.equal(f.assignments, total * 2, "only existing miner and escort crews are claimed");
  }
  const f = planner({ shortfalls: () => [{ factionID: 500020, mineralTypeID: 34, shortfall: 100, measuredSupplyBehindUse: true }] });
  // Owner decision, 14 Oct 2026: measured deficits prioritize wants, without a wing ceiling.
  assert.equal(f.select([f.miner], 0, new Map([[500020, 40]])).get("10:1").length, 8);
  f.d.shortfalls = () => [{ factionID: 500020, mineralTypeID: 34, shortfall: 100 }];
  // Owner decision, 14 Oct 2026: balanced or unknown rates impose no trip cap either.
  assert.equal(f.select([f.miner], 0, new Map([[500020, 40]])).get("10:1").length, 8);
});

test("remote escort rendezvous persists across restart and keeps each crew's return berth", () => {
  const f = dispatchFixture();
  for (const row of Object.values(f.flights)) if (row.family === "escort") row.currentSystemID = 2;
  f.d.rendezvousPath = (escort, miner) => [escort.currentSystemID, 3, miner.currentSystemID];
  f.dispatch = createPirateMining(f.d);
  f.dispatch(1);
  const miner = activeMiners(f)[0], op = miner.lowsecExpedition, escort = f.flights[op.escortFlightID];
  assert.equal(op.status, "rendezvous");
  assert.equal(escort.missionJourney.destination.anchorID, miner.operationalBaseStationID);
  assert.equal(escort.currentSystemID, 2, "claim does not teleport an escort");
  assert.equal(op.workDurationMs, 30 * 60000);
  assert.deepEqual(escort.lowsecExpedition.rendezvousSystemIDs, [2, 3, miner.currentSystemID]);
  const saved = structuredClone(f.state);
  const restored = createPirateMining({ ...f.d, state: () => saved,
    journeys: { ...f.d.journeys, handoff(id, _owner, spec) {
      assert.equal(spec.preserveHome, true); Object.assign(saved.flights[id].missionJourney, spec, { status: "outbound" }); return { success: true };
    } } });
  const m = saved.flights[miner.flightID], e = saved.flights[escort.flightID];
  m.missionJourney.status = "arrived"; e.missionJourney.status = "arrived"; e.currentSystemID = m.currentSystemID;
  const homes = [m.missionJourney.home, e.missionJourney.home];
  restored(60001);
  assert.equal(m.lowsecExpedition.status, "outbound"); assert.equal(e.lowsecExpedition.status, "outbound");
  assert.deepEqual([m.missionJourney.home, e.missionJourney.home], homes);
  assert.equal(m.missionJourney.destination.anchorID, op.site.anchorID);
});

test("eligible supply crews launch together and intervening ticks preserve their trips", () => {
  const factions = [500010, 500011, 500012, 500019, 500020], f = dispatchFixture(factions);
  f.d.destinations = miner => [{ systemID: miner.homeFactionID * 1000,
    systemIDs: [miner.currentSystemID, miner.homeFactionID * 1000] }];
  f.dispatch = createPirateMining(f.d);
  for (let minute = 0; minute < 5; minute++) {
    const before = activeMiners(f).length;
    f.dispatch(1 + minute * 60000);
    // Owner decision, 14 Oct 2026: no two-start cap; all forty supplied wings may leave.
    assert.equal(activeMiners(f).length - before, minute === 0 ? 40 : 0);
    f.dispatch(15001 + minute * 60000);
    // Owner decision, 14 Oct 2026: no capped backlog; the minute cadence still prevents replanning.
    assert.equal(activeMiners(f).length - before, minute === 0 ? 40 : 0, "the planner waits until its next minute");
    for (const row of Object.values(f.flights).filter(row => row.pirateMining)) {
      assert.ok(!row.lowsecExpedition || row.lowsecExpedition.supply,
        "an existing supply trip must not be replaced by a domestic fallback");
    }
  }
  assert.deepEqual([...new Set(activeMiners(f).map(row => row.homeFactionID))].sort(), factions);
  assert.equal(Object.keys(f.flights).length, 80, "waiting creates no additional crew");
});

test("overlapping rendezvous and mining paths keep both original homes reachable", () => {
  const route = require("../src/_secondary/pirateMiningRendezvous").route;
  const operation = { rendezvousSystemIDs: [1, 2, 3, 4], systemIDs: [4, 3, 2, 5, 6] };
  assert.deepEqual(route(operation, 1, 4), [1, 2, 3, 4]);
  assert.deepEqual(route(operation, 4, 6), [4, 3, 2, 5, 6]);
  assert.deepEqual(route(operation, 6, 1), [6, 5, 2, 1]);
  assert.equal(route(operation, 6, 100), null, "no unsaved edge grants a route");
});

test("moon, recovery and pending-cargo claims stay unavailable to supply", () => {
  const f = dispatchFixture();
  f.flights["e-500020-0"].pirateMiningEscort = true;
  f.flights["e-500020-1"].retirementOperationID = "return-real-fit";
  f.flights["e-500020-2"].freightJobID = "freight";
  f.flights["m-500020-0"].miningManifest = { depositStatus: "pending" };
  f.dispatch(1);
  assert.ok(activeMiners(f).every(row => !["e-500020-0", "e-500020-1", "e-500020-2"].includes(row.lowsecExpedition.escortFlightID)));
  assert.equal(f.flights["m-500020-0"].lowsecExpedition, undefined);
});

test("pirate supply reads every real mineral gap, including gaps omitted by a projected cargo vector", () => {
  const fromPolicy = require("../src/_secondary/pirateMiningShortfalls").fromPolicy;
  const mineral = { shortfall: 100000, orePotential: 20, promised: 10, inbound: 5,
    sampleOnlineMs: 60000, burnPerDay: 1000, refinedPerDay: 900, bases: [{ working: 100, ready: 30 }] };
  const rows = fromPolicy({ revision: 1, factions: [{ factionID: 500020,
    minerals: [34, 37].map(typeID => ({ ...mineral, typeID })), mining: { shortages: [{ mineralTypeID: 34 }] } }] });
  assert.deepEqual(rows.map(row => row.mineralTypeID), [34, 37]);
  assert.ok(rows.every(row => row.factoryShortfall === 35 && row.measuredSupplyBehindUse && row.shortfall === 100000));
});

test("failed escort candidates share one readiness pass and null selection per faction origin", () => {
  const f = dispatchFixture();
  let escortHolds = 0;
  for (const row of Object.values(f.flights)) if (row.family === "escort") row.homeFactionID = 500010;
  for (let index = 0; index < 5000; index++) f.flights[`unrelated-${index}`] = {
    flightID: `unrelated-${index}`, family: "escort", homeFactionID: 500011,
    currentSystemID: index % 16, phase: "docked" };
  f.d.holdUnits = flight => { if (flight.family === "escort") escortHolds++; return 0; };
  f.dispatch = createPirateMining(f.d); f.dispatch(1);
  assert.equal(activeMiners(f).length, 0);
  assert.equal(escortHolds, 5008, "eight failed candidates per miner never reread any escort hold");
  const selector = require("../src/_secondary/pirateMiningRendezvous").createEscortSelector;
  let readiness = 0, paths = 0;
  const rows = Array.from({ length: 1000 }, (_, index) => ({ flightID: `e${index}`,
    homeFactionID: 500020, currentSystemID: 2 }));
  const select = selector({ rendezvousPath: () => { paths++; return null; } },
    () => { readiness++; return true; }, () => true, rows);
  for (let miner = 0; miner < 40; miner++) for (let candidate = 0; candidate < 8; candidate++)
    assert.equal(select({ homeFactionID: 500020, currentSystemID: 1 }), null);
  assert.equal(readiness, rows.length); assert.equal(paths, 1);
});

test("claiming a selected escort invalidates every origin that chose it", () => {
  const selector = require("../src/_secondary/pirateMiningRendezvous").createEscortSelector;
  const rows = ["a", "b"].map(flightID => ({ flightID, homeFactionID: 500020, currentSystemID: 2 }));
  const select = selector({ rendezvousPath: (escort, miner) => [escort.currentSystemID, miner.currentSystemID] },
    () => true, () => true, rows);
  const one = { homeFactionID: 500020, currentSystemID: 1 }, three = { ...one, currentSystemID: 3 };
  assert.equal(select(one), rows[0]); assert.equal(select(three), rows[0]);
  select.claim(rows[0]); assert.equal(select(one), rows[1]); assert.equal(select(three), rows[1]);
  select.claim(rows[1]); assert.equal(select(one), null); assert.equal(select(three), null);
});

test("failed source surveys are shared by a dispatch and refreshed on the next pass", () => {
  const f = dispatchFixture();
  for (let index = 0; index < 5000; index++) f.flights[`background-${index}`] = {
    family: "hauler", phase: "docked" };
  let reads = 0, available = false;
  f.d.site = (systemID, _moon, typeID, selection) => {
    const site = { systemID, anchorID: systemID * 100, typeID };
    if (!selection.pass.canUse(site, selection.miner)) { selection.reason = "occupied"; return null; }
    reads++;
    return available ? site : null;
  };
  f.dispatch = createPirateMining(f.d);
  f.dispatch(1);
  assert.equal(reads, 8, "eight miners share eight failed finite-source surveys, rather than repeating all 64");
  assert.equal(f.assignments, 0, "a failed survey claims no crew or journey");
  assert.equal(activeMiners(f).length, 0);
  available = true;
  f.dispatch(60001);
  // Owner decision, 14 Oct 2026: no trip caps; the next pass surveys all eight newly usable sites.
  assert.equal(reads, 16, "the next dispatch sees new resources and surveys every launched source");
  assert.equal(activeMiners(f).length, 8);
  assert.equal(f.assignments, 16, "only the eight existing miners and escorts are claimed");
});

test("a failed survey for one ore cannot hide another ore in the same system", () => {
  const f = dispatchFixture([500020, 500019]);
  f.d.supplyTargets = () => new Map([500020, 500019].map(faction => [faction,
    Array.from({ length: 8 }, (_, index) => ({ systemID: 100 + index,
      systemIDs: [faction, 100 + index], typeID: faction === 500020 ? 19 : 20,
      requestedUnits: 20000, proactive: true }))]));
  let reads = 0;
  f.d.site = (systemID, _moon, typeID, selection) => {
    const site = { systemID, anchorID: systemID * 100, typeID };
    if (!selection.pass.canUse(site, selection.miner)) { selection.reason = "occupied"; return null; }
    reads++;
    return typeID === 19 ? null : site;
  };
  f.dispatch = createPirateMining(f.d);
  f.dispatch(1);
  // Owner decision, 14 Oct 2026: no trip caps; every crew with the usable ore can launch.
  assert.equal(reads, 16, "failed ore surveys and successful surveys retain separate answers");
  assert.equal(activeMiners(f).length, 8);
  assert.ok(activeMiners(f).every(miner => miner.lowsecExpedition.typeID === 20));
});

test("possible-only ore takes no shortlist place; the next needed ore is offered and launched", () => {
  const calls = new Map();
  const f = planner({
    shortfalls: () => [35, 34].map(mineralTypeID => ({ factionID: 500020,
      mineralTypeID, shortfall: 1000, factoryShortfall: mineralTypeID === 35 ? 1000 : 500 })),
    ores: [{ typeID: 17426 }, { typeID: 1230 }],
    portion: typeID => ({ portionSize: 100, perPortion: new Map([[typeID === 17426 ? 35 : 34, 100]]) }),
    hasSource(systemID, typeID) {
      const key = `${systemID}:${typeID}`;
      calls.set(key, (calls.get(key) || 0) + 1);
      return typeID === 1230 && systemID === 2;
    },
  });
  const crew = dispatchFixture();
  for (const flight of Object.values(crew.flights)) Object.assign(flight, {
    homeCorporationID: 10, currentSystemID: 1, operationalBaseStationID: 100,
  });
  let offers;
  crew.d.supplyTargets = (...args) => (offers = f.select(...args));
  createPirateMining(crew.d)(0);
  assert.deepEqual(offers.get("10:1").map(row => [row.systemID, row.typeID]), [[2, 1230]]);
  assert.equal(activeMiners(crew).length, 1);
  assert.equal(activeMiners(crew)[0].lowsecExpedition.typeID, 1230);
  assert.ok([...calls.values()].every(count => count === 1), "origins, needs and crews share each system/ore answer");
  assert.equal(calls.size, 80, "both ores are checked in forty lawful systems; 5,000 unrelated systems are never surveyed");
});

test("source and offer limits still bound a large pass that exhausts every current want", () => {
  const needsSeen = new Set(), calls = new Map();
  const f = planner({
    shortfalls: () => Array.from({ length: 65 }, (_, i) => ({ factionID: 500020,
      mineralTypeID: 34 + i, shortfall: 1000, factoryShortfall: 0 })),
    portion: () => ({ portionSize: 100, perPortion: { get(id) { needsSeen.add(id); return 100; } } }),
    hasSource(systemID, typeID) {
      const key = `${systemID}:${typeID}`;
      calls.set(key, (calls.get(key) || 0) + 1); return false;
    },
  });
  const miners = Array.from({ length: 40 }, (_, i) => ({ ...f.miner, currentSystemID: 100 + i }));
  const empty = f.select(miners);
  assert.equal(empty.work.origins, 16);
  assert.ok(empty.work.sourceSystems <= 16 * 32 && empty.work.offered <= 16 * 8);
  // Owner, 6 October 2026: consider all wants, however many there are.
  // This deliberately replaces the former assertion pinning fifteen wants.
  assert.deepEqual([...needsSeen], Array.from({ length: 65 }, (_, i) => 34 + i));
  assert.equal(calls.size, 40); assert.ok([...calls.values()].every(n => n === 1));
  f.d.hasSource = () => true;
  const full = f.select(miners);
  assert.equal(full.size, 16); assert.equal(full.work.offered, 128);
  assert.ok(full.work.sourceSystems <= 512);
  assert.ok([...full.values()].every(rows => rows.length === 8));
  // Owner decision, 14 Oct 2026: remove the unused source constant, preserving the real origin search limit.
  assert.equal(require("../src/_secondary/pirateMiningSupply").MAX_ORIGINS_PER_PASS, 16);
});

test("walking later wants preserves measured/factory priority and each group's minute rotation", () => {
  const needs = [
    { mineralTypeID: 34, factoryShortfall: 100, measuredSupplyBehindUse: true },
    { mineralTypeID: 35, factoryShortfall: 200, measuredSupplyBehindUse: true },
    { mineralTypeID: 36, factoryShortfall: 0, measuredSupplyBehindUse: true },
    { mineralTypeID: 37, factoryShortfall: 100 },
    { mineralTypeID: 38, factoryShortfall: 200 },
    { mineralTypeID: 39, factoryShortfall: 0 },
    { mineralTypeID: 40, factoryShortfall: 0 },
  ];
  const f = planner({ shortfalls: () => needs.map(row => ({ factionID: 500020, shortfall: 1000, ...row })),
    ores: needs.map(row => ({ typeID: row.mineralTypeID + 100 })),
    portion: typeID => ({ portionSize: 100, perPortion: new Map([[typeID - 100, 100]]) }),
    systems: () => [2], paths: () => new Map([[2, [1, 2]]]),
  });
  const types = minute => f.select([f.miner], minute * 60000).get("10:1").map(row => row.typeID - 100);
  assert.deepEqual(types(0), [35, 34, 36, 38, 37, 39, 40]);
  assert.deepEqual(types(1), [34, 35, 36, 37, 38, 40, 39]);
});

test("successful surveys are shared across refit-blocked crews and domestic candidates in the same dispatch", () => {
  const f = dispatchFixture();
  f.d.prepareMiner = () => ({ success: false, errorMsg: "MINING_ORE_FIT_NOT_IN_STOCK" });
  f.d.destinations = () => [{ systemID: 500020 * 100 + 100, systemIDs: [500020, 500020 * 100 + 100], typeID: 19 }];
  const dispatch = createPirateMining(f.d);
  dispatch(0);
  assert.equal(f.siteReads, 8, "eight successful system/ore answers cover all eight crews and the duplicate domestic fallback");
  assert.equal(activeMiners(f).length, 0); assert.equal(f.assignments, 0, "source availability cannot bypass the real refit refusal");
  dispatch(60000);
  assert.equal(f.siteReads, 16, "the next pass does not retain positive site answers");
});

function backupPlanner(overrides = {}) {
  return planner({
    shortfalls: () => [34, 37].map((mineralTypeID, i) => ({ factionID: 500020,
      mineralTypeID, shortfall: 1000, factoryShortfall: 1000 - i })),
    ores: [{ typeID: 1230, volume: 0.1 }, { typeID: 19, volume: 16 }],
    portion: typeID => ({ portionSize: 100, perPortion: new Map([[typeID === 1230 ? 34 : 37, 100]]) }),
    systems: typeID => typeID === 1230 ? [1] : [2, 3],
    paths: () => new Map([[1, [1]], [2, [1, 2]], [3, [1, 2, 3]]]),
    hasSource: (systemID, typeID) => ({ ordinary: typeID === 19 && systemID === 2,
      homeBackup: typeID === 1230 && systemID === 1 }),
    ...overrides,
  });
}

test("a later needed mineral's real escorted source excludes an earlier nearest home backup", () => {
  const f = backupPlanner();
  const rows = f.select([f.miner]).get("10:1");
  assert.deepEqual(rows.map(row => [row.typeID, row.systemID]), [[19, 2]]);
  assert.ok(rows.every(row => row.requiresEscort && !row.homeBackup));
});

test("backup is offered only after every want has no other real reachable source", () => {
  for (const other of ["empty", "outside-reach"]) {
    const f = backupPlanner({ hasSource: (systemID, typeID) => ({
      ordinary: other === "outside-reach" && systemID === 99 && typeID === 19,
      homeBackup: systemID === 1 && typeID === 1230,
    }), systems: typeID => typeID === 1230 ? [1] : [2, 99] });
    const rows = f.select([f.miner]).get("10:1");
    assert.equal(rows.length, 1, other);
    assert.equal(rows[0].homeBackup, true); assert.equal(rows[0].requiresEscort, false);
    assert.equal(rows[0].typeID, 1230); assert.equal(rows[0].systemID, 1);
  }
});

test("a real home belt or ordinary home site also excludes backup without changing distance order", () => {
  const f = backupPlanner({ systems: typeID => typeID === 1230 ? [1, 2] : [],
    hasSource: systemID => ({ ordinary: true, homeBackup: systemID === 1 }) });
  const rows = f.select([f.miner]).get("10:1");
  assert.deepEqual(rows.map(row => row.systemID), [1, 2]);
  assert.ok(rows.every(row => !row.homeBackup));
});

test("all sixty-five wants are inspected even when the first want fills eight ordinary offers", () => {
  const seen = new Set(), questions = new Map();
  const f = planner({
    shortfalls: () => Array.from({ length: 65 }, (_, i) => ({ factionID: 500020,
      mineralTypeID: 100 + i, shortfall: 1000, factoryShortfall: 0 })),
    portion: () => ({ portionSize: 100, perPortion: { get(id) { seen.add(id); return 100; } } }),
    hasSource(systemID, typeID) {
      const key = `${systemID}:${typeID}`; questions.set(key, (questions.get(key) || 0) + 1); return true;
    },
  });
  assert.equal(f.select([f.miner]).get("10:1").length, 8);
  assert.deepEqual([...seen], Array.from({ length: 65 }, (_, i) => 100 + i));
  assert.equal(questions.size, 8, "eight nearest real systems already determine all eight ordered offers");
  assert.ok([...questions.values()].every(n => n === 1));
});

test("every pirate faction receives real offers of either kind while sharing current source questions", () => {
  const questions = new Map(), factions = [500010, 500011, 500012, 500019, 500020];
  const f = backupPlanner({ shortfalls: () => factions.map(factionID => ({ factionID,
    mineralTypeID: 34, shortfall: 1000, factoryShortfall: 0 })),
    hasSource(systemID, typeID) {
      const key = `${systemID}:${typeID}`; questions.set(key, (questions.get(key) || 0) + 1);
      return { ordinary: false, homeBackup: systemID === 1 && typeID === 1230 };
    } });
  const miners = factions.map(homeFactionID => ({ ...f.miner, homeFactionID, homeCorporationID: homeFactionID }));
  const rows = f.select([...Array.from({ length: 5000 }, () => ({ family: "hauler" })), ...miners]);
  assert.equal(rows.size, 5);
  assert.ok([...rows.values()].every(choices => choices.length === 1 && choices[0].homeBackup));
  assert.equal(questions.size, 1); assert.ok([...questions.values()].every(n => n === 1));
  f.d.hasSource = () => ({ ordinary: true, homeBackup: true });
  assert.ok([...f.select(miners).values()].every(choices => choices.length === 1 && !choices[0].homeBackup));
});

test("a stale miss cannot hide today's only real source", () => {
  const f = planner({ unavailable: () => true });
  assert.equal(f.select([f.miner]).get("10:1")[0].systemID, 41);
});

test("another origin's legal main source excludes backup offers for the same faction", () => {
  const f = backupPlanner({ paths: miner => miner.currentSystemID === 1
    ? new Map([[1, [1]]]) : new Map([[1, [4, 1]], [2, [4, 2]]]) });
  const second = { ...f.miner, currentSystemID: 4 };
  const rows = f.select([f.miner, second]);
  assert.deepEqual(rows.get("10:1"), []);
  assert.deepEqual(rows.get("10:4").map(row => [row.typeID, row.systemID]), [[19, 2]]);
  assert.equal(rows.work.offered, 1);
});

test("many early origins cannot leave another faction without its real offers", () => {
  const factions = [500010, 500011, 500012, 500019, 500020];
  const f = planner({ shortfalls: () => factions.map(factionID => ({ factionID,
    mineralTypeID: 34, shortfall: 1000, factoryShortfall: 0 })) });
  const miners = [
    ...Array.from({ length: 40 }, (_, i) => ({ ...f.miner, homeFactionID: 500010, currentSystemID: 100 + i })),
    ...factions.slice(1).map(homeFactionID => ({ ...f.miner, homeFactionID, homeCorporationID: homeFactionID })),
  ];
  const result = f.select(miners);
  assert.equal(result.size, 16); assert.equal(f.trees, 16);
  assert.ok(factions.every(id => [...result].some(([key, rows]) => rows.length &&
    miners.find(m => `${m.homeCorporationID}:${m.currentSystemID}` === key).homeFactionID === id)));
});

test("a main source reachable only from a later origin excludes every earlier backup of that faction", () => {
  const f = backupPlanner({ paths: miner => miner.currentSystemID < 116
    ? new Map([[1, [miner.currentSystemID, 1]]])
    : new Map([[1, [miner.currentSystemID, 1]], [2, [miner.currentSystemID, 2]]]) });
  const miners = Array.from({ length: 20 }, (_, i) => ({ ...f.miner, currentSystemID: 100 + i }));
  const result = f.select(miners);
  assert.equal(result.size, 16);
  assert.deepEqual(result.get("10:116").map(row => [row.typeID, row.systemID]), [[19, 2]]);
  assert.ok([...result.values()].flat().every(row => !row.homeBackup));
  assert.equal(result.work.origins, 17, "one additional origin proves the main route before fallback");
});

test("a later origin with today's only real source replaces an early empty origin list", () => {
  const f = planner({ systems: () => [2], paths: miner => miner.currentSystemID < 116
    ? new Map() : new Map([[2, [miner.currentSystemID, 2]]]) });
  const miners = Array.from({ length: 20 }, (_, i) => ({ ...f.miner, currentSystemID: 100 + i }));
  const result = f.select(miners);
  assert.equal(result.size, 16); assert.equal(result.get("10:116")[0].systemID, 2);
  assert.equal(result.work.origins, 17); assert.equal(result.work.offered, 1);
});

test("a full shortlist asks only about the winning ore, with a realistic unrelated population", () => {
  let questions = 0, spawnChecks = 0;
  const f = planner({
    ores: Array.from({ length: 45 }, (_, i) => ({ typeID: 100 + i, volume: i + 1 })),
    spawnable: () => { spawnChecks++; return true; },
    hasSource: () => { questions++; return true; },
  });
  const miners = [...Array.from({ length: 5000 }, () => ({ family: "hauler" })), f.miner];
  const rows = f.select(miners).get("10:1");
  assert.deepEqual(rows.map(row => [row.typeID, row.systemID]),
    [41, 2, 3, 4, 5, 6, 7, 8].map(id => [100, id]));
  assert.equal(questions, 8, "the other 44 ores cannot displace the eight winning offers");
  assert.equal(spawnChecks, 45, "static spawnability is asked once per ore within the pass");
  assert.deepEqual(f.select(miners, 60000).get("10:1"), rows);
  assert.equal(questions, 16, "source answers expire before the next planning minute");
});

test("a depleted nearest source re-ranks the ore before any further systems are surveyed", () => {
  const questions = [];
  const f = planner({ ores: [{ typeID: 100, volume: 1 }, { typeID: 101, volume: 10 }],
    hasSource(systemID, typeID) { questions.push([systemID, typeID]); return typeID === 101 || systemID !== 41; } });
  const rows = f.select([f.miner]).get("10:1");
  assert.deepEqual(rows.map(row => [row.typeID, row.systemID]),
    [41, 2, 3, 4, 5, 6, 7, 8].map(id => [101, id]));
  assert.deepEqual(questions, [[41, 100], ...[41, 2, 3, 4, 5, 6, 7, 8].map(id => [id, 101])]);
});

test("later wants survey only the remaining shortlist places in their winning ore", () => {
  const questions = [];
  const f = planner({
    shortfalls: () => [34, 35].map((mineralTypeID, i) => ({ factionID: 500020,
      mineralTypeID, shortfall: 1000, factoryShortfall: 1000 - i })),
    ores: [100, 101, 102].map(typeID => ({ typeID, volume: typeID })),
    portion: typeID => ({ portionSize: 100, perPortion: new Map([[typeID === 100 ? 34 : 35, 100]]) }),
    systems: typeID => typeID === 100 ? [2] : Array.from({ length: 40 }, (_, i) => i + 3),
    paths: () => new Map(Array.from({ length: 41 }, (_, i) => [i + 2, [1, i + 2]])),
    hasSource(systemID, typeID) { questions.push([systemID, typeID]); return true; },
  });
  assert.deepEqual(f.select([f.miner]).get("10:1").map(row => [row.systemID, row.typeID]),
    [[2, 100], ...[3, 4, 5, 6, 7, 8, 9].map(id => [id, 101])]);
  assert.equal(questions.length, 8, "no surplus systems or losing ore are surveyed after the list is fixed");
});

test("later origins reuse the same typed proof that excludes an earlier backup", () => {
  const questions = new Map();
  const f = backupPlanner({ paths: miner => miner.currentSystemID < 116
    ? new Map([[1, [miner.currentSystemID, 1]]])
    : new Map([[1, [miner.currentSystemID, 1]], [2, [miner.currentSystemID, 2]]]),
    hasSource(systemID, typeID) {
      const key = `${systemID}:${typeID}`; questions.set(key, (questions.get(key) || 0) + 1);
      return { ordinary: systemID === 2 && typeID === 19, homeBackup: systemID === 1 && typeID === 1230 };
    } });
  const miners = Array.from({ length: 20 }, (_, i) => ({ ...f.miner, currentSystemID: 100 + i }));
  const result = f.select(miners);
  assert.deepEqual(result.get("10:116").map(row => [row.typeID, row.systemID]), [[19, 2]]);
  assert.ok([...result.values()].flat().every(row => !row.homeBackup));
  assert.deepEqual([...questions], [["1:1230", 1], ["2:19", 1]],
    "the inventory proof and the later origin share one question, including the positive answer");
});

test("escort gear is checked only for requested factions, with unchanged order, exclusions and claims", () => {
  const selector = require("../src/_secondary/pirateMiningRendezvous").createEscortSelector;
  const rows = Array.from({ length: 5000 }, (_, index) => ({ flightID: `unrelated-${index}`,
    homeFactionID: 500010, currentSystemID: 1 }));
  rows.push(...["empty", "first", "second"].map(flightID => ({ flightID, homeFactionID: 500020, currentSystemID: 1 })));
  let readiness = 0, gear = 0;
  const build = () => selector({}, () => { readiness++; return true; }, escort => { gear++; return escort.flightID !== "empty"; }, rows);
  const select = build(), miner = { homeFactionID: 500020, currentSystemID: 1 };
  assert.equal(readiness, rows.length); assert.equal(gear, 0, "idle factions cause no fit or stock question");
  assert.equal(select(miner).flightID, "first"); assert.equal(gear, 3);
  for (let crew = 0; crew < 100; crew++) assert.equal(select(miner).flightID, "first");
  assert.equal(gear, 3, "every requested faction is qualified once within the dispatch");
  select.claim(select(miner));
  assert.equal(select(miner).flightID, "second"); assert.equal(gear, 3);
  assert.equal(build()(miner).flightID, "first"); assert.equal(gear, 6, "the next dispatch reads current gear afresh");
});

test("one pass candidate view covers all current origins without changing the ordered offers", () => {
  let views = 0, queries = 0;
  const eager = planner(), scoped = planner({
    systems: () => { throw new Error("a bounded view must not build the whole-world candidate catalogue"); },
    systemsIn(ids) {
      views++;
      assert.deepEqual(ids, Array.from({ length: 41 }, (_, i) => i + 1));
      return typeID => { queries++; return eager.d.systems(typeID).filter(id => ids.includes(id)); };
    },
  });
  const miners = [...Array.from({ length: 5000 }, () => ({ family: "hauler" })),
    ...Array.from({ length: 40 }, (_, i) => ({ ...eager.miner, currentSystemID: i + 100 }))];
  const expected = eager.select(miners), actual = scoped.select(miners);
  assert.deepEqual([...actual], [...expected]);
  assert.deepEqual(actual.attempts, expected.attempts);
  // Owner decision, 14 Oct 2026: trip caps are gone; both paths must retain identical bounded search work.
  assert.deepEqual(actual.work, expected.work);
  assert.equal(views, 1); assert.equal(queries, 1); assert.equal(actual.work.intelligenceReads, 1);
  scoped.select(miners, 60_000);
  assert.equal(views, 2, "each planning pass supplies its current lawful destinations");
});

test("retained static candidates never offer ore after depletion and see renewed ore at the next pass", () => {
  let present = true, descriptions = 0;
  const intelligence = require("../src/services/mining/miningResourceIntelligence").createResourceIntelligenceService({
    repo: { read: (_table, pointer) => pointer === "/" ? { success: true, data: { systems:
      Object.fromEntries(Array.from({ length: 40 }, (_, i) => [i + 2, [19]])) } } : { success: false } },
    logger: { warn() {}, error() {} }, listCorridorSystemIDs: () => [],
    resolveBand() { descriptions++; return null; },
  });
  const f = planner({ systemsIn: ids => intelligence.createCandidateView(ids),
    systems: () => { throw new Error("use the bounded catalogue"); }, hasSource: () => present });
  const first = f.select([f.miner]); assert.equal(first.get("10:1").length, 8); assert.equal(descriptions, 40);
  present = false;
  assert.deepEqual(f.select([f.miner], 60_000).get("10:1"), []);
  assert.equal(descriptions, 40, "static candidates are reused, live ore answers are not");
  present = true;
  assert.deepEqual([...f.select([f.miner], 120_000)], [...first]); assert.equal(descriptions, 40);
});

// b23 O9: a behind-use Tritanium want with eight home sources must leave room
// for a factory-short rare want's single admitted source.
function rarePlanner(onlyTritanium) {
  const home = [1, 2, 3, 4, 5, 6, 7, 8];
  return planner({
    shortfalls: () => [
      { factionID: 500020, mineralTypeID: 34, shortfall: 1e6, factoryShortfall: 0, measuredSupplyBehindUse: true },
      ...(onlyTritanium ? [] : [{ factionID: 500020, mineralTypeID: 37, shortfall: 1000, factoryShortfall: 1000 }]),
    ],
    corridor: () => ({ homeSystemIDs: home, admitted: [{ systemID: 50 }] }),
    ores: [{ typeID: 1230, volume: 0.1 }, { typeID: 1229, volume: 5 }],
    portion: typeID => ({ portionSize: 100, perPortion: new Map([[typeID === 1230 ? 34 : 37, 100]]) }),
    systems: typeID => typeID === 1230 ? home : [50],
    paths: () => new Map([...home.map(id => [id, id === 1 ? [1] : [1, id]]), [50, [1, 9, 50]]]),
    hasSource: () => true,
  });
}

test("a rare want's only source gets an offer beside eight Tritanium home sources", () => {
  const f = rarePlanner(false);
  const rows = f.select([f.miner]).get("10:1");
  assert.equal(rows.length, 8);
  const isogen = rows.find(row => row.typeID === 1229);
  assert.ok(isogen, "the Isogen source is offered");
  assert.equal(isogen.systemID, 50); assert.equal(isogen.requiresEscort, true); assert.equal(isogen.proactive, false);
  assert.deepEqual(rows.filter(row => row.typeID === 1230).map(row => row.systemID), [1, 2, 3, 4, 5, 6, 7]);
});

test("an origin with one reachable want still fills all eight offers", () => {
  const f = rarePlanner(true);
  const rows = f.select([f.miner]).get("10:1");
  assert.deepEqual(rows.map(row => [row.typeID, row.systemID]), [1, 2, 3, 4, 5, 6, 7, 8].map(id => [1230, id]));
  assert.ok(rows.every(row => row.proactive && !row.homeBackup));
});
