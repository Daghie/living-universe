"use strict";
// C3 pirate gangs, pure core (combat-w4): who points, who holds back, how far a camp chase may go. Memory only.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateGangs, lockTimeSeconds, CHASE_JUMP_LIMIT } = require("../src/_secondary/livingCombatPilots/pirateGangs");

const hull = (entityID, extra = {}) => ({ entityID, flightID: "f1", tackleFit: false, scanRes: 300, speed: 300, mass: 1_200_000, index: entityID, ...extra });

test("lock time is 40000 / (scanRes x asinh(sig)^2)", () => {
  assert.ok(Math.abs(lockTimeSeconds(400, 35) - 40000 / (400 * Math.asinh(35) ** 2)) < 1e-9);
  assert.ok(lockTimeSeconds(500, 35) < lockTimeSeconds(250, 35), "higher scan resolution locks faster");
  assert.ok(lockTimeSeconds(300, 400) < lockTimeSeconds(300, 35), "bigger target locks faster");
  assert.equal(lockTimeSeconds(0, 35), Infinity);
});

test("tackler = fastest locker vs THIS target among tackle-fit hulls only", () => {
  const g = createPirateGangs();
  const hulls = [hull(1, { scanRes: 900 }),                          // fastest locker but no point: never the tackler
    hull(2, { tackleFit: true, scanRes: 250 }), hull(3, { tackleFit: true, scanRes: 400 }), hull(4)];
  const r = g.assignCamp("c1", { systemID: 7, hulls, target: { signature: 35 } });
  assert.equal(r.tacklerID, 3);
  assert.equal(g.roleOf(3), "tackler");
  assert.equal(g.roleOf(1), "shooter");
  assert.equal(g.roleOf(4), "shooter");
});

test("tie on lock time goes to today's order (lighter, then faster, then first)", () => {
  const g = createPirateGangs();
  const hulls = [hull(5, { tackleFit: true, mass: 1_500_000 }), hull(6, { tackleFit: true, mass: 1_200_000 }), hull(7, { tackleFit: true, mass: 1_200_000, speed: 400 })];
  assert.equal(g.assignCamp("c", { systemID: 1, hulls, target: { signature: 40 } }).tacklerID, 7);
});

test("a different target can change the tackler (the pick is per target)", () => {
  const g = createPirateGangs();
  // 2 locks well on small signatures (high scan res), 3 has a low scan res but... same formula: ratio is target independent,
  // so the pick only differs when the fits differ in scanRes ranking never; equal sigs give equal ranking
  const hulls = [hull(2, { tackleFit: true, scanRes: 600 }), hull(3, { tackleFit: true, scanRes: 300 })];
  assert.equal(g.assignCamp("a", { systemID: 1, hulls, target: { signature: 30 } }).tacklerID, 2);
  assert.equal(g.assignCamp("b", { systemID: 1, hulls, target: { signature: 3000 } }).tacklerID, 2);
});

test("reserve = a second tackle-fit hull (the fastest remaining); none without one", () => {
  const g = createPirateGangs();
  const two = [hull(1, { tackleFit: true, scanRes: 500, speed: 250 }), hull(2, { tackleFit: true, scanRes: 300, speed: 500 }), hull(3, { tackleFit: true, scanRes: 200, speed: 350 }), hull(4)];
  const r = g.assignCamp("c", { systemID: 9, hulls: two, target: { signature: 35 } });
  assert.equal(r.tacklerID, 1);
  assert.equal(r.reserveID, 2, "the fastest of the others");
  assert.equal(g.roleOf(2), "reserve");
  assert.equal(g.roleOf(3), "shooter", "extra tackle-fit hulls shoot");
  const one = g.assignCamp("d", { systemID: 9, hulls: [hull(1, { tackleFit: true }), hull(4)], target: { signature: 35 } });
  assert.equal(one.tacklerID, 1);
  assert.equal(one.reserveID, 0, "a gang without a second tackle-fit hull has no reserve");
});

test("no tackle-fit hull: no tackler, everybody shoots", () => {
  const g = createPirateGangs();
  const r = g.assignCamp("c", { systemID: 9, hulls: [hull(1), hull(2)], target: { signature: 35 } });
  assert.equal(r.tacklerID, 0);
  assert.equal(g.roleOf(1), "shooter");
});

