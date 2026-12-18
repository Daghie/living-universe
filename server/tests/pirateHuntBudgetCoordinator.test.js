"use strict";
// b22 B5 item 4 (SPEC r6): the coordinator side. Rows 3, 3b, 4b, 5, 9, 12 (claim side) and the ':small:' hunt tag.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateHuntCoordinator } = require("../src/space/npc/ambientTraffic/pirateHuntCoordinator");
const { createSharedHuntBudget } = require("../src/_secondary/livingCombatPilots/sharedHuntBudget");

const P = 555;
function fixture({ combat = 4, scouts = 2, config = { smallPercent: 100 } } = {}) {
  const flights = [];
  const mk = (id, extra = {}) => { const f = { flightID: id, currentSystemID: 1, actorIDs: [`${id}-p`], corporationID: 10, allianceID: 5,
    baseID: id.startsWith("home") ? 100 : 200, ...extra }; flights.push(f); return f; };
  for (let i = 0; i < scouts; i++) mk(`scout${i}`, { pirateRole: "scout", tackle: true, ready: true });
  for (let i = 0; i < combat; i++) mk(`c${i}`, { baseID: 300 + i });
  const gens = new Map(), logs = [], calls = new Map(), claims = [];
  const budget = createSharedHuntBudget({ config: () => config });
  const d = {
    flights: () => flights, flight: id => flights.find(f => f.flightID === id),
    safe: id => id > 0 && id < 8, available: f => !f.missionJourney && !f.busy, affiliation: f => f, hulls: f => f.actorIDs.length,
    atHome: () => false, anchor: systemID => ({ systemID, anchorID: systemID * 100 }), strength: () => 2, targetStrength: () => 40,
    near: f => f.ready, tackle: f => f.tackle === true, inSystem: (f, r) => f.currentSystemID === r.systemID, scouts: f => f.actorIDs,
    order() {}, mark() {}, log: (_f, r) => logs.push(r), clear: f => { f.huntReport = null; }, follow: () => true,
    journeys: { pathTo: (s, t) => s === t ? [s] : [s, t],
      assign(id, spec) { const f = d.flight(id); if (f.missionJourney) return { success: false };
        f.missionJourney = { ownerID: spec.ownerID, home: { systemID: f.currentSystemID }, status: "arrived", casualties: [], destination: spec.destination };
        claims.push(id); return { success: true }; },
      handoff(id, _o, spec) { Object.assign(d.flight(id).missionJourney, { ownerID: spec.ownerID }); return { success: true }; },
      divert() { return { success: true }; },
      returnHome(id) { d.flight(id).missionJourney.pending = { returning: true }; return { success: true }; } },
    budget, bigGate: () => true, factionOf: () => 500001, generationOf: f => ({ [f.flightID]: gens.get(f.flightID) || 0 }),
    liveCalls: (p) => calls.get(p) || 0,
  };
  const report = (extra = {}) => ({ source: "sighting", observerFlightID: "scout0", observedAtMs: 1, expiresAtMs: 600000, targetID: 99,
    targetCharacterID: P, systemID: 1, typeID: 1, certainty: "confirmed", location: { position: { x: 1000, y: 0, z: 0 } }, ...extra });
  return { flights, d, budget, gens, logs, calls, claims, report, coordinator: createPirateHuntCoordinator(d) };
}
const leaderOf = f => f.flights[0];

test("shared SMALL start: hunt id carries ':small:', budget holds one lease, slots 2 combat + 0 scout free after a scout leader", () => {
  const f = fixture();
  assert.equal(f.coordinator.start(leaderOf(f), [f.report()], 1, { shared: true }), true);
  const h = leaderOf(f).pirateHunt;
  assert.ok(h.id.endsWith(":small:"), h.id);
  const rec = f.budget.get(P);
  assert.equal(rec.lease, true); assert.equal(rec.mode, "small"); assert.equal(rec.huntID, h.id);
  assert.deepEqual(f.budget.free(rec), { combat: 2, scout: 0 });
  assert.deepEqual(Object.keys(leaderOf(f).pirateHunt).includes("mode"), false, "no new saved hunt field");
});

