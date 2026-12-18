"use strict";

// T2 item B (b29 perf, 20 Nov 2026): the 10 s protection dispatch held the game
// thread 52 ms (p50) / 129 ms (max) per call at 10k pilots, 36 ms of it in the
// orders loop over every flight. dispatchSlice(now, budgetMs) runs the same job
// cut by the host's slice budget; tick(now) still runs it whole. Fake clock, no
// world, no wall time. Fixture after livingProtectionEscortChurn404.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const employers = require("../src/services/corporation/empireEmployers");

const MIN = 60_000;
const FLIGHT_MS = 0.25;

function fixture({ clients = 40, wings = 50, fillers = 400 } = {}) {
  const clock = { now: 0, pass: 0 };
  const charged = new Set();
  const state = { flights: {}, corporateTerritories: { corporations: [] } };
  const systems = { 1: { factionID: 500004, security: 0.9 }, 2: { factionID: 500004, security: 0.9 },
    3: { factionID: 500004, security: 0.9 } };
  const lines = [];
  const journeys = {
    pathTo: (a, b) => a === b ? [a] : [a, b],
    assign(id, spec) {
      const f = state.flights[id];
      if (f.missionJourney) return { success: false };
      f.missionJourney = { ...spec, status: "outbound" };
      return { success: true };
    },
    divert(id, ownerID, destination) {
      const f = state.flights[id];
      if (f.missionJourney?.ownerID !== ownerID) return { success: false };
      Object.assign(f.missionJourney, { destination, status: "outbound" });
      delete f.missionJourney.arrivedAfter;
      return { success: true };
    },
    returnHome(id, ownerID) {
      const f = state.flights[id];
      if (f?.missionJourney?.ownerID !== ownerID) return { success: false };
      f.missionJourney = null;
      return { success: true };
    },
  };
  const add = (id, role, employer, phase, force) => {
    const f = { flightID: id, family: role === "miner" ? "miner" : "escort", routeID: "r", currentSystemID: 1,
      homeCorporationID: employer.corporationID, homeSystemID: 1, operationalBaseStationID: employer.corporationID * 100,
      actorIDs: [id], actors: [{ role, corporationID: employer.corporationID, factionID: employer.factionID,
        homeStationID: employer.corporationID * 100 }], force, phase, nextTransitionAtMs: 0 };
    state.flights[id] = f;
    if (!state.corporateTerritories.corporations.some(c => c.corporationID === employer.corporationID)) {
      state.corporateTerritories.corporations.push({ corporationID: employer.corporationID,
        bases: [{ stationID: employer.corporationID * 100, systemID: 1, operatingSystemIDs: [1, 2] }] });
    }
    return f;
  };
  // Every flight's own work in one dispatch costs FLIGHT_MS once (charged on its
  // first actor read of that dispatch), whatever call reads it.
  const d = { state: () => state, mark() {}, power: f => f.force, sliceClock: () => clock.now,
    actors(f) {
      const key = `${clock.pass}:${f.flightID}`;
      if (!charged.has(key)) { charged.add(key); clock.now += FLIGHT_MS; }
      return f.actors;
    },
    getCorporationAffiliation: () => ({ factionID: 500004 }), available: f => !f.grounded, system: id => systems[id],
    journeys, destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000 }),
    log: { info: m => lines.push(m) } };
  const p = createProtection(d, { factionCorporations: [9] });
  const mining = employers.forSpecialty(500004, "mining"), escort = employers.forSpecialty(500004, "escort");
  const clientRows = [];
  for (let i = 0; i < clients; i++) clientRows.push(add(`m${String(i).padStart(3, "0")}`, "miner", mining, "in_space", 0));
  const wingRows = [];
  for (let i = 0; i < wings; i++) wingRows.push(add(`g${String(i).padStart(3, "0")}`, "escort", escort, "docked", 4));
  // A third of the clients can never be answered: outside every base's operating area.
  for (const c of clientRows.slice(0, Math.floor(clients / 3))) c.currentSystemID = 3;
  // Flights the dispatch only looks at, as most of a real population.
  for (let i = 0; i < fillers; i++) {
    state.flights[`t${String(i).padStart(4, "0")}`] = { flightID: `t${String(i).padStart(4, "0")}`, family: "trader",
      routeID: "r", currentSystemID: 2, homeCorporationID: 1, phase: "docked", actorIDs: [`t${i}`],
      actors: [{ role: "trader", corporationID: 1, factionID: 500004 }], force: 0 };
  }
  const arrive = now => {
    for (const g of wingRows) {
      const j = g.missionJourney;
      if (j && j.status === "outbound" && !j.arrivedAfter) j.arrivedAfter = now + 20_000;
      if (j && j.arrivedAfter && now >= j.arrivedAfter) j.status = "arrived";
    }
  };
  // One 10 s dispatch, whole or cut; returns each call's cost (fake ms).
  const dispatch = (now, budgetMs) => {
    clock.pass += 1;
    const costs = [];
    if (budgetMs === undefined) {
      const at = clock.now; p.tick(now); costs.push(clock.now - at);
    } else {
      for (let guard = 0; ; guard++) {
        assert.ok(guard < 100_000, "the dispatch never finished");
        const at = clock.now;
        const more = p.dispatchSlice(now, budgetMs);
        costs.push(clock.now - at);
        if (more !== true) break;
      }
    }
    arrive(now);
    return costs;
  };
  return { p, state, lines, clock, clients: clientRows, wings: wingRows, dispatch };
}

