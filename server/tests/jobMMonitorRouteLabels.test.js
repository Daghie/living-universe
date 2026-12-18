"use strict";

// LU JOB M2 (20 Nov 2026, design .internal-tools/scratch/DESIGN-M-monitor-cost-20261120.md): a Monitor bridge
// read held the game thread under one unnamed label (`luMonitor.request` slow-timer lines, nothing in
// the performance capture), so a 10k proof could not say which route cost what. What these rows protect:
// - the synchronous part of every read is a `luMonitor.route:<route>` phase in the capture window, and
//   blockers measured inside it (e.g. luMonitor.universeRead) keep their own rows;
// - route names are bounded: the query is dropped, odd or unknown-shaped paths count as "other".

const test = require("node:test");
const assert = require("node:assert/strict");
const ledger = require("../src/utils/mainThreadBlockLedger");
const monitorTesting = require("../src/_secondary/luMonitor/server").__testing;

function call(url) {
  return new Promise((resolve) => {
    const response = { writeHead(code) { this.code = code; }, end() { resolve(this.code); } };
    Promise.resolve(monitorTesting.measuredHandleRequest({}, { method: "GET", url, headers: {} }, response));
  });
}

test("JOB M2: every bridge read is a named route phase in the capture window", async () => {
  assert.equal(typeof monitorTesting.measuredHandleRequest, "function", "the measured router is testable");
  monitorTesting.setBridgeTokenForTest("m".repeat(64));
  ledger.takeTelemetryWindow();
  assert.equal(await call("/health"), 200);
  assert.equal(await call("/industry?factionID=5"), 401, "no token: refused, still measured");
  const phases = ledger.takeTelemetryWindow().phases.map((row) => row.label);
  assert.ok(phases.includes("luMonitor.route:/health"), phases.join(","));
  assert.ok(phases.includes("luMonitor.route:/industry"), "the query is not part of the name");
});

test("JOB M2: a blocker inside a route keeps its own row", () => {
  ledger.takeTelemetryWindow();
  ledger.measurePhase("luMonitor.route", "/universe", () => ledger.measure("luMonitor.universeRead", "status", () => 1));
  const window = ledger.takeTelemetryWindow();
  assert.ok(window.blockers.some((row) => row.label === "luMonitor.universeRead:status"));
  assert.ok(window.phases.some((row) => row.label === "luMonitor.route:/universe"));
});

test("JOB M2: route names are normalised and come from a fixed list", () => {
  assert.equal(typeof monitorTesting.measuredRouteName, "function", "the route namer is testable");
  const name = (url) => monitorTesting.measuredRouteName({ url });
  assert.equal(name("/market/orders?side=buy"), "/market/orders");
  assert.equal(name("/market/orders?side=sell&regionID=10000002"), "/market/orders", "two queries, one label");
  assert.equal(name("/universe/"), "/universe");
  assert.equal(name("/pilots?limit=100&page=3"), "/pilots");
  assert.equal(name("/x%20y"), "other");
  assert.equal(name("/not-a-route"), "other", "a well-formed unknown path is not a new label");
  assert.equal(name(`/${"a".repeat(60)}`), "other");
});

test("JOB M2: a path missing from the list is only unlabelled ('other'), never refused", async () => {
  assert.equal(typeof monitorTesting.measuredHandleRequest, "function", "the measured router is testable");
  monitorTesting.setBridgeTokenForTest("m".repeat(64));
  ledger.takeTelemetryWindow();
  const direct = await new Promise((resolve) => {
    const response = { writeHead(code) { this.code = code; }, end() { resolve(this.code); } };
    Promise.resolve(monitorTesting.handleRequest({}, { method: "GET", url: "/not-a-route", headers: {} }, response));
  });
  assert.equal(await call("/not-a-route"), direct, "the measured router answers exactly as the bare one");
  assert.ok(ledger.takeTelemetryWindow().phases.some((row) => row.label === "luMonitor.route:other"));
});

