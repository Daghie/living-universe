"use strict";
// LU Combat Pilot Logic C2 (combat-w3): the call manager's rules against plain fakes. One response per attack, waves,
// caps, sightings and the hunt radius, the docked camp, the end conditions and the 15 min mark, the licence.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCallManager } = require("../src/_secondary/livingCombatPilots/callManager");
const { PLAN, waveRank, waveDueAt } = require("../src/_secondary/livingCombatPilots/callPlan");

const MIN = 60_000;
// A line of systems 1 - 2 - 3 - 4 - 5 - 6 - 7 plus 8 (highsec) off system 2; 1..7 are lowsec.
const GRAPH = { 1: [2], 2: [1, 3, 8], 3: [2, 4], 4: [3, 5], 5: [4, 6], 6: [5, 7], 7: [6], 8: [2] };

function fixture(extra = {}) {
  const f = { clock: 10_000_000, lines: [], picked: [], redirects: [], returns: [], engaged: [], cleared: 0,
    free: ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8", "w9", "w10", "w11", "w12", "w13", "w14", "w15", "w16"],
    sessions: new Map(), pilots: new Map(), wings: new Map(), timers: new Map(), routeBad: new Set(), owned: new Set(),
    fleets: new Map(), shipsOf: new Map(), npcPresent: true, rejoined: [], profiled: 0 };
  const ops = {
    attackerProfile: args => { f.profiled++; return ({
      strength: args.mass ? Math.sqrt(args.mass / 1e6) : 2, cls: args.cls || { rank: 0, effective: 0 } }); },
    highestClass: list => list.filter(Boolean).sort((a, b) => b.effective - a.effective)[0] || null,
    session: id => f.sessions.get(id) || { online: true, shipID: 700 + id, systemID: 1, inSpace: true },
    isLawful: id => id === 8,
    neighbors: id => GRAPH[id] || [],
    pilotsOfFaction: (systemID) => f.pilots.get(systemID) || 0,
    anchorNear: systemID => systemID * 1000,
    hullOf: id => `hull-${id}`,
    pickWings(request) {
      f.picked.push(request);
      const take = f.free.splice(0, request.limit);
      for (const id of take) { f.wings.set(id, { systemID: 1, materialized: true, arrived: false }); f.owned.add(id); }
      return take;
    },
    wingPos: id => f.wings.get(id) || null,
    weaponsTimerLeftMs: id => f.timers.get(id) || 0,
    routeOk: (id, victim, dest) => !f.routeBad.has(`${id}->${dest.systemID}`),
    redirect(id, ownerID, dest, at) { f.redirects.push({ id, ownerID, dest, at }); return true; },
    returnHome(id, ownerID, at) { f.returns.push({ id, ownerID, at }); },
    owned: id => f.owned.has(id),
    engage(call, ids, targets, at) { f.engaged.push({ ids, targets, at }); },
    clearOrders() { f.cleared++; },
    rejoin(call, id, targets, at) { f.rejoined.push({ id, targets, at }); return true; },
    attackerShips: (call, systemID) => (f.shipsOf.get(call.attacker.characterID) || []).filter(s => s.systemID === systemID).map(s => s.itemID),
    npcAttackers: () => (f.npcPresent ? [901] : []),
    jumpsTo: (id, systemID) => Math.abs((f.wings.get(id)?.systemID || 1) - systemID),
    gates: (systemID) => [systemID * 10 + 1, systemID * 10 + 2, systemID * 10 + 3],
    ...extra.ops,
  };
  f.manager = createCallManager({ now: () => f.clock, log: { info: line => f.lines.push(line) }, ops,
    fleetOf: id => f.fleets.get(id) || 0, ...extra.deps });
  f.report = (o = {}) => f.manager.report({ factionID: 500011, victimFlightID: "v1", victimRole: "hauler", attackerCharacterID: 42,
    systemID: 1, position: { x: 1, y: 2, z: 3 }, attackerEntityID: 5001, ...o });
  f.count = (re) => f.lines.filter(l => re.test(l)).length;
  // b20 (owner 04 Nov 2026): the next wave goes only once every live wing of the call has failed. The wave-timing rows below
  // send their wings home ('sent-home' = failed, still live: they keep counting against the 12) before each due tick.
  f.failAll = () => { for (const w of f.wings.values()) w.status = "returning"; };
  return f;
}

