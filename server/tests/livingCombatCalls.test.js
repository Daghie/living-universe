"use strict";
// Thin calls module (combat-w1 item 9): calls.report() forwards to today's victim report path and
// the onAttack emitter feeds LU Industry Pilot Logic's danger map with the agreed throttle
// (a new system, or >= 60 s after the last emit for the same attacker + system).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCalls, ATTACK_THROTTLE_MS } = require("../src/_secondary/livingCombatPilots/calls");

function fixture(extra = {}) {
  const forwarded = [];
  const calls = createCalls({
    forward: (victim, attacker, atMs) => { forwarded.push({ victim, attacker, atMs }); return true; },
    resolveVictim: (args) => ({ itemID: 900 + args.victimFlightID, livingUniverseFlightID: args.victimFlightID }),
    resolveAttacker: (args) => ({ itemID: args.attackerCharacterID || args.attackerFlightID, typeID: args.attackerShipTypeID }),
    ...extra,
  });
  const events = [];
  calls.onAttack.subscribe((event) => events.push(event));
  return { calls, forwarded, events };
}

const base = { factionID: 500012, victimFlightID: 7, victimRole: "hauler", attackerCharacterID: 140000001,
  attackerShipTypeID: 11999, systemID: 30004708, position: { x: 1, y: 2, z: 3 }, atMs: 1_000_000 };

test("report forwards the victim and attacker to today's victim report path", () => {
  const { calls, forwarded } = fixture();
  const result = calls.report(base);
  assert.equal(result.filed, true);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].victim.livingUniverseFlightID, 7);
  assert.equal(forwarded[0].attacker.typeID, 11999);
  assert.equal(forwarded[0].atMs, 1_000_000);
});

test("report emits onAttack with the agreed payload shape (player attacker)", () => {
  const { calls, events } = fixture();
  calls.report(base);
  assert.deepEqual(events, [{ factionID: 500012, systemID: 30004708, attackerCharacterID: 140000001,
    callID: null, source: "player", atMs: 1_000_000 }]);
});

test("an LU flight attacker is reported by attackerFlightID with source npc, and the character field is absent", () => {
  const { calls, events } = fixture();
  calls.report({ ...base, attackerCharacterID: undefined, attackerFlightID: "living_flight_42" });
  assert.equal(events.length, 1);
  assert.equal(events[0].attackerFlightID, "living_flight_42");
  assert.equal("attackerCharacterID" in events[0], false);
  assert.equal(events[0].source, "npc");
});

test("throttle: same attacker + system inside 60 s emits once; a new system or >= 60 s emits again", () => {
  const { calls, events } = fixture();
  calls.report(base);
  calls.report({ ...base, atMs: base.atMs + 1_000 });
  calls.report({ ...base, atMs: base.atMs + ATTACK_THROTTLE_MS - 1 });
  assert.equal(events.length, 1, "repeat hits in the same system stay quiet");
  calls.report({ ...base, systemID: 30004709, atMs: base.atMs + 2_000 });
  assert.equal(events.length, 2, "a new system emits at once");
  calls.report({ ...base, atMs: base.atMs + ATTACK_THROTTLE_MS });
  assert.equal(events.length, 3, "60 s after the last emit emits again");
  calls.report({ ...base, attackerCharacterID: 140000002, atMs: base.atMs + 3_000 });
  assert.equal(events.length, 4, "another attacker is its own throttle key");
});

test("every report still files with the victim path; only the event is throttled", () => {
  const { calls, forwarded } = fixture();
  for (let i = 0; i < 5; i += 1) calls.report({ ...base, atMs: base.atMs + i * 100 });
  assert.equal(forwarded.length, 5);
});

test("source 'virtual' is passed through (virtual encounter path) and a report without any attacker is refused", () => {
  const { calls, events } = fixture();
  calls.report({ ...base, attackerCharacterID: undefined, attackerFlightID: "f9", source: "virtual" });
  assert.equal(events[0].source, "virtual");
  const refused = calls.report({ ...base, attackerCharacterID: undefined });
  assert.equal(refused.filed, false);
  assert.equal(refused.emitted, false);
  assert.equal(events.length, 1);
});

test("emitAttack (virtual encounters) shares the throttle with report and carries no victim path", () => {
  const { calls, forwarded, events } = fixture();
  calls.emitAttack({ factionID: 500020, systemID: 5, attackerFlightID: "f1", source: "virtual", atMs: 10 });
  calls.emitAttack({ factionID: 500020, systemID: 5, attackerFlightID: "f1", source: "virtual", atMs: 20 });
  assert.equal(events.length, 1);
  assert.equal(forwarded.length, 0);
  assert.equal(events[0].source, "virtual");
});

test("unsubscribe stops delivery; a throwing listener does not break report or other listeners", () => {
  const { calls, events } = fixture();
  const seen = [];
  const bad = () => { throw new Error("boom"); };
  calls.onAttack.subscribe(bad);
  const good = (event) => seen.push(event);
  calls.onAttack.subscribe(good);
  calls.report(base);
  assert.equal(events.length, 1);
  assert.equal(seen.length, 1);
  calls.onAttack.unsubscribe(good);
  calls.report({ ...base, systemID: 1 });
  assert.equal(seen.length, 1);
  assert.equal(events.length, 2);
  // subscribe returns its own unsubscribe too
  const off = calls.onAttack.subscribe(good);
  off();
  calls.report({ ...base, systemID: 2 });
  assert.equal(seen.length, 1);
});

test("a victim path that cannot resolve entities still emits the attack", () => {
  const { calls, forwarded, events } = fixture({ resolveVictim: () => null });
  const result = calls.report(base);
  assert.equal(result.filed, false);
  assert.equal(result.emitted, true);
  assert.equal(forwarded.length, 0);
  assert.equal(events.length, 1);
});

test("the throttle map is bounded", () => {
  const { calls } = fixture();
  for (let i = 0; i < 5_000; i += 1) calls.report({ ...base, attackerCharacterID: 1000 + i, systemID: i, atMs: base.atMs + i });
  assert.ok(calls._testing.throttleSize() <= 1024);
});
