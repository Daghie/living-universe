"use strict";
require("./helpers/isolatedGameStore");
// C4 engine adapter (combat-w2), no reference data: focus on the primary, tackle detection, logistics follow, cleanup.
const test = require("node:test");
const assert = require("node:assert/strict");
const equipment = require("../src/space/npc/npcEquipment");
const hullClass = require("../src/space/npc/ambientTraffic/livingHullClass");
const npcTackle = require("../src/space/npc/npcTackle");
const fly = require("../src/space/npc/npcFightFlying");
const { fightRoles } = require("../src/_secondary/livingCombatPilots/fightRoles");

function scene(systemID = 30001045) {
  const entities = new Map();
  return { systemID, dynamicEntities: entities, getEntityByID: id => entities.get(id) || null,
    add(e) { entities.set(e.itemID, e); return e; } };
}
const fighter = (id, extra = {}) => ({ itemID: id, kind: "ship", npcRole: "combat", livingUniverseFlightID: "f1", warFactionID: 500011,
  typeID: 603, mass: 1_000_000, maxVelocity: 400, ...extra });
const player = (id, mass = 11_000_000) => ({ itemID: id, kind: "ship", mass, activeModuleEffects: new Map() });

function setup(t) {
  fightRoles.reset();
  t.after(() => fightRoles.reset());
  t.mock.method(hullClass, "classOf", () => ({ rank: 0 }));
  t.mock.method(npcTackle, "hasPoint", e => e.tackle === true);
  t.mock.method(equipment, "getNpcAssistanceModules", e => e.repairs
    ? [{ definition: { family: "remoteArmor" }, moduleItem: { itemID: e.itemID * 10 } }] : []);
  t.mock.method(equipment, "estimateNpcAssistanceEffectiveRange", () => 10_000);
}

test("focus: every fighter of the group flies against the one primary; an ordered target and a fleeing hull keep theirs", t => {
  setup(t);
  const sc = scene();
  const a = sc.add(fighter(1, { tackle: true, npcWingTackler: true })), b = sc.add(fighter(2));
  const p1 = sc.add(player(90, 5_000_000)), p2 = sc.add(player(91, 30_000_000));
  assert.equal(fly.focus(sc, a, p1), p1, "first pick seeds the group");
  assert.equal(fly.focus(sc, b, p2), p1, "the second hull is sent to the primary, not its own pick");
  assert.equal(fly.focus(sc, b, p2, { ordered: true }), p2, "an ordered target stays");
  assert.equal(fly.focus(sc, b, null, { validTarget: () => false }), null, "primary refused by admission: no target");
  assert.equal(fly.focus(sc, sc.add({ itemID: 3, kind: "ship" }), p2), p2, "not a living fighter: untouched");
  assert.equal(fly.focus(sc, b, p2, { inHunt: true }), p2, "a hull on a hunt order is not part of the group");
});

test("a hit by a pilot holding a point or scram on the friend makes him the primary", t => {
  setup(t);
  const sc = scene();
  const a = sc.add(fighter(1)), b = sc.add(fighter(2));
  const big = sc.add(player(90, 30_000_000)), small = sc.add(player(91, 1_000_000));
  fly.focus(sc, a, big); fly.focus(sc, b, small);
  assert.equal(fly.focus(sc, b, small), big, "highest power first");
  small.activeModuleEffects.set(5, { targetID: 2, effectName: "warpScramble", groupID: 52 });
  assert.equal(fly.isTackling(small, b), true);
  fly.noteHit(sc, b, small);
  assert.equal(fly.focus(sc, a, big), small, "the pilot who scrammed a friend becomes the primary");
  fly.noteHit(sc, b, small);
  assert.equal(fightRoles.counters.primary > 0, true);
});