test("the wave plan: class steps frigate -> cruiser -> battlecruiser -> battleship, due at 0, +2, +7, +12 min", () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(k => waveRank(0, k)), [0, 2, 3, 4, 4]);
  assert.equal(waveRank(1, 1), 2, "a destroyer steps to cruiser");
  assert.equal(waveRank(2, 2), 4);
  assert.deepEqual([0, 1, 2, 3].map(k => waveDueAt(1000, k) - 1000), [0, 2 * MIN, 7 * MIN, 12 * MIN]);
});

test("one call for five victims of one attacker, sent at the first shot", () => {
  const f = fixture();
  for (let i = 1; i <= 5; i++) f.report({ victimFlightID: `v${i}`, attackerEntityID: 5001 });
  assert.equal(f.count(/event=open/), 1, "exactly one open line");
  assert.equal(f.picked.length, 1, "exactly one wave 0 pick, not one per victim");
  assert.equal(f.picked[0].wave, 0);
  assert.equal(f.count(/event=join/), 4, "the other four victims join");
  assert.ok(f.lines.every(l => /^\[LivingCall\] flight=\S+ /.test(l)), "flight= on every line");
  assert.equal(f.count(/event=wave wave=0/), 4, "one wave line PER WING");
  assert.equal(f.manager.inspect().live, 1);
});

test("repeated hits by the same ship measure it once (a hull lookup per NEW attacker, not per hit)", () => {
  const f = fixture();
  for (let i = 0; i < 50; i++) f.report({ attackerEntityID: 5001, victimFlightID: `v${i % 3}` });
  assert.equal(f.profiled, 1);
  f.report({ attackerEntityID: 5002, mass: 9e6 });
  assert.equal(f.profiled, 2);
  assert.equal(f.manager.list()[0].strength, 2 + 3, "a second ship adds its weight");
});

test("a different faction's victim opens its own call; a second player far away opens his own", () => {
  const f = fixture();
  f.report(); f.report({ factionID: 500010, victimFlightID: "v9" }); f.report({ attackerCharacterID: 43, victimFlightID: "v10", systemID: 7 });
  assert.equal(f.manager.inspect().live, 3);
});

test("a fleet is ONE call and the licence covers every member who aggressed", () => {
  const f = fixture();
  f.fleets.set(42, 77); f.fleets.set(43, 77); f.fleets.set(44, 77);
  f.report({ attackerCharacterID: 42 }); f.report({ attackerCharacterID: 43, victimFlightID: "v2" });
  assert.equal(f.manager.inspect().live, 1);
  const wing = f.picked[0] && [...f.manager.list()[0].wings.keys()][0];
  assert.equal(f.manager.licence(wing, 42), true);
  assert.equal(f.manager.licence(wing, 43), true);
  assert.equal(f.manager.licence(wing, 44), false, "a fleet mate who never aggressed is not licensed");
  assert.equal(f.manager.licence("someone-else", 42), false);
});

test("wave 0 asks for today's reserve() rules; later waves ask one class step up, up to 4 wings, 12 live wings at most", () => {
  const f = fixture();
  f.report({ cls: { rank: 0, effective: 0 }, mass: 4e6 });       // strength 2 -> required 2.5
  assert.equal(f.picked[0].required, 2.5);
  assert.equal(f.picked[0].limit, 4);
  assert.equal(f.picked[0].stepRank, null, "wave 0 keeps the attacker-class rule");
  f.failAll();
  f.clock += 2 * MIN - 1; f.manager.tick(f.clock);
  assert.equal(f.picked.length, 1, "not yet");
  f.clock += 1; f.manager.tick(f.clock);
  assert.equal(f.picked.length, 2); assert.equal(f.picked[1].wave, 1); assert.equal(f.picked[1].stepRank, 2);
  f.failAll();
  f.clock += 5 * MIN; f.manager.tick(f.clock);
  assert.equal(f.picked[2].wave, 2); assert.equal(f.picked[2].stepRank, 3);
  assert.equal(f.manager.list()[0].wings.size, 12, "waves 0-2 sent 4 wings each");
  f.failAll();
  f.clock += 5 * MIN; f.manager.tick(f.clock);
  assert.equal(f.picked.length, 3, "wave 3 would be the 13th wing: it is held back");
  assert.equal(f.count(/event=wave wave=3 reason=cap/), 1, "and says so");
  assert.equal(f.manager.list()[0].wings.size, 12);
});