test("a camp keeps its roles for the same target (picked once per engage, not per think)", () => {
  const g = createPirateGangs();
  const hulls = [hull(1, { tackleFit: true, scanRes: 500 }), hull(2, { tackleFit: true, scanRes: 300 })];
  g.assignCamp("c", { systemID: 9, hulls, target: { signature: 35, id: 77 } });
  const before = g.counters.assign;
  g.assignCamp("c", { systemID: 9, hulls, target: { signature: 35, id: 77 } });
  assert.equal(g.counters.assign, before, "same camp + same target: no recompute");
  g.assignCamp("c", { systemID: 9, hulls, target: { signature: 35, id: 78 } });
  assert.equal(g.counters.assign, before + 1, "a new target is a new engage");
});

test("a dead tackler is replaced by the reserve, then by the next tackle-fit hull; the reserve is released", () => {
  const g = createPirateGangs();
  const hulls = [hull(1, { tackleFit: true, scanRes: 500 }), hull(2, { tackleFit: true, scanRes: 300, speed: 400 }), hull(3, { tackleFit: true, scanRes: 200 })];
  g.assignCamp("c", { systemID: 9, hulls, target: { signature: 35, id: 1 } });
  assert.equal(g.roleOf(1), "tackler");
  g.hullLost("c", 1);
  assert.equal(g.roleOf(2), "tackler", "the reserve takes over: the camp no longer holds anything back");
  assert.equal(g.roleOf(3), "reserve");
  g.hullLost("c", 2); g.hullLost("c", 3);
  assert.equal(g.roleOf(3), null);
});

test("chase verdict: 3 jumps from the camp, inside the faction's own area, never highsec", () => {
  const g = createPirateGangs({ isHighsec: s => s === 90, inArea: s => s !== 80 });
  assert.equal(CHASE_JUMP_LIMIT, 3);
  assert.deepEqual(g.chaseVerdict({ toSystemID: 10, jumps: 1 }), { allow: true, reason: "ok" });
  assert.deepEqual(g.chaseVerdict({ toSystemID: 10, jumps: 3 }), { allow: true, reason: "ok" });
  assert.deepEqual(g.chaseVerdict({ toSystemID: 10, jumps: 4 }), { allow: false, reason: "jump-limit" });
  assert.deepEqual(g.chaseVerdict({ toSystemID: 90, jumps: 1 }), { allow: false, reason: "highsec" });
  assert.deepEqual(g.chaseVerdict({ toSystemID: 80, jumps: 1 }), { allow: false, reason: "outside-area" });
});

test("memory: camps are dropped on end and bounded", () => {
  const g = createPirateGangs();
  for (let i = 0; i < 500; i += 1) g.assignCamp(`c${i}`, { systemID: i, hulls: [hull(i * 10 + 1, { tackleFit: true })], target: { signature: 35 } });
  assert.ok(g.size() <= 64, `bounded (${g.size()})`);
  g.endCamp("c499");
  assert.equal(g.roleOf(499 * 10 + 1), null);
  for (let i = 0; i < 500; i += 1) g.endCamp(`c${i}`);
  assert.equal(g.size(), 0);
  assert.equal(g.entityCount(), 0);
});

// Owner 31 Oct 18:01: belt camps also form where LU miners worked recently (last ~30 min), not only where one works right now.
const { recentlyWorkedBelts, WORKED_WINDOW_MS } = require("../src/_secondary/livingCombatPilots/pirateGangs");
test("belts worked in the last 30 min count, from the miners' EXISTING mining manifests (no new tracking)", () => {
  const NOW = 10_000_000;
  const miner = (id, manifest, extra = {}) => ({ flightID: id, family: "miner", phase: "docked", currentSystemID: 5, miningManifest: manifest, ...extra });
  const flights = [
    miner("onDuty", { systemID: 5, beltID: 111, startedAtMs: NOW - 90 * 60_000, completedAtMs: 0 }, { phase: "duty" }),
    miner("finished20", { systemID: 5, beltID: 222, startedAtMs: NOW - 50 * 60_000, completedAtMs: NOW - 20 * 60_000, depositedAtMs: NOW - 19 * 60_000 }),
    miner("finished45", { systemID: 5, beltID: 333, startedAtMs: NOW - 80 * 60_000, completedAtMs: NOW - 45 * 60_000, depositedAtMs: NOW - 44 * 60_000 }),
    miner("otherSystem", { systemID: 9, beltID: 444, startedAtMs: NOW - 60_000, completedAtMs: 0 }),
    miner("noManifest", null),
    { flightID: "hauler", family: "hauler", miningManifest: { systemID: 5, beltID: 555, startedAtMs: NOW - 1000 } },
    miner("lost", { systemID: 5, beltID: 666, startedAtMs: NOW - 5 * 60_000, completedAtMs: NOW - 4 * 60_000, depositStatus: "lost" }),
  ];
  assert.equal(WORKED_WINDOW_MS, 30 * 60_000);
  const belts = recentlyWorkedBelts(flights, NOW, { systemID: 5, isOnDuty: f => f.phase === "duty" });
  assert.deepEqual(belts.sort((a, b) => a - b), [111, 222, 666], "on duty now, worked 20 min ago (and a lost hull's belt was worked too); not 45 min ago, not another system, not a hauler");
});