test("JOB M2: the fixed list holds every path the router answers (no route left unnamed)", () => {
  assert.ok(monitorTesting.MEASURED_ROUTES instanceof Set, "the fixed route list is testable");
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(path.join(__dirname, "../src/_secondary/luMonitor/server.js"), "utf8");
  const routes = new Set([...source.matchAll(/route === "([^"]+)"/g)].map((match) => match[1]));
  const posts = source.slice(source.indexOf("const POST_ROUTES = {"));
  for (const match of posts.slice(0, posts.indexOf("};")).matchAll(/"(\/[a-z/-]+)":/g)) routes.add(match[1]);
  assert.ok(routes.size > 40, `found ${routes.size} routes`);
  // The UI v1 route files (marketBrowserRoutes, killmailViewRoutes) answer paths the router hands them.
  for (const file of ["marketBrowserRoutes.js", "killmailViewRoutes.js"]) {
    const other = path.join(__dirname, "../src/_secondary/luMonitor", file);
    if (!fs.existsSync(other)) continue;
    for (const match of fs.readFileSync(other, "utf8").matchAll(/"(\/(?:player|market|killmail)[a-z/-]*)"/g)) routes.add(match[1]);
  }
  const missing = [...routes].filter((route) => !monitorTesting.MEASURED_ROUTES.has(route));
  assert.deepEqual(missing, []);
});

test("JOB M3 (R7): a sliced build's turns are named phases; without the option nothing is recorded", async () => {
  const { runSliced } = require("../src/_secondary/slicedRun");
  function* steps() { for (let i = 0; i < 5; i += 1) yield "step"; return 42; }
  const schedule = (fn) => setImmediate(fn);
  ledger.takeTelemetryWindow();
  const plain = await runSliced(steps(), { budgetMs: 0, schedule });
  assert.equal(plain.value, 42);
  assert.equal(ledger.takeTelemetryWindow().phases.some((row) => row.label.startsWith("luMonitor.market")), false);
  const named = await runSliced(steps(), { budgetMs: 0, schedule, phase: ["luMonitor.market", "worldSlice"] });
  assert.equal(named.value, 42, "same answer");
  const row = ledger.takeTelemetryWindow().phases.find((entry) => entry.label === "luMonitor.market:worldSlice");
  assert.ok(row, "the turns are one named phase");
  assert.equal(row.calls, named.turns, "one phase call per turn");
});

// ---- JOB M4c: GET /pilots ----
// A stub seam set: `serial` stands for the world state object (getWorldSerial changes when it is replaced).
function pilotsStub() {
  const stub = { walks: 0, serial: 1, seams: null };
  stub.seams = { livingUniverse: { inspect: { getWorldSerial: () => stub.serial } } };
  // The answer builder as a generator with `pauses` pause points, like collectUniversePilotsSteps.
  stub.steps = function* steps(_seams, options, nowMs) {
    stub.walks += 1;
    for (let pause = 0; pause < (stub.pauses || 0); pause += 1) yield "pilots-walk";
    if (stub.offline) return { ok: true, available: false, serverTime: nowMs, pilots: [] };
    // `world`: the world the walk ENDED in (what a reader of the live state would have listed).
    return { ok: true, available: true, serverTime: nowMs, pilots: [], query: options, walk: stub.walks, world: stub.serial };
  };
  return stub;
}
// Drives the generator one pause per turn (a clock that says the budget is spent after every step).
function oneStepPerTurn(steps, options) {
  let clock = 0;
  return require("../src/_secondary/slicedRun").runSliced(steps, { ...options, budgetMs: 1, now: () => (clock += 1) });
}

test("JOB M4c: the same /pilots query inside 30 s is answered from its last answer, with its age (R8 MUST 2)", async () => {
  assert.equal(typeof monitorTesting.collectUniversePilotsSteps, "function", "the pilots answer is built by a pausable generator");
  assert.equal(monitorTesting.PILOTS_ANSWER_REUSE_MS, 30_000);
  monitorTesting.invalidateUniverseCache();
  const stub = pilotsStub(), ask = (options, nowMs) => monitorTesting.cachedUniversePilots(stub.seams, options, nowMs, { steps: stub.steps });
  const first = await ask({ text: "a", limit: 100 }, 1_000);
  assert.equal(first.ageMs, 0);
  const again = await ask({ text: "a", limit: 100 }, 1_000 + 29_999);
  assert.equal(stub.walks, 1, "one walk for the same query inside the window");
  assert.equal(again.ageMs, 29_999, "the answer says how old it is");
  assert.equal(again.serverTime, 1_000, "and when it was built");
  await ask({ text: "b", limit: 100 }, 1_000 + 29_999);
  assert.equal(stub.walks, 2, "another query walks");
  stub.offline = true;
  await ask({ text: "z" }, 50_000);
  await ask({ text: "z" }, 50_001);
  assert.equal(stub.walks, 4, "an unavailable answer is never kept");
});

test("JOB M4c: past 30 s the last answer is served while ONE sliced walk builds the next (R8 MUST 1)", async () => {
  assert.equal(typeof monitorTesting.pilotsLastBuild, "function", "the last sliced walk is inspectable");
  monitorTesting.invalidateUniverseCache();
  const stub = pilotsStub();
  stub.pauses = 40;
  const ask = (nowMs) => monitorTesting.cachedUniversePilots(stub.seams, { text: "s" }, nowMs, { steps: stub.steps, sliced: oneStepPerTurn });
  const first = await ask(1_000);
  assert.equal(first.walk, 1);
  assert.equal(monitorTesting.pilotsLastBuild().turns, 41, "the first answer waited for a walk run in turns, not one block");
  const stale = await ask(1_000 + 30_000);
  assert.equal(stale.walk, 1, "the caller is not made to wait: the last answer");
  assert.equal(stale.ageMs, 30_000);
  const second = await ask(1_000 + 30_001);
  assert.equal(second.walk, 1, "still the last answer while the walk runs");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stub.walks, 2, "and no second walk was started for the same query");
  const fresh = await ask(1_000 + 35_000);
  assert.equal(fresh.walk, 2, "the next ask gets the rebuilt answer");
  assert.equal(fresh.ageMs, 5_000, "aged from when its walk started");
  stub.pauses = 0;
  const tooOld = await ask(1_000 + 30_000 + monitorTesting.PILOTS_ANSWER_STALE_MAX_MS);
  assert.equal(tooOld.walk, 3, "an answer past the stale cap is not shown: the caller waits for the walk");
  assert.equal(tooOld.ageMs, 0);
});

