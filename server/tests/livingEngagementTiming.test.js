"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createEngagementTiming, applies, isSpecialized } =
  require("../src/_secondary/livingCombatPilots/engagementTiming");

function fixture() {
  const timing = createEngagementTiming();
  const owner = timing.createOwner();
  function hull(id, flightID = "wing", materializationID = 10) {
    const controller = {};
    const entity = { itemID: id, nativeNpc: true, livingUniverseActorID: `pilot${id}`,
      livingUniverseFlightID: flightID, capsuleerProjectionID: `projection${id}`, npcPilotCharacterID: id + 100 };
    const binding = { owner, flightID, materializationID, sceneKey: "solarSystem:1", nowMs: 1000 };
    const record = timing.bind(controller, entity, binding);
    timing.select(record, 900);
    const read = nowMs => timing.read(controller, entity, { sceneKey: binding.sceneKey, nowMs, current: true });
    return { controller, entity, binding, record, read };
  }
  return { timing, owner, hull };
}

test("N4: seeded phase deadlines are stable, bounded and replay exactly", () => {
  function replay() {
    const { timing, hull } = fixture();
    const h = hull(11);
    const deadlines = [];
    for (const [phase, minimum, maximum] of [["lock", 200, 600], ["hostile", 100, 350],
      ["weapon", 250, 600], ["drone", 600, 1200]]) {
      assert.equal(timing.ready(h.record, phase, 1000), false);
      const at = h.record[phase + "AtMs"];
      assert.ok(at >= 1000 + minimum && at <= 1000 + maximum);
      timing.select(h.record, 900);
      for (let now = 1000; now < 1000 + minimum; now += 10) {
        assert.equal(timing.ready(h.record, phase, now), false);
        assert.equal(h.record[phase + "AtMs"], at);
      }
      deadlines.push(at);
    }
    assert.equal(timing.takeWake(h.record, 1000), Math.min(...deadlines));
    assert.equal(timing.takeWake(h.record, 1000), null, "one wake per armed phase, never per retry");
    const seed = h.record.seed;
    timing.select(h.record, 901);
    assert.notEqual(h.record.seed, seed);
    assert.equal(h.record.armed, 0);
    return deadlines;
  }
  assert.deepEqual(replay(), replay());
});

test("N2/N5: actual-success flight spacing survives A/B, failure, late/coarse ticks and independent flights", () => {
  const { timing, hull } = fixture();
  const wing = Array.from({ length: 5 }, (_, index) => hull(index + 11));
  for (const h of wing) timing.ready(h.record, "weapon", 1000);
  const dispatches = [];
  for (const now of [10000, 10600, 11200, 11800, 12400]) {
    let count = 0;
    for (const h of wing) {
      if (timing.completed(h.record, "weapon") || !timing.ready(h.record, "weapon", now)) continue;
      assert.equal(timing.commit(h.record, "weapon", now), true);
      dispatches.push(now); count += 1;
    }
    assert.equal(count, 1, "no overdue reservation/catch-up burst");
  }
  assert.equal(dispatches.at(-1) - dispatches[0], 2400);
  const other = hull(50, "other", 50);
  timing.ready(other.record, "weapon", 1000);
  assert.equal(timing.commit(other.record, "weapon", 12400), true, "another physical flight is independent");
  const first = wing[0];
  timing.select(first.record, 901);
  timing.ready(first.record, "weapon", 12400);
  assert.equal(timing.ready(first.record, "weapon", 12999), false);
  assert.equal(timing.ready(first.record, "weapon", 13000), true);
  // A refused request never calls commit. It leaves the actual-success ledger
  // untouched, so a later eligible hull can take the lane immediately.
  timing.select(wing[1].record, 901);
  timing.ready(wing[1].record, "weapon", 12400);
  assert.equal(timing.commit(wing[1].record, "weapon", 13000), true);
});

