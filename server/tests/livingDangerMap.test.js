"use strict";

// Danger map (owner Idea 10 + Q3/Q4, 29 Oct 2026): red = any attack on a faction's ship + 30 min;
// haulers detour (destination still visited, no other way = go anyway), miners pick other systems,
// all-red for 2 h = mine the least-recently-attacked one. Pure tests with an injected clock.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { createDangerMap, createDistanceIndex, wireFeed, shared, setSharedForTests, RED_MS, ALL_RED_MINE_MS, MAX_SEARCHES_PER_WINDOW } =
  require("../src/_secondary/livingDangerMap");

const F = 500020;
const T0 = 1_800_000_000_000;

// 1-2-3-5 and 1-4-5 (the short way is through 4); 6 hangs off 5 (a dead end).
const GRAPH = new Map([[1, [2, 4]], [2, [1, 3]], [3, [2, 5]], [4, [1, 5]], [5, [3, 4, 6]], [6, [5]]]);
const neighbors = (id) => GRAPH.get(id) || [];

function harness(over = {}) {
  const lines = [];
  const clock = { t: T0 };
  const map = createDangerMap({ now: () => clock.t, log: (fields) => lines.push(fields), ...over });
  return { map, clock, lines };
}

test("onAttack: red for 30 min after the last attack, one version bump per red turn, lazy expiry", () => {
  const { map, clock, lines } = harness();
  assert.equal(map.onAttack({ factionID: F, systemID: 4, atMs: clock.t, source: "player" }), true);
  assert.equal(map.version(F, 4), 1);
  assert.equal(map.version(F, 3), 0, "other systems keep their version");
  clock.t += 10 * 60_000;
  assert.equal(map.onAttack({ factionID: F, systemID: 4, atMs: clock.t, source: "npc" }), false, "refresh");
  assert.equal(map.version(F, 4), 1, "a refresh only moves redUntil");
  assert.equal(map.redUntil(F, 4), clock.t + RED_MS);
  assert.equal(lines.length, 1, "dangerRed once per turn");
  assert.equal(lines[0].reason, "dangerRed");
  clock.t += RED_MS - 1;
  assert.equal(map.isRed(F, 4), true);
  clock.t += 2;
  assert.equal(map.isRed(F, 4), false);
  map.onAttack({ factionID: F, systemID: 4, atMs: clock.t });
  assert.equal(map.version(F, 4), 2, "a new red turn bumps again");
  assert.equal(lines.length, 2);
  assert.equal(map.isRed(F + 1, 4), false, "per faction");
});

test("dangerRed log: past 200 turns an hour only player systems are written", () => {
  const players = new Set([7000]);
  const { map, lines } = harness({ isPlayerSystem: (id) => players.has(id) });
  for (let i = 1; i <= 210; i += 1) map.onAttack({ factionID: F, systemID: i, atMs: T0 });
  assert.equal(lines.length, 200);
  map.onAttack({ factionID: F, systemID: 7000, atMs: T0 });
  map.onAttack({ factionID: F, systemID: 7001, atMs: T0 });
  assert.equal(lines.length, 201, "the player system is still written, the other one is not");
});

test("routes: detour when another way exists, go anyway when not, endpoints always allowed", () => {
  const { map, clock } = harness();
  map.onAttack({ factionID: F, systemID: 4, atMs: clock.t });
  const around = map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
  assert.deepEqual(around.systemIDs, [1, 2, 3, 5]);
  assert.equal(around.detoured, true);
  assert.deepEqual(around.avoided, [4]);
  // 5 -> 6 has no other way: 5 is red but it is the origin; 6 hangs behind it.
  map.onAttack({ factionID: F, systemID: 5, atMs: clock.t });
  const forced = map.planRoute({ factionID: F, systemIDs: [3, 5, 6], neighbors });
  assert.deepEqual(forced.systemIDs, [3, 5, 6], "no other route: go anyway");
  assert.equal(forced.detoured, false);
  // The destination itself red: still visited, never avoided.
  const dest = map.planRoute({ factionID: F, systemIDs: [2, 1, 4], neighbors });
  assert.deepEqual(dest.systemIDs, [2, 1, 4]);
  // origin red: allowed.
  const origin = map.planRoute({ factionID: F, systemIDs: [4, 1, 2], neighbors });
  assert.deepEqual(origin.systemIDs, [4, 1, 2]);
  // another faction is not affected
  assert.deepEqual(map.planRoute({ factionID: F + 1, systemIDs: [1, 4, 5], neighbors }).systemIDs, [1, 4, 5]);
});