test("caps: 5 live calls per faction, 24 in the world; the refusal is logged with reason=cap", () => {
  const f = fixture();
  // attacks far apart (systems without gates between them): each needs its own call (C24)
  for (let i = 0; i < 6; i++) f.report({ attackerCharacterID: 100 + i, victimFlightID: `x${i}`, systemID: 100 + i });
  assert.equal(f.manager.inspect().live, 5);
  assert.equal(f.count(/event=refused reason=cap/), 1);
  assert.match(f.lines.find(l => /event=refused/.test(l)), /^\[LivingCall\] flight=x5 /);
  f.report({ attackerCharacterID: 105, victimFlightID: "x5", systemID: 105 });
  assert.equal(f.count(/event=refused/), 1, "one refusal line per attacker per minute, not per hit");
  const g = fixture();
  for (let i = 0; i < 30; i++) g.report({ factionID: 500000 + (i % 10), attackerCharacterID: 200 + i, victimFlightID: `y${i}`, systemID: 200 + i });
  assert.equal(g.manager.inspect().live, 24);
});

test("the first wing engages the moment it lands, before the second wing lands", () => {
  const f = fixture();
  f.shipsOf.set(42, [{ itemID: 8001, systemID: 1 }]);
  f.report();
  const [a, b] = [...f.manager.list()[0].wings.keys()];
  f.wings.set(a, { systemID: 1, materialized: true, arrived: true });
  f.manager.wingArrived(a);
  assert.equal(f.engaged.length, 1, "wing A goes at him although B is still on its way");
  assert.deepEqual(f.engaged[0].ids, [a]); assert.deepEqual(f.engaged[0].targets, [8001]);
  assert.equal(f.count(new RegExp(`flight=${a} .*event=arrive`)), 1);
  assert.equal(f.count(new RegExp(`flight=${a} .*event=engage`)), 1);
  assert.equal(f.count(new RegExp(`flight=${b} .*event=engage`)), 0);
  f.wings.set(b, { systemID: 1, materialized: true, arrived: true });
  f.manager.wingArrived(b);
  assert.equal(f.engaged.length, 2); assert.deepEqual(f.engaged[1].ids, [b]);
});

test("an in-system move re-aims the arrived wings on his landing event, not by polling", () => {
  const f = fixture();
  f.shipsOf.set(42, [{ itemID: 8001, systemID: 1 }]);
  f.report();
  const [a] = [...f.manager.list()[0].wings.keys()];
  f.wings.set(a, { systemID: 1, materialized: true, arrived: true });
  f.manager.wingArrived(a);
  f.engaged.length = 0;
  f.clock += 90_000; f.manager.tick(f.clock);
  assert.equal(f.engaged.length, 0, "a tick alone never re-aims");
  f.manager.onLanded(42, 1);
  assert.equal(f.engaged.length, 1, "his landing does");
});

test("sightings: he enters a system where F has a pilot -> a sighting; the latest one steers the hunt through eligibleRoute", () => {
  const f = fixture();
  f.report({ systemID: 3 });
  const wings = [...f.manager.list()[0].wings.keys()];
  for (const id of wings) f.wings.set(id, { systemID: 3, materialized: false, arrived: true });
  f.pilots.set(4, 1);
  f.manager.onEntered(42, 742, 4, 441);
  assert.equal(f.count(/event=sighting system=4 via=441/), 1);
  assert.equal(f.redirects.length, wings.length, "every wing is sent after him");
  assert.deepEqual(f.redirects[0].dest, { systemID: 4, anchorID: 441 }, "to the gate he came through");
  // not seen: no sighting, no redirect
  f.redirects.length = 0;
  f.manager.onEntered(42, 742, 5, 551);
  assert.equal(f.count(/event=sighting system=5/), 0);
  assert.equal(f.redirects.length, 0);
  assert.equal(f.manager.list()[0].sightings.length, 1);
});

test("the sighting ring keeps the last 4", () => {
  const f = fixture();
  f.report({ systemID: 4 });
  for (const s of [3, 4, 3, 4, 3, 4]) { f.pilots.set(s, 1); f.manager.onEntered(42, 742, s, s * 10); }
  assert.equal(f.manager.list()[0].sightings.length, PLAN.sightingRing);
});

