"use strict";
// C24 (owner 19 Dec 2026, flaw C-S3): help calls are merged by area (one call, one slot, for the attackers within huntJumps of the
// system it was opened in), long calls end, and a faction has 5 live calls instead of 3. Against plain fakes.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCallManager } = require("../src/_secondary/livingCombatPilots/callManager");
const { PLAN } = require("../src/_secondary/livingCombatPilots/callPlan");

const MIN = 60_000, FACTION = 500011, A = 41, B = 42, C = 43, D = 44;
// Lowsec line 1 - 2 - ... - 7; highsec 8 off system 2. Any other id has no gates, so it is far from everything.
const GRAPH = { 1: [2], 2: [1, 3, 8], 3: [2, 4], 4: [3, 5], 5: [4, 6], 6: [5, 7], 7: [6], 8: [2] };

function fixture(extra = {}) {
  const f = { clock: 10_000_000, lines: [], picked: [], redirects: [], returns: [], engaged: [], released: [], cleared: 0, next: 0,
    supply: Infinity, perPick: 2, orders: new Map(), warping: new Set(), wings: new Map(), owned: new Set(), sessions: new Map(), pilots: new Map(), at: new Map(), npcPresent: true };
  const sessionOf = id => f.sessions.get(id) || { online: true, shipID: 700 + id, systemID: f.at.get(id) || 1, inSpace: true };
  const ops = {
    attackerProfile: args => ({ strength: args.mass ? Math.sqrt(args.mass / 1e6) : 2, cls: { rank: 0, effective: 0 } }),
    highestClass: list => list.filter(Boolean)[0] || null,
    session: sessionOf, isLawful: id => id === 8, neighbors: id => GRAPH[id] || [],
    pilotsOfFaction: systemID => f.pilots.get(systemID) || 0, anchorNear: systemID => systemID * 1000, hullOf: id => `hull-${id}`,
    pickWings(request) {
      f.picked.push(request);
      const take = [];
      // reserve() stops once the required strength is met: perPick stands for that.
      while (take.length < Math.min(request.limit, f.perPick) && f.supply > 0) {
        const id = `w${++f.next}`; f.supply--; take.push(id);
        f.wings.set(id, { systemID: request.destination.systemID, materialized: false, arrived: false }); f.owned.add(id);
      }
      return take;
    },
    wingPos: id => f.wings.get(id) || null, weaponsTimerLeftMs: () => 0, routeOk: () => true,
    redirect(id, ownerID, dest) { f.redirects.push({ id, dest }); return true; },
    returnHome(id) { f.returns.push(id); }, owned: id => f.owned.has(id),
    engage(call, ids, targets) {
      f.engaged.push({ ids, targets });
      if (ids.every(id => f.warping.has(id))) { ops.clearOrders(call); f.cleared--; return; }
      for (const id of ids) if (!f.warping.has(id)) f.orders.set(id, { target: targets[0], owner: call.ownerID });
    },
    clearOrders(call) { f.cleared++; for (const [id, o] of f.orders) if (o.owner === call.ownerID) f.orders.delete(id); }, rejoin: () => true,
    attackerShips: (call, systemID) => [...call.members].map(id => ({ id, s: sessionOf(id) }))
      .filter(row => row.s.inSpace && row.s.systemID === systemID).map(row => row.s.shipID),
    npcAttackers: () => (f.npcPresent ? [901] : []),
    jumpsTo: () => 1, gates: systemID => [systemID * 10 + 1, systemID * 10 + 2, systemID * 10 + 3],
    releaseWing(call, id) { f.released.push({ id, members: [...call.members] }); },
    ...extra.ops,
  };
  f.manager = createCallManager({ now: () => f.clock, log: { info: line => f.lines.push(line) }, ops, fleetOf: () => 0, ...extra.deps });
  f.shoot = (characterID, systemID = 1, o = {}) => {
    f.at.set(characterID, systemID);
    return f.manager.report({ factionID: FACTION, victimFlightID: `v${characterID}`, victimRole: "hauler",
      attackerCharacterID: characterID, attackerEntityID: 5000 + characterID, systemID, position: { x: 1, y: 2, z: 3 }, ...o });
  };
  f.live = () => f.manager.inspect().live;
  f.call = () => f.manager.list().find(c => c.state === "live");
  f.wingsAt = systemID => [...f.call().wings.values()].filter(w => w.dest && w.dest.systemID === systemID).map(w => w.flightID);
  f.land = (id, systemID) => { f.wings.set(id, { systemID, materialized: true, arrived: true }); f.manager.wingArrived(id); };
  f.failAll = () => { for (const w of f.wings.values()) w.status = "returning"; };
  f.pass = ms => { f.clock += ms; f.manager.tick(f.clock); };
  f.count = re => f.lines.filter(l => re.test(l)).length;
  return f;
}

test("the 4th attacker in a camped area is answered by the same call: licensed, his own wave, the wings on grid go at him", () => {
  const f = fixture();
  f.shoot(A, 1); f.shoot(B, 1); f.shoot(C, 2);
  const [first] = f.wingsAt(1);
  f.land(first, 1);
  const picks = f.picked.length;
  const result = f.shoot(D, 1);
  assert.ok(result.callID, "the 4th attacker is not refused");
  assert.equal(f.live(), 1, "one call covers the area");
  assert.equal(f.count(/event=merge/), 3, "B, C and D merged");
  assert.equal(f.picked.length, picks + 1, "his own first wave");
  assert.equal(f.picked.at(-1).required, 2.5, "sized by his own fleet");
  assert.equal(f.manager.licence(first, D), true);
  assert.ok(f.engaged.at(-1).targets.includes(700 + D), "a wing already on the grid engages him at once");
});