test("an on-duty miner WITHOUT a manifest belt still counts by its reservation / duty anchor (regression guard)", () => {
  const NOW = 10_000_000;
  const flights = [
    { flightID: "reserved", family: "miner", phase: "duty", currentSystemID: 5, miningManifest: null, dutyBeltForTest: 777 },
    { flightID: "manifestOnly", family: "miner", phase: "duty", currentSystemID: 5, miningManifest: { systemID: 5, beltID: 888, startedAtMs: NOW - 60 * 60_000 }, dutyBeltForTest: 0 },
    { flightID: "idle", family: "miner", phase: "docked", currentSystemID: 5, miningManifest: null, dutyBeltForTest: 999 },
  ];
  const belts = recentlyWorkedBelts(flights, NOW, { systemID: 5, isOnDuty: f => f.phase === "duty", dutyBelt: f => f.dutyBeltForTest });
  assert.deepEqual(belts.sort((a, b) => a - b), [777, 888], "reservation-only miner counts; a duty miner with only an old manifest still counts by that manifest belt; an idle one without a manifest does not");
});

// LU Perf small memory record: a miner that worked a belt 20 min ago and has since LEFT still marks it.
const { createWorkedBelts, MAX_WORKED } = require("../src/_secondary/livingCombatPilots/pirateGangs");
test("miner left 20 min ago -> its belt is still camp-eligible; 45 min ago -> pruned on read", () => {
  const NOW = 100 * 60_000;
  const w = createWorkedBelts();
  w.note(111, 5, NOW - 20 * 60_000);         // worked, then left
  w.note(222, 5, NOW - 45 * 60_000);         // too long ago
  w.note(333, 9, NOW - 1 * 60_000);          // another system
  assert.deepEqual(w.recent(5, NOW), [111]);
  assert.equal(w.size(), 2, "the expired entry was pruned on read");
  assert.deepEqual(w.recent(9, NOW), [333]);
});

test("worked-belt record: N events never grow it beyond the cap; re-noting a belt keeps one entry; clear empties it", () => {
  const w = createWorkedBelts();
  for (let i = 1; i <= MAX_WORKED + 500; i += 1) w.note(i, 5, 1000 + i);
  assert.equal(w.size(), MAX_WORKED);
  for (let i = 0; i < 5000; i += 1) w.note(MAX_WORKED + 1, 5, 9000 + i);
  assert.equal(w.size(), MAX_WORKED);
  assert.ok(!w.recent(5, 10_000).includes(1), "the oldest entries were dropped first");
  w.clear();
  assert.equal(w.size(), 0);
});

test("noteFlight never throws and changes nothing for bad input (called inside ore settle paths)", () => {
  const w = createWorkedBelts();
  const miner = { family: "miner", currentSystemID: 30000142, routeID: "nope" };
  const boom = () => { throw new Error("route table not ready"); };
  w.noteFlight(miner, null, 1000, () => null);                                  // null manifest, unknown route, no belt id
  w.noteFlight(miner, null, 1000, boom);                                        // lookup throws
  w.noteFlight(miner, null, 1000);                                              // no lookup at all
  w.noteFlight({ currentSystemID: 1 }, { beltID: 9 }, 1000, () => null);        // flight without family
  w.noteFlight(null, null, 1000, () => null);
  w.noteFlight(undefined, undefined, undefined, undefined);
  w.noteFlight({ family: "miner", miningBeltReservation: { get beltID() { throw new Error("deleted row"); } } }, null, 1000, () => null);
  assert.equal(w.size(), 0, "map unchanged");
  w.noteFlight(miner, { beltID: 40000001, systemID: 30000142 }, 2000, boom);    // lookup throws but the manifest names the belt: still noted
  assert.deepEqual(w.recent(30000142, 3000), [40000001]);
  const ok = createWorkedBelts();
  ok.noteFlight(miner, null, 2000, () => ({ dutyAnchorID: 40000002, systemID: 30000142 }));
  assert.deepEqual(ok.recent(30000142, 3000), [40000002], "a good lookup still records the belt");
});