const snapshot = fx => JSON.parse(JSON.stringify({ flights: fx.state.flights, lines: fx.lines }));

test("a sliced dispatch never holds one call above the slice plus one flight", () => {
  const fx = fixture();
  let largest = 0, calls = 0;
  for (let t = 1000; t < 1000 + 5 * MIN; t += 10_000) {
    const costs = fx.dispatch(t, 10);
    largest = Math.max(largest, ...costs); calls += costs.length;
  }
  assert.ok(calls > 30, `the dispatches were cut (${calls} calls in 30 dispatches)`);
  assert.ok(largest <= 10 + FLIGHT_MS + 1e-9, `largest call ${largest} ms`);
  assert.ok(fx.clients.some(c => c.securityAssignment), "calls were still made");
});

test("the whole dispatch is one call and costs what it did (RED reference)", () => {
  const fx = fixture();
  const costs = fx.dispatch(1000);
  assert.equal(costs.length, 1);
  // 490 flights x 0.25 ms in one call: the item the slice budget could not cut.
  assert.ok(costs[0] >= 100, `one call ${costs[0]} ms`);
});

test("cut after every flight and attempt, 15 min of dispatches end where the whole ones end", () => {
  const whole = fixture(), cut = fixture();
  for (let t = 1000; t < 1000 + 15 * MIN; t += 10_000) {
    whole.dispatch(t);
    cut.dispatch(t, 0);
    assert.deepEqual(snapshot(cut), snapshot(whole), `diverged at ${t}`);
  }
  assert.ok(whole.lines.some(l => l.includes("help call made")), "the scenario makes calls");
});

test("a flight removed between two calls of a dispatch is not visited or called for", () => {
  const fx = fixture({ clients: 12, wings: 6, fillers: 20 });
  // Start a dispatch and stop it inside the orders loop.
  assert.equal(fx.p.dispatchSlice(1000, 0), true);
  const later = fx.clients.filter(c => c.currentSystemID !== 3).at(-1);
  delete fx.state.flights[later.flightID];
  while (fx.p.dispatchSlice(1000, 0) === true) { /* the rest of the dispatch */ }
  assert.equal(fx.lines.some(l => l.includes(`client=${later.flightID} `)), false, "removed client not called for");
  assert.ok(fx.lines.some(l => l.includes("help call made")), "the others are still called for");
});