test("row 3 one hunt per player: another scout, another sighting, own or shared, is refused while live and closing", () => {
  const f = fixture();
  assert.equal(f.coordinator.start(f.flights[0], [f.report()], 1, { shared: true }), true);
  for (const shared of [true, false]) {
    assert.equal(f.coordinator.start(f.flights[1], [f.report({ observerFlightID: "scout1", observedAtMs: 5 })], 6, { shared }), false);
  }
  assert.equal(f.flights[1].pirateHunt, undefined);
  // 3b closing: coordinator ended, one live call remains -> still refused; after the last call -> END + cooldown
  f.calls.set(P, 1);
  f.coordinator.end(f.flights[0], "test", 10);
  assert.equal(f.budget.get(P).lease, true, "closing");
  assert.equal(f.coordinator.start(f.flights[1], [f.report({ observerFlightID: "scout1", observedAtMs: 7 })], 11, { shared: false }), false);
  f.calls.set(P, 0);
  assert.equal(f.budget.tryEnd(P, 0, 12), true);
  assert.equal(f.budget.get(P).lease, false);
  assert.ok(f.budget.get(P).smallUntil >= 12 + 30 * 60_000);
});

test("row 4b coordinator slots: SMALL support never exceeds 2 combat + 1 scout; no free slot -> nothing reserved", () => {
  const f = fixture({ combat: 5, scouts: 3 });
  const leader = f.flights[0];
  assert.equal(f.coordinator.start(leader, [f.report()], 1, { shared: true }), true);
  for (let t = 20_000; t < 400_000; t += 20_000) f.coordinator.update(leader, [f.report({ observedAtMs: t })], t);
  const h = leader.pirateHunt;
  const combat = h.supportIDs.filter(id => !f.d.flight(id).pirateRole);
  const scout = h.supportIDs.filter(id => f.d.flight(id).pirateRole === "scout");
  assert.ok(combat.length <= 2, `combat ${combat.length}`);
  assert.equal(scout.length, 0, "the scout leader already holds the one scout slot");
  assert.equal(combat.length, 2, "both free combat slots were used");
  assert.ok(f.claims.length <= 3);
});

test("row 5 no replacement: a spent support slot is not refilled by another gang", () => {
  const f = fixture({ combat: 5, scouts: 1 });
  const leader = f.flights[0];
  f.coordinator.start(leader, [f.report()], 1, { shared: true });
  f.coordinator.update(leader, [f.report({ observedAtMs: 20_000 })], 20_000);
  const first = [...leader.pirateHunt.supportIDs];
  assert.equal(first.length, 2);
  for (const id of first) { f.budget.spend(f.budget.get(P), id); const fl = f.d.flight(id); fl.missionJourney = null; fl.huntLeaderID = null; }
  leader.pirateHunt.supportIDs = [];
  f.coordinator.update(leader, [f.report({ observedAtMs: 40_000 })], 40_000);
  f.coordinator.update(leader, [f.report({ observedAtMs: 60_000 })], 60_000);
  assert.deepEqual(leader.pirateHunt.supportIDs, [], "no replacement reserved");
});

test("row 9 failed claim consumes nothing: a refused assignment leaves no lease, key or cooldown", () => {
  const f = fixture();
  f.flights[0].busy = true;
  assert.equal(f.coordinator.start(f.flights[0], [f.report()], 1, { shared: true }), false);
  const g = fixture();
  g.d.journeys.assign = () => ({ success: false });
  assert.equal(g.coordinator.start(g.flights[0], [g.report()], 1, { shared: true }), false);
  assert.equal(g.budget.size, 0); assert.equal(g.budget.liveLeases(), 0);
});

test("BIG regression: an own start with the BIG draw has no ':small:' tag and no slot cap", () => {
  const f = fixture({ combat: 6, scouts: 1, config: { smallPercent: 0 } });
  const leader = f.flights[0];
  assert.equal(f.coordinator.start(leader, [f.report()], 1, {}), true);
  assert.equal(leader.pirateHunt.id.endsWith(":small:"), false);
  assert.equal(f.budget.get(P).mode, "big");
  for (let t = 20_000; t < 200_000; t += 20_000) f.coordinator.update(leader, [f.report({ observedAtMs: t })], t);
  assert.ok(leader.pirateHunt.supportIDs.length >= 3, `native BIG keeps its own limit (${leader.pirateHunt.supportIDs.length})`);
});