test("the hunt stops at 5 jumps: an unseen attacker 5+ jumps from the attack ends the call", () => {
  const f = fixture();
  f.report({ systemID: 1 });
  f.manager.onEntered(42, 742, 5, 551);    // 4 jumps: inside the radius, unseen -> the hunt goes on
  assert.equal(f.manager.inspect().live, 1);
  f.manager.onEntered(42, 742, 6, 661);    // 5 jumps, unseen
  assert.equal(f.manager.inspect().live, 0);
  assert.match(f.lines.find(l => /event=end/.test(l)), /reason=escaped/);
  assert.equal(f.cleared, 1, "the wings' orders are dropped");
  assert.ok(f.returns.length > 0, "and the wings go home");
});

test("5+ jumps but SEEN by an F pilot there: the call goes on (no sighting beyond the radius)", () => {
  const f = fixture();
  f.report({ systemID: 1 });
  f.pilots.set(7, 1);
  f.manager.onEntered(42, 742, 7, 771);
  assert.equal(f.manager.inspect().live, 1);
  assert.equal(f.count(/event=sighting/), 0, "6 jumps is outside the radius");
});

test("never into highsec when the attack was in low/null: entering highsec unseen ends the call; a highsec attack may be followed", () => {
  const f = fixture();
  f.report({ systemID: 3 });
  f.pilots.set(8, 1);
  f.manager.onEntered(42, 742, 8, 81);
  assert.equal(f.count(/event=sighting system=8/), 0, "no sighting in highsec");
  const g = fixture({ ops: { isLawful: id => id === 8 || id === 3 } });
  g.report({ systemID: 3 });
  g.pilots.set(8, 1);
  g.manager.onEntered(42, 742, 8, 81);
  assert.equal(g.count(/event=sighting system=8/), 1, "a highsec attack may be hunted into highsec");
});

test("every hunt path passes eligibleRoute: a refused route is logged and the wing stays", () => {
  const f = fixture();
  f.report({ systemID: 3 });
  const wings = [...f.manager.list()[0].wings.keys()];
  for (const id of wings) f.wings.set(id, { systemID: 3, materialized: false, arrived: true });
  f.routeBad.add(`${wings[0]}->4`);
  f.pilots.set(4, 1);
  f.manager.onEntered(42, 742, 4, 441);
  assert.equal(f.redirects.some(r => r.id === wings[0]), false);
  assert.equal(f.redirects.length, wings.length - 1);
  assert.equal(f.count(new RegExp(`flight=${wings[0]} .*event=hunt reason=route-refused`)), 1);
});

test("a wing that fired follows through the gate only after its 60 s timer; the others jump at once", () => {
  const f = fixture();
  f.report({ systemID: 3 });
  const [a, b] = [...f.manager.list()[0].wings.keys()];
  for (const id of [a, b]) f.wings.set(id, { systemID: 3, materialized: true, arrived: true });
  f.timers.set(a, 60_000);
  f.pilots.set(4, 1);
  f.manager.onEntered(42, 742, 4, 441);
  assert.equal(f.redirects.some(r => r.id === b), true, "the quiet wing jumps at once");
  assert.equal(f.redirects.some(r => r.id === a), false, "the wing that fired waits");
  f.clock += 59_000; f.timers.set(a, 1000); f.manager.tick(f.clock);
  assert.equal(f.redirects.some(r => r.id === a), false);
  f.clock += 1000; f.timers.set(a, 0); f.manager.tick(f.clock);
  assert.equal(f.redirects.some(r => r.id === a && r.dest.systemID === 4), true, "after the timer it follows");
});