test("N3: separate own phases wait 200ms; different hull first offense waits 600ms across lanes", () => {
  const { timing, hull } = fixture(); const a = hull(11), b = hull(12);
  for (const h of [a, b]) for (const phase of ["hostile", "weapon", "drone"]) timing.ready(h.record, phase, 1000);
  assert.equal(timing.commit(a.record, "hostile", 3000), true);
  assert.equal(timing.commit(a.record, "weapon", 3199), false);
  assert.equal(timing.commit(a.record, "weapon", 3200), true);
  assert.equal(timing.commit(b.record, "drone", 3599), false);
  assert.equal(timing.commit(b.record, "drone", 3600), true);
  assert.equal(timing.commit(a.record, "drone", 4199), false);
  assert.equal(timing.commit(a.record, "drone", 4200), true);
});

test("P4: binding is idempotent, current registry/projection/pilot/scene and clock generations reject stale work", () => {
  const { timing, owner, hull } = fixture(); const a = hull(11), b = hull(12);
  timing.ready(a.record, "weapon", 1000); timing.commit(a.record, "weapon", 2000);
  assert.equal(timing.bind(a.controller, a.entity, a.binding), a.record);
  timing.detach(a.controller);
  assert.equal(timing.flightCount(), 1, "one dead hull preserves its surviving wing's spacing");
  timing.ready(b.record, "weapon", 1000);
  assert.equal(timing.commit(b.record, "weapon", 2599), false);
  assert.equal(timing.commit(b.record, "weapon", 2600), true);
  b.read(2600); b.read(900);
  assert.equal(b.record.targetID, 0, "clock rollback invalidates the episode");
  timing.select(b.record, 900); timing.ready(b.record, "weapon", 900);
  const replacement = hull(12, "wing", 20);
  timing.releaseFlight(owner, "wing", 10);
  assert.equal(timing.flightCount(), 1, "stale A cleanup cannot erase B");
  assert.equal(timing.commit(b.record, "weapon", 10000), false);
  replacement.entity.capsuleerProjectionID = "replaced";
  assert.equal(replacement.read(1000), null);
  const c = hull(13, "wing", 20);
  assert.equal(timing.read(c.controller, c.entity, { sceneKey: "solarSystem:1", nowMs: 1000, current: false }), null);
  const d = hull(14, "wing", 20); d.entity.npcPilotCharacterID += 1;
  assert.equal(d.read(1000), null);
  const e = hull(15, "wing", 20);
  assert.equal(timing.read(e.controller, e.entity, { sceneKey: "solarSystem:2", nowMs: 1000, current: true }), null);
  timing.releaseOwner(owner);
  assert.equal(timing.flightCount(), 0);
});

test("P1/P2: fixed scalar state, one real ledger per physical flight, zero allocation for virtual population", () => {
  const { timing, owner, hull } = fixture();
  const virtual = Array.from({ length: 10000 }, () => ({}));
  for (const controller of virtual) assert.equal(timing.inspect(controller), null);
  assert.equal(timing.flightCount(), 0);
  const h = hull(11); timing.ready(h.record, "drone", 1000);
  const before = timing.inspect(h.controller);
  for (let i = 0; i < 10000; i++) {
    timing.bind(h.controller, h.entity, h.binding);
    timing.select(h.record, 900); timing.available(h.record, "drone", 1001);
  }
  assert.deepEqual(timing.inspect(h.controller), before);
  assert.ok(Object.values(before).every(value => value === null || typeof value !== "object"));
  for (let i = 0; i < 539; i++) hull(100 + i, `wing${i}`, 100 + i);
  assert.equal(timing.flightCount(), 540, "default global360 plus involved180 overflow");
  timing.releaseOwner(owner); assert.equal(timing.flightCount(), 0);
});

