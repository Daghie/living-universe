"use strict";

// b26 (owner spec 16 Nov 2026, SPEC-incursion-avoid-20261116): LU traffic avoids the systems of a
// live Incursion. 1A everybody avoids; 2A help calls / police already going to a player still go;
// 3A no detour = wait docked and re-check. Pure tests: a fake lifecycle and an injected clock.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createIncursionAvoid, liveTaleSystems } = require("../src/_secondary/livingIncursionAvoid");
const { createDangerMap, BLOCKED_RECHECK_MS, RED_MS, ALL_RED_MINE_MS } = require("../src/_secondary/livingDangerMap");

const F = 500020;
const T0 = 1_800_000_000_000;

// 1-2-3-5 and 1-4-5 (the short way is through 4); 6 hangs off 5 (a dead end).
const GRAPH = new Map([[1, [2, 4]], [2, [1, 3]], [3, [2, 5]], [4, [1, 5]], [5, [3, 4, 6]], [6, [5]]]);
const neighbors = (id) => GRAPH.get(id) || [];

function tale(taleID, systems, { terminal = null, constellationID = 20000001, staging = systems[0] } = {}) {
  return { taleID, terminal, placement: { constellationID, stagingSolarSystemID: staging,
    systems: systems.map((solarSystemID) => ({ solarSystemID, sceneType: 1 })) } };
}

// A fake Incursion lifecycle: listTales + subscribe, listeners called on every change as the real
// one does (incursionLifecycle.js changed()).
function fakeLifecycle() {
  const tales = new Map();
  const listeners = new Set();
  let reads = 0;
  const changed = () => { for (const listener of listeners) listener(); };
  return {
    listTales: () => { reads += 1; return [...tales.values()]; },
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    start(row) { tales.set(row.taleID, row); changed(); },
    end(taleID) { tales.set(taleID, { ...tales.get(taleID), terminal: { outcome: "expired" } }); changed(); },
    touch() { changed(); },
    reads: () => reads,
  };
}

function harness({ on = true, lifecycle = fakeLifecycle() } = {}) {
  const lines = [];
  const clock = { t: T0 };
  const switchState = { on };
  const avoid = createIncursionAvoid({ enabled: () => switchState.on, listTales: lifecycle.listTales,
    systemName: (id) => `Sys${id}`, log: (line) => lines.push(line) });
  lifecycle.subscribe(() => avoid.rebuild());
  avoid.rebuild();
  const map = createDangerMap({ now: () => clock.t, blocked: avoid });
  return { avoid, map, clock, lines, lifecycle, switchState };
}

test("the set is built from a live tale's systems, empty when none, cleared when it ends", () => {
  const h = harness();
  assert.equal(h.avoid.size(), 0, "no Incursion: nothing blocked");
  assert.equal(h.map.isRed(F, 4), false);
  h.lifecycle.start(tale(8000000000002, [4, 6]));
  assert.deepEqual([...h.avoid.ids()].sort(), [4, 6]);
  assert.equal(h.avoid.has(4), true);
  assert.equal(h.map.isRed(F, 4), true, "red for this faction");
  assert.equal(h.map.isRed(F + 7, 4), true, "and for every other faction (1A)");
  assert.equal(h.map.isBlocked(6), true);
  assert.equal(h.map.stats().blockedSystems, 2);
  assert.deepEqual(h.lines, ["[LUIncursionAvoid] avoiding 2 systems (constellation 20000001, staging Sys4)"]);
  h.lifecycle.end(8000000000002);
  assert.equal(h.avoid.size(), 0, "a terminal tale blocks nothing");
  assert.equal(h.map.isRed(F, 4), false);
  assert.equal(h.lines[1], "[LUIncursionAvoid] cleared 2 systems (constellation 20000001, staging Sys4)");
});

test("liveTaleSystems skips terminal and empty tales and bad IDs", () => {
  const rows = liveTaleSystems([tale(1, [4, 6]), tale(2, [9], { terminal: { outcome: "defeated" } }),
    { taleID: 3, placement: { systems: [{ solarSystemID: "x" }] } }, null]);
  assert.deepEqual(rows.map((row) => [row.taleID, row.systems]), [[1, [4, 6]]]);
});