test("far-apart attacks get their own call: 5 gates is the same area, 6 gates is not", () => {
  const f = fixture();
  f.shoot(A, 1); f.shoot(B, 6);
  assert.equal(f.live(), 1, "5 gates from the call's system: same area");
  f.shoot(C, 7);
  assert.equal(f.live(), 2, "6 gates: its own call");
  const far = f.manager.list()[1];
  assert.equal(far.attackSystemID, 7);
  assert.ok([...far.wings.values()].every(w => w.dest.systemID === 7), "its wings go to it");
});

test("the area never crosses the highsec line", () => {
  const f = fixture();
  f.shoot(A, 8); f.shoot(B, 8);
  assert.equal(f.live(), 1);
  f.shoot(C, 2);
  assert.equal(f.live(), 2, "a lowsec attack next to a highsec call opens its own");
  const g = fixture();
  g.shoot(A, 2); g.shoot(B, 2); g.shoot(C, 8);
  assert.equal(g.live(), 2);
});

test("LU raiders and players are never one call", () => {
  const f = fixture();
  f.shoot(A, 1); f.shoot(B, 1);
  f.manager.report({ factionID: FACTION, victimFlightID: "n1", victimRole: "hauler", attackerFlightID: "raid1", attackerEntityID: 901, systemID: 1 });
  f.manager.report({ factionID: FACTION, victimFlightID: "n2", victimRole: "hauler", attackerFlightID: "raid2", attackerEntityID: 901, systemID: 1 });
  assert.equal(f.live(), 2);
  assert.deepEqual(f.manager.list().map(c => c.kind), ["player", "npc"]);
});

test("one attacker leaves: the call goes on for the others and his wings turn to them; the merged call ends when all are gone", () => {
  const f = fixture();
  f.shoot(A, 1); f.shoot(B, 3);
  assert.equal(f.live(), 1);
  const call = f.call(), aWings = f.wingsAt(1), bWings = f.wingsAt(3);
  assert.ok(aWings.length && bWings.length);
  f.redirects.length = 0;
  f.manager.onEntered(A, 700 + A, 6, 661);               // 5 jumps from his attack, unseen: escaped
  assert.equal(f.live(), 1, "the call goes on for B");
  assert.equal(f.count(/event=left reason=escaped/), 1);
  assert.equal(f.count(/event=end/), 0);
  assert.equal(f.manager.licence(bWings[0], A), false, "A is no longer a target of this call");
  assert.equal(f.manager.licence(bWings[0], B), true);
  assert.deepEqual(f.redirects.map(r => [r.id, r.dest.systemID]), aWings.map(id => [id, 3]), "A's wings turn to B");
  assert.equal(f.returns.length, 0);
  assert.equal(f.manager.markedShips(f.clock).get(FACTION).has(700 + A), true, "A stays marked");
  assert.equal(f.manager.liveCallsAgainst(A, FACTION), 0);
  f.manager.onDocked(B, 60001, 3);
  f.pass(30 * MIN);
  assert.equal(f.live(), 0, "the last attacker ends the call");
  assert.equal(call.endReason, "docked-30min");
  assert.deepEqual(f.returns.sort(), [...call.wings.keys()].sort(), "every wing goes home");
  const s = f.manager.inspect();
  assert.equal(s.characters, 0); assert.equal(s.keys, 0);
});

test("one attacker's ship is destroyed: only his grid claim is released, the others' fight goes on", () => {
  const f = fixture();
  f.shoot(A, 1); f.shoot(B, 1);
  f.sessions.set(A, { online: true, shipID: 999, systemID: 1, inSpace: true });   // A is in his pod
  f.pass(10_000);
  assert.equal(f.live(), 1);
  assert.equal(f.cleared, 0, "the call's orders stay for B");
  assert.ok(f.released.length > 0 && f.released.every(r => r.members.length === 1 && r.members[0] === A), "release names A only");
});

test("each attacker is hunted, camped and escalated on his own wings", () => {
  const f = fixture();
  f.shoot(A, 1); f.shoot(B, 3);
  const aWings = f.wingsAt(1), bWings = f.wingsAt(3);
  for (const id of aWings) f.land(id, 1);
  for (const id of bWings) f.land(id, 3);
  f.redirects.length = 0;
  f.pilots.set(4, 1); f.at.set(B, 4);
  f.manager.onEntered(B, 700 + B, 4, 441);
  assert.deepEqual(f.redirects.map(r => r.id), bWings, "a sighting of B moves B's wings only");
  f.redirects.length = 0;
  f.manager.onDocked(B, 60001, 4);
  assert.ok(f.redirects.every(r => bWings.includes(r.id)), "B docked: only his wings camp him");
  assert.ok(f.redirects.length > 0);
  // B's wings are gone, A's still fight 3 gates away: B's next wave is not held back by them
  for (const id of bWings) f.wings.get(id).status = "returning";
  const picks = f.picked.length;
  f.pass(2 * MIN);
  assert.equal(f.picked.length, picks + 1);
  assert.equal(f.picked.at(-1).destination.systemID, 4);
});