test("docked: 1-2 wings hold the undock, the others a stargate each, nearest first; he undocks -> engage after his protection", () => {
  const f = fixture();
  f.report({ systemID: 3 });
  const wings = [...f.manager.list()[0].wings.keys()];
  wings.forEach((id, i) => f.wings.set(id, { systemID: 3 + (i % 2), materialized: false, arrived: true }));
  f.manager.onDocked(42, 60001, 4);
  const camp = f.lines.filter(l => /event=camp reason=(undock|gate) /.test(l));
  assert.equal(camp.filter(l => /reason=undock/.test(l)).length, 2, "two wings camp the undock");
  assert.equal(camp.filter(l => /reason=gate/.test(l)).length, wings.length - 2);
  const stationMoves = f.redirects.filter(r => r.dest.anchorID === 60001), gateMoves = f.redirects.filter(r => r.dest.anchorID !== 60001);
  assert.equal(stationMoves.length + gateMoves.length >= wings.length - 0, true);
  assert.equal(new Set(gateMoves.map(r => r.dest.anchorID)).size, gateMoves.length, "one wing per gate");
  // undock: nothing until his undock protection ends
  f.shipsOf.set(42, [{ itemID: 8001, systemID: 4 }]);
  for (const id of wings) f.wings.set(id, { systemID: 4, materialized: true, arrived: true });
  f.manager.onUndocked(42, 742, 4);
  f.manager.onLanded(42, 4);
  assert.equal(f.engaged.length, 0, "inside his undock protection nobody fires");
  f.clock += PLAN.undockProtectionMs; f.manager.tick(f.clock);
  assert.equal(f.engaged.length >= 1, true, "after it, the wings in his system engage");
});

test("docked 30 min ends the call and marks him for the faction for 15 min", () => {
  const f = fixture();
  f.report({ systemID: 3 });
  f.manager.onDocked(42, 60001, 3);
  f.clock += 30 * MIN - 1; f.manager.tick(f.clock);
  assert.equal(f.manager.inspect().live, 1);
  f.clock += 1; f.manager.tick(f.clock);
  assert.equal(f.manager.inspect().live, 0);
  assert.match(f.lines.find(l => /event=end/.test(l)), /reason=docked-30min/);
  const marked = f.manager.markedShips(f.clock);
  assert.deepEqual([...marked.get(500011).keys()], [742]);
  f.clock += 15 * MIN; assert.equal(f.manager.markedShips(f.clock).size, 0, "the mark runs out after 15 min");
});

test("each new escape restarts the 15 min mark", () => {
  const f = fixture();
  f.report({ systemID: 1 });
  f.manager.onEntered(42, 742, 6, 661);                 // escaped
  f.clock += 10 * MIN;
  f.report({ systemID: 1 });                             // meets a patrol, new call
  f.manager.onEntered(42, 742, 6, 661);                 // escaped again
  f.clock += 10 * MIN;                                   // 20 min after the first escape, 10 after the second
  assert.equal(f.manager.markedShips(f.clock).get(500011)?.size, 1);
});

test("his ship destroyed ends the call without a mark; logged off is treated as docked", () => {
  const f = fixture();
  f.report({ systemID: 1 });
  f.sessions.set(42, { online: true, shipID: 999, systemID: 1, inSpace: true });   // now in a pod: another ship id
  f.manager.tick(f.clock + 10_000);
  assert.match(f.lines.find(l => /event=end/.test(l)), /reason=destroyed/);
  assert.equal(f.manager.markedShips(f.clock + 10_000).size, 0);
  const g = fixture();
  g.report({ systemID: 1 });
  g.manager.onLeft(42);
  g.sessions.set(42, { online: false, shipID: 742, systemID: 1, inSpace: false });
  g.manager.tick(g.clock + 5000);
  assert.equal(g.manager.inspect().live, 1, "logged off = docked: the call stays");
  g.clock += 30 * MIN + 5000; g.manager.tick(g.clock);
  assert.match(g.lines.find(l => /event=end/.test(l)), /reason=logged-off/);
});

test("a wing that is gone (destroyed) stops counting against the 12 and the next wave can replace it", () => {
  const f = fixture();
  f.report();
  const [a, b] = [...f.manager.list()[0].wings.keys()];
  f.owned.delete(a);                      // its journey is gone: the wing died
  f.manager.tick(f.clock + 1000);
  assert.equal(f.manager.licence(a, 42), false);
  assert.equal(f.manager.list()[0].wings.has(a), false);
  assert.equal(f.manager.list()[0].wings.has(b), true);
});

test("the journey owner id carries a per-manager tag, so a restarted call cannot claim an old wing", () => {
  const f = fixture(), g = fixture();
  f.report(); g.report();
  assert.notEqual(f.manager.list()[0].ownerID, g.manager.list()[0].ownerID);
  assert.match(f.manager.list()[0].ownerID, /^protection:call:[a-z0-9]+:call-1$/);
});