test("hunt end releases the lease only through END; budget absent = native hunts exactly as before", () => {
  const f = fixture();
  delete f.d.budget;
  const c = createPirateHuntCoordinator(f.d);
  assert.equal(c.start(f.flights[0], [f.report()], 1), true);
  assert.equal(f.flights[0].pirateHunt.id.endsWith(":small:"), false);
});

test("row 4b scouts: a SMALL scout hunt asks for no extra scout gang; BIG (native) does", () => {
  const extra = (f, t) => f.report({ observedAtMs: t, targetID: 100, targetCharacterID: 556, observerFlightID: "scout0" });
  const run = config => {
    const f = fixture({ combat: 2, scouts: 3, config });
    const leader = f.flights[0];
    assert.equal(f.coordinator.start(leader, [f.report()], 1, { shared: config.smallPercent === 100 }), true);
    for (let t = 20_000; t < 120_000; t += 20_000) f.coordinator.update(leader, [f.report({ observedAtMs: t }), extra(f, t)], t);
    return leader.pirateHunt.supportIDs.filter(id => f.d.flight(id).pirateRole === "scout").length;
  };
  assert.equal(run({ smallPercent: 100 }), 0);
  assert.ok(run({ smallPercent: 0 }) >= 1, "native BIG still gets its extra scouts");
});

test("CPL note 1: one hunt per player covers the extra scout targets (secondary lease, refused when already hunted, released with the hunt)", () => {
  const extra = (f, t) => f.report({ observedAtMs: t, targetID: 100, targetCharacterID: 556, observerFlightID: "scout0" });
  const f = fixture({ combat: 2, scouts: 3, config: { smallPercent: 0 } });
  const leader = f.flights[0];
  assert.equal(f.coordinator.start(leader, [f.report()], 1, {}), true);
  for (let t = 20_000; t < 120_000; t += 20_000) f.coordinator.update(leader, [f.report({ observedAtMs: t }), extra(f, t)], t);
  assert.ok(leader.pirateHunt.supportIDs.some(id => f.d.flight(id).pirateRole === "scout"), "an extra scout took player 556");
  const rec = f.budget.get(556);
  assert.equal(rec.lease, true); assert.equal(rec.mode, "secondary"); assert.equal(rec.huntID, leader.pirateHunt.id);
  assert.equal(f.budget.prepare({ characterID: 556, faction: 1, reportID: "z", own: true, now: 200_000 }).reason, "live");
  f.calls.set(556, 1);
  f.coordinator.end(leader, "test", 130_000);
  assert.equal(f.budget.get(556).lease, true, "closing: a live call against the secondary player");
  f.calls.set(556, 0);
  assert.equal(f.budget.tryEnd(556, 0, 140_000), true);
  assert.equal(f.budget.get(556).smallUntil, 0, "no cooldown for a secondary lease");
  // already hunted elsewhere -> not assigned
  const g = fixture({ combat: 2, scouts: 3, config: { smallPercent: 0 } });
  const p = g.budget.prepare({ characterID: 556, faction: 1, reportID: "o", own: false, now: 0 });
  g.budget.commit(p, { characterID: 556, faction: 1, huntID: "other", leaderFlightID: "X", leaderRole: "scout", leaderGen: 0, now: 0 });
  g.coordinator.start(g.flights[0], [g.report()], 1, {});
  for (let t = 20_000; t < 120_000; t += 20_000) g.coordinator.update(g.flights[0], [g.report({ observedAtMs: t }), extra(g, t)], t);
  assert.equal(g.flights[0].pirateHunt.supportIDs.filter(id => g.d.flight(id).pirateRole === "scout").length, 0);
  assert.equal(g.budget.get(556).huntID, "other");
});