test("N8: ordinary large hull identity is included; only capability-selected directors are excluded", () => {
  const entity = { nativeNpc: true, livingUniverseActorID: "large", livingUniverseFlightID: "wing", capitalNpc: true };
  assert.equal(applies(entity, {}), true);
  assert.equal(isSpecialized({ capitalFighterWingTypeIDs: [] }), true);
  assert.equal(applies(entity, {}, { capitalSuperweaponModuleTypeID: 123 }), false);
  assert.equal(applies(entity, { definitionSnapshot: { behaviorProfile: { capitalFighterWingTypeIDs: [] } } }), false);
  assert.equal(applies({ ...entity, livingUniverseActorID: "" }, {}), false);
  assert.equal(applies({ ...entity, nativeNpc: false }, {}), false);
});

test("an absent phase is omitted without another wake, while a completed wing keeps its admission", () => {
  const { timing, hull } = fixture(); const h = hull(11);
  timing.ready(h.record, "drone", 1000);
  assert.ok(timing.takeWake(h.record, 1000) > 1000);
  h.record.encounterPending = true;
  timing.omit(h.controller, "drone");
  assert.equal(timing.pending(h.record), false);
  assert.equal(h.record.encounterPending, false);
  timing.ready(h.record, "drone", 3000);
  assert.equal(timing.takeWake(h.record, 3000), null);
  timing.commit(h.record, "drone", 5000);
  timing.omit(h.controller, "drone");
  assert.equal(timing.completed(h.record, "drone"), true);
});

test("same-hostile mode/client replacement clears grants; unchanged logical follow visits remain idempotent", () => {
  const { timing, hull } = fixture(); const h = hull(11);
  timing.select(h.record, 900, true, 800);
  timing.ready(h.record, "drone", 1000);
  timing.commit(h.record, "drone", 3000);
  const before = timing.inspect(h.controller);
  for (let i = 0; i < 100; i++) timing.select(h.record, 900, true, 800);
  assert.deepEqual(timing.inspect(h.controller), before);
  timing.select(h.record, 900, false);
  assert.equal(h.record.completed, 0);
  assert.equal(h.record.armed, 0);
  assert.equal(h.record.followDefense, false);
  timing.select(h.record, 900, true, 800);
  timing.ready(h.record, "drone", 4000);
  const firstSeed = h.record.seed;
  timing.select(h.record, 900, true, 801);
  assert.equal(h.record.armed, 0);
  assert.notEqual(h.record.seed, firstSeed);
  assert.equal(h.record.followClientID, 801);
});

test("same-command native defense upgrade preserves real gun readiness; an ordinary replacement closes the old grant", () => {
  const { timing, hull } = fixture(); const h = hull(11);
  timing.select(h.record, 900, false, 0, "native-command");
  timing.ready(h.record, "lock", 1000);
  const lockAt = h.record.lockAtMs;
  timing.takeWake(h.record, 1000);
  const before = timing.inspect(h.controller);
  timing.select(h.record, 900, true, 800, "native-command");
  assert.equal(h.record.lockAtMs, lockAt);
  assert.equal(h.record.woken, before.woken);
  assert.equal(h.record.seed, before.seed);
  assert.equal(h.record.engagementGeneration, before.engagementGeneration);
  timing.ready(h.record, "drone", 1500);
  timing.commit(h.record, "drone", 4000);
  const allowed = timing.inspect(h.controller);
  for (let tick = 0; tick < 30; tick++) timing.select(h.record, 900, true, 800, "native-command");
  assert.deepEqual(timing.inspect(h.controller), allowed);
  timing.select(h.record, 900, false, 0, "ordinary-replacement");
  assert.equal(h.record.completed & 8, 0);
  assert.equal(h.record.armed, 0);
  assert.equal(h.record.followDefense, false);
  assert.notEqual(h.record.engagementGeneration, allowed.engagementGeneration);
});