test("a wing with him counts for every attacker in that system: a second camper does not double the waves", () => {
  const f = fixture();
  f.shoot(A, 1); f.shoot(B, 1);
  const wings = [...f.call().wings.values()];
  for (const w of wings.filter(w => w.foe === `c${B}`)) f.wings.get(w.flightID).status = "returning";
  const picks = f.picked.length;
  f.pass(2 * MIN);                                     // A's wings are still on their way to the same camp
  assert.equal(f.picked.length, picks);
});

// Five calls far apart, opened 1 min apart with no wing to send: call i is for attacker 100+i, the first the longest quiet.
function five(extra) {
  const f = fixture(extra);
  f.supply = 0;
  for (let i = 0; i < 5; i++) { f.shoot(100 + i, 100 + i); f.pass(MIN); }
  return f;
}
const attackersLive = f => f.manager.list().filter(c => c.state === "live").map(c => c.attacker.characterID);
function noLeak(f) {
  const live = f.manager.list().filter(c => c.state === "live");
  const s = f.manager.inspect();
  assert.equal(s.live, live.length, "liveTotal");
  assert.equal(s.keys, live.reduce((n, c) => n + c.foes.size, 0), "byKey");
  assert.equal(s.characters, live.reduce((n, c) => n + c.members.size, 0), "byCharacter");
}

test("a quiet attacker does not end by time: with slots free the call is still live after hours", () => {
  const f = fixture();
  f.supply = 0;
  f.shoot(A, 1); f.shoot(B, 3);
  for (let i = 0; i < 48; i++) f.pass(5 * MIN);
  assert.equal(f.live(), 1);
  assert.equal(f.call().foes.size, 2, "both stay in the merged call");
  assert.equal(f.count(/no-contact/), 0);
});

test("faction cap: a 6th far attacker is answered and exactly the longest quiet call ends, marked, without a leak", () => {
  const f = five();
  f.pass(30 * MIN);
  f.shoot(100, 100);                                   // the oldest call is in contact again: 101 is now the longest quiet
  f.pass(MIN);
  assert.ok(f.shoot(200, 200).callID, "answered");
  assert.deepEqual(attackersLive(f), [100, 102, 103, 104, 200]);
  assert.equal(f.count(/event=end reason=no-contact/), 1);
  assert.equal(f.manager.markedShips(f.clock).get(FACTION).has(700 + 101), true);
  noLeak(f);
  assert.ok(f.shoot(201, 201).callID);
  assert.deepEqual(attackersLive(f), [100, 103, 104, 200, 201], "liveByFaction is still 5: one more ends one more");
  noLeak(f);
});

test("calls quiet for less than 15 min are not freed: refused as today", () => {
  const f = five();
  f.pass(9 * MIN);                                     // the oldest is 14 min quiet
  assert.equal(f.shoot(200, 200).refused, "cap");
  assert.equal(f.count(/event=end/), 0);
});

test("a call with an overdue wing still on its way is spared", () => {
  const f = fixture({ ops: { pickWings(request) {
    if (request.destination.systemID !== 100) return [];
    f.wings.set("slow", { systemID: 9, materialized: false, arrived: false }); f.owned.add("slow");
    request.etaAtMs = new Map([["slow", request.at + MIN]]);
    return ["slow"];
  } } });
  f.shoot(100, 100);
  for (let i = 0; i < 10; i++) f.pass(MIN);              // overdue after 3 min: from then on it is not 'near'
  for (let i = 1; i < 5; i++) f.shoot(100 + i, 100 + i); // so call 100 is the longest without contact
  f.pass(30 * MIN);
  assert.equal(f.count(/event=overdue/), 1);
  assert.ok(f.shoot(200, 200).callID);
  assert.deepEqual(attackersLive(f), [100, 102, 103, 104, 200]);
});

test("a call with a wing still fighting is spared", () => {
  const f = fixture();
  f.shoot(A, 1);
  const [wing] = f.wingsAt(1);
  f.land(wing, 1);
  assert.equal(f.call().wings.get(wing).state, "fighting");
  for (const [id, w] of f.wings) if (id !== wing) w.status = "returning";
  for (const [id, w] of f.call().wings) if (id !== wing) w.state = "failed";
  f.supply = 0;
  for (let i = 1; i < 5; i++) f.shoot(100 + i, 100 + i);
  f.manager.onEntered(A, 700 + A, 3, 221);             // gone unseen, no tick since: the wing has not given up
  f.clock += 20 * MIN;
  assert.ok(f.shoot(200, 200).callID);
  assert.deepEqual(attackersLive(f), [A, 102, 103, 104, 200]);
});

test("a docked attacker is not quiet", () => {
  const f = fixture({ deps: { plan: { perFactionCalls: 1 } } });
  f.supply = 0;
  f.shoot(A, 1);
  f.manager.onDocked(A, 60001, 1);
  f.clock += 20 * MIN;
  assert.equal(f.shoot(200, 200).refused, "cap");
});

test("a near wing is contact: the 15 min count from when it was last with him", () => {
  const f = fixture({ deps: { plan: { perFactionCalls: 1 } } });
  f.supply = 1;
  f.shoot(A, 1);
  const [wing] = f.wingsAt(1);
  f.land(wing, 1);
  f.call().wings.get(wing).state = "landed";           // with him, not fighting
  f.clock += 20 * MIN;
  assert.equal(f.shoot(200, 200).refused, "cap", "a wing is with him now");
  f.pass(MIN);
  f.wings.get(wing).status = "returning";
  f.pass(14 * MIN);
  assert.equal(f.shoot(200, 200).refused, "cap", "14 min after the wing was last with him");
  f.pass(MIN);
  assert.ok(f.shoot(200, 200).callID);
});