test("switch OFF = no change: nothing blocked, routes and mining picks exactly as without it", () => {
  const h = harness({ on: false });
  h.lifecycle.start(tale(8000000000002, [4]));
  assert.equal(h.avoid.size(), 0);
  const plain = createDangerMap({ now: () => h.clock.t });
  for (const ids of [[1, 4, 5], [3, 5, 6], [2, 1, 4]]) {
    assert.deepEqual(h.map.planRoute({ factionID: F, systemIDs: ids, neighbors }).systemIDs,
      plain.planRoute({ factionID: F, systemIDs: ids, neighbors }).systemIDs);
  }
  assert.deepEqual(h.map.pickMiningSystem({ factionID: F, candidates: [4, 5] }), { mode: "go", systemID: 4 });
  assert.deepEqual(h.lines, [], "no log line while off");
  // Switched on: the next lifecycle call applies it.
  h.switchState.on = true;
  h.lifecycle.touch();
  assert.equal(h.avoid.has(4), true);
});

test("a route through an Incursion system detours when another way exists", () => {
  const h = harness();
  h.lifecycle.start(tale(8000000000002, [4]));
  const plan = h.map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
  assert.deepEqual(plan.systemIDs, [1, 2, 3, 5]);
  assert.equal(plan.detoured, true);
  assert.equal(plan.blocked, undefined);
  assert.deepEqual(plan.avoided, [4]);
});

test("no detour possible = blocked (wait docked), never 'go anyway'; re-checked after 5 min", () => {
  const h = harness();
  // 5 -> 6 through... 6 is a dead end behind 5: block 5 on the way 3-5-6.
  h.lifecycle.start(tale(8000000000002, [5]));
  const plan = h.map.planRoute({ factionID: F, systemIDs: [3, 5, 6], neighbors });
  assert.equal(plan.blocked, true);
  assert.equal(plan.detoured, false);
  assert.equal(BLOCKED_RECHECK_MS, 5 * 60_000);
  assert.equal(plan.dependency.expiresAtMs, h.clock.t + BLOCKED_RECHECK_MS);
  assert.equal(h.map.dependencyValid(plan.dependency), true);
  h.clock.t += BLOCKED_RECHECK_MS;
  assert.equal(h.map.dependencyValid(plan.dependency), false, "asks again every few minutes");
  // An attack red with no other way still goes anyway (unchanged danger-map rule).
  const reds = createDangerMap({ now: () => h.clock.t });
  reds.onAttack({ factionID: F, systemID: 5, atMs: h.clock.t });
  const forced = reds.planRoute({ factionID: F, systemIDs: [3, 5, 6], neighbors });
  assert.equal(forced.blocked, undefined);
  assert.deepEqual(forced.systemIDs, [3, 5, 6]);
});

test("a destination inside the Incursion is refused; the origin is allowed (pilots inside leave)", () => {
  const h = harness();
  h.lifecycle.start(tale(8000000000002, [4]));
  assert.equal(h.map.planRoute({ factionID: F, systemIDs: [2, 1, 4], neighbors }).blocked, true);
  assert.equal(h.map.planRoute({ factionID: F, systemIDs: [1, 4], neighbors }).blocked, true, "a one-jump trip too");
  const out = h.map.planRoute({ factionID: F, systemIDs: [4, 1, 2], neighbors });
  assert.equal(out.blocked, undefined);
  assert.deepEqual(out.systemIDs, [4, 1, 2], "the way out from inside");
});

test("2A: an exempt trip (help call / police to a player) still goes into and through the Incursion", () => {
  const h = harness();
  h.lifecycle.start(tale(8000000000002, [5]));
  const into = h.map.planRoute({ factionID: F, systemIDs: [3, 5], neighbors, exempt: true });
  assert.equal(into.blocked, undefined);
  assert.deepEqual(into.systemIDs, [3, 5]);
  const through = h.map.planRoute({ factionID: F, systemIDs: [3, 5, 6], neighbors, exempt: true });
  assert.equal(through.blocked, undefined);
  assert.deepEqual(through.systemIDs, [3, 5, 6]);
});

test("a cached route is invalidated when the blocked set changes, and only then", () => {
  const h = harness();
  const plan = h.map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
  h.lifecycle.touch();
  assert.equal(h.map.dependencyValid(plan.dependency), true, "a lifecycle call that changes nothing keeps it");
  h.lifecycle.start(tale(8000000000002, [4]));
  assert.equal(h.map.dependencyValid(plan.dependency), false, "a new Incursion re-plans");
  const detour = h.map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
  assert.equal(detour.dependency.expiresAtMs, Infinity, "a detour around a blocked system has no red end");
  h.lifecycle.end(8000000000002);
  assert.equal(h.map.dependencyValid(detour.dependency), false, "the end re-plans the normal way");
});