test("R-STAY: a flight shares one nonrenewing90s defense window across members and native retargets", () => {
  const { timing, hull } = fixture();
  const a = hull(11), b = hull(12), other = hull(21, "other-flight", 20);
  const command = (h, id, at, targetID = 900) => timing.beginDefense(h.record, {
    ownerID: "real-assignment", clientFlightID: "employer", clientProjectionID: "client-A",
    clientID: 800, targetID, commandID: id, nowMs: at });
  assert.equal(command(a, "native-A", 1000), 91000);
  assert.equal(command(b, "native-B", 5000), 91000, "late member inherits remaining window");
  assert.equal(command(a, "native-retarget", 30000, 901), 91000, "retarget cannot renew it");
  assert.equal(command(other, "independent", 5000), 95000);
  assert.equal(timing.defenseState(a.record, 90999), 1);
  assert.equal(timing.defenseState(a.record, 91000), 2);
  for (let i = 0; i < 3; i++) {
    assert.equal(command(a, "native-retarget", 91001 + i, 901), 0, "old receipt stays spent");
    assert.equal(command(b, "new-UUID-same-cause-" + i, 91001 + i), 0, "reissue cannot buy another window");
  }
  assert.equal(timing.defenseState(other.record, 94000), 1, "other flight is independent");
});

test("R-STAY: real hull cancellation and clock rollback cannot revive a spent grant", () => {
  const { timing, hull } = fixture(); const a = hull(11), b = hull(12);
  const begin = (h, id, nowMs) => timing.beginDefense(h.record, { ownerID: "assignment",
    clientFlightID: "employer", clientProjectionID: "client-A", clientID: 800,
    targetID: 900, commandID: id, nowMs });
  begin(a, "native-A", 1000); begin(b, "native-B", 1000);
  timing.select(a.record, 900, true, 800, "native-A");
  timing.cancel(a.controller);
  assert.equal(timing.defenseState(a.record, 2000), 2);
  assert.equal(timing.defenseState(b.record, 2000), 1, "one hull cannot reset its wing");
  assert.equal(begin(a, "native-A", 2000), 0);
  b.read(5000); b.read(4000);
  assert.equal(timing.defenseState(b.record, 5000), 2, "clock rollback spends the old cause");
  assert.equal(begin(b, "native-B", 5000), 0);
});
test("R-STAY: a late hull and native retarget share the departed flight's first command budget", () => {
  const { timing, hull } = fixture(); const a = hull(11), b = hull(12);
  const begin = (h, commandID, nowMs, targetID = 900) => timing.beginDefense(h.record, {
    ownerID: "assignment", clientFlightID: "employer", clientProjectionID: "client-A",
    clientID: 800, targetID, commandID, nowMs });
  assert.equal(begin(a, "first-native-command", 1000), 91000);
  timing.noteDefenseClient(a.record, false);
  assert.equal(begin(b, "late-native-command", 5000), 91000,
    "an actual late command after employer departure inherits only the remaining budget");
  timing.select(b.record, 900, true, 800, "late-native-command");
  assert.equal(timing.ready(b.record, "drone", 5000), false);
  assert.ok(b.record.droneAtMs >= 5600 && b.record.droneAtMs <= 6200,
    "the late hull pays its own complete readiness after its own command");
  assert.equal(begin(a, "native-retarget-after-departure", 6000, 901), 91000);
  assert.equal(timing.defenseState(b.record, 90999), 1);
  assert.equal(timing.defenseState(b.record, 91000), 2);
  for (let visit = 0; visit < 3; visit++) assert.equal(
    begin(b, "periodic-UUID-" + visit, 91001 + visit), 0);
});