test("all five busy: refused as today", () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) { f.shoot(100 + i, 100 + i); f.land(f.wings.keys().toArray().at(-1), 100 + i); }
  for (let i = 0; i < 12; i++) f.pass(5 * MIN);
  assert.equal(f.shoot(200, 200).refused, "cap");
  assert.equal(f.live(), 5);
  assert.equal(f.count(/event=end/), 0);
});

test("in a merged call one attacker in contact keeps the whole call", () => {
  const f = fixture({ deps: { plan: { perFactionCalls: 1 } } });
  f.supply = 0;
  f.shoot(A, 1); f.shoot(B, 3);
  f.pass(20 * MIN);
  f.shoot(B, 3);
  assert.equal(f.shoot(200, 200).refused, "cap");
  assert.equal(f.call().foes.size, 2);
  f.pass(15 * MIN);
  assert.ok(f.shoot(200, 200).callID, "both quiet: it ends");
  assert.deepEqual(attackersLive(f), [200]);
  assert.equal(f.manager.liveCallsAgainst(A, FACTION) + f.manager.liveCallsAgainst(B, FACTION), 0);
  noLeak(f);
});

test("faction cap: only that faction's calls make room, however long another faction's call is quiet", () => {
  const f = fixture({ deps: { plan: { perFactionCalls: 1 } } });
  f.supply = 0;
  f.shoot(300, 300, { factionID: 500010 }); f.pass(MIN);
  f.shoot(A, 100); f.pass(20 * MIN);
  assert.ok(f.shoot(B, 200).callID);
  assert.deepEqual(attackersLive(f), [300, B]);
});

test("world cap: the longest quiet call of any faction makes room", () => {
  const f = fixture();
  f.supply = 0;
  for (let i = 0; i < PLAN.worldCalls; i++) { f.shoot(200 + i, 200 + i, { factionID: 500000 + (i % 8) }); f.pass(1000); }
  f.pass(15 * MIN);
  assert.ok(f.shoot(400, 400, { factionID: 500020 }).callID);
  assert.equal(f.live(), PLAN.worldCalls);
  assert.deepEqual(attackersLive(f).slice(0, 1), [201], "the oldest one (another faction) ended");
  assert.equal(f.count(/event=end reason=no-contact/), 1);
  noLeak(f);
});

test("16-attacker cap with no slot for a second call: the longest quiet attacker leaves and the newcomer joins", () => {
  const f = fixture({ deps: { plan: { perFactionCalls: 1 } } });
  f.supply = 0;
  const ids = Array.from({ length: PLAN.maxMembers }, (_, i) => 300 + i);
  for (const id of ids) f.shoot(id, 1);
  assert.equal(f.shoot(398, 1).refused, "cap", "nobody is quiet yet");
  f.pass(MIN);
  for (const id of ids) if (id !== 303) f.shoot(id, 1);
  f.pass(MIN);
  for (const id of ids) if (id !== 303 && id !== 302) f.shoot(id, 1);
  f.pass(14 * MIN);                                    // 303 is 16 min quiet, 302 is 15, the rest 14
  assert.equal(f.shoot(397, 100).refused, "cap", "a far newcomer takes no seat in this area's call");
  assert.equal(f.count(/event=left/), 0);
  assert.ok(f.shoot(399, 1).callID);
  assert.equal(f.count(/attacker=c303 event=left reason=no-contact/), 1);
  assert.equal(f.count(/event=left/), 1);
  assert.equal(f.call().foes.size, PLAN.maxMembers);
  assert.equal(f.call().members.has(399), true);
  noLeak(f);
});

test("16-attacker cap with a slot free: a second call opens and no quiet attacker is freed", () => {
  const f = fixture();
  f.supply = 0;
  for (let i = 0; i < PLAN.maxMembers; i++) f.shoot(300 + i, 1);
  f.pass(30 * MIN);
  f.shoot(399, 1);
  assert.equal(f.live(), 2);
  assert.equal(f.count(/no-contact/), 0);
});

test("caps: 5 live calls per faction, 24 in the world, 12 wings and 16 attackers on one call", () => {
  const f = fixture();
  for (let i = 0; i < 6; i++) f.shoot(100 + i, 100 + i);
  assert.equal(PLAN.perFactionCalls, 5);
  assert.equal(f.live(), 5);
  assert.equal(f.count(/event=refused reason=cap/), 1);
  const g = fixture();
  for (let i = 0; i < 30; i++) g.shoot(200 + i, 200 + i, { factionID: 500000 + (i % 10) });
  assert.equal(g.live(), 24);
  const h = fixture({ deps: { plan: { perFactionCalls: 1 } } });
  for (let i = 0; i < PLAN.maxMembers; i++) h.shoot(300 + i, 1);
  assert.equal(h.live(), 1);
  assert.equal(h.call().wings.size, PLAN.maxWings, "the attackers share 12 wings");
  assert.ok(h.count(/event=wave wave=0 reason=cap/) > 0);
  // all 12 out: the newest attacker gets no wing of his own, but the call's wings on his grid still shoot him
  const newest = 300 + PLAN.maxMembers - 1;
  h.land([...h.call().wings.keys()][0], 1);
  assert.equal(h.manager.licence([...h.call().wings.keys()][0], newest), true);
  assert.ok(h.engaged.at(-1).targets.includes(700 + newest));
  const i17 = fixture();
  i17.supply = 0;
  for (let i = 0; i < PLAN.maxMembers; i++) i17.shoot(300 + i, 1);
  i17.shoot(399, 1);
  assert.equal(i17.live(), 2, "the 17th attacker opens a second call");
});