test("an LU raider's call ends when the raider is gone; nothing is marked", () => {
  const f = fixture();
  f.report({ attackerCharacterID: 0, attackerFlightID: "raider-1", attackerEntityID: 6001 });
  assert.equal(f.manager.inspect().live, 1);
  f.npcPresent = false; f.manager.tick(f.clock + 10_000);
  assert.match(f.lines.find(l => /event=end/.test(l)), /reason=attacker-gone/);
});

test("an ended call is dropped from memory when all its wings are home; the licence ends with the call", () => {
  const f = fixture();
  f.report({ systemID: 1 });
  const wing = [...f.manager.list()[0].wings.keys()][0];
  f.manager.onEntered(42, 742, 6, 661);
  assert.equal(f.manager.licence(wing, 42), false, "no licence once the call ended");
  assert.equal(f.manager.inspect().calls, 1, "still in memory while a wing flies home");
  for (const id of [...f.owned]) f.owned.delete(id);
  f.manager.tick(f.clock + 1000);
  assert.deepEqual(f.manager.inspect(), { calls: 0, live: 0, wings: 0, characters: 0, keys: 0, marks: f.manager.inspect().marks, refused: 0 });
});

test("no growth: 100 calls open and close, and the maps are empty", () => {
  const f = fixture();
  for (let i = 0; i < 100; i++) {
    f.report({ attackerCharacterID: 1000 + i, victimFlightID: `n${i}`, systemID: 1 });
    f.manager.onEntered(1000 + i, 5000 + i, 6, 661);
    for (const id of [...f.owned]) f.owned.delete(id);
    f.free.push(...Array.from({ length: 4 }, (_, k) => `r${i}-${k}`));
    f.manager.tick(f.clock + 1);
  }
  f.clock += 60 * MIN; f.manager.tick(f.clock);
  const s = f.manager.inspect();
  assert.equal(s.calls, 0); assert.equal(s.live, 0); assert.equal(s.wings, 0); assert.equal(s.characters, 0); assert.equal(s.keys, 0);
  assert.equal(s.marks, 0, "the marks expire");
});

test("wave and end deadlines read the injected clock only (sim clock): advancing it moves them", () => {
  const f = fixture();
  f.report();
  const realNow = Date.now;
  Date.now = () => { throw new Error("the manager must not read the wall clock"); };
  try {
    f.failAll();
    f.clock += 3 * MIN; f.manager.tick(f.clock);
    f.clock += 40 * MIN; f.manager.tick(f.clock);
  } finally { Date.now = realNow; }
  assert.ok(f.picked.length >= 2);
});

test("a fighter that left under C1 rejoins the first wave that lands in its system, under the licence", () => {
  const f = fixture();
  f.shipsOf.set(42, [{ itemID: 8001, systemID: 1 }]);
  f.report({ victimFlightID: "cop1", victimRole: "fighter", leaver: true });
  f.wings.set("cop1", { systemID: 1, materialized: true, arrived: true });
  assert.equal(f.manager.licence("cop1", 42), false, "not yet a wing of the call");
  const [a] = [...f.manager.list()[0].wings.keys()];
  f.wings.set(a, { systemID: 1, materialized: true, arrived: true });
  f.manager.wingArrived(a);
  assert.equal(f.rejoined.length, 1);
  assert.equal(f.rejoined[0].id, "cop1"); assert.deepEqual(f.rejoined[0].targets, [8001]);
  assert.equal(f.manager.licence("cop1", 42), true);
  assert.equal(f.count(/flight=cop1 .*event=engage reason=rejoin/), 1);
  f.manager.wingArrived(a);
  assert.equal(f.rejoined.length, 1, "once");
  // it is no journey wing: ending the call does not send it 'home'
  f.manager.onEntered(42, 742, 6, 661);
  assert.equal(f.returns.some(r => r.id === "cop1"), false);
});

test("a patrol that meets a marked attacker opens a new call and is its first wing", () => {
  const f = fixture();
  f.report({ systemID: 1 });
  f.manager.onEntered(42, 742, 6, 661);
  const marked = f.manager.markedShips(f.clock);
  const shipID = [...marked.get(500011).keys()][0];
  const result = f.manager.meeting(500011, "patrol-9", "protection:mark:patrol-9:1", [shipID], 2);
  assert.ok(result.callID);
  const call = f.manager.call(result.callID);
  assert.equal(call.wings.has("patrol-9"), true);
  assert.equal(f.manager.licence("patrol-9", 42), true);
});