test("R-STAY N1 unit: pending END remains visible after every offense participant cancels", () => {
  const { timing, owner, hull } = fixture();
  const a = hull(11), b = hull(12), independent = hull(21, "independent", 20);
  const begin = (h, commandID, nowMs) => timing.beginDefense(h.record, {
    ownerID: "assignment", clientFlightID: "employer", clientProjectionID: "client-A",
    clientID: 800, targetID: 900, commandID, nowMs });
  const flightState = nowMs => timing.flightDefenseState(owner, "wing", 10, "solarSystem:1", nowMs);
  assert.equal(begin(a, "native-A", 1000), 91000);
  assert.equal(begin(b, "native-B", 1200), 91000);
  assert.equal(begin(independent, "native-independent", 1500), 91500);
  timing.noteDefenseClient(a.record, false);
  timing.endDefense(a.record);
  // This models the timing owner's real cancellation boundary only. It does
  // not supply a scram, mobility verdict, native END, return or physical grant.
  timing.cancel(a.controller);
  timing.cancel(b.controller);
  assert.ok([a, b].every(h => timing.inspect(h.controller).nativeStayStage === 2));
  for (const nowMs of [2000, 4000, 92000]) {
    assert.equal(flightState(nowMs), 2,
      "zero offense participants must not hide unresolved END from the current whole-wing owner");
    assert.equal(begin(a, "native-A", nowMs), 0, "the original receipt stays spent");
    assert.equal(begin(b, "new-UUID-same-cause", nowMs), 0,
      "visibility of pending END cannot mint another defense window");
  }
  assert.equal(timing.flightDefenseState(owner, "independent", 20, "solarSystem:1", 4000), 1);
  assert.equal(timing.flightDefenseState(owner, "wing", 999, "solarSystem:1", 4000), 0);
  assert.equal(timing.flightDefenseState(owner, "wing", 10, "solarSystem:other", 4000), 0);
});

test("R-STAY N1 unit: reported physical return or matching teardown releases zero-member pending ownership", () => {
  const { timing, owner, hull } = fixture();
  const a = hull(11);
  const flightState = nowMs => timing.flightDefenseState(owner, "wing", 10, "solarSystem:1", nowMs);
  assert.equal(flightState(1000), 0, "a flight with no genuine cause has no pending defense work");
  assert.equal(timing.beginDefense(a.record, { ownerID: "assignment", clientFlightID: "employer",
    clientProjectionID: "client-A", clientID: 800, targetID: 900,
    commandID: "native-A", nowMs: 1000 }), 91000);
  timing.noteDefenseClient(a.record, false);
  timing.endDefense(a.record);
  timing.cancel(a.controller);
  assert.equal(flightState(2000), 2);
  timing.noteDefenseClient(a.record, true, false);
  assert.equal(flightState(3000), 2, "seeing the client alone is not a completed native return");
  // The helper consumes its caller's existing physical-return report. This
  // pure row does not establish that the native return producer is correct.
  timing.noteDefenseClient(a.record, true, true);
  assert.equal(flightState(4000), 0, "completed return must not leave an indefinite journey pin");
  const captured = timing.captureFlight(owner, "wing", 10);
  const replacement = hull(11, "wing", 20);
  timing.releaseFlight(owner, "wing", captured.materializationID,
    captured.materializationNonce, captured.generation);
  assert.equal(timing.flightCount(), 1, "stale teardown cannot release the replacement generation");
  assert.equal(timing.flightDefenseState(owner, "wing", 20, "solarSystem:1", 5000), 0);
  assert.equal(timing.flightDefenseState(owner, "wing", 10, "solarSystem:1", 5000), 0);
  const current = timing.captureFlight(owner, "wing", 20);
  timing.releaseFlight(owner, "wing", current.materializationID,
    current.materializationNonce, current.generation);
  assert.equal(timing.flightCount(), 0);
  assert.equal(timing.flightDefenseState(owner, "wing", 20, "solarSystem:1", 6000), 0);
  assert.equal(timing.read(replacement.controller, replacement.entity,
    { sceneKey: "solarSystem:1", nowMs: 6000, current: true }), null);
});