test("restart: nothing is saved, the camp merges again and no old wing is claimed", () => {
  // one wing each, so all six fit: a call with fewer than 4 free places takes no newcomer while a slot is free (C24 r3)
  const run = () => { const f = fixture(); f.perPick = 1; for (const id of [A, B, C, D, 45, 46]) f.shoot(id, 1); return f; };
  const before = run(), after = run();
  assert.equal(after.live(), 1);
  assert.equal(after.count(/event=refused/), 0);
  assert.equal(after.call().members.size, 6);
  const old = before.manager.ownerIDs();
  assert.ok([...after.manager.ownerIDs()].every(id => !old.has(id)));
});

// ── C24 r2: a merged help call never answers an attacker worse than a call of his own would ───────────────────────────
const shipOf = id => 700 + id;
const inCall = (f, ids) => ids.filter(id => f.call().wings.has(id));
const onto = (f, ids) => ids.map(id => (f.orders.get(id) || {}).target);
// A (opener) in system 1 and B in system `systemB` share one call; their wings are landed beside them.
function pair(extra, systemB = 1) {
  const f = fixture(extra);
  f.shoot(A, 1); f.shoot(B, systemB);
  const all = [...f.call().wings.values()];
  f.aWings = all.filter(w => w.foe === `c${A}`).map(w => w.flightID);
  f.bWings = all.filter(w => w.foe === `c${B}`).map(w => w.flightID);
  assert.equal(f.aWings.length, 2); assert.equal(f.bWings.length, 2);
  for (const id of f.aWings) f.land(id, 1);
  for (const id of f.bWings) f.land(id, systemB);
  f.redirects.length = 0;
  return f;
}
const escapes = (f, who) => f.manager.onEntered(who, shipOf(who), 6, 661);   // 5 gates from system 1, nobody sees him
function dies(f, who) {
  f.sessions.set(who, { online: true, shipID: 999, systemID: f.at.get(who), inSpace: true });
  f.pass(10_000);
}
function sentHome(f, ids) {
  assert.deepEqual([...f.returns].sort(), [...ids].sort(), "sent home at once");
  assert.deepEqual(inCall(f, ids), [], "their places in the 12 are free");
  assert.ok(ids.every(id => f.call().failedWings.get(id).failReason === "sent-home"));
  assert.ok(ids.every(id => !f.orders.has(id)), "their orders are stood down, the journey home flies");
}

test("F1: a leaver's wing that may not fly to the next attacker is sent home and frees its place", () => {
  const f = pair({ ops: { routeOk: (id, victim, dest) => dest.systemID !== 3 } }, 3);
  escapes(f, A);
  sentHome(f, f.aWings);
  assert.equal(f.call().wings.size, 2);
  assert.deepEqual(onto(f, f.bWings), [shipOf(B), shipOf(B)], "B's own wings keep their order");
  assert.equal(f.manager.licence(f.aWings[0], B), false);
});

test("F1: a leaver's wing more than 5 gates from the next attacker is sent home, 5 gates is flown", () => {
  for (const jumps of [5, 6]) {
    const f = pair({ ops: { jumpsTo: () => jumps } }, 3);
    escapes(f, A);
    if (jumps === 6) { sentHome(f, f.aWings); assert.equal(f.redirects.length, 0); }
    else assert.deepEqual(f.redirects.map(r => [r.id, r.dest.systemID]), f.aWings.map(id => [id, 3]));
  }
});

test("F1: a wing waiting for its weapons timer gets the same test when the timer ends", () => {
  let fired = true, refuse = false;
  const f = pair({ ops: { weaponsTimerLeftMs: () => (fired ? 30_000 : 0), routeOk: () => !refuse } }, 3);
  escapes(f, A);
  assert.equal(f.returns.length, 0, "waiting, not judged yet");
  f.pass(10_000);
  assert.equal(f.returns.length, 0);
  fired = false; refuse = true;
  f.pass(21_000);
  sentHome(f, f.aWings);
});

test("F1: a waiting wing that another attacker has walked up to stays and fights him", () => {
  let fired = true, refuse = false;
  const f = pair({ ops: { weaponsTimerLeftMs: () => (fired ? 30_000 : 0), routeOk: () => !refuse } }, 3);
  f.shoot(C, 3);
  escapes(f, A);
  f.at.set(C, 1); f.manager.onEntered(C, shipOf(C), 1, 0); f.manager.onLanded(C, 1);
  fired = false; refuse = true;
  f.pass(31_000);
  assert.deepEqual(inCall(f, f.aWings), f.aWings, "not sent home past a live attacker");
  f.pass(1000);
  assert.deepEqual(onto(f, f.aWings), [shipOf(C), shipOf(C)]);
});

test("F1: the next attacker is docked and out of reach, or has no camp spot left: the wing goes home", () => {
  const far = pair({ ops: { jumpsTo: () => Infinity } }, 3);
  far.manager.onDocked(B, 60001, 3);
  far.redirects.length = 0;
  escapes(far, A);
  sentHome(far, far.aWings);
  // no camp spot for them (no gate, the undock is taken)
  const full = pair({ ops: { gates: () => [] }, deps: { plan: { undockCampWings: 0 } } }, 3);
  full.manager.onDocked(B, 60001, 3);
  escapes(full, A);
  sentHome(full, full.aWings);
});