test("a cached detour expires at the earliest redUntil of the systems it avoided", () => {
  const { map, clock } = harness();
  map.onAttack({ factionID: F, systemID: 4, atMs: clock.t });
  const plan = map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
  assert.equal(plan.dependency.expiresAtMs, clock.t + RED_MS);
  clock.t += RED_MS - 1;
  assert.equal(map.dependencyValid(plan.dependency), true);
  clock.t += 1;
  assert.equal(map.dependencyValid(plan.dependency), false, "detour stops when the danger ends");
  assert.deepEqual(map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors }).systemIDs, [1, 4, 5]);
});

test("a system turning red on a cached route invalidates it, others stay valid", () => {
  const { map, clock } = harness();
  const plain = map.planRoute({ factionID: F, systemIDs: [1, 2, 3, 5], neighbors });
  const other = map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
  map.onAttack({ factionID: F, systemID: 3, atMs: clock.t });
  assert.equal(map.dependencyValid(plain.dependency), false);
  assert.equal(map.dependencyValid(other.dependency), true);
});

test("work count: 500 departures in one pulse run at most 50 searches, the rest use the normal path", () => {
  const { map, clock } = harness();
  map.onAttack({ factionID: F, systemID: 4, atMs: clock.t });
  let detoured = 0;
  let capped = 0;
  for (let i = 0; i < 500; i += 1) {
    const plan = map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
    if (plan.detoured) detoured += 1;
    if (plan.capped) {
      capped += 1;
      assert.deepEqual(plan.systemIDs, [1, 4, 5]);
      assert.equal(plan.dependency, null, "not cached: asks again at the next gate");
    }
  }
  assert.equal(MAX_SEARCHES_PER_WINDOW, 50);
  assert.equal(detoured, 50);
  assert.equal(capped, 450);
  assert.equal(map.stats().searches, 50);
  clock.t += 1_000;
  assert.equal(map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors }).detoured, true, "next pulse");
});

test("work count: 2,000 cached routes, one system turns red -> only the routes through it are recomputed", () => {
  const { map, clock } = harness();
  const cache = [];
  for (let i = 0; i < 2000; i += 1) {
    const through = i % 40 === 0;
    const ids = through ? [1, 4, 5] : [1, 2, 3, 5];
    cache.push({ ids, dependency: map.dependencyFor(F, ids) });
  }
  map.onAttack({ factionID: F, systemID: 4, atMs: clock.t });
  const before = map.stats().searches;
  let recomputed = 0;
  for (const entry of cache) {
    if (map.dependencyValid(entry.dependency)) continue;
    recomputed += 1;
    clock.t += 1_000; // each window has its own budget; the count is what matters
    map.planRoute({ factionID: F, systemIDs: entry.ids, neighbors });
  }
  assert.equal(recomputed, 50);
  assert.equal(map.stats().searches - before, 50, "one BFS per affected route, none for the other 1,950");
});

test("miners: first green candidate wins; only the affected choice changes (work count)", () => {
  const { map, clock } = harness();
  const candidates = [10, 11, 12, 13];
  assert.deepEqual(map.pickMiningSystem({ factionID: F, candidates }), { mode: "go", systemID: 10 });
  map.onAttack({ factionID: F, systemID: 10, atMs: clock.t });
  assert.deepEqual(map.pickMiningSystem({ factionID: F, candidates }), { mode: "go", systemID: 11 });
  // an order whose first candidate is not the red one is untouched
  assert.deepEqual(map.pickMiningSystem({ factionID: F, candidates: [12, 10] }), { mode: "go", systemID: 12 });
  assert.equal(map.pickMiningSystem({ factionID: F + 1, candidates }).systemID, 10, "per faction");
});

