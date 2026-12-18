"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPlanetaryOperators } = require("../src/_secondary/planetaryOperators");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");

function fixture(unrelatedCount, options = {}) {
  const lanes = {};
  const historyFaction = options.historyFaction || 999;
  for (let i = 0; i < unrelatedCount; i++) lanes[`${historyFaction}:${i}:0`] = {
    laneID: `${historyFaction}:${i}:0`, factionID: historyFaction, planetID: i, lane: 0, operatorKey: "retired", retired: true,
    accruedThroughMs: 1000000, lastAccrualAtMs: 1000000, available: 0, inTransit: 0,
  };
  const counts = { laneRoots: 0, flightWalks: 0, laneRows: 0 };
  let refusedRead = options.refusedRead === true;
  const pool = createFactionResources({
    read(id) {
      if (id === "/factionPlanetaryLanesByID") { counts.laneRoots++; return lanes; }
      if (id.startsWith("/factionPlanetaryLanesByID/")) {
        counts.laneRows++;
        if (refusedRead) { refusedRead = false; throw Error("refused lane read"); }
        return lanes[id.slice("/factionPlanetaryLanesByID/".length)];
      }
      return null;
    },
    write: () => true, remove: () => true, flush() {}, authorize: () => true,
  });
  const flights = new Proxy(Object.fromEntries(Array.from({ length: unrelatedCount || 1 }, (_, i) => [String(i), {
    flightID: String(i), homeFactionID: 999, coverageRole: "miner",
  }])), { ownKeys(target) { counts.flightWalks++; return Reflect.ownKeys(target); } });
  const livingState = { flights };
  const service = createPlanetaryOperators({ catalog: { product: () => null }, directInputs: [], factions: () => [500001],
    candidates: () => ({ planets: [] }), staffing: () => null, holdings: () => pool.planetary, ...options });
  return { service, livingState, counts, pool, lanes };
}

test("a no-due PI pulse does not re-list unrelated lane history or walk flights twice", () => {
  for (const [unrelated, historyFaction] of [[0, 999], [2000, 999], [2000, 500001]]) {
    const f = fixture(unrelated, { historyFaction });
    f.service.pass({ livingState: f.livingState, nowMs: 1000000 });
    Object.keys(f.counts).forEach(key => { f.counts[key] = 0; });
    const result = f.service.pass({ livingState: f.livingState, nowMs: 1000015 });
    assert.equal(result.visited, 0);
    assert.equal(result.dueBacklog, 0);
    assert.equal(f.counts.laneRoots, 0, "the stock owner looks up this faction without cloning lane history");
    assert.ok(f.counts.flightWalks <= 1, "an unindexed fixture builds at most one pulse-local flight view");
    assert.equal(f.counts.laneRows, 0, "unrelated future lanes are not read");
    const before = f.service.report(500001).work.deadlineComparisons;
    f.service.pass({ livingState: f.livingState, nowMs: 1000030 });
    assert.ok(f.service.report(500001).work.deadlineComparisons - before <= 32,
      "due selection and exact backlog use logarithmic work with 2000 unrelated lanes");
  }
});

test("the real population owner keeps PI membership current without re-reading unrelated flights", () => {
  const source = require("../src/_secondary/planetaryOperators/operatorFlights");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const world = require("./helpers/livingWorld");
  const f = fixture(2000, { flightView: source.view });
  f.livingState.flights.shuttle = { flightID: "shuttle", homeFactionID: 500001, coverageRole: "shuttle",
    coverageKey: "allocation:500001:shuttle:0", actorIDs: [] };
  const state = world.buildUniverseState();
  state.flights = f.livingState.flights;
  const universe = createLivingUniverseRuntime();
  universe._testing.setRuntimeStateForTest(state, 1);
  f.service.pass({ livingState: state, nowMs: 1000000 });
  Object.keys(f.counts).forEach(key => { f.counts[key] = 0; });
  f.service.pass({ livingState: state, nowMs: 1000015 });
  assert.deepEqual(f.counts, { flightWalks: 0, laneRoots: 0, laneRows: 0 });
  assert.equal(f.service.report(500001).plan.operators[0].flightID, "shuttle");
  const original = state.flights.shuttle;
  original.homeFactionID = 500002;
  original.coverageKey = "allocation:500002:shuttle:0";
  universe.persistence.markFlightDirty(original, { actors: false });
  assert.equal(source.view(state).forFaction(500001).length, 0, "the production dirty-flight path handles a faction transfer");
  assert.equal(source.view(state).forFaction(500002)[0], original);
  state.flights.shuttle = { ...original, homeFactionID: 500001, coverageKey: "allocation:500001:shuttle:1" };
  universe.persistence.markFlightDirty("shuttle", { actors: false });
  assert.equal(source.view(state).forFaction(500001)[0], state.flights.shuttle, "row replacement uses the current flight");
  delete state.flights.shuttle;
  universe.persistence.markFlightDirty("shuttle", { actors: false });
  assert.equal(source.view(state).forFaction(500001).length, 0);
  state.flights.new = { ...original, flightID: "new", homeFactionID: 500001, coverageKey: "allocation:500001:shuttle:2" };
  universe.persistence.markFlightDirty("new", { actors: false });
  assert.equal(source.view(state).forFaction(500001)[0], state.flights.new, "new operators enter through the real mutation path");
  const replacement = world.buildUniverseState();
  universe._testing.setRuntimeStateForTest(replacement, 2);
  assert.equal(source.view(state), null, "a population replacement releases its old binding");
  assert.equal(source.view(replacement).loaded, false);
  assert.equal(f.counts.flightWalks, 0, "each mutation updates only the named flight");
});