test("R6: a leaver's wings camp the next attacker who is docked", () => {
  const f = pair({}, 3);
  f.manager.onDocked(B, 60001, 3);
  f.redirects.length = 0;
  escapes(f, A);
  const moved = f.redirects.filter(r => f.aWings.includes(r.id));
  assert.equal(moved.length, 2, "both fly to him");
  assert.ok(moved.every(r => r.dest.systemID === 3));
});

test("F2: on one grid each wing goes at its own attacker first", () => {
  const f = pair();
  f.manager.onLanded(B, 1);
  assert.deepEqual(onto(f, f.aWings), [shipOf(A), shipOf(A)]);
  assert.deepEqual(onto(f, f.bWings), [shipOf(B), shipOf(B)]);
});

test("F2: the first attacker dies, docks, logs off or jumps unseen: every wing on the grid goes at the other", () => {
  const ways = {
    destroyed: f => dies(f, A),
    docks: f => f.manager.onDocked(A, 60001, 1),
    "logs off": f => { f.sessions.set(A, { online: false }); f.pass(1000); },
    "jumps unseen": f => { f.at.set(A, 2); f.manager.onEntered(A, shipOf(A), 2, 221); },
  };
  for (const [name, leave] of Object.entries(ways)) {
    const f = pair();
    leave(f);
    assert.deepEqual(onto(f, [...f.aWings, ...f.bWings]), [B, B, B, B].map(shipOf), name);
    assert.equal(f.redirects.length, 0, `${name}: nobody flies off and leaves B`);
  }
});

test("F2: the first attacker jumps and is seen: his wings hunt him as before, the others stay on the second", () => {
  const f = pair();
  f.pilots.set(2, 1); f.at.set(A, 2);
  f.manager.onEntered(A, shipOf(A), 2, 221);
  assert.deepEqual(f.redirects.map(r => [r.id, r.dest.systemID]), f.aWings.map(id => [id, 2]));
  assert.deepEqual(onto(f, f.bWings), [shipOf(B), shipOf(B)]);
});

test("F2: a wing held beside another attacker camps its docked one when that other is gone", () => {
  const ways = {
    destroyed: f => dies(f, B),
    docks: f => f.manager.onDocked(B, 60002, 1),
    "jumps unseen": f => { f.at.set(B, 2); f.manager.onEntered(B, shipOf(B), 2, 221); },
  };
  for (const [name, leave] of Object.entries(ways)) {
    const f = pair();
    f.manager.onDocked(A, 60001, 1);
    assert.equal(f.redirects.length, 0, `${name}: A's wings stay with B`);
    leave(f);
    assert.ok(f.aWings.every(id => f.redirects.some(r => r.id === id && (r.dest.anchorID === 60001 || r.dest.anchorID < 100))), name);
  }
});

test("F2: one attacker's wings all warping do not stand down the other's orders, and the end stands down every order", () => {
  const f = pair();
  for (const id of f.bWings) f.warping.add(id);
  f.manager.onLanded(A, 1);
  assert.deepEqual(onto(f, f.aWings), [shipOf(A), shipOf(A)]);
  f.warping.clear();
  f.manager.onDocked(A, 60001, 1); f.manager.onDocked(B, 60001, 1);
  f.pass(30 * MIN);
  assert.equal(f.live(), 0);
  assert.equal(f.orders.size, 0);
});

test("F3: all 12 wings out and a slot free: the newcomer gets his own call with his own wings", () => {
  const f = fixture();
  f.perPick = 4;
  f.shoot(A, 1); f.shoot(B, 1); f.shoot(C, 1);
  assert.equal(f.call().wings.size, PLAN.maxWings);
  const first = f.call().id;
  const result = f.shoot(D, 2);
  assert.notEqual(result.callID, first);
  assert.equal(f.live(), 2);
  assert.equal(f.manager.call(result.callID).wings.size, PLAN.waveWings, "his own wave 0");
  assert.equal(f.picked.at(-1).wave, 0);
});

test("F3: no slot free: the newcomer joins the full call of his area and no quiet call ends", () => {
  const f = fixture({ deps: { plan: { perFactionCalls: 2 } } });
  f.perPick = 4;
  f.shoot(400, 400);
  f.pass(30 * MIN);                                    // the far call is quiet and could be ended
  f.shoot(A, 1); f.shoot(B, 1); f.shoot(C, 1);
  const full = f.manager.list().at(-1);
  assert.equal(full.wings.size, PLAN.maxWings);
  assert.equal(f.shoot(D, 2).callID, full.id);
  assert.equal(f.live(), 2);
  assert.equal(f.count(/no-contact/), 0);
});

test("R3: a second attacker under undock protection (or docked) is no target", () => {
  const f = pair();
  f.manager.onDocked(B, 60001, 1);
  f.manager.onUndocked(B, shipOf(B), 1);
  f.engaged.length = 0;
  f.manager.onLanded(A, 1);
  assert.ok(f.engaged.length > 0);
  assert.ok(f.engaged.every(e => !e.targets.includes(shipOf(B))));
});