test("logistics with nothing to shoot follow the friend that was shot at 0.7 x their rep reach", t => {
  setup(t);
  const sc = scene();
  const tackler = sc.add(fighter(1, { tackle: true, npcWingTackler: true })), logi = sc.add(fighter(2, { repairs: true }));
  const foe = sc.add(player(90));
  fly.focus(sc, tackler, foe); fly.focus(sc, logi, null);
  assert.equal(fly.roleOf(logi), "logistics");
  assert.equal(fly.logisticsPlan(sc, logi), null, "nobody shot yet");
  fly.noteHit(sc, tackler, foe);
  const plan = fly.logisticsPlan(sc, logi);
  assert.equal(plan.friend, tackler);
  assert.equal(plan.followRangeMeters, 7_000);
  assert.equal(fly.logisticsPlan(sc, tackler), null, "only logistics hulls");
});

test("dropSystem empties the group and the scene index; a dead tackler is re-picked among tackle-fit hulls", t => {
  setup(t);
  const sc = scene();
  const a = sc.add(fighter(1, { tackle: true, npcWingTackler: true })), b = sc.add(fighter(2, { tackle: true })), c = sc.add(fighter(3));
  const foe = sc.add(player(90));
  for (const e of [a, b, c]) fly.focus(sc, e, foe);
  assert.equal(fly.isTackler(a), true);
  assert.equal(fly.isTackler(b), false);
  sc.dynamicEntities.delete(1);                      // the tackler dies
  assert.equal(fly.isTackler(b), true, "the wing's other tackle-fit hull tackles now");
  assert.equal(fly.isTackler(c), false, "never a hull without a point");
  fly.dropSystem(30001045);
  assert.equal(fightRoles.size(), 0);
  assert.equal(fightRoles.memberCount(), 0);
});

test("a battleship-class hull lands at its weapon range, at most 100 km; any other hull has no arrival range", t => {
  setup(t);
  const range = require("../src/space/npc/npcEngagementRange");
  t.mock.method(hullClass, "classOf", e => ({ rank: e === 1 ? 4 : e === 2 ? 5 : 2 }));
  let fit = 60_000;
  t.mock.method(range, "resolveNpcEngagementRangeMeters", () => fit);
  assert.equal(fly.heavyArrivalRangeMeters(fighter(10, { typeID: 1 })), 60_000);
  fit = 140_000;
  assert.equal(fly.heavyArrivalRangeMeters(fighter(11, { typeID: 2 })), 100_000);
  assert.equal(fly.heavyArrivalRangeMeters(fighter(12, { typeID: 3 })), 0);
});

// #398 (b22 D3): the engage-> role/primary line is the "really fighting" line. Ordered hulls and pirate gang hulls (no C1 verdict)
// still write it from the first focus; a guard/police hull writes nothing before its C1 FIGHT verdict (c1Fight) and ONE line after it.
test("#398: engage-> line gate: ordered / pirate emit pre-verdict; a plain hull emits only after c1Fight, once", t => {
  setup(t);
  const logger = require("../src/utils/logger");
  const pilotLog = require("../src/_secondary/livingPilotLog/livingPilotLog");
  pilotLog.resetForTests();
  t.after(() => pilotLog.resetForTests());
  const lines = [];
  t.mock.method(logger, "info", line => { lines.push(String(line)); });
  const engage = id => lines.filter(l => l.includes(`ship=${id} `) && l.includes("state=engage->"));
  const sc = scene();
  const prey = sc.add(player(90, 5_000_000));
  const ordered = sc.add(fighter(1, { livingUniverseFlightID: "fo", warFactionID: 500011 }));
  const pirate = sc.add(fighter(2, { livingUniverseFlightID: "fp", livingUniversePirate: true, warFactionID: 500012 }));
  const plain = sc.add(fighter(3, { livingUniverseFlightID: "fg", warFactionID: 500013 }));
  fly.focus(sc, ordered, prey, { ordered: true });
  fly.focus(sc, pirate, prey);
  fly.focus(sc, plain, prey);
  const calledHull = sc.add(fighter(4, { livingUniverseFlightID: "fc", warFactionID: 500014 }));
  fly.focus(sc, calledHull, null, { called: true });
  fly.focus(sc, calledHull, prey, { called: true });
  for (let i = 0; i < 4; i++) fly.focus(sc, calledHull, prey, { called: true });
  assert.equal(engage(4).filter(l => l.includes("engage->primary")).length, 1, "called wing (manual order, no targetID): engage-> line written ONCE (#398, CPL)");
  assert.ok(engage(1).length >= 1, "ordered hull: line before any verdict (unchanged)");
  assert.ok(engage(2).length >= 1, "pirate hull: line before any verdict (unchanged)");
  assert.equal(engage(3).length, 0, "plain hull, no c1Fight yet: no line (the once-per-change budget is not spent)");
  for (let i = 0; i < 5; i++) fly.focus(sc, plain, prey);
  assert.equal(engage(3).length, 0, "still none per think");
  plain.c1Fight = true;
  fly.focus(sc, plain, prey);
  const after = engage(3).length;
  assert.ok(after >= 1, "after the FIGHT verdict: the line is written");
  for (let i = 0; i < 5; i++) fly.focus(sc, plain, prey);
  assert.equal(engage(3).length, after, "once per change: no second line for the same role/primary");
});

