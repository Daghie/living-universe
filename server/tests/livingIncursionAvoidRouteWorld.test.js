"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// b26 review F2 (owner rule 3A, wait docked): a route flight whose next system is a live Incursion
// system and has no allowed way around TURNS BACK and never enters it; a docked route flight whose
// way ahead crosses one stays docked and asks again in 5 min. Same world harness as
// livingDangerPatrolWorld.test.js; the blocked set is a real livingIncursionAvoid service.

const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { createDangerMap, setSharedForTests, BLOCKED_RECHECK_MS } = require("../src/_secondary/livingDangerMap");
const { createIncursionAvoid } = require("../src/_secondary/livingIncursionAvoid");
const root = "../src/space/npc/ambientTraffic/";
const NOW = 1_800_000_000_000;
const topology = () => require("../src/services/market/marketTopology");

function build() {
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger(); ledger.clear();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("INCURSION_TEST_PUBLIC_MARKET_FORBIDDEN"); } } });
  const space = { scenes: new Map() };
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ livingEconomyRuntime: economy,
    corporationStockLedger: ledger, spaceRuntime: space, config: { livingConflictEnabled: true } });
  const plan = universe.plan.buildPopulationPlan(5000, NOW);
  for (const flight of Object.values(plan.flights)) {
    if (flight.family !== "hauler" || !String(flight.routeID).startsWith("lowsec_patrol_")) continue;
    const route = universe.plan.getRouteDefinition(flight.routeID);
    if (route && route.systemIDs.length >= 7) return { universe, plan, flight, route, ledger, space };
  }
  return null;
}

// A pretend Incursion over `systems`, wired as livingIncursionAvoid/server.js wires the real one.
function incursion(systems) {
  const avoid = createIncursionAvoid({ enabled: () => true,
    listTales: () => [{ taleID: 1, terminal: null, placement: { constellationID: 1, systems: systems.map((solarSystemID) => ({ solarSystemID })) } }] });
  avoid.rebuild();
  const map = createDangerMap({ now: () => NOW, log: () => {}, blocked: avoid });
  setSharedForTests(map);
  return map;
}

function place(ctx, fields) {
  const { universe, plan, flight, route, ledger } = ctx;
  const state = require("./helpers/livingWorld").buildUniverseState({
    actors: Object.values(plan.actors).filter((a) => flight.actorIDs.includes(a.actorID)), flights: [flight],
    corporateTerritories: plan.corporateTerritories, nowMs: NOW });
  universe._testing.setRuntimeStateForTest(state, NOW);
  universe._testing.setRouteDefinitionsForTest([route]);
  ledger.factionAccess.configure(state);
  const live = state.flights[flight.flightID];
  Object.assign(live, { materialized: false, nextTransitionAtMs: NOW, direction: 1 }, fields);
  return live;
}

test("F2: a route flight with no way around a new Incursion turns back and never enters it", { skip }, () => {
  try {
    const ctx = build();
    assert.ok(ctx, "a lowsec patrol hauler route of 7+ systems");
    const ids = ctx.route.systemIDs;
    const at = 2;
    // The next system and every other neighbour of this one (but the way back) are Incursion
    // systems: the only allowed ways start back the way it came (a detour via the system behind,
    // or a plain turn back). Either way it never enters the Incursion.
    const blocked = [...topology().getNeighborSystemIDs(ids[at])].filter((id) => id !== ids[at - 1]);
    assert.ok(blocked.includes(ids[at + 1]));
    incursion(blocked);
    const live = place(ctx, { phase: "virtual_crossing", currentNodeIndex: at, currentSystemID: ids[at] });
    ctx.universe.machines.tickVirtual(ctx.space, ctx.route, live, NOW);
    assert.equal(live.currentSystemID, ids[at - 1], "jumped back, the only allowed way");
    assert.ok(live.direction === -1 || live.routeID !== ctx.route.routeID, "turned back, or took a detour that starts back");
    assert.ok(!blocked.includes(live.currentSystemID), "never inside the Incursion");
  } finally {
    setSharedForTests(null);
  }
});