test("R4: a wing landing beside the second attacker engages him", () => {
  const f = fixture();
  f.shoot(A, 1); f.shoot(B, 3);
  const [wing] = f.wingsAt(3);
  f.land(wing, 3);
  assert.deepEqual(onto(f, [wing]), [shipOf(B)]);
});

test("R7: the quiet attacker who gives up his seat stays marked", () => {
  const f = fixture({ deps: { plan: { perFactionCalls: 1, maxMembers: 2 } } });
  f.supply = 0;
  f.shoot(A, 1); f.shoot(B, 1);
  f.pass(15 * MIN);
  f.shoot(B, 1);
  assert.ok(f.shoot(C, 1).callID);
  assert.equal(f.manager.markedShips(f.clock).get(FACTION).has(shipOf(A)), true);
});

test("R8: the end of the second attacker's undock protection sends the wings at him", () => {
  const f = pair();
  f.manager.onDocked(B, 60001, 1);
  f.manager.onUndocked(B, shipOf(B), 1);
  f.engaged.length = 0;
  f.pass(30_000);
  assert.ok(f.engaged.some(e => e.targets.includes(shipOf(B))));
  assert.deepEqual(onto(f, f.bWings), [shipOf(B), shipOf(B)]);
});

test("F2: a leaver's wing beside an attacker who came there unseen stays with him, not at his last sighting", () => {
  const f = pair({}, 3);
  f.at.set(B, 1); f.manager.onEntered(B, shipOf(B), 1, 221); f.manager.onLanded(B, 1);
  f.redirects.length = 0;
  dies(f, A);
  assert.ok(f.redirects.every(r => !f.aWings.includes(r.id)), "A's wings do not fly off to system 3");
  assert.deepEqual(onto(f, f.aWings), [shipOf(B), shipOf(B)]);
});

test("F1: a waiting wing flies to a docked next attacker when its weapons timer ends", () => {
  let fired = true;
  const f = pair({ ops: { weaponsTimerLeftMs: () => (fired ? 30_000 : 0) } }, 3);
  f.manager.onDocked(B, 60001, 3);
  f.redirects.length = 0;
  escapes(f, A);
  assert.ok(f.redirects.every(r => !f.aWings.includes(r.id)), "still waiting");
  fired = false;
  f.pass(31_000);
  assert.ok(f.aWings.every(id => f.redirects.some(r => r.id === id && r.dest.systemID === 3)));
});

test("F1: sending a waiting wing home does not stand down the other wings' orders", () => {
  let fired = true, refuse = false;
  const f = pair({ ops: { weaponsTimerLeftMs: () => (fired ? 30_000 : 0), routeOk: () => !refuse } }, 3);
  f.shoot(C, 3);
  escapes(f, A);
  // C walks up to the waiting wings (they are ordered at him with B's other wings' owner) and leaves again
  f.at.set(C, 1); f.manager.onEntered(C, shipOf(C), 1, 0); f.manager.onLanded(C, 1);
  f.at.set(C, 2); f.manager.onEntered(C, shipOf(C), 2, 0);
  fired = false; refuse = true;
  f.pass(31_000);
  assert.deepEqual(inCall(f, f.aWings), []);
  assert.deepEqual(onto(f, f.bWings), [shipOf(B), shipOf(B)]);
});

// ── C24 r3 ───────────────────────────────────────────────────────────────────────────────────────────────────────────
// A live weapons timer (60 s from the last shot): a wing fires while the ship of its order is on its grid. A redirected wing
// has left (the engine reports a pending journey as not arrived).
function liveTimer() {
  const t = { f: null, fired: new Map() };
  t.ops = {
    weaponsTimerLeftMs: id => Math.max(0, (t.fired.get(id) ?? -MIN) + MIN - t.f.clock),
    redirect(id, ownerID, dest) { t.f.redirects.push({ id, dest }); t.f.wings.get(id).arrived = false; return true; },
  };
  const fire = () => { for (const [id, o] of t.f.orders) if (t.f.at.get(o.target - 700) === t.f.wings.get(id).systemID) t.fired.set(id, t.f.clock); };
  t.run = ms => { for (let done = 0; done < ms; done += 5000) { fire(); t.f.pass(5000); fire(); } };
  return t;
}
const seenIn = (f, who, systemID) => { f.pilots.set(systemID, 1); f.at.set(who, systemID); f.manager.onEntered(who, shipOf(who), systemID, 221); };
const flown = f => f.redirects.map(r => [r.id, r.dest.systemID]);

test("G1: a wing whose attacker is seen jumping drops its fight and follows after its weapons timer, though another fights on", () => {
  for (const [who, other] of [[A, B], [B, A]]) {
    const t = liveTimer();
    const f = t.f = pair({ ops: t.ops });
    const [own, rest] = who === A ? [f.aWings, f.bWings] : [f.bWings, f.aWings];
    t.run(30_000);
    seenIn(f, who, 2);
    assert.deepEqual(onto(f, own), [undefined, undefined], "no new fight, the old one dropped");
    assert.deepEqual(onto(f, rest), [shipOf(other), shipOf(other)]);
    assert.equal(f.redirects.length, 0, "the weapons timer runs");
    t.run(65_000);
    assert.deepEqual(flown(f), own.map(id => [id, 2]), "they follow their own attacker");
    assert.deepEqual(onto(f, rest), [shipOf(other), shipOf(other)]);
  }
});