test("JOB M4c: answers are dropped with their world: settings epoch, replaced state, and a walk begun before it (R8 MUST 3)", async () => {
  assert.equal(typeof monitorTesting.collectUniversePilotsSteps, "function");
  monitorTesting.invalidateUniverseCache();
  const stub = pilotsStub(), ask = (nowMs, sliced) => monitorTesting.cachedUniversePilots(stub.seams, { text: "w" }, nowMs,
    { steps: stub.steps, ...(sliced ? { sliced } : {}) });
  assert.equal((await ask(1_000)).walk, 1);
  monitorTesting.invalidateUniverseCache();
  assert.equal((await ask(1_001)).walk, 2, "a universe invalidation (resize, settings save) drops the answers");
  stub.serial += 1;
  const afterReset = await ask(1_002);
  assert.equal(afterReset.walk, 3, "a replaced world state drops the answers: the old world's list is never served");
  assert.equal(afterReset.ageMs, 0);
  // A walk in flight when the world is replaced: its answer goes to nobody new and is not stored.
  stub.pauses = 30;
  const slow = ask(1_003 + monitorTesting.PILOTS_ANSWER_STALE_MAX_MS, oneStepPerTurn);
  stub.serial += 1;
  stub.pauses = 0;
  const oldWalk = stub.walks + 1;        // the walk `slow` began in the old world (it has not taken its first turn yet)
  const newSerial = stub.serial;
  const newWorld = await ask(1_004 + monitorTesting.PILOTS_ANSWER_STALE_MAX_MS);
  assert.notEqual(newWorld.walk, oldWalk, "the new world's ask starts its own walk instead of joining the old one");
  assert.equal(newWorld.world, newSerial, "its answer was walked in the new world");
  const slowAnswer = await slow;
  assert.notEqual(slowAnswer.walk, oldWalk, "the old walk is handed to nobody, not even the caller that waited for it");
  assert.equal(slowAnswer.world, newSerial, "that caller gets a read of the new world");
  const walksBefore = stub.walks;
  const after = await ask(1_005 + monitorTesting.PILOTS_ANSWER_STALE_MAX_MS);
  assert.equal(after.walk, newWorld.walk, "the later ask is served from the new world's kept answer: neither the old walk nor the plain read replaced it");
  assert.equal(stub.walks, walksBefore, "with no further walk");
  // A world replaced under a running walk makes the runtime's generator throw: the caller gets one plain read.
  stub.serial += 1;
  let thrown = 0;
  const throwing = function* steps(seams, options, nowMs) {
    if (thrown++ === 0) { yield "pilots-walk"; throw new Error("LIVING_UNIVERSE_STATE_REPLACED"); }
    return yield* stub.steps(seams, options, nowMs);
  };
  const recovered = await monitorTesting.cachedUniversePilots(stub.seams, { text: "w" }, 900_000, { steps: throwing });
  assert.equal(recovered.available, true, "a walk that could not finish falls back to one plain read");
});