test("miners (b): every candidate red -> wait until the next expiry, nothing to release", () => {
  const { map, clock } = harness();
  map.onAttack({ factionID: F, systemID: 10, atMs: clock.t });
  clock.t += 5 * 60_000;
  map.onAttack({ factionID: F, systemID: 11, atMs: clock.t });
  const pick = map.pickMiningSystem({ factionID: F, candidates: [10, 11] });
  assert.equal(pick.mode, "wait");
  assert.equal(pick.untilMs, T0 + RED_MS, "the earliest red ends first");
  clock.t = pick.untilMs;
  assert.deepEqual(map.pickMiningSystem({ factionID: F, candidates: [10, 11] }), { mode: "go", systemID: 10 });
});

test("miners (f): 2 h all red (injected clock) -> least-recently-attacked system; a green gap restarts the clock", () => {
  const { map, clock } = harness();
  const candidates = [10, 11, 12];
  const attack = (id) => map.onAttack({ factionID: F, systemID: id, atMs: clock.t });
  attack(10); attack(11); attack(12);
  const turnedAt = clock.t;
  for (let m = 20; m <= 120; m += 20) {
    clock.t = turnedAt + m * 60_000;
    attack(11);
    attack(12);
    if (m !== 120) attack(10);
  }
  // 10 last attacked at +100, 11 and 12 at +120 -> 10 is the least recently attacked.
  clock.t = turnedAt + 120 * 60_000;
  const pick = map.pickMiningSystem({ factionID: F, candidates });
  assert.equal(pick.mode, "allRedMine");
  assert.equal(pick.systemID, 10);
  assert.equal(pick.sinceMs, turnedAt, "continuous red since the first turn");
  // a green gap resets the clock: let 12 expire, turn it red again
  clock.t = turnedAt + 120 * 60_000 + RED_MS + 1;
  attack(10); attack(11);
  assert.equal(map.pickMiningSystem({ factionID: F, candidates }).mode, "go", "12 is green");
  attack(12);
  assert.equal(map.pickMiningSystem({ factionID: F, candidates }).mode, "wait", "timer restarted");
});

test("memory only: the module touches no store and no flight object", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/_secondary/livingDangerMap/index.js"), "utf8");
  assert.doesNotMatch(source, /gameStore|tableRepository|markFlightDirty|markMetaDirty|livingUniverseMetaV2/);
  const { map } = harness();
  const frozen = Object.freeze({ factionID: F, systemID: 4, atMs: T0 });
  map.onAttack(frozen); // never mutates the event
  assert.equal(map.stats().redSystems, 1);
});

test("feed wiring point: a stub onAttack emitter turns the shared map red (one subscribe, payload as Combat sends it)", () => {
  const { map } = harness();
  setSharedForTests(map);
  const listeners = [];
  assert.equal(wireFeed((fn) => listeners.push(fn)), true);
  assert.equal(wireFeed((fn) => listeners.push(fn)), false, "wired once");
  assert.equal(listeners.length, 1);
  listeners[0]({ factionID: F, systemID: 4, attackerFlightID: "living_flight_9", callID: null, source: "npc", atMs: T0 });
  listeners[0]({ factionID: F, systemID: 5, attackerCharacterID: 77, callID: "c1", source: "player", atMs: T0 });
  listeners[0]({ factionID: F, systemID: 6, callID: null, source: "virtual", atMs: T0 });
  assert.equal(shared(), map);
  assert.equal(map.isRed(F, 4, T0), true);
  assert.equal(map.isRed(F, 5, T0), true);
  assert.equal(map.isRed(F, 6, T0), true);
  setSharedForTests(null);
});

