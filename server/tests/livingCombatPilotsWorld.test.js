"use strict";
// C1 fight-or-leave on a real grid (combat-w1): the verdicts carried out on real hulls.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const G = require("./helpers/combatGuardWorld");

const POSTURE = () => require("../src/space/npc/npcEngagementPolicy").POSTURE;
function capture(t) {
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  return lines;
}
const shoot = (f, npc, hullID, prey = f.prey) => npc.noteNpcIncomingAggression(f.scene.getEntityByID(hullID), prey, f.clock.now);

test("2 Merlins and a friendly wing of 3 on the same grid all fight the Muninn that shot one of them", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }, { flightID: "friend", size: 3 }] });
  const npc = G.arrivedWithoutCall(f);
  const lines = capture(t);
  const all = f.guards.flatMap(g => g.entityIDs);
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  assert.equal(shoot(f, npc, f.guards[0].entityIDs[0]).success, true);
  G.tickHulls(f, all, 40);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS), "fight");
  assert.ok(G.locks(f, all).filter(n => n > 0).length >= 2, `hulls of both wings lock: ${G.locks(f, all)}`);
  assert.ok(f.guards[1].entityIDs.some(id => (f.scene.getEntityByID(id)?.lockedTargets?.size || 0) > 0), "the friendly wing locks too");
  assert.ok(lines.some(l => l.includes("[LivingPilot]") && l.includes("->fight") && l.includes("reason=assess") && l.includes("n=1")),
    "[LivingPilot] state=idle->fight reason=assess own= hostile= n=1");
  for (const id of all) assert.equal(f.scene.getEntityByID(id).npcEngagementPosture, POSTURE().RESPONDER);
});

test("2 Merlins shot by a Muninn leave: no lock on the shooter, a leave verdict, and the flight is out of there", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }] });
  const npc = G.arrivedWithoutCall(f);
  const lines = capture(t);
  const ids = f.guard.entityIDs.slice();
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  shoot(f, npc, ids[0]);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS), "leave");
  assert.ok(lines.some(l => l.includes("[LivingPilot]") && l.includes("->leave") && l.includes("reason=assess")), "verdict=leave logged");
  assert.ok(f.runtime.fighterEscape.active(f.guard.flightID), "the fighter escape plan is on");
  let now = f.clock.now, phases = new Set();
  const route = f.patrol;
  for (let i = 0; i < 120 && f.guard.materialized; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now);
    f.runtime.machines.tickPhysical(f.space, route, f.guard, now);
    phases.add(f.guard.phase);
  }
  assert.deepEqual(G.locks(f, ids), [0, 0], "never locked the shooter");
  assert.ok(lines.some(l => /\[LivingPilot\].*reason=(dock|warp)\b/.test(l)), "escape reason logged: dock or warp");
  assert.ok(!f.guard.materialized || [...phases].some(p => /align|warp/.test(p)), `left the grid or warped: ${[...phases]}`);
});

test("a stronger hostile landing on the grid flips an engaged group from fight to leave, on the landing event only", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }, { flightID: "friend", size: 2 }] });
  const npc = G.arrivedWithoutCall(f);
  const lines = capture(t);
  const events = require("../src/space/liveEvents/livingPilotEvents");
  const all = f.guards.flatMap(g => g.entityIDs);
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  shoot(f, npc, f.guards[0].entityIDs[0]);
  const brain = f.runtime.combatPilots.brain;
  assert.equal(brain.verdictOf(G.UTOPIA, G.ANGELS), "fight", "4 Merlins vs a Muninn");
  const second = f.addPlayer("Muninn", G.OWNER + 77);
  second.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  f.hostility.markHostile(G.OWNER + 77, G.ANGELS);
  // More shooting does not re-judge the fight...
  f.clock.now += 5_000; shoot(f, npc, f.guards[1].entityIDs[0]);
  assert.equal(brain.verdictOf(G.UTOPIA, G.ANGELS), "fight");
  // ...the landing does.
  f.clock.now += 2_000;
  events.emitPlayerEvent("playerLandedOnGrid", second, G.UTOPIA, f.clock.now);
  assert.equal(brain.verdictOf(G.UTOPIA, G.ANGELS), "leave");
  assert.ok(lines.some(l => l.includes("state=fight->leave") && l.includes("reason=assess")), "fight->leave logged");
  assert.ok(f.guards.every(g => f.runtime.fighterEscape.active(g.flightID)), "both wings run");
  void all;
});

test("a friendly wing landing flips a leaving group back to fight", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }, { flightID: "friend", size: 3 }] });
  const npc = G.arrivedWithoutCall(f);
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  f.guards[1].materialized = false;                      // the friendly wing is not on the grid yet
  shoot(f, npc, f.guard.entityIDs[0]);
  const brain = f.runtime.combatPilots.brain;
  assert.equal(brain.verdictOf(G.UTOPIA, G.ANGELS), "leave", "2 Merlins alone are outmatched");
  assert.equal(f.runtime.fighterEscape.active("guard"), true);
  f.guards[1].materialized = true;                       // it lands
  f.clock.now += 2_000;
  f.runtime.pilots.events.emit("livingFlightArrived", { flight: f.guards[1], systemID: G.UTOPIA, at: f.clock.now, reason: "test" });
  assert.equal(brain.verdictOf(G.UTOPIA, G.ANGELS), "fight", "2 + 3 Merlins match the Muninn");
  assert.equal(f.runtime.fighterEscape.active("guard"), false, "the escape plan is called off");
  assert.equal(f.scene.getEntityByID(f.guard.entityIDs[0]).combatEscape, false);
});