test("JOB M4c: at most 8 /pilots answers are kept, least recently asked dropped first (R8 MUST 2)", async () => {
  assert.equal(monitorTesting.PILOTS_ANSWER_MAX_ENTRIES, 8);
  monitorTesting.invalidateUniverseCache();
  const stub = pilotsStub(), ask = (text, nowMs) => monitorTesting.cachedUniversePilots(stub.seams, { text }, nowMs, { steps: stub.steps });
  stub.serial = 77;                      // a world of its own: earlier rows' answers do not count
  for (let n = 0; n < 8; n += 1) await ask(`q${n}`, 1_000 + n);
  await ask("q0", 2_000);                // touched: now the most recently asked
  await ask("q8", 2_001);                // a ninth query drops q1, the least recently asked
  assert.equal(stub.walks, 9);
  await ask("q0", 2_002);
  assert.equal(stub.walks, 9, "the touched answer was kept");
  await ask("q1", 2_003);
  assert.equal(stub.walks, 10, "the least recently asked one was dropped");
  assert.ok(monitorTesting.pilotsAnswerCount() <= 8);
});

test("JOB M4c: the population walk pauses every 200 pilots and the paused walk gives the plain walk's answer (R8 MUST 1)", () => {
  const inspector = require("../src/space/npc/ambientTraffic/livingUniverseInspector");
  assert.equal(typeof inspector.listPilotsSteps, "function", "the walk is a pausable generator");
  const state = { actors: {}, flights: {} };
  for (let n = 0; n < 5_000; n += 1) {
    const flightID = `f${n % 1_700}`;
    state.flights[flightID] = { flightID, currentSystemID: 30000142 + (n % 7), materialized: n % 11 === 0,
      phase: n % 3 === 0 ? "docked" : "travel", homeCorporationName: `Corp ${n % 40}`, homeFactionName: "F" };
    state.actors[`a${n}`] = { actorID: `a${String(n).padStart(5, "0")}`, flightID, role: ["hauler", "miner", "combat"][n % 3],
      shipTypeID: 600 + (n % 30), pilot: { characterName: `Pilot ${n}` } };
  }
  const options = { role: "miner", limit: 100, offset: 100, describeHullGroup: (typeID) => `Group ${typeID % 5}`,
    activityOf: (actor) => ({ key: `k${actor.shipTypeID % 4}`, rank: actor.shipTypeID % 4 }), sort: "activity" };
  const steps = inspector.listPilotsSteps(state, {}, options);
  let pauses = 0, value;
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) { value = step.value; break; }
    pauses += 1;
  }
  // 5,000 actors / 200 per pause = 25 pauses in the walk, plus one before the sort and one before the page is cut.
  assert.equal(pauses, 27, "the walk pauses every 200 pilots, before the sort and before the reduction");
  assert.deepEqual(value, inspector.listPilots(state, {}, options), "paused == plain");
  assert.equal(value.scanned, 5_000);
  assert.equal(value.pilots.length, 100);
});

