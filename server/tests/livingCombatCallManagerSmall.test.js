"use strict";
// b22 B5 item 4 (SPEC r6) row 4 + 5 + 3b/END side: help calls against a player on a live SMALL lease, against plain fakes.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCallManager } = require("../src/_secondary/livingCombatPilots/callManager");
const { createSharedHuntBudget } = require("../src/_secondary/livingCombatPilots/sharedHuntBudget");

const MIN = 60_000, FACTION = 500011, P = 42;
const GRAPH = { 1: [2], 2: [1, 3], 3: [2] };
function fixture({ mode = "small", factionOfLease = FACTION, leaderRole = "scout", withBudget = true } = {}) {
  const f = { clock: 10_000_000, lines: [], picked: [], returns: [], rejoined: [], free: Array.from({ length: 40 }, (_, i) => `w${i + 1}`),
    wings: new Map(), owned: new Set(), gens: new Map() };
  const budget = createSharedHuntBudget({ config: () => ({ smallPercent: mode === "small" ? 100 : 0 }) });
  const ops = {
    attackerProfile: () => ({ strength: 2, cls: { rank: 0, effective: 0 } }), highestClass: l => l.filter(Boolean)[0] || null,
    session: id => ({ online: true, shipID: 700 + id, systemID: 1, inSpace: true }), isLawful: () => false, neighbors: id => GRAPH[id] || [],
    pilotsOfFaction: () => 0, anchorNear: s => s * 1000, hullOf: id => `hull-${id}`,
    pickWings(request) {
      f.picked.push(request);
      const take = f.free.splice(0, Math.min(request.limit, request.smallFree ?? Infinity));
      for (const id of take) { f.wings.set(id, { systemID: 1, materialized: true, arrived: false }); f.owned.add(id); }
      return take;
    },
    wingPos: id => f.wings.get(id) || null, weaponsTimerLeftMs: () => 0, routeOk: () => true, redirect: () => true,
    returnHome(id, ownerID, at) { f.returns.push({ id, ownerID, at }); }, owned: id => f.owned.has(id),
    engage() {}, clearOrders() {}, rejoin(call, id) { f.rejoined.push(id); return true; },
    attackerShips: () => [701], npcAttackers: () => [901], jumpsTo: () => 1, gates: s => [s * 10 + 1],
    generationOf: id => ({ [id]: f.gens.get(id) || 0 }),
  };
  f.manager = createCallManager({ now: () => f.clock, log: { info: l => f.lines.push(l) }, ops, fleetOf: () => 0, budget: withBudget ? budget : null });
  f.budget = budget;
  f.lease = () => {
    const prepared = budget.prepare({ characterID: P, reportID: "r", own: false, now: f.clock });
    assert.equal(prepared.ok, true);
    if (mode === "big") prepared.mode = "big";
    f.rec = budget.commit(prepared, { characterID: P, faction: factionOfLease, huntID: "pirate-hunt:L:1" + (mode === "small" ? ":small:" : ""),
      leaderFlightID: "LEADER", leaderRole, leaderGen: 0, now: f.clock });
    return f.rec;
  };
  f.report = (o = {}) => f.manager.report({ factionID: FACTION, victimFlightID: "v1", victimRole: "hauler", attackerCharacterID: P, systemID: 1,
    position: { x: 1, y: 2, z: 3 }, attackerEntityID: 5001, ...o });
  f.failAll = () => { for (const w of f.wings.values()) w.status = "returning"; };
  f.helpers = () => f.manager.list().flatMap(c => [...c.wings.keys()]);
  return f;
}
const waves = f => { const out = []; for (const at of [2, 7, 12]) { f.failAll(); f.clock += (at === 2 ? 2 : 5) * MIN + 1; f.manager.tick(f.clock); out.push(f.helpers().length); } return out; };

test("row 4 SMALL ceiling: waves 0/2/7/12, preWing and a leaver rejoin together add <= 2 combat helpers", () => {
  const f = fixture(); f.lease();
  f.report({ leaver: true, victimFlightID: "fighter1" });
  assert.equal(f.picked[0].limit, 2, "the wave asks for the free SMALL slots only");
  assert.equal(f.helpers().length, 2, "wave 0 capped to the 2 free combat slots");
  assert.ok(f.manager.list()[0].ownerID.endsWith(":small:"), "owner id tagged");
  waves(f);
  assert.equal(f.helpers().length, 2, "later waves add nobody");
  f.report({ victimFlightID: "worker2" });                      // a worker-hit help call joins the same call
  assert.equal(f.helpers().length, 2);
  // a leaver on the grid wants to rejoin: no free slot, not its own slot -> refused
  f.wings.set("fighter1", { systemID: 1, materialized: true, arrived: true });
  f.manager.wingArrived(f.helpers()[0]);
  assert.deepEqual(f.rejoined, [], "leaver without a slot is not admitted");
});