test("converted operator membership follows the real crew mutation path without a world scan", () => {
  const source = require("../src/_secondary/planetaryOperators/operatorFlights");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const f = fixture(2000, { flightView: source.view });
  const converted = { flightID: "converted", homeFactionID: 500001, coverageRole: "hauler",
    coverageKey: "allocation:500001:shuttle:0", actorIDs: ["pilot"] };
  f.livingState.flights.converted = converted;
  const state = require("./helpers/livingWorld").buildUniverseState();
  state.flights = f.livingState.flights;
  const universe = createLivingUniverseRuntime();
  universe._testing.setRuntimeStateForTest(state, 1);
  Object.keys(f.counts).forEach(key => { f.counts[key] = 0; });
  f.service.pass({ livingState: state, nowMs: 1000000 });
  assert.equal(f.service.report(500001).plan.operators[0].flightID, "converted");
  assert.equal(f.counts.flightWalks, 0);
  converted.actorIDs.push("second");
  universe.persistence.markFlightDirty(converted, { actors: false });
  assert.equal(source.view(state).forFaction(500001).length, 0, "a multi-pilot wing cannot take a travel place");
  converted.actorIDs.pop();
  universe.persistence.markFlightDirty(converted, { actors: false });
  assert.equal(source.view(state).forFaction(500001)[0], converted);
  assert.equal(f.counts.flightWalks, 0, "crew mutation updates only the named flight");
});

test("the due index preserves sorted selection and exact backlog through deadline replacement and removal", () => {
  const queue = require("../src/_secondary/planetaryOperators/dueLanes").createDueLanes();
  const expected = new Map();
  let seed = 0x261260;
  const random = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  const order = (a, b) => a.dueAtMs - b.dueAtMs || a.laneID.localeCompare(b.laneID);
  for (let i = 0; i < 3000; i++) {
    const id = `lane-${random(500)}`;
    if (random(4) === 0) { queue.remove(id); expected.delete(id); }
    else {
      const entry = { laneID: id, dueAtMs: random(50) * 1000 };
      queue.set(entry); expected.set(id, entry);
    }
    const nowMs = random(60) * 1000;
    const due = [...expected.values()].filter(row => row.dueAtMs <= nowMs).sort(order);
    assert.equal(queue.countDue(nowMs), due.length, `backlog at operation ${i}`);
    assert.equal(queue.size, expected.size);
    if (i % 9 === 0) {
      const chosen = due.slice(0, 16);
      assert.deepEqual(queue.takeDue(nowMs, 16), chosen, `same sixteen earliest lanes at operation ${i}`);
      for (const row of chosen) expected.delete(row.laneID);
    }
  }
  queue.clear();
  assert.equal(queue.size, 0); assert.equal(queue.countDue(Infinity), 0);
});

test("a refused cold lane read publishes no partial queue and the next ordinary pulse retries", () => {
  const f = fixture(1, { refusedRead: true, factions: () => [] });
  assert.throws(() => f.service.pass({ nowMs: 1000000 }), /refused lane read/);
  assert.equal(f.service.report(500001).bootAtMs, null);
  assert.equal(f.service.report(500001).laneCount, 0);
  assert.doesNotThrow(() => f.service.pass({ nowMs: 1000000 }));
  assert.equal(f.service.report(500001).bootAtMs, 1000000);
  assert.equal(f.service.report(500001).laneCount, 1, "the complete source read, not a partial first read, owns the queue");
});