test("G1: the attacker comes back and jumps again: the fight is dropped again", () => {
  const t = liveTimer();
  const f = t.f = pair({ ops: t.ops });
  t.run(30_000);
  seenIn(f, A, 2);
  t.run(10_000);
  seenIn(f, A, 1); f.manager.onLanded(A, 1);
  assert.deepEqual(onto(f, f.aWings), [shipOf(A), shipOf(A)]);
  seenIn(f, A, 2);
  assert.deepEqual(onto(f, f.aWings), [undefined, undefined]);
  t.run(65_000);
  assert.deepEqual(flown(f).filter(([, systemID]) => systemID === 2), f.aWings.map(id => [id, 2]));
});

test("G1: with no weapons timer running the wing leaves at once and drops its fight; a lone attacker's orders are not touched", () => {
  const t = liveTimer();
  const f = t.f = pair({ ops: { redirect: t.ops.redirect } });
  seenIn(f, A, 2);
  assert.deepEqual(flown(f), f.aWings.map(id => [id, 2]));
  assert.deepEqual(onto(f, f.aWings), [undefined, undefined]);
  assert.deepEqual(onto(f, f.bWings), [shipOf(B), shipOf(B)]);
  const lone = fixture();
  lone.shoot(A, 1);
  for (const id of [...lone.call().wings.keys()]) lone.land(id, 1);
  seenIn(lone, A, 2);
  assert.equal(lone.redirects.length, 2);
  assert.equal(lone.cleared, 0);
});

test("G1: a wing that still may not follow when its timer ends fights the other attacker again", () => {
  const t = liveTimer();
  const f = t.f = pair({ ops: { ...t.ops, routeOk: (id, victim, dest) => dest.systemID !== 2 } });
  t.run(30_000);
  seenIn(f, A, 2);
  t.run(65_000);
  assert.equal(f.redirects.length, 0);
  assert.deepEqual(onto(f, f.aWings), [shipOf(B), shipOf(B)]);
});

test("G1: an attacker who docks after the jump is not followed: the wings beside another attacker fight him", () => {
  const t = liveTimer();
  const f = t.f = pair({ ops: t.ops });
  t.run(30_000);
  seenIn(f, A, 2);
  f.manager.onDocked(A, 60001, 2);
  assert.deepEqual(onto(f, f.aWings), [shipOf(B), shipOf(B)]);
});

test("G1: a rejoined fighter cannot follow: it fights on beside the other attacker", () => {
  const f = fixture({ ops: { weaponsTimerLeftMs: () => 30_000 } });
  f.shoot(A, 1, { leaver: true });
  f.wings.set(`v${A}`, { systemID: 1, materialized: true, arrived: true });
  f.land([...f.call().wings.keys()][0], 1);
  assert.equal(f.call().wings.get(`v${A}`).role, "rejoined");
  f.shoot(B, 1);
  seenIn(f, A, 2);
  assert.deepEqual(onto(f, [`v${A}`]), [shipOf(B)]);
});

test("F3: fewer free places than a first wave: the newcomer gets his own call with a full first wave", () => {
  const f = fixture();
  f.perPick = 4;
  f.shoot(A, 1); f.shoot(B, 1);
  const first = f.call().id;
  f.perPick = 3;
  assert.equal(f.shoot(C, 1).callID, first, "4 places free are a whole wave: he joins");
  assert.equal(f.call().wings.size, 11);
  f.perPick = 4;
  const result = f.shoot(D, 2);
  assert.notEqual(result.callID, first);
  assert.equal(f.live(), 2);
  assert.equal(f.manager.call(result.callID).wings.size, PLAN.waveWings);
});

test("F3: a call of 12 worn wings is full", () => {
  const power = new Map();
  const f = fixture({ ops: { wingPower: id => power.get(id) ?? 100 } });
  f.perPick = 4;
  f.shoot(A, 1); f.shoot(B, 1); f.shoot(C, 1);
  const first = f.call().id;
  for (const id of [...f.call().wings.keys()]) f.land(id, 1);
  for (const id of f.call().wings.keys()) power.set(id, 50);
  f.pass(2 * MIN);
  assert.equal([...f.call().wings.values()].filter(w => w.failReason === "down25").length, PLAN.maxWings);
  const result = f.shoot(D, 1);
  assert.notEqual(result.callID, first);
  assert.equal(f.manager.call(result.callID).wings.size, PLAN.waveWings);
});

test("F2: two joiners have their own order owners: one's wings all warping do not stand down the other's", () => {
  const f = fixture();
  f.shoot(A, 1); f.shoot(B, 1); f.shoot(C, 1);
  const of = who => [...f.call().wings.values()].filter(w => w.foe === `c${who}`).map(w => w.flightID);
  const b = of(B), c = of(C);
  for (const id of [...f.call().wings.keys()]) f.land(id, 1);
  assert.deepEqual(onto(f, [...b, ...c]), [B, B, C, C].map(shipOf));
  for (const id of c) f.warping.add(id);
  f.manager.onLanded(A, 1);
  assert.deepEqual(onto(f, b), [shipOf(B), shipOf(B)]);
});

test("G1: a wing turned from a leaver is not one of these: waiting for its timer, it fights an attacker who walks up", () => {
  const f = pair({ ops: { weaponsTimerLeftMs: () => 30_000 } }, 3);
  f.shoot(C, 3);
  escapes(f, A);
  f.at.set(C, 1); f.manager.onEntered(C, shipOf(C), 1, 0); f.manager.onLanded(C, 1);
  assert.deepEqual(onto(f, f.aWings), [shipOf(C), shipOf(C)]);
});