test("row 4 preWing takes a slot; beyond two combat the preWing is not a call wing", () => {
  const f = fixture(); f.lease();
  const r = f.rec;
  assert.equal(f.budget.take(r, "x1", "combat", 0, "o"), true);   // one combat slot already used
  f.report({ preWing: { flightID: "patrol1", ownerID: "protection:mark:z" } });
  assert.ok(f.helpers().includes("patrol1"));
  assert.equal(f.helpers().length, 1 + 0, "preWing took the last combat slot; wave 0 found none free");
  assert.equal(f.budget.free(r).combat, 0);
});

test("row 4 controls: another faction's call, a call vs another player, BIG, no lease -> native limits", () => {
  const f = fixture(); f.lease();
  f.report({ factionID: 500010, victimFlightID: "o1", attackerEntityID: 6001 });
  assert.equal(f.manager.list().find(c => c.factionID === 500010).wings.size, 4, "another faction's call is native");
  f.report({ attackerCharacterID: 43, victimFlightID: "o2", attackerEntityID: 6002 });
  assert.equal(f.manager.list().find(c => c.members.has(43)).wings.size, 4, "another player is native");
  const big = fixture({ mode: "big" }); big.lease(); big.report();
  assert.equal(big.helpers().length, 4, "BIG keeps the native wave");
  assert.equal(big.manager.list()[0].ownerID.endsWith(":small:"), false);
  const none = fixture(); none.report();
  assert.equal(none.helpers().length, 4);
  const noBudget = fixture({ withBudget: false }); noBudget.report();
  assert.equal(noBudget.helpers().length, 4);
});

test("row 4 guard contrast: without the manager budget guard the same lease gives 4 helpers, with it 2", () => {
  const f = fixture({ withBudget: false }); f.lease(); f.report();
  assert.equal(f.helpers().length, 4);          // documents the un-guarded count
  const g = fixture(); g.lease(); g.report();
  assert.equal(g.helpers().length, 2);          // the guarded count: differs only if the callManager guard exists
});

test("row 5 no replacement: a destroyed helper's slot is spent; no later wave refills it; a call opened before the lease adopts its wings", () => {
  const f = fixture(); f.lease(); f.report();
  const [a] = f.helpers();
  f.owned.delete(a);                                  // its journey ended (destroyed)
  f.manager.tick(f.clock + 1);
  assert.equal(f.helpers().length, 1);
  waves(f);
  assert.equal(f.helpers().length, 1, "no replacement for the spent slot");
  // a call that existed before the lease
  const g = fixture(); g.report();                    // native: 4 wings, no lease yet
  assert.equal(g.helpers().length, 4);
  g.lease(); g.failAll(); g.clock += 2 * MIN + 1; g.manager.tick(g.clock);
  assert.equal(g.helpers().length, 4, "pre-existing wings count; nothing is added");
});

test("row 4 C24: a SMALL-leased player keeps his own call, and nobody is merged into it", () => {
  const f = fixture(); f.report({ attackerCharacterID: 43, victimFlightID: "o1", attackerEntityID: 6002 });
  f.lease(); f.report();
  assert.equal(f.manager.list().length, 2, "the leased player is not merged into another call");
  f.report({ attackerCharacterID: 44, victimFlightID: "o3", attackerEntityID: 6003 });
  const mine = f.manager.list().find(c => c.members.has(P));
  assert.deepEqual([...mine.members], [P]);
  assert.equal(mine.wings.size, 2, "his call stays under the SMALL ceiling");
});

test("END side: endCall re-checks only this player; the lease ends with the last call after the coordinator end", () => {
  const f = fixture(); f.lease(); f.report();
  f.budget.huntEnded(P, "pirate-hunt:L:1:small:");
  assert.equal(f.rec.lease, true, "a call is live: closing");
  // end the call: attacker docked 30 min
  const call = f.manager.list()[0];
  call.attacker.docked = { stationID: 9, systemID: 1, atMs: f.clock };
  f.clock += 31 * MIN; f.manager.tick(f.clock);
  assert.equal(f.manager.list().filter(c => c.state === "live").length, 0);
  assert.equal(f.rec.lease, false, "END reached on the last endCall");
  assert.ok(f.rec.smallUntil >= f.clock + 30 * MIN - 1);
});

test("row 4/5 leaver rejoin: its own slot (same generation) is admitted, a recovered hull (new generation) or a stranger is not", () => {
  const run = (gen, hasSlot) => {
    const f = fixture(); const rec = f.lease();
    if (hasSlot) assert.equal(f.budget.take(rec, "fighter1", "combat", { fighter1: 0 }, "o"), true);
    f.report({ leaver: true, victimFlightID: "fighter1" });
    f.wings.set("fighter1", { systemID: 1, materialized: true, arrived: true });
    f.gens.set("fighter1", gen);
    for (const id of f.helpers()) { f.wings.get(id).arrived = true; f.manager.wingArrived(id); }
    return f.rejoined.includes("fighter1");
  };
  assert.equal(run(0, true), true);
  assert.equal(run(1, true), false, "new generation");
  assert.equal(run(0, false), false, "no slot, none free");
});