test("JOB M4c: at most 2 /pilots walks run at once; further queries wait for a free walk (R9 SHOULD)", async () => {
  assert.equal(monitorTesting.PILOTS_MAX_BUILDS, 2);
  monitorTesting.invalidateUniverseCache();
  const stub = pilotsStub();
  stub.serial = 91;
  stub.pauses = 30;
  let running = 0, most = 0;
  const steps = function* counted(seams, options, nowMs) {
    running += 1;
    most = Math.max(most, running);
    try { return yield* stub.steps(seams, options, nowMs); } finally { running -= 1; }
  };
  const texts = ["c0", "c1", "c2", "c3", "c4"];
  const answers = await Promise.all(texts.map((text, n) =>
    monitorTesting.cachedUniversePilots(stub.seams, { text }, 1_000 + n, { steps, sliced: oneStepPerTurn })));
  assert.equal(most, 2, "never more than two walks at the same time (it was five)");
  assert.equal(stub.walks, 5, "every query still got its own walk");
  assert.deepEqual(answers.map((answer) => answer.query.text), texts, "and its own answer");
  const joined = await Promise.all(["c5", "c6", "c7", "c7"].map((text, n) =>
    monitorTesting.cachedUniversePilots(stub.seams, { text }, 2_000 + n, { steps, sliced: oneStepPerTurn })));
  assert.equal(stub.walks, 8, "two callers of one waiting query share one walk");
  assert.equal(joined[2].walk, joined[3].walk);
  assert.equal(most, 2);
});

// ---- JOB M4d: GET /territory, the sources of GET /events ----
function territoryStub() {
  const stub = { walks: 0, serial: 1, pauses: 0, offline: false, seams: null };
  stub.seams = { livingUniverse: { inspect: { getWorldSerial: () => stub.serial } } };
  stub.steps = function* steps(_seams, _options, nowMs) {
    stub.walks += 1;
    for (let pause = 0; pause < stub.pauses; pause += 1) yield "territory-walk";
    return { ok: true, available: !stub.offline, serverTime: nowMs, walk: stub.walks, areas: [] };
  };
  return stub;
}

test("JOB M4d: /territory past its 5 s window serves the last answer while ONE sliced walk builds the next", async () => {
  assert.equal(typeof monitorTesting.collectTerritorySteps, "function", "the territory answer is built by a pausable generator");
  assert.equal(typeof monitorTesting.territoryLastBuild, "function");
  monitorTesting.invalidateUniverseCache();
  const stub = territoryStub();
  stub.pauses = 40;
  const ask = (nowMs) => monitorTesting.cachedTerritory(stub.seams, {}, nowMs, { steps: stub.steps, sliced: oneStepPerTurn });
  const first = await ask(1_000);
  assert.equal(first.walk, 1);
  assert.equal(first.ageMs, 0);
  assert.equal(first.cacheMs, 5_000, "the answer keeps its two age keys, no new ones");
  assert.equal(monitorTesting.territoryLastBuild().turns, 41, "the first answer waited for a walk run in turns, not one block");
  assert.equal((await ask(5_999)).ageMs, 4_999);
  assert.equal(stub.walks, 1, "inside the window: the same answer, no walk");
  const stale = await ask(6_000);
  assert.equal(stale.walk, 1, "past the window the caller is not made to wait: the last answer");
  assert.equal(stale.ageMs, 5_000, "with its age");
  assert.equal((await ask(6_001)).walk, 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stub.walks, 2, "one walk was started for the two asks");
  const fresh = await ask(7_000);
  assert.equal(fresh.walk, 2);
  assert.equal(fresh.ageMs, 1_000, "aged from when its walk started");
  stub.pauses = 0;
  stub.serial += 1;
  assert.equal((await ask(7_001)).walk, 3, "a replaced world state drops the answer");
  monitorTesting.invalidateUniverseCache();
  assert.equal((await ask(7_002)).walk, 4, "so does a universe invalidation (resize, settings save)");
  const tooOld = await ask(7_002 + monitorTesting.TERRITORY_ANSWER_STALE_MAX_MS);
  assert.equal(tooOld.walk, 5, "an answer past the stale cap is not shown: the caller waits for the walk");
  assert.equal(tooOld.ageMs, 0);
  stub.offline = true;
  stub.serial += 1;
  await ask(900_000);
  await ask(900_001);
  assert.equal(stub.walks, 7, "an unavailable answer is never kept");
});

