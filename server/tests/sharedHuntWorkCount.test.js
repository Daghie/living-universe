"use strict";
// b22 B5 item 4, row 11 (Perf, exact): 4096 keys (50 live SMALL leases) + 200 unrelated live calls over 60 s of sim time, by counters.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createSharedHuntBudget } = require("../src/_secondary/livingCombatPilots/sharedHuntBudget");
const { createCallManager } = require("../src/_secondary/livingCombatPilots/callManager");

class CountingMap extends Map { constructor() { super(); this.gets = 0; this.hits = 0; }
  get(k) { this.gets++; const v = super.get(k); if (v !== undefined) this.hits++; return v; } }
const MIN = 60_000, FACTION = 500011;

test("row 11 work count: retirement <= 32/pass, END checks <= live leases, 1 get (a miss) per unrelated admission, 0 logs per tick, median pass <= 0.5 ms", () => {
  const records = new CountingMap();
  const budget = createSharedHuntBudget({ records, config: () => ({}) });
  const lease = (id, mode) => { const p = budget.prepare({ characterID: id, faction: FACTION, reportID: `r${id}`, own: false, now: 0 });
    budget.commit(p, { characterID: id, faction: FACTION, huntID: `h${id}`, leaderFlightID: `L${id}`, leaderRole: "scout", leaderGen: {}, now: 0 }); };
  for (let id = 1; id <= 4096; id++) lease(id);
  for (let id = 51; id <= 4096; id++) { budget.huntEnded(id, `h${id}`); budget.tryEnd(id, 0, 0); }   // cooldown-only (deadline 30 min away)
  assert.equal(budget.size, 4096); assert.equal(budget.liveLeases(), 50);

  const lines = [], wings = new Map(); let n = 0;
  const f = { free: Array.from({ length: 5000 }, (_, i) => `w${i}`) };
  const ops = { attackerProfile: () => ({ strength: 1, cls: null }), highestClass: l => l[0] || null, session: id => ({ online: true, shipID: id, systemID: 1, inSpace: true }),
    isLawful: () => false, neighbors: () => [], pilotsOfFaction: () => 0, anchorNear: s => s, hullOf: String,
    pickWings: req => { const t = f.free.splice(0, Math.min(req.limit, 1)); for (const id of t) wings.set(id, { systemID: 1, materialized: true, arrived: false }); return t; },
    wingPos: id => wings.get(id) || null, weaponsTimerLeftMs: () => 0, routeOk: () => true, redirect: () => true, returnHome() {}, owned: () => true,
    engage() {}, clearOrders() {}, rejoin: () => true, attackerShips: () => [], npcAttackers: () => [901], jumpsTo: () => 1, gates: () => [1], generationOf: id => ({ [id]: 0 }) };
  const clock = { now: 10_000_000 };
  const manager = createCallManager({ now: () => clock.now, log: { info: l => lines.push(l) }, ops, fleetOf: () => 0, budget,
    plan: { worldCalls: 1000, perFactionCalls: 1000 } });
  records.gets = 0; records.hits = 0;
  // one system each (no gates between them): since C24 attackers of one area share a call, and these 200 must stay unrelated
  for (let i = 0; i < 200; i++) manager.report({ factionID: FACTION, victimFlightID: `v${i}`, victimRole: "hauler", attackerCharacterID: 100_000 + i,
    systemID: 1 + i, attackerEntityID: 9000 + i, position: { x: 0, y: 0, z: 0 } });
  assert.equal(manager.inspect().live, 200);
  assert.equal(records.gets, 200, "an unrelated call = exactly one Map read");
  assert.equal(records.hits, 0, "and it is a miss");

  // 60 s of 2 s passes
  const times = []; let maxGets = 0, retireVisits = 0;
  for (let pass = 0; pass < 30; pass++) {
    clock.now += 2000;
    const before = lines.length; records.gets = 0;
    manager.tick(clock.now);
    assert.equal(records.gets, 0, "a call tick does no budget work for unrelated calls");
    assert.equal(lines.length, before, "0 log lines per tick");
    const t0 = process.hrtime.bigint();
    const ends = budget.endCheck(clock.now, () => 1, () => true);
    const visited = budget.retire(clock.now, 32);
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    assert.ok(ends <= 50, `END checks ${ends}`); assert.ok(visited <= 32, `retire ${visited}`);
    maxGets = Math.max(maxGets, records.gets); retireVisits += visited;
  }
  assert.ok(maxGets <= 50 + 32, `budget reads per pass ${maxGets}`);
  assert.ok(retireVisits <= 30 * 32);
  times.sort((a, b) => a - b);
  const median = times[times.length >> 1];
  console.log(`# row 11 median hunts-pass budget cost ${median.toFixed(4)} ms (bar 0.5 ms)`);
  assert.ok(median <= 0.5, `median ${median} ms`);
});