test("a help-call wing never leaves, however outmatched", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }] });
  const npc = G.arrivedWithCall(f);
  const ids = f.guard.entityIDs.slice();
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  shoot(f, npc, ids[0]);
  assert.equal(f.runtime.fighterEscape.active(f.guard.flightID), false, "no escape plan for a called wing");
  for (const id of ids) assert.equal(npc.getControllerByEntityID(id).manualOrder?.type, "attack", "keeps its order");
});

test("retaliation after an earlier fight against the same faction: a later shot on another wing wakes and fights again (R1)", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }, { flightID: "friend", size: 2 }] });
  const npc = G.arrivedWithoutCall(f);
  const lines = capture(t);
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  const a = f.guards[0].entityIDs, b = f.guards[1].entityIDs;
  shoot(f, npc, a[0]);
  G.tickHulls(f, [...a, ...b], 20);
  assert.ok(G.locks(f, a).some(n => n > 0), "the first fight happened");
  // Quiet for three minutes: the presence sync stands the wings down.
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  for (let i = 0; i < 4; i++) {
    f.clock.now += 60_000;
    f.hostility._reset();
    f.runtime.machines.syncHostilityPostures(f.space, f.clock.now);
    f.scene.tick(f.clock.now);
    behavior.tickControllersByEntityID(f.scene, [...a, ...b], f.clock.now);
  }
  lines.length = 0;
  f.hostility.markHostile(G.OWNER, G.ANGELS);
  assert.equal(shoot(f, npc, b[0]).success, true);
  assert.ok(lines.some(l => l.includes("[LivingRetaliation]") && l.includes(`flight=${f.guards[1].flightID}`)), "the second wing is woken");
  G.tickHulls(f, b, 20);
  assert.ok(G.locks(f, b).some(n => n > 0), `and fights: ${G.locks(f, b)}`);
  assert.ok(lines.some(l => l.includes("->fight") && l.includes("reason=assess")), "a fresh fight verdict is logged");
});

test("no saved state: a full fight changes no saved flight field, and a leave only moves the flight's deadline", { skip }, t => {
  const strong = G.setup(t, { wings: [{ flightID: "guard", size: 2 }, { flightID: "friend", size: 3 }] });
  const npc = G.arrivedWithoutCall(strong);
  strong.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  const snapshot = () => JSON.stringify(strong.guards);
  const before = snapshot();
  shoot(strong, npc, strong.guards[0].entityIDs[0]);
  G.tickHulls(strong, strong.guards.flatMap(g => g.entityIDs), 30);
  assert.equal(strong.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS), "fight");
  assert.equal(snapshot(), before, "C1 wake + fight wrote nothing on the saved flights");
});

test("no saved state: leaving only touches the flight's own deadline fields", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }] });
  const npc = G.arrivedWithoutCall(f);
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  const before = JSON.parse(JSON.stringify(f.guard));
  shoot(f, npc, f.guard.entityIDs[0]);
  const after = JSON.parse(JSON.stringify(f.guard));
  const changed = Object.keys({ ...before, ...after }).filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  assert.deepEqual(changed.filter(k => !["nextTransitionAtMs"].includes(k)), [], `changed: ${changed}`);
});

// Live finding (Gridcheck c1-*, 31 Oct 2026): the group was every materialised fighter flight of the faction in the SYSTEM, so
// patrol wings parked at a station (nine wings, own=87.9) were counted at a gate fight and woken with it.
test("wings parked far away in the same system are not the group: 2 Merlins at the fight still leave, the parked 3 are not woken or sent out", { skip }, t => {
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 2 }, { flightID: "parked", size: 3 }] });
  const npc = G.arrivedWithoutCall(f);
  const lines = capture(t);
  const parkedWings = f.guards.slice(1), parkedIDs = parkedWings.flatMap(w => w.entityIDs);
  for (const id of parkedIDs) {
    const e = f.scene.getEntityByID(id);
    e.position = { x: e.position.x + 3_000_000_000, y: e.position.y, z: e.position.z };
  }
  f.prey.conditionState = { damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 };
  shoot(f, npc, f.guards[0].entityIDs[0]);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS), "leave", "3 more Merlins 3,000,000 km away do not make the 2 at the fight a match (5 would fight)");
  const verdicts = lines.filter(l => l.includes("[LivingPilot]") && l.includes("->leave") && l.includes("reason=assess"));
  assert.equal(verdicts.length, 2, `only the two hulls on the grid: ${verdicts.length}`);
  assert.ok(verdicts.every(l => /own=[12]\.\d /.test(l)), `own is the two hulls (~2): ${verdicts[0]}`);
  assert.equal(f.runtime.fighterEscape.active(f.guards[0].flightID), true, "the wing at the fight runs");
  for (const w of parkedWings) assert.equal(f.runtime.fighterEscape.active(w.flightID), false, "a parked wing is not ordered anywhere");
  assert.ok(!lines.some(l => parkedWings.some(w => l.includes(`flight=${w.flightID}`)) && (l.includes("[LivingPilot]") || l.includes("[LivingRetaliation]"))), "and gets no pilot-log or wake line");
  for (const id of parkedIDs) assert.equal(npc.getControllerByEntityID(id).runtimeKind, "nativeAmbient", "still asleep");
});