test("JOB M4d: the territorial walk pauses every 200 flights and the paused walk gives the plain walk's answer", () => {
  const inspector = require("../src/space/npc/ambientTraffic/livingUniverseInspector");
  assert.equal(typeof inspector.listTerritorialActivitySteps, "function", "the walk is a pausable generator");
  const NOW = 1_770_000_000_000;
  let reads = 0;
  const state = { actors: {}, flights: {}, shipLossLog: [] };
  for (let n = 0; n < 3_000; n += 1) {
    const flightID = `f${String(n).padStart(4, "0")}`;
    const flight = { flightID, currentSystemID: 30000142 + (n % 9), phase: n % 3 === 0 ? "docked" : "travel", actorIDs: [`a${n}`],
      materialized: n % 7 === 0, ...(n % 5 === 0 ? { missionJourney: { kind: "haul", status: "outbound" } } : {}) };
    // The walk reads the home corporation once per flight, and so does the faction summary's own walk after it
    // (livingFactionCooperationView): those reads count the flights a turn handled.
    Object.defineProperty(flight, "homeCorporationID", { enumerable: true, get() { reads += 1; return 1_000_000 + (n % 40); } });
    state.flights[flightID] = flight;
    state.actors[`a${n}`] = { actorID: `a${n}`, flightID, ...(n % 11 === 0 ? { awaitingStockShipTypeID: 600 } : {}) };
  }
  for (let n = 0; n < 50; n += 1) state.shipLossLog.push({ systemID: 30000142 + (n % 9), lostAtMs: NOW - n * 1_000, corporationID: 1_000_000 + (n % 40) });
  const plain = inspector.listTerritorialActivity(state, { limit: 50 }, NOW);
  assert.equal(reads, 6_000, "the fixture's counter: one read per flight in the walk, one in the faction summary");
  reads = 0;
  const steps = inspector.listTerritorialActivitySteps(state, { limit: 50 }, NOW);
  const names = [];
  let largestTurn = 0, value;
  for (let step = steps.next(); ; step = steps.next()) {
    largestTurn = Math.max(largestTurn, reads);
    reads = 0;
    if (step.done) { value = step.value; break; }
    names.push(step.value);
  }
  assert.ok(largestTurn <= inspector.TERRITORY_WALK_SLICE, `largest turn walked ${largestTurn} flights (limit 200; it was all 3,000 in one piece, twice)`);
  // 3,000 flights / 200 per pause = 15 pauses in the walk, one before the sorts, one before the faction summary and 15 inside
  // its walk, one before the answer.
  const countOf = (wanted) => names.filter((name) => name === wanted).length;
  assert.deepEqual([countOf("territory-walk"), countOf("territory-sort"), countOf("territory-factions"), countOf("territory-answer"), names.length],
    [15, 1, 16, 1, 33]);
  assert.equal(names[names.length - 1], "territory-answer");
  assert.deepEqual(value, plain, "paused == plain");
  assert.equal(value.forces.total, 3_000);
  assert.equal(value.diagnosticCount, 600);
});

test("JOB M4d: a read whose world changed under it is not handed to its waiting caller: one plain read instead (R9 SHOULD)", async () => {
  monitorTesting.invalidateUniverseCache();
  const stub = territoryStub();
  stub.serial = 500;
  stub.pauses = 10;
  const ask = (nowMs) => monitorTesting.cachedTerritory(stub.seams, {}, nowMs, { steps: stub.steps, sliced: oneStepPerTurn });
  const slow = ask(1_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stub.walks, 1, "the sliced read is under way");
  stub.serial += 1;                      // the world is replaced while it is paused
  const answer = await slow;
  assert.equal(answer.walk, 2, "the caller gets a plain read of the new world, not the read that spans two worlds");
  assert.equal(answer.ageMs, 0);
  assert.equal((await ask(1_001)).walk, 3, "and neither read was kept");
  // The same for a settings epoch (resize, settings save) that moves during the read.
  const resized = ask(1_002 + monitorTesting.TERRITORY_ANSWER_STALE_MAX_MS);
  await new Promise((resolve) => setImmediate(resolve));
  monitorTesting.invalidateUniverseCache();
  assert.equal((await resized).walk, 5);
});