test("source=virtual: a paper encounter result (no character, no live attacker) turns the system red via a direct onAttack call", () => {
  const { map, clock, lines } = harness();
  const { onAttack, setSharedForTests } = require("../src/_secondary/livingDangerMap");
  setSharedForTests(map);
  try {
    assert.equal(onAttack({ factionID: F, systemID: 30000200, attackerFlightID: "living_flight_501", callID: null, source: "virtual", atMs: clock.t }), true);
    assert.equal(map.isRed(F, 30000200), true);
    assert.equal(lines[0].reason, "dangerRed");
    assert.equal(lines[0].extra.src, "virtual");
    // a later virtual result in the same system only refreshes
    clock.t += 60_000;
    assert.equal(onAttack({ factionID: F, systemID: 30000200, attackerFlightID: "living_flight_502", callID: null, source: "virtual", atMs: clock.t }), false);
    assert.equal(map.version(F, 30000200), 1);
  } finally {
    setSharedForTests(null);
  }
});

test("the shared map reads world time from the LU sim clock (simNow), not Date.now directly", () => {
  const clockModule = require("../src/space/npc/ambientTraffic/livingSimClock");
  const { shared, setSharedForTests } = require("../src/_secondary/livingDangerMap");
  setSharedForTests(null);
  const before = clockModule.simNow();
  const map = shared();
  map.onAttack({ factionID: F, systemID: 4 }); // no atMs: the map's own clock stamps it
  const until = map.redUntil(F, 4, before);
  assert.ok(until >= before + RED_MS && until <= clockModule.simNow() + RED_MS + 5, "stamped from simNow");
  setSharedForTests(null);
});

test("sim-time domain: with the world clock 3 h ahead of the wall clock, red expiry and the 2 h all-red rule run on sim time", () => {
  const clockModule = require("../src/space/npc/ambientTraffic/livingSimClock");
  let offsetMs = 3 * 3600_000; // what getOffsetMs() would be after a +3 h warp
  const simNowWithOffset = () => clockModule.simNow() + offsetMs;
  const map = createDangerMap({ now: simNowWithOffset, log: () => {} });
  const start = simNowWithOffset();
  map.onAttack({ factionID: F, systemID: 10 });
  map.onAttack({ factionID: F, systemID: 11 });
  assert.ok(Math.abs(map.redUntil(F, 10) - (start + RED_MS)) < 1000, "stamped in sim time, not wall time");
  assert.equal(map.pickMiningSystem({ factionID: F, candidates: [10, 11] }).mode, "wait");
  offsetMs += RED_MS + 60_000; // a warp of 31 min: the reds end on sim time
  assert.equal(map.isRed(F, 10), false);
  assert.equal(map.pickMiningSystem({ factionID: F, candidates: [10, 11] }).mode, "go");
  // all red again, kept red across a +2 h warp in 20 min steps: the 2 h rule fires on sim time
  map.onAttack({ factionID: F, systemID: 10 });
  map.onAttack({ factionID: F, systemID: 11 });
  for (let step = 0; step < 6; step += 1) {
    offsetMs += 20 * 60_000;
    map.onAttack({ factionID: F, systemID: 10 });
    map.onAttack({ factionID: F, systemID: 11 });
  }
  assert.equal(map.pickMiningSystem({ factionID: F, candidates: [10, 11] }).mode, "allRedMine");
});

test("distance index: 50 candidates from a cold home cost exactly 1 search; a second choice from the same home costs 0", () => {
  let neighborCalls = 0;
  const index = createDistanceIndex({ neighbors: (systemId) => { neighborCalls += 1; return neighbors(systemId); } });
  assert.equal(index.jumpCount(1, 5), 2);
  for (let i = 0; i < 49; i += 1) index.jumpCount(1, [2, 3, 4, 5, 6][i % 5]);
  assert.equal(index.stats.searches, 1);
  const callsAfterFirst = neighborCalls;
  assert.equal(index.jumpCount(1, 6), 3);
  assert.equal(neighborCalls, callsAfterFirst, "no further graph reads");
  assert.equal(index.jumpCount(1, 99), undefined, "unknown / unreachable system");
  assert.equal(index.jumpCount(0, 5), undefined, "no home");
  index.jumpCount(2, 5);
  assert.equal(index.stats.searches, 2, "one search per distinct home");
});

test("distance index is bounded by the number of homes", () => {
  const index = createDistanceIndex({ neighbors, maxHomes: 3 });
  for (const home of [1, 2, 3, 4, 5, 6]) index.jumpCount(home, 1);
  assert.equal(index.size(), 3);
});