test("R-STAY N1 unit: one returned member cannot clear another member's pending return or admit a fresh window", () => {
  const { timing, owner, hull } = fixture();
  const a = hull(11), b = hull(12);
  const begin = (h, commandID, nowMs) => timing.beginDefense(h.record, {
    ownerID: "assignment", clientFlightID: "employer", clientProjectionID: "client-A",
    clientID: 800, targetID: 900, commandID, nowMs });
  const state = at => timing.flightDefenseState(owner, "wing", 10, "solarSystem:1", at);
  begin(a, "native-A", 1000); begin(b, "native-B", 1200);
  timing.noteDefenseClient(a.record, false); timing.endDefense(a.record);
  timing.cancel(a.controller); timing.cancel(b.controller);
  timing.noteDefenseClient(a.record, true, true);
  assert.equal(state(2000), 2, "B still owns unresolved return work");
  timing.noteDefenseClient(a.record, true, true);
  assert.equal(state(2500), 2, "A's duplicate completion cannot release B");
  assert.equal(timing.canBeginDefense(a.record, "assignment", "employer", 3000), false);
  assert.equal(begin(a, "new-but-premature", 3000), 0);
  timing.noteDefenseClient(b.record, true, false);
  assert.equal(state(3500), 2, "mere client presence is not B's physical return");
  timing.noteDefenseClient(b.record, true, true);
  assert.equal(state(4000), 0, "the last matching completed return releases the pin");
  assert.equal(begin(a, "new-after-return", 5000), 95000);
  timing.detach(b.controller);
  assert.equal(state(6000), 1, "late old-generation detach cannot decrement A's new participant");
});

test("R-STAY N1 unit: a replacement phase releases only its old claim and keeps the cause spent", () => {
  const { timing, owner, hull } = fixture();
  const a = hull(11), independent = hull(21, "independent", 20);
  const begin = (h, commandID) => timing.beginDefense(h.record, {
    ownerID: "assignment", clientFlightID: "employer", clientProjectionID: "client-A",
    clientID: 800, targetID: 900, commandID, nowMs: 1000 });
  begin(a, "native-A"); begin(independent, "native-independent");
  timing.select(a.record, 901, false, 0, "ordinary-new-owner");
  assert.equal(a.record.targetID, 901);
  assert.equal(a.record.commandID, "ordinary-new-owner");
  assert.equal(timing.flightDefenseState(owner, "wing", 10, "solarSystem:1", 2000), 0);
  assert.equal(timing.canBeginDefense(a.record, "assignment", "employer", 2000), false);
  assert.equal(timing.flightDefenseState(owner, "independent", 20, "solarSystem:1", 2000), 1);
});

// #363 (b22 D3, CPL): the select() upgrade path keeps an armed drone bit ONLY for the same hull + same target + same orderID.
// A different target or a different order clears it; another hull's bit is never shared (per-record state).
test("#363: upgrade keeps a drone bit only for the same hull, target and orderID", () => {
  const { timing, hull } = fixture();
  function armedOwn(h, target = 900, order = "cmd1") {
    timing.select(h.record, target, false, 0, order);
    assert.equal(timing.ready(h.record, "drone", 1000), false);
    assert.ok(h.record.armed & 8, "drone bit armed by the hull's own opening");
    return h.record.droneAtMs;
  }
  // same hull, target, order: the kept bit and its deadline survive the upgrade
  const a = hull(21);
  const at = armedOwn(a);
  timing.select(a.record, 900, true, 800, "cmd1");
  assert.ok(a.record.armed & 8, "same hull/target/order: bit kept");
  assert.equal(a.record.droneAtMs, at, "same hull/target/order: deadline kept");
  assert.equal(a.record.followDefense, true);
  // different TARGET under the same orderID: cleared
  const b = hull(22);
  armedOwn(b);
  timing.select(b.record, 901, true, 800, "cmd1");
  assert.equal(b.record.armed & 8, 0, "different target: the bit is cleared");
  // different ORDER on the same target: cleared
  const c = hull(23);
  armedOwn(c);
  timing.select(c.record, 900, true, 800, "cmd2");
  assert.equal(c.record.armed & 8, 0, "different order: the bit is cleared");
  // another HULL does not inherit it: its own record starts unarmed and arms from ITS first ready()
  const d = hull(24);
  timing.select(d.record, 900, true, 800, "cmd1");
  assert.equal(d.record.armed & 8, 0, "another hull never inherits a kept bit");
  timing.ready(d.record, "drone", 5000);
  assert.ok(d.record.droneAtMs >= 5000 + 600 && d.record.droneAtMs <= 5000 + 1200, "its deadline counts from its own opening");
});