test("miners: never pick an Incursion system, not even the 2 h all-red fallback; only blocked = wait", () => {
  const h = harness();
  h.lifecycle.start(tale(8000000000002, [4, 6]));
  assert.deepEqual(h.map.pickMiningSystem({ factionID: F, candidates: [4, 5] }), { mode: "go", systemID: 5 });
  const wait = h.map.pickMiningSystem({ factionID: F, candidates: [4, 6] });
  assert.equal(wait.mode, "wait");
  assert.equal(wait.blocked, true);
  assert.equal(wait.untilMs, h.clock.t + BLOCKED_RECHECK_MS);
  // 4 blocked, 5 attack-red for 2 h: the all-red fallback picks 5, never 4.
  // Keep 5 red for one span past 2 h: an attack every 20 min (inside its 30 min red).
  for (let elapsed = 0; elapsed <= ALL_RED_MINE_MS; elapsed += 20 * 60_000) {
    h.map.onAttack({ factionID: F, systemID: 5, atMs: h.clock.t });
    h.clock.t += 20 * 60_000;
  }
  assert.ok(RED_MS > 20 * 60_000);
  const fallback = h.map.pickMiningSystem({ factionID: F, candidates: [4, 5] });
  assert.equal(fallback.mode, "allRedMine");
  assert.equal(fallback.systemID, 5);
});

test("hasReds is true for every faction while a system is blocked (hot callers then check)", () => {
  const h = harness();
  assert.equal(h.map.hasReds(F), false);
  h.lifecycle.start(tale(8000000000002, [4]));
  assert.equal(h.map.hasReds(F + 3), true);
});

test("cost: the lifecycle is read only on its listener calls, never per check", () => {
  const h = harness();
  h.lifecycle.start(tale(8000000000002, [4]));
  const reads = h.lifecycle.reads();
  for (let i = 0; i < 10_000; i += 1) {
    h.map.isRed(F, 1 + (i % 6));
    h.map.planRoute({ factionID: F, systemIDs: [1, 2, 3], neighbors });
  }
  assert.equal(h.lifecycle.reads(), reads, "10,000 checks, 0 lifecycle reads");
  assert.equal(h.avoid.stats().rebuilds, 2, "boot + one listener call");
});

test("a failed lifecycle read keeps the last good set (Incursion systems never open by error)", () => {
  const warnings = [];
  let fail = false;
  const rows = [tale(8000000000002, [4])];
  const avoid = createIncursionAvoid({ enabled: () => true, listTales: () => { if (fail) throw new Error("store busy"); return rows; },
    warn: (line) => warnings.push(line) });
  avoid.rebuild();
  fail = true;
  assert.equal(avoid.rebuild(), false);
  assert.equal(avoid.has(4), true);
  assert.match(warnings[0], /^\[LUIncursionAvoid\] rebuild failed, keeping 1 systems: store busy$/);
});

// 1.0.2 PL-07: over the per-window search cap a route with a blocked system on it must not come
// back as an acceptable normal route (it used to: capped:true, systemIDs = the normal path).
test("PL-07: search cap spent + a live Incursion system on the way -> blocked answer, never the normal route", () => {
  const h = harness();
  h.lifecycle.start(tale(8000000000003, [4]));
  const first = h.map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
  assert.equal(first.detoured, true, "a detour exists while the budget lasts");
  for (let i = 0; i < 80; i += 1) h.map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
  const plan = h.map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
  assert.equal(plan.blocked, true, "over the cap: refused, not accepted through the Incursion");
  assert.equal(plan.capped, false, "a refusal is cached by its dependency, not re-asked as capped");
  assert.ok(plan.dependency, "re-checked after BLOCKED_RECHECK_MS or when the blocked set changes");
  h.clock.t += 1_000;
  assert.equal(h.map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors }).detoured, true, "next window: detours again, nothing lost");
});

test("PL-07: search cap spent, red (not blocked) system on the way -> still the capped normal route (unchanged)", () => {
  const h = harness();
  h.map.onAttack({ factionID: F, systemID: 4, atMs: h.clock.t });
  for (let i = 0; i < 80; i += 1) h.map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
  const plan = h.map.planRoute({ factionID: F, systemIDs: [1, 4, 5], neighbors });
  assert.equal(plan.capped, true);
  assert.equal(plan.blocked, undefined);
  assert.deepEqual(plan.systemIDs, [1, 4, 5]);
});