test("F2: a docked route flight whose way ahead crosses an Incursion stays docked, re-checked in 5 min", { skip }, () => {
  try {
    const ctx = build();
    assert.ok(ctx);
    const ids = ctx.route.systemIDs;
    // Block every neighbour of the first system ahead but the station system: no detour.
    const blocked = [...topology().getNeighborSystemIDs(ids[0])];
    incursion(blocked);
    const live = place(ctx, { phase: "docked", currentNodeIndex: 0, currentSystemID: ids[0] });
    ctx.universe.machines.tickVirtual(ctx.space, ctx.route, live, NOW);
    assert.equal(live.phase, "docked");
    assert.equal(live.currentSystemID, ids[0]);
    assert.equal(live.lastTransitionReason, "waiting-for-incursion");
    assert.equal(live.nextTransitionAtMs, NOW + BLOCKED_RECHECK_MS);
  } finally {
    setSharedForTests(null);
  }
});

// Review F2a (red on c3e38fdef for case 3): the route ends and the both-blocked hold, flown by the
// real runtime. The flight's system after the tick is never an Incursion system.
test("F2a (3): far end, direction off the route, neighbour blocked: docks at the end, never jumps in", { skip }, () => {
  try {
    const ctx = build();
    assert.ok(ctx);
    const ids = ctx.route.systemIDs;
    const last = ids.length - 1;
    const blocked = [...topology().getNeighborSystemIDs(ids[last])];
    assert.ok(blocked.includes(ids[last - 1]));
    incursion(blocked);
    const live = place(ctx, { phase: "virtual_crossing", currentNodeIndex: last, currentSystemID: ids[last], direction: 1 });
    ctx.universe.machines.tickVirtual(ctx.space, ctx.route, live, NOW);
    assert.ok(!blocked.includes(live.currentSystemID), `never inside the Incursion (in ${live.currentSystemID})`);
    assert.equal(live.currentSystemID, ids[last]);
    assert.ok(["virtual_station_approach", "station_dwell", "docked"].includes(live.phase) ||
      live.lastTransitionReason === "waiting-for-incursion", `docks or holds (phase ${live.phase})`);
  } finally {
    setSharedForTests(null);
  }
});

test("F2a (4): origin end heading out with the next system blocked: docks at the origin", { skip }, () => {
  try {
    const ctx = build();
    assert.ok(ctx);
    const ids = ctx.route.systemIDs;
    const blocked = [...topology().getNeighborSystemIDs(ids[0])];
    assert.ok(blocked.includes(ids[1]));
    incursion(blocked);
    const live = place(ctx, { phase: "virtual_crossing", currentNodeIndex: 0, currentSystemID: ids[0], direction: 1 });
    ctx.universe.machines.tickVirtual(ctx.space, ctx.route, live, NOW);
    assert.equal(live.currentSystemID, ids[0], "stays in its origin system");
    assert.equal(live.phase, "virtual_station_approach", "and docks there");
    assert.equal(live.direction, -1, "settleAtStation's flip leaves it facing the Incursion");
  } finally {
    setSharedForTests(null);
  }
});

test("F2a (5): both ways blocked mid-route: holds 5 min where it is, no flip", { skip }, () => {
  try {
    const ctx = build();
    assert.ok(ctx);
    const ids = ctx.route.systemIDs;
    const at = 2;
    const blocked = [...topology().getNeighborSystemIDs(ids[at])];
    assert.ok(blocked.includes(ids[at - 1]) && blocked.includes(ids[at + 1]));
    incursion(blocked);
    const live = place(ctx, { phase: "virtual_crossing", currentNodeIndex: at, currentSystemID: ids[at], direction: 1 });
    ctx.universe.machines.tickVirtual(ctx.space, ctx.route, live, NOW);
    assert.equal(live.currentSystemID, ids[at]);
    assert.equal(live.direction, 1, "no flip");
    assert.equal(live.lastTransitionReason, "waiting-for-incursion");
    assert.equal(live.nextTransitionAtMs, NOW + BLOCKED_RECHECK_MS);
  } finally {
    setSharedForTests(null);
  }
});