// b22 D3 M10 (CPL 09 Nov): the join scan skips a mate flying a REAL hunt order (pirateHuntOrders.live), never an ordinary pirate
// (get() answers {mode:"staging"} for every pirate while hunts are on - that is NOT an order). Real orders via pirateHuntOrders.set.
function pirateWing(sc, flightID, ids) {
  return ids.map((id, i) => sc.add(fighter(id, { livingUniverseFlightID: flightID, livingUniversePirate: true, warFactionID: 500020,
    tackle: i === 0, npcWingTackler: i === 0 })));
}
function huntSetup(t) {
  setup(t);
  const hunts = require("../src/space/npc/pirateHuntOrders");
  hunts.reset({ flights: { camp: {}, hunt: {} } }, () => {});
  t.after(() => { hunts.reset(null, null); });
  return hunts;
}
test("M10 control (C3 camp): ordinary pirates with NO live order all join and a tackler is assigned, as before", t => {
  huntSetup(t);
  const sc = scene();
  const [a, b, c] = pirateWing(sc, "camp", [11, 12, 13]);
  const hit = sc.add(player(90));
  fly.noteHit(sc, a, hit);
  // GOLDEN: the exact map the be14d9ef join scan (no hunt skip) gives for this fixture (verified 09 Nov by running it with the skip off).
  assert.deepEqual([a, b, c].map(h => [h.itemID, fly.roleOf(h)]), [[11, "tackler"], [12, "damage"], [13, "damage"]], "golden roles = be14d9ef");
  for (const h of [a, b, c]) assert.ok(fly.roleOf(h), `camp hull ${h.itemID} joined`);
  assert.ok([a, b, c].some(h => fly.roleOf(h) === "tackler"), "a tackler is assigned among the camp");
});
test("M10 (join time): a mate flying a REAL hunt order is not joined through its mates; the other mates still are", t => {
  const hunts = huntSetup(t);
  const sc = scene();
  const wing = pirateWing(sc, "hunt", [21, 22]);
  const camp = pirateWing(sc, "camp", [23, 24]);
  hunts.set({ flightID: "hunt" }, { mode: "stalking" });
  assert.ok(hunts.live(wing[0], 0), "precondition: a real live order on the hunt flight");
  fly.noteHit(sc, camp[0], sc.add(player(90)));       // the camp hull is hit: its scan joins its own mates only
  for (const h of camp) assert.ok(fly.roleOf(h), `no-order mate ${h.itemID} joined`);
  for (const h of wing) assert.equal(fly.roleOf(h), null, `hunt hull ${h.itemID}: no C4 role (never the tackler slot)`);
});
test("M10 (join time, same flight): the scan from a hit hull of a hunting flight does not join its hunting mates", t => {
  const hunts = huntSetup(t);
  const sc = scene();
  const wing = pirateWing(sc, "hunt", [31, 32, 33]);
  hunts.set({ flightID: "hunt" }, { mode: "stalking" });
  fly.noteHit(sc, wing[1], sc.add(player(90)));
  assert.equal(fly.roleOf(wing[0]), null, "hunting mate not pulled in by the scan");
  assert.equal(fly.roleOf(wing[2]), null);
});
test("M10 (LATE order, CPL b): a hull that joined BEFORE its flight got a live hunt order loses its C4 slot while the order is live", t => {
  const hunts = huntSetup(t);
  const sc = scene();
  const wing = pirateWing(sc, "hunt", [41, 42]);
  const camp = pirateWing(sc, "camp", [43, 44]);
  const prey = sc.add(player(90));
  fly.noteHit(sc, camp[0], prey);
  fly.noteHit(sc, wing[0], prey);          // joined first (camp landing / hit join)
  fly.setCampRole(wing[1], "reserve");
  assert.ok(fly.roleOf(wing[0]), "precondition: joined before any order");
  // Issue through the real coordinator order-set path, after the hulls already joined C4.
  const { pirateHuntsWorld } = require("./helpers/pirateHuntsWorld");
  const w = pirateHuntsWorld({ systemID: sc.systemID });
  const flight = w.state.flights.scout;
  delete w.state.flights.scout;
  flight.flightID = "hunt";
  flight.huntReport.observerFlightID = "hunt";
  flight.entityIDs = wing.map(h => h.itemID);
  w.state.flights.hunt = flight;
  sc.getCurrentSimTimeMs = () => 10;
  w.space.scenes.set(sc.systemID, sc);
  w.seams.orders = hunts;
  const { createPirateHunts } = require("../src/space/npc/ambientTraffic/livingPirateHunts");
  const coordinator = createPirateHunts(w.seams);
  const leave = t.mock.method(fightRoles, "leave");
  w.tick(coordinator, 10);
  assert.ok(hunts.live(wing[0], 10), "precondition: coordinator issued a real live hunt order");
  assert.equal(fly.roleOf(wing[0]), null, "the hunt order wins: no C4 role while live()");
  for (const h of wing) {
    assert.equal(fly.roleOf(h), null, "every hunting mate leaves C4");
    assert.equal(fightRoles.keyOf(h.itemID), null, "membership is removed, not masked");
    assert.equal(fightRoles.campRoleOf(h.itemID), null, "no stale named camp role");
  }
  assert.equal(fightRoles.isTackler(wing[0].itemID), false);
  assert.equal(fightRoles.memberCount(), camp.length, "other flights stay in the group");
  assert.equal(fly.isTackler(camp[0]), true, "remaining camp still has its tackler");
  const firstOrder = hunts.live(wing[0], 10);
  assert.equal(leave.mock.callCount(), wing.length, "one leave per hull at first live assignment");
  for (let i = 1; i <= 50; i++) w.tick(coordinator, 10 + i);
  assert.notEqual(hunts.live(wing[0], 60), firstOrder, "the coordinator really reissued the order");
  assert.equal(leave.mock.callCount(), wing.length, "50 live reissues never repeat leave");
  const before = fightRoles.counters.roles;
  fly.noteHit(sc, wing[0], prey);
  fly.join(sc, wing[1]);
  for (const h of wing) assert.equal(fly.roleOf(h), null, "hit / landing cannot rejoin a live hunt");
  assert.equal(fightRoles.counters.roles, before, "no role recompute per live-hunt hit");
  hunts.set({ flightID: "hunt" }, null);
  fly.noteHit(sc, wing[0], prey);
  assert.equal(fly.isTackler(wing[0]), true, "after clearing the order the wing may join normally");
  w.tick(coordinator, 61);
  assert.equal(leave.mock.callCount(), wing.length * 2, "cleared -> live is a new transition");
  hunts.set(flight, { mode: "returning" });
  fly.noteHit(sc, wing[0], prey);
  assert.equal(fly.isTackler(wing[0]), true, "returning is not a live hunt");
  w.tick(coordinator, 62);
  assert.equal(leave.mock.callCount(), wing.length * 3, "returning -> live is a new transition");
  for (const h of wing) assert.equal(fly.roleOf(h), null);
});

test("M10 late order control: returning and clearing orders leave an existing C4 wing alone", t => {
  const hunts = huntSetup(t);
  const sc = scene();
  const wing = pirateWing(sc, "hunt", [51, 52]);
  fly.noteHit(sc, wing[0], sc.add(player(90)));
  for (const order of [{ mode: "returning" }, null]) {
    hunts.set({ flightID: "hunt" }, order);
    assert.deepEqual(wing.map(fly.roleOf), ["tackler", "damage"]);
  }
});