test("a client that gains an order between two reserve calls keeps it; its attempt waits", () => {
  const fx = fixture({ clients: 12, wings: 6, fillers: 20 });
  // Run the dispatch one step a call until its first help call (inside the reserve part).
  const made = () => fx.lines.filter(l => l.includes("help call made")).length;
  for (let guard = 0; made() === 0; guard++) {
    assert.ok(guard < 10_000);
    assert.equal(fx.p.dispatchSlice(1000, 0), true, "more attempts follow the first");
  }
  // Every client still waiting gets an order from somewhere else in the gap.
  const waiting = fx.clients.filter(c => c.currentSystemID !== 3 && !c.securityAssignment);
  assert.ok(waiting.length > 0);
  for (const c of waiting) c.securityAssignment = { ownerID: `elsewhere:${c.flightID}`, kind: "traffic_escort", flightIDs: [], startedAtMs: 1000 };
  const before = made();
  while (fx.p.dispatchSlice(1000, 0) === true) { /* the rest of the dispatch */ }
  assert.equal(made(), before, "no call made for a client that gained an order in the gap");
  for (const c of waiting) assert.equal(c.securityAssignment.ownerID, `elsewhere:${c.flightID}`);
});

test("a replaced population or a new dispatch time starts the dispatch whole", () => {
  const fx = fixture({ clients: 12, wings: 6, fillers: 20 });
  assert.equal(fx.p.dispatchSlice(1000, 0), true);
  fx.state.flights = { ...fx.state.flights };
  while (fx.p.dispatchSlice(1000, 0) === true) { /* restarted job */ }
  assert.ok(fx.lines.some(l => l.includes("help call made")));
  const gx = fixture({ clients: 12, wings: 6, fillers: 20 });
  assert.equal(gx.p.dispatchSlice(1000, 0), true);
  while (gx.p.dispatchSlice(11_000, 0) === true) { /* the next dispatch, whole */ }
  assert.ok(gx.clients.filter(c => c.securityAssignment).every(c => c.securityAssignment.startedAtMs === 11_000));
});

// R7 nit (B SHOULD): the same bound through the real module host and the real
// protection descriptor, so the base fails by assertion (its descriptor has no
// stages: the host runs the whole dispatch inside one tick), not by a missing API.
test("through the host: the protection module's 10 s dispatch never holds one tick above the host's slice plus one flight", () => {
  const { createLivingModuleHost } = require("../src/space/npc/ambientTraffic/livingModuleHost");
  const runtimePath = require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const descriptorPath = require.resolve("../src/space/npc/ambientTraffic/livingModules/livingProtection");
  const fx = fixture();
  const clock = fx.clock;
  let lastNow = null;
  const nextDispatch = now => { if (now !== lastNow) { lastNow = now; clock.pass += 1; } };
  const saved = require.cache[runtimePath];
  delete require.cache[descriptorPath];
  require.cache[runtimePath] = { id: runtimePath, filename: runtimePath, loaded: true, exports: { protection: {
    tick(now) { nextDispatch(now); fx.p.tick(now); },
    tickSlice(now, budget) {
      nextDispatch(now);
      return fx.p.dispatchSlice(now, typeof budget === "function" ? budget() : budget) === true;
    },
  } } };
  try {
    const descriptor = require(descriptorPath);
    const host = createLivingModuleHost({ config: { stateEnabled: true, livingConflictProtectionEnabled: true },
      log: { warn() {}, info() {}, error() {} }, workClock: () => clock.now, sliceBudgetMs: 10 });
    host.register({ id: "state", gateKey: "stateEnabled", order: 40, tickIntervalMs: 1_000, produces: ["livingState"],
      prepare({ pass }) { pass.set("livingState", {}); }, tick() {} });
    host.register(descriptor);
    let largest = 0, dispatched = 0;
    for (let now = 0; now <= 60_000; now += 100) {
      const before = clock.now;
      host.tickAll(null, now);
      largest = Math.max(largest, clock.now - before);
    }
    dispatched = clock.pass;
    assert.ok(dispatched >= 5, `the host ran the dispatch (${dispatched} dispatches)`);
    // The host may stretch a slice up to 3x its budget when the pass would miss its deadline (livingModuleHost
    // SLICE_STRETCH, L5): the 1 s state module sets that deadline here, as livingUniverse does on a server.
    // The whole dispatch in one tick (the RED: B's parent) is ~120 ms.
    assert.ok(largest <= 3 * 10 + FLIGHT_MS + 1e-9, `largest tick ${largest} ms`);
  } finally {
    delete require.cache[descriptorPath];
    if (saved) require.cache[runtimePath] = saved; else delete require.cache[runtimePath];
  }
});