test("lane membership and deadlines follow stock writes, rollback and ledger replacement", () => {
  const rows = new Map();
  let failWrite = false, failFlush = false, roots = 0;
  const options = {
    read(id) {
      if (id === "/factionPlanetaryLanesByID") roots++;
      if (rows.has(id)) return rows.get(id);
      const children = [...rows].filter(([key]) => key.startsWith(id + "/"));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), value])) : null;
    },
    write(id, row) {
      if (failWrite && id.startsWith("/factionPlanetaryLanesByID/")) { failWrite = false; return false; }
      rows.set(id, row); return true;
    },
    remove(id) { rows.delete(id); return true; },
    flush() { if (failFlush) { failFlush = false; throw Error("refused flush"); } },
    authorize: () => true,
  };
  let pool = createFactionResources(options);
  const service = createPlanetaryOperators({ catalog: { product: () => null }, directInputs: [], factions: () => [],
    candidates: () => ({ planets: [] }), staffing: () => null, holdings: () => pool.planetary });
  service.pass({ nowMs: 1000000 });
  const spec = planetID => ({ factionID: 500001, planetID, lane: 0, planetTypeID: 11, systemID: 1,
    berthStationID: 77, typeID: 2393, operatorKey: "operator", staffed: true, capUnits: 100 });
  roots = 0;
  const first = pool.planetary.upsertLane(spec(1), 1000000).laneID;
  assert.equal(service.report(500001).laneCount, 1, "the pulse sees a newly created lane through its owner");
  assert.equal(pool.planetary.listLanes(500001)[0].laneID, first);
  failWrite = true;
  assert.throws(() => pool.planetary.upsertLane(spec(2), 1000000), /FACTION_RESOURCE_WRITE_FAILED/);
  assert.equal(service.report(500001).laneCount, 1, "a rolled-back lane leaves no deadline");
  assert.equal(pool.planetary.listLanes(500001).length, 1, "rollback corrects membership without a global rebuild");
  failFlush = true;
  assert.throws(() => pool.planetary.upsertLane(spec(3), 1000000), /refused flush/);
  assert.equal(pool.planetary.listLanes(500001).length, 2, "a committed after-image survives a refused fence");
  pool.planetary.retireLane(first, 1000000);
  assert.equal(pool.planetary.listLanes(500001).length, 1);
  assert.equal(service.report(500001).laneCount, 1, "retirement removes the actual empty lane");
  assert.equal(roots, 0, "all mutations update named lane rows");
  rows.clear();
  pool = createFactionResources(options);
  service.pass({ nowMs: 2000000 });
  assert.equal(service.report(500001).laneCount, 0, "a new ledger does not retain the old world's lane queue");
});

test("targeted lane enumeration preserves saved-operator order through reactivation and rollback", () => {
  const rows = new Map(), prefix = "/factionPlanetaryLanesByID/";
  const pool = createFactionResources({
    read(id) {
      if (rows.has(id)) return rows.get(id);
      const children = [...rows].filter(([key]) => key.startsWith(id + "/"));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), value])) : null;
    },
    write(id, row) { rows.set(id, row); return true; },
    remove(id) { rows.delete(id); return true; }, flush() {}, authorize: () => true,
  });
  const spec = planetID => ({ factionID: 500001, planetID, lane: 0, planetTypeID: 11, systemID: 1,
    berthStationID: 77, typeID: 2393, operatorKey: `operator-${planetID}`, staffed: true, capUnits: 100 });
  const first = pool.planetary.upsertLane(spec(1), 1000).laneID;
  const second = pool.planetary.upsertLane(spec(2), 1000).laneID;
  const active = () => pool.planetary.listActiveLanes(500001).map(row => row.laneID);
  const original = () => [...rows].filter(([key, row]) => key.startsWith(prefix) && !row.retired).map(([, row]) => row.laneID);
  assert.deepEqual(active(), original());
  pool.planetary.accrue(first, 3601000, { unitsPerHour: 60, p0Cost: 1, maxWindowMs: 3600000, staffed: true });
  assert.ok(pool.planetary.getLane(first).available > 0);
  assert.equal(pool.planetary.retireLane(first, 3601000).retained, true);
  pool.planetary.upsertLane(spec(1), 3601000);
  assert.deepEqual(active(), original(), "reactivating a retained lane preserves saved-operator priority");
  pool.planetary.upsertLane(spec(3), 3601000);
  assert.throws(() => pool.transaction(() => {
    pool.planetary.retireLane(second, 3601000);
    throw Error("abort lane retirement");
  }), /abort lane retirement/);
  assert.deepEqual(active(), original(), "a provisional deletion does not reorder the surviving row on rollback");
  assert.deepEqual(pool.planetary.listLanes(500001).map(row => row.laneID), original());
  pool.planetary.retireLane(second, 3601000);
  pool.planetary.upsertLane(spec(2), 3601000);
  assert.deepEqual(active(), original(), "a committed deletion and new row follow the new source insertion order");
});