test("JOB M4c: a /pilots walk whose settings epoch or world changed under it is not handed to its waiting caller (R9 SHOULD)", async () => {
  monitorTesting.invalidateUniverseCache();
  const stub = pilotsStub();
  stub.serial = 700;
  stub.pauses = 10;
  const ask = (nowMs) => monitorTesting.cachedUniversePilots(stub.seams, { text: "e" }, nowMs, { steps: stub.steps, sliced: oneStepPerTurn });
  const slow = ask(1_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stub.walks, 1, "the sliced walk is under way");
  monitorTesting.invalidateUniverseCache();   // resize or settings save while it is paused
  const answer = await slow;
  assert.equal(answer.walk, 2, "the caller gets a plain read under the new settings, not the walk begun under the old ones");
  assert.equal(answer.ageMs, 0);
  assert.equal((await ask(1_001)).walk, 3, "and neither was kept");
  const replaced = ask(1_002 + monitorTesting.PILOTS_ANSWER_STALE_MAX_MS);
  await new Promise((resolve) => setImmediate(resolve));
  stub.serial += 1;                           // the world state is replaced while it is paused
  assert.equal((await replaced).walk, 5);
});

// LU JOB M5e (R14 FINAL 10k read: territory:walkSlice ~150 ms 32x and one 609 ms turn, step unknown): a sliced build whose slowest
// turn held the thread over 100 ms keeps (and logs, once a minute per label) that turn's pause points; a quick build keeps nothing.
test("JOB M5e: a slow sliced turn of /territory and /pilots is recorded with its pause points; a quick one is not", async () => {
  assert.equal(typeof monitorTesting.slowSlicedBuilds, "function", "slow sliced turns are recorded");
  assert.equal(monitorTesting.SLOW_SLICED_TURN_MS, 100);
  monitorTesting.invalidateUniverseCache();
  monitorTesting.slowSlicedBuilds().clear();
  const slowBy = (ms) => (steps, options) => oneStepPerTurn(steps, options).then((run) => ({ ...run, maxTurnMs: ms, maxTurnCpuMs: 40 }));
  const territory = territoryStub();
  territory.pauses = 3;
  await monitorTesting.cachedTerritory(territory.seams, {}, 1_000, { steps: territory.steps, sliced: slowBy(100) });
  assert.equal(monitorTesting.slowSlicedBuilds().size, 0, "100 ms is not over the line");
  monitorTesting.invalidateUniverseCache();
  await monitorTesting.cachedTerritory(territory.seams, {}, 2_000, { steps: territory.steps, sliced: slowBy(150) });
  const slow = monitorTesting.slowSlicedBuilds().get("luMonitor.territory:walkSlice");
  assert.ok(slow, "the territory walk's slow turn is recorded under its phase label");
  assert.equal(slow.maxTurnMs, 150);
  assert.deepEqual(slow.maxTurnPhases, ["territory-walk"], "with the pause points that turn ran through");
  const pilots = pilotsStub();
  pilots.pauses = 2;
  await monitorTesting.cachedUniversePilots(pilots.seams, { text: "m5e" }, 3_000, { steps: pilots.steps, sliced: slowBy(609) });
  const pilotsSlow = monitorTesting.slowSlicedBuilds().get("luMonitor.pilots:walkSlice");
  assert.ok(pilotsSlow, "the pilots walk's slow turn too");
  assert.deepEqual(pilotsSlow.maxTurnPhases, ["pilots-walk"]);
  assert.deepEqual(monitorTesting.pilotsLastBuild().maxTurnPhases, ["pilots-walk"], "and the last walk keeps its pause points");
  monitorTesting.slowSlicedBuilds().clear();
});