// Ship loss may emit the capsule's entered/undocked event before the destruction log or watch tick.
for (const event of ["entered", "undocked"]) {
  test(`a capsule ${event} ends the call before replacing the attacker's ship`, () => {
    const f = fixture();
    f.report();
    const call = f.manager.list()[0];
    const before = f.lines.length;
    f.sessions.set(42, { online: true, shipID: 999, systemID: 1, inSpace: true });
    f.pilots.set(1, 1);
    if (event === "entered") f.manager.onEntered(42, 999, 1, 0, 29);
    else f.manager.onUndocked(42, 999, 1, 29);
    assert.equal(f.manager.inspect().live, 0);
    assert.equal(call.endReason, "destroyed");
    assert.equal(call.attacker.shipID, 742, "the capsule never replaces the attacked ship");
    assert.equal(f.returns.length, call.wings.size, "every wing returns home");
    assert.equal(f.cleared, 1, "attack orders are cleared");
    f.manager.onLanded(42, 1);
    f.manager.tick(f.clock + 10_000);
    assert.equal(f.lines.slice(before).some(l => /event=(sighting|hunt|engage)/.test(l)), false);
    assert.equal(f.manager.markedShips(f.clock).size, 0, "no mark on the capsule");
  });
}

for (const event of ["entered", "undocked"]) {
  test(`a docked attacker ${event} with a different ship keeps the call`, () => {
    const f = fixture();
    f.report();
    f.manager.onDocked(42, 60001, 1);
    f.pilots.set(1, 1);
    if (event === "entered") f.manager.onEntered(42, 999, 1, 0, 29);
    else {
      f.manager.onUndocked(42, 999, 1, 29);
      f.manager.onEntered(42, 999, 1, 0, 29);
    }
    assert.equal(f.manager.inspect().live, 1);
    assert.equal(f.manager.list()[0].attacker.shipID, 999);
    assert.equal(f.count(/event=sighting .*reason=undock/), 1);
    assert.equal(f.count(/event=end/), 0);
  });
}

test("same-ship gate entry and in-space boarding of another non-capsule keep the call", () => {
  const f = fixture();
  f.report();
  f.pilots.set(2, 1);
  f.manager.onEntered(42, 742, 2, 221, 25);
  assert.equal(f.manager.inspect().live, 1);
  assert.equal(f.count(/event=sighting .*reason=gate/), 1);
  f.manager.onEntered(42, 999, 2, 0, 25);
  f.sessions.set(42, { online: true, shipID: 999, systemID: 2, inSpace: true });
  f.manager.tick(f.clock + 1000);
  assert.equal(f.manager.inspect().live, 1);
  assert.equal(f.manager.list()[0].attacker.shipID, 999);
  assert.equal(f.count(/event=end/), 0);
});

// #378 (b21.y): his ship destroyed releases every wing's fight at the call's end, after its orders are cleared; any other end does not.
test("#378: his ship destroyed releases each call wing once, after the orders are cleared, with the call's members", () => {
  const released = [];
  let f;
  f = fixture({ ops: { releaseWing(call, id, at) { released.push({ id, members: [...call.members], cleared: f.cleared, at }); } } });
  f.report({ systemID: 1 });
  const call = f.manager.list()[0];
  const wings = [...call.wings.keys()];
  assert.ok(wings.length > 0, "precondition: wings sent");
  f.sessions.set(42, { online: true, shipID: 999, systemID: 1, inSpace: true });   // in his pod
  f.manager.tick(f.clock + 10_000);
  assert.equal(call.endReason, "destroyed");
  assert.deepEqual(released.map(r => r.id), wings, "every wing, once");
  assert.ok(released.every(r => r.cleared === 1 && r.members.includes(42) && r.at === f.clock + 10_000), "after clearOrders, with the members");
  f.manager.tick(f.clock + 20_000);
  assert.equal(released.length, wings.length, "no second release on a later tick");
  // Escaped (5+ jumps, unseen) is not a kill: the wings go home under the ordinary rules, nothing is released.
  const e = [];
  const g = fixture({ ops: { releaseWing(call, id) { e.push(id); } } });
  g.report({ systemID: 1 });
  g.manager.onEntered(42, 742, 6, 661);
  assert.equal(g.manager.list()[0].endReason, "escaped");
  assert.deepEqual(e, [], "no release on an escape");
});
