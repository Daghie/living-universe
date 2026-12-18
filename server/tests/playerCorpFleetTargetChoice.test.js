"use strict";

require("./helpers/testEnv")();

// What each hull of a corp op fleet shoots (playerCorporations/ops/fleetTargetChoice): the
// primary by what the fleet can apply, the secondary, free picks, hysteresis,
// focus, EWAR spread; and the adapter that reads the grid for the supervisor's
// hooks.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  CAN_APPLY,
  LEASH_METERS,
  POOR_APPLICATION,
  PROFILE_REFRESH_MS,
  STICKY_MARGIN,
  createFleetTargeting,
  planTargets,
  preferInTier,
  rankCandidates,
} = require("../src/_secondary/playerCorporations/ops/fleetTargetChoice");

const PRIMARY = 900;
const SECONDARY = 901;
const OTHER = 902;
const FAR = 903;

// estimate table: { [hull]: { [foe]: value } }
function table(rows) {
  return (entityID, foeID) => (rows[entityID] && rows[entityID][foeID] !== undefined ? rows[entityID][foeID] : 0);
}

function plan(overrides = {}) {
  const foes = overrides.foes || [PRIMARY, SECONDARY, OTHER, FAR];
  return planTargets({
    primaryID: PRIMARY,
    secondaryID: SECONDARY,
    freeFoeIDs: foes,
    isValid: (foeID) => foes.includes(foeID),
    distance: (entityID, foeID) => (foeID === FAR ? 50_000 : 10_000 + foeID),
    previous: new Map(),
    ...overrides,
  });
}

const damageHull = (entityID, defaultID = PRIMARY) => ({ entityID, kind: "damage", defaultID });

test("a hull that applies well to the primary stays on it", () => {
  const chosen = plan({ hulls: [damageHull(1)], estimate: table({ 1: { [PRIMARY]: 0.8, [SECONDARY]: 1 } }) });
  assert.equal(chosen.get(1), PRIMARY);
});

test("poor on the primary and good on the secondary: the secondary", () => {
  const chosen = plan({ hulls: [damageHull(1)], estimate: table({ 1: { [PRIMARY]: 0, [SECONDARY]: 0.6, [OTHER]: 0.9 } }) });
  assert.equal(chosen.get(1), SECONDARY);
});

test("poor on both: the valid foe it applies best to, nearest on a tie", () => {
  const chosen = plan({
    hulls: [damageHull(1), damageHull(2)],
    estimate: table({
      1: { [PRIMARY]: 0, [SECONDARY]: 0.1, [OTHER]: 0.7, [FAR]: 0.5 },
      2: { [PRIMARY]: 0, [SECONDARY]: 0.1, [OTHER]: 0.7, [FAR]: 0.7 },
    }),
  });
  assert.equal(chosen.get(1), OTHER);
  assert.equal(chosen.get(2), OTHER, "OTHER is nearer than FAR");
});

test("never idle: no primary at all still gives a hull a foe it can hit", () => {
  const chosen = plan({
    primaryID: 0, secondaryID: 0,
    hulls: [damageHull(1, 0)],
    estimate: table({ 1: { [OTHER]: 0.2 } }),
  });
  assert.equal(chosen.get(1), OTHER);
});

test("a foe the rules of engagement forbid is never a free pick", () => {
  const chosen = plan({
    hulls: [damageHull(1)],
    freeFoeIDs: [PRIMARY, SECONDARY],
    isValid: (foeID) => foeID === PRIMARY || foeID === SECONDARY,
    estimate: table({ 1: { [PRIMARY]: 0, [SECONDARY]: 0.1, [OTHER]: 1 } }),
  });
  assert.equal(chosen.get(1), SECONDARY, "best allowed, not OTHER");
});

// Hull 9 stays on the primary, so the focus rule leaves hull 1 free.
function planWithMate(overrides) {
  const estimate = overrides.estimate;
  return plan({
    ...overrides,
    hulls: [...overrides.hulls, damageHull(9)],
    estimate: (entityID, foeID) => (entityID === 9 ? (foeID === PRIMARY ? 0.9 : 0) : estimate(entityID, foeID)),
  });
}

test("a hull that still hits its default a little needs a clearly better target to leave it", () => {
  const just = POOR_APPLICATION - 0.05;
  for (const secondaryID of [0, SECONDARY]) {
    const better = secondaryID ? SECONDARY : OTHER;
    const stays = planWithMate({ hulls: [damageHull(1)], secondaryID, estimate: table({ 1: { [PRIMARY]: just, [better]: just + STICKY_MARGIN - 0.01 } }) });
    assert.equal(stays.get(1), PRIMARY, `${better} only a little better`);
    const leaves = planWithMate({ hulls: [damageHull(1)], secondaryID, estimate: table({ 1: { [PRIMARY]: just, [better]: just + STICKY_MARGIN + 0.01 } }) });
    assert.equal(leaves.get(1), better);
  }
});

test("hysteresis: a hull keeps its own target until the default is clearly usable again", () => {
  const previous = new Map([[1, OTHER]]);
  const near = planWithMate({ hulls: [damageHull(1)], previous, estimate: table({ 1: { [PRIMARY]: POOR_APPLICATION + 0.05, [OTHER]: 0.3 } }) });
  assert.equal(near.get(1), OTHER, "default just above poor, even with its own target worse: stays off");
  const well = planWithMate({ hulls: [damageHull(1)], previous, estimate: table({ 1: { [PRIMARY]: POOR_APPLICATION + STICKY_MARGIN, [OTHER]: 0.6 } }) });
  assert.equal(well.get(1), PRIMARY, "default well above poor: back on the call");
  const better = planWithMate({ hulls: [damageHull(1)], previous, estimate: table({ 1: { [PRIMARY]: 0.3, [OTHER]: 0.05 } }) });
  assert.equal(better.get(1), PRIMARY, "default clearly better than what it holds: back");
  // Poor on the default, own target nearly as good as the best: kept.
  const kept = planWithMate({ hulls: [damageHull(1)], previous, secondaryID: 0, estimate: table({ 1: { [PRIMARY]: 0, [OTHER]: 0.5, [FAR]: 0.6 } }) });
  assert.equal(kept.get(1), OTHER);
  // A dead own target is not kept.
  const gone = planWithMate({ hulls: [damageHull(1)], previous, foes: [PRIMARY, SECONDARY, FAR], estimate: table({ 1: { [PRIMARY]: 0, [SECONDARY]: 0.6, [OTHER]: 0.9 } }) });
  assert.equal(gone.get(1), SECONDARY);
});

test("hysteresis: a hull whose own pick it can no longer hit drops it", () => {
  const previous = new Map([[1, OTHER]]);
  const mid = POOR_APPLICATION + 0.05;
  for (const foes of [[PRIMARY, OTHER], [PRIMARY, OTHER, FAR]]) {
    const chosen = planWithMate({
      hulls: [damageHull(1)], previous, secondaryID: 0, foes,
      estimate: table({ 1: { [PRIMARY]: 0.15, [OTHER]: 0, [FAR]: 0.15 } }),
    });
    assert.notEqual(chosen.get(1), OTHER, "a zero-application own pick is not held");
  }
  // Still usable: held, as before.
  const held = planWithMate({ hulls: [damageHull(1)], previous, estimate: table({ 1: { [PRIMARY]: mid, [OTHER]: 0.3 } }) });
  assert.equal(held.get(1), OTHER);
});

// Runs passes like the op hook does: a hull's own pick is remembered, a hull
// on its default is not. Returns the target of hull 1 on each pass.
function runPasses(passes) {
  const previous = new Map();
  const seen = [];
  for (const overrides of passes) {
    const chosen = planWithMate({ hulls: [damageHull(1, overrides.defaultID || PRIMARY)], previous, ...overrides });
    const targetID = chosen.get(1);
    if (targetID === (overrides.defaultID || PRIMARY)) previous.delete(1);
    else previous.set(1, targetID);
    seen.push(targetID);
  }
  return seen;
}

const switches = (seen) => seen.filter((targetID, index) => index > 0 && targetID !== seen[index - 1]).length;

test("hysteresis: a default and a secondary both hovering around poor swap at most once", () => {
  const passes = [];
  for (let pass = 0; pass < 20; pass += 1) {
    const wobble = pass % 2 === 0 ? -0.02 : 0.02;
    passes.push({ estimate: table({ 1: { [PRIMARY]: POOR_APPLICATION + wobble, [SECONDARY]: POOR_APPLICATION - wobble } }) });
  }
  assert.ok(switches(runPasses(passes)) <= 1);
  // A default wobbling around poor with a good secondary: one switch, no return.
  const good = [{ estimate: table({ 1: { [PRIMARY]: 0.6, [SECONDARY]: 0.6 } }) }];
  for (let pass = 0; pass < 20; pass += 1) {
    good.push({ estimate: table({ 1: { [PRIMARY]: pass % 2 === 0 ? 0.3 : 0.4, [SECONDARY]: 0.6 } }) });
  }
  const seen = runPasses(good);
  assert.equal(switches(seen), 1);
  assert.equal(seen[seen.length - 1], SECONDARY);
});

test("a changed default is followed: an old default is never held", () => {
  const NEW = OTHER;
  const seen = runPasses([
    { estimate: table({ 1: { [PRIMARY]: 0.9, [NEW]: 0.45 } }) },
    { defaultID: NEW, estimate: table({ 1: { [PRIMARY]: 0.9, [NEW]: 0.45 } }) },
  ]);
  assert.deepEqual(seen, [PRIMARY, NEW]);
});

test("the CEO's primary binds every hull that can hit it at all; only one that cannot moves", () => {
  const rows = {
    1: { [PRIMARY]: 0.1, [SECONDARY]: 0.9 },
    2: { [PRIMARY]: 0.01, [SECONDARY]: 0.9 },
    4: { [PRIMARY]: 0.1, [SECONDARY]: 0.9 },
  };
  const called = plan({ hulls: [damageHull(1), damageHull(2), damageHull(4)], calledPrimaryID: PRIMARY, estimate: table(rows) });
  assert.equal(called.get(1), PRIMARY, "can apply (>= CAN_APPLY): stays on the CEO's call");
  assert.equal(called.get(4), PRIMARY, "every such hull, not just the focus rule's half");
  assert.equal(called.get(2), SECONDARY, "cannot apply at all: takes the secondary");
  // A hull that had moved off is pulled back by a new CEO call.
  const back = plan({ hulls: [damageHull(1)], calledPrimaryID: PRIMARY, previous: new Map([[1, SECONDARY]]), estimate: table(rows) });
  assert.equal(back.get(1), PRIMARY);
  // Without a CEO call the usual rules move hull 1 too (it has no mate here,
  // so the focus rule holds one of the two: the one that applies better).
  const uncalled = plan({ hulls: [damageHull(1), damageHull(3)], estimate: table({ ...rows, 3: { [PRIMARY]: 0.2, [SECONDARY]: 0.9 } }) });
  assert.equal(uncalled.get(1), SECONDARY);
  assert.equal(uncalled.get(3), PRIMARY);
});

test("focus: hulls with an unknown fit count as staying on their default", () => {
  const chosen = plan({
    hulls: [damageHull(1), { entityID: 7, kind: "unknown", defaultID: PRIMARY }],
    estimate: table({ 1: { [PRIMARY]: 0.1, [SECONDARY]: 0.9 } }),
  });
  assert.equal(chosen.get(1), SECONDARY, "the unknown hull keeps half on the primary");
  assert.equal(chosen.has(7), false);
});

test("leash: a hull that flies to its target picks only foes near its wing or commander", () => {
  const leash = (entityID, foeID) => foeID !== FAR;
  const chosen = plan({
    hulls: [damageHull(1)], secondaryID: 0, leash,
    estimate: table({ 1: { [PRIMARY]: 0, [FAR]: 1, [OTHER]: 0 } }),
  });
  assert.equal(chosen.get(1), PRIMARY, "nothing it can hit inside the leash: keeps its default");
  const secondary = plan({ hulls: [damageHull(1)], secondaryID: FAR, leash, estimate: table({ 1: { [PRIMARY]: 0, [FAR]: 1 } }) });
  assert.equal(secondary.get(1), PRIMARY, "the commander's secondary is a pick too");
  const ceo = plan({ hulls: [damageHull(1)], secondaryID: FAR, calledSecondaryID: FAR, leash, estimate: table({ 1: { [PRIMARY]: 0, [FAR]: 1 } }) });
  assert.equal(ceo.get(1), FAR, "the CEO's secondary is a call, not a pick");
  const held = plan({ hulls: [damageHull(1)], secondaryID: 0, leash, previous: new Map([[1, FAR]]), estimate: table({ 1: { [PRIMARY]: 0, [FAR]: 1 } }) });
  assert.equal(held.get(1), PRIMARY, "a held target that has run off the leash is dropped");
});

test("focus: at least half the hulls that can apply to the primary stay on it", () => {
  const rows = {};
  for (const [entityID, onPrimary] of [[1, 0.1], [2, 0.3], [3, 0.2], [4, 0.06], [5, 0]]) {
    rows[entityID] = { [PRIMARY]: onPrimary, [SECONDARY]: 0.9 };
  }
  const chosen = plan({ hulls: [1, 2, 3, 4, 5].map((id) => damageHull(id)), estimate: table(rows) });
  // Four can apply (>= CAN_APPLY); two stay, the two that apply best.
  assert.ok(rows[4][PRIMARY] >= CAN_APPLY && rows[5][PRIMARY] < CAN_APPLY);
  assert.equal(chosen.get(2), PRIMARY);
  assert.equal(chosen.get(3), PRIMARY);
  assert.equal(chosen.get(1), SECONDARY);
  assert.equal(chosen.get(4), SECONDARY);
  assert.equal(chosen.get(5), SECONDARY, "cannot apply at all: not counted, free to go");
});

test("a hull with an unknown fit is not planned", () => {
  const chosen = plan({ hulls: [damageHull(1)], estimate: () => null });
  assert.equal(chosen.has(1), false);
});

test("EWAR hulls spread over the most dangerous foes, never two on one, not the primary while another is left", () => {
  const ewar = (entityID) => ({ entityID, kind: "ewar", defaultID: PRIMARY });
  const chosen = plan({ hulls: [ewar(11), ewar(12), ewar(13)], foes: [PRIMARY, OTHER, SECONDARY] });
  assert.equal(chosen.get(11), OTHER);
  assert.equal(chosen.get(12), SECONDARY);
  assert.equal(chosen.get(13), PRIMARY, "nothing else left: stays on its default");
  // Sticky: a hull keeps a foe it already disrupts.
  const again = plan({ hulls: [ewar(11), ewar(12)], foes: [PRIMARY, OTHER, SECONDARY], previous: new Map([[12, OTHER]]) });
  assert.equal(again.get(12), OTHER);
  assert.equal(again.get(11), SECONDARY);
  // Out of its EWAR's reach: not picked.
  const reach = plan({ hulls: [ewar(11)], foes: [PRIMARY, OTHER, SECONDARY], ewarReach: (id, foeID) => foeID !== OTHER });
  assert.equal(reach.get(11), SECONDARY);
});

test("primary choice: within a tier the target more of the fleet can apply to, then in reach, then nearest", () => {
  const distances = { 1: 5_000, 2: 20_000, 3: 25_000 };
  const sums = { 1: 0.5, 2: 2.6, 3: 2.5 };
  assert.deepEqual(rankCandidates([1, 2, 3], { sumOf: (id) => sums[id], distanceOf: (id) => distances[id], reachMeters: 30_000 }), [2, 3, 1]);
  // A tie on the sum (same quarter-hull bucket) goes to the nearer.
  const tie = { 1: 0.5, 2: 2.55, 3: 2.6 };
  assert.equal(preferInTier([1, 2, 3], { sumOf: (id) => tie[id], distanceOf: (id) => distances[id], reachMeters: 30_000 }), 2);
  // Nobody can apply to anything: no preference, the supervisor's pick stands.
  assert.equal(preferInTier([1, 2, 3], { sumOf: () => 0, distanceOf: (id) => distances[id] }), 0);
});

// ---- the adapter ----

function grid() {
  const entities = new Map();
  const add = (itemID, x, extra = {}) => entities.set(itemID, { itemID, kind: "ship", position: { x, y: 0, z: 0 }, radius: 50, ...extra });
  const scene = { getEntityByID: (id) => entities.get(id) || null };
  return { entities, add, scene };
}

// Hulls carry their fit on the fake entity; the fake equipment reads it.
function fakeEquipment(reads) {
  return {
    getNpcWeaponModules: (entity) => {
      reads.push(entity.itemID);
      return entity.fakeWeapons || [];
    },
    buildNpcWeaponModuleSnapshot: (entity, moduleItem) => moduleItem,
    getNpcHostileModules: (entity) => (entity.fakeEwar || []).map((family) => ({ moduleItem: {}, definition: { family } })),
    estimateNpcHostileEffectiveRange: () => 40_000,
  };
}

const rail = { family: "hybridTurret", optimalRange: 60_000, falloff: 20_000, trackingSpeed: 0.02, optimalSigRadius: 400, rawShotDamage: { kinetic: 10 }, durationMs: 6000 };
const blaster = { family: "hybridTurret", optimalRange: 1_500, falloff: 2_500, trackingSpeed: 0.4, optimalSigRadius: 40, rawShotDamage: { kinetic: 10 }, durationMs: 2000 };

test("a hull's fit is read once, again after the refresh time, sooner while empty", () => {
  const { add, scene } = grid();
  let nowMs = 0;
  const reads = [];
  const targeting = createFleetTargeting({ equipment: () => fakeEquipment(reads), now: () => nowMs });
  add(1, 0, { fakeWeapons: [rail] });
  add(2, 0, {});
  targeting.fitOf(scene, 1);
  targeting.fitOf(scene, 1);
  targeting.fitOf(scene, 2);
  nowMs = 6_000;
  targeting.fitOf(scene, 1);
  targeting.fitOf(scene, 2);
  nowMs = PROFILE_REFRESH_MS;
  targeting.fitOf(scene, 1);
  assert.deepEqual(reads, [1, 2, 2, 1]);
});

test("no equipment: no estimate, nothing planned (the fleet flies as before)", () => {
  const { add, scene } = grid();
  add(1, 0, { fakeWeapons: [rail] });
  add(PRIMARY, 10_000);
  const targeting = createFleetTargeting({ equipment: () => { throw new Error("no server"); } });
  assert.equal(targeting.estimateFor(scene, 1, PRIMARY, false), null);
});

// An op fleet: commander 1, line sniper 2 (rails), brawler 3 (blasters),
// tackler 4, logi 5, EWAR hull 6; foes: a frigate primary in close, a
// battleship further out, a cruiser the rules of engagement forbid.
function opFleet({ calls = { primaryID: 0, secondaryID: 0 } } = {}) {
  const { add, scene, entities } = grid();
  const reads = [];
  for (const id of [1, 2, 4, 5]) add(id, 0, { fakeWeapons: [rail] });
  add(3, 0, { fakeWeapons: [blaster] });
  add(6, 0, { fakeEwar: ["sensorDampener"] });
  const FRIG = 910;
  const BS = 911;
  const CRUISER = 912;
  add(FRIG, 15_000, { signatureRadius: 35, velocity: { x: 0, y: 400, z: 0 } });
  add(BS, 30_000, { signatureRadius: 400 });
  add(CRUISER, 20_000, { signatureRadius: 120 });
  const fleet = {
    fcEntityID: 1,
    memberEntityIDs: [1, 2, 3, 4, 5, 6],
    engagementRangeMeters: 60_000,
    roster: { roleByEntityID: { 2: "sniper", 3: "brawler", 4: "tackle", 5: "logi", 6: "sniper" } },
  };
  const enemy = { fcEntityID: 0, memberEntityIDs: [FRIG, BS, CRUISER], roster: null };
  const targeting = createFleetTargeting({ equipment: () => fakeEquipment(reads) });
  const sizes = { [FRIG]: "frigate", [BS]: "battleship", [CRUISER]: "cruiser" };
  const hooks = targeting.hooksFor(() => ({
    calls,
    allowed: (foeID) => foeID !== CRUISER,
    sizeOf: (foeID) => sizes[foeID],
  }));
  const stations = { 2: "line", 3: "melee", 4: "tackle", 5: "line", 6: "line" };
  const planFor = (primaryID) => hooks.planHullTargets(scene, {
    fleet, enemy, primaryID,
    stationOf: (id) => stations[id],
    defaultTargetOf: (id) => (id === 4 ? CRUISER : primaryID),
  });
  return { scene, entities, fleet, enemy, hooks, planFor, FRIG, BS, CRUISER };
}

test("the op hook: rails leave a fast frigate primary for the battleship; brawler, tackler, logi, commander keep theirs", () => {
  const { planFor, hooks, FRIG, BS } = opFleet();
  const out = planFor(FRIG);
  assert.equal(out[2], BS, "the sniper's rails cannot track the frigate");
  assert.equal(out[3], undefined, "the brawler's blasters apply to the frigate: stays");
  for (const id of [1, 4, 5]) assert.equal(out[id], undefined, `hull ${id} is never planned`);
  // The commander's pick for the secondary: the battleship (the cruiser is
  // forbidden by the rules of engagement).
  assert.equal(hooks.secondaryID(), BS);
});

test("the op hook: the EWAR hull damps a foe other than the primary, never a forbidden one", () => {
  const { planFor, FRIG, BS } = opFleet();
  assert.equal(planFor(FRIG)[6], BS);
});

test("the op hook: the CEO's secondary is used, even one the rules of engagement forbid", () => {
  const calls = { primaryID: 0, secondaryID: 0 };
  const { planFor, hooks, FRIG, CRUISER, entities } = opFleet({ calls });
  calls.secondaryID = CRUISER;
  entities.get(CRUISER).signatureRadius = 400;
  const out = planFor(FRIG);
  assert.equal(hooks.secondaryID(), CRUISER);
  assert.equal(out[2], CRUISER);
});

test("the op hook: a hull that is not in the fleet (held by a CEO order) is never planned", () => {
  const { planFor, fleet, FRIG } = opFleet();
  fleet.memberEntityIDs = fleet.memberEntityIDs.filter((id) => id !== 2);
  assert.equal(planFor(FRIG)[2], undefined);
});

test("the op hook: preferInTier picks what the fleet can hit over the nearest", () => {
  const { scene, fleet, hooks, FRIG, BS } = opFleet();
  const pick = hooks.preferInTier(scene, [FRIG, BS], { from: { x: 0, y: 0, z: 0 }, reachMeters: 60_000, fleet });
  assert.equal(pick, BS);
});

test("the op hook: preferInTier never prefers a foe the rules of engagement forbid, unless the CEO called it", () => {
  const calls = { primaryID: 0, secondaryID: 0 };
  const { scene, fleet, hooks, FRIG, CRUISER, entities } = opFleet({ calls });
  // The forbidden cruiser is the one the rails would hit best.
  entities.get(CRUISER).signatureRadius = 400;
  const from = { x: 0, y: 0, z: 0 };
  assert.notEqual(hooks.preferInTier(scene, [FRIG, CRUISER], { from, reachMeters: 60_000, fleet }), CRUISER);
  calls.secondaryID = CRUISER;
  assert.equal(hooks.preferInTier(scene, [FRIG, CRUISER], { from, reachMeters: 60_000, fleet }), CRUISER);
});

test("a hull with nothing readable is retried less and less often, and normally again once readable", () => {
  const { add, scene, entities } = grid();
  let nowMs = 0;
  const reads = [];
  const targeting = createFleetTargeting({ equipment: () => fakeEquipment(reads), now: () => nowMs });
  add(2, 0, {});
  const readAt = [];
  for (nowMs = 0; nowMs <= 200_000; nowMs += 1_000) {
    const before = reads.length;
    targeting.fitOf(scene, 2);
    if (reads.length > before) readAt.push(nowMs);
  }
  assert.deepEqual(readAt, [0, 5_000, 15_000, 35_000, 75_000, 135_000, 195_000]);
  entities.get(2).fakeWeapons = [rail];
  nowMs = 255_000;
  targeting.fitOf(scene, 2);
  nowMs = 255_000 + PROFILE_REFRESH_MS - 1;
  const before = reads.length;
  targeting.fitOf(scene, 2);
  assert.equal(reads.length, before, "readable: kept for the full refresh time");
  // Unreadable again: the back-off starts over at 5 s.
  entities.get(2).fakeWeapons = [];
  nowMs = 255_000 + PROFILE_REFRESH_MS;
  targeting.fitOf(scene, 2);
  nowMs += 5_000;
  targeting.fitOf(scene, 2);
  assert.equal(reads.length, before + 2);
});

test("two op fleets on one targeting never evict each other's fits", () => {
  const { add, scene } = grid();
  const reads = [];
  const targeting = createFleetTargeting({ equipment: () => fakeEquipment(reads), now: () => 1_000 });
  add(1, 0, { fakeWeapons: [rail] });
  add(2, 0, { fakeWeapons: [rail] });
  add(21, 0, { fakeWeapons: [rail] });
  add(22, 0, { fakeWeapons: [rail] });
  add(PRIMARY, 10_000, { signatureRadius: 400 });
  const enemy = { fcEntityID: 0, memberEntityIDs: [PRIMARY], roster: null };
  const context = () => ({ calls: {}, allowed: () => true, sizeOf: () => null });
  const fleets = [[1, 2], [21, 22]].map(([fc, hull]) => ({
    fleet: { fcEntityID: fc, memberEntityIDs: [fc, hull], roster: { roleByEntityID: { [hull]: "sniper" } } },
    hooks: targeting.hooksFor(context),
  }));
  for (let pass = 0; pass < 3; pass += 1) {
    for (const { fleet, hooks } of fleets) {
      hooks.planHullTargets(scene, { fleet, enemy, primaryID: PRIMARY, stationOf: () => "line", defaultTargetOf: () => PRIMARY });
    }
  }
  assert.deepEqual(reads.sort((a, b) => a - b), [2, 22], "each hull's fit read once");
});

test("the op hook: a hull follows a changed primary and does not hold the old one", () => {
  const { planFor, entities, BS, CRUISER } = opFleet();
  // The rails reach the cruiser out here in falloff, at about 0.45.
  Object.assign(entities.get(CRUISER), { position: { x: 81_600, y: 0, z: 0 }, signatureRadius: 400 });
  assert.equal(planFor(BS)[2], undefined, "on the battleship primary");
  assert.equal(planFor(CRUISER)[2], undefined, "on the new primary, not the old one");
});

test("the op hook: the CEO's primary holds a hull that can hit it a little", () => {
  const calls = { primaryID: 0, secondaryID: 0 };
  const { planFor, entities, FRIG, BS } = opFleet({ calls });
  // A slow frigate: the rails apply about 0.2 to it.
  entities.get(FRIG).velocity = { x: 0, y: 57, z: 0 };
  assert.equal(planFor(FRIG)[2], BS, "the commander's own primary: the sniper takes the battleship");
  calls.primaryID = FRIG;
  assert.equal(planFor(FRIG)[2], undefined, "the CEO's primary: the sniper stays on it");
});

test("the op hook: a brawler or a closing EWAR hull goes after nothing beyond the leash", () => {
  const { add, scene } = grid();
  const reads = [];
  add(1, 0, { fakeWeapons: [rail] });
  add(3, 0, { fakeWeapons: [blaster] });
  add(6, 0, { fakeEwar: ["sensorDampener"] });
  add(7, 0, { fakeEwar: ["ecmJammer"] });
  const DART = 920;
  const FAR_BS = 921;
  add(DART, 5_000, { signatureRadius: 10, velocity: { x: 0, y: 3_000, z: 0 } });
  add(FAR_BS, LEASH_METERS + 20_000, { signatureRadius: 400 });
  const fleet = { fcEntityID: 1, memberEntityIDs: [1, 3, 6, 7], roster: { roleByEntityID: { 3: "brawler", 6: "brawler", 7: "sniper" } } };
  const enemy = { fcEntityID: 0, memberEntityIDs: [DART, FAR_BS], roster: null };
  const equipment = { ...fakeEquipment(reads), estimateNpcHostileEffectiveRange: () => 0 };
  const hooks = createFleetTargeting({ equipment: () => equipment })
    .hooksFor(() => ({ calls: {}, allowed: () => true, sizeOf: () => null }));
  const stations = { 3: "melee", 6: "melee", 7: "line" };
  const planFor = () => hooks.planHullTargets(scene, {
    fleet, enemy, primaryID: DART, stationOf: (id) => stations[id], defaultTargetOf: () => DART,
  });
  const out = planFor();
  assert.equal(out[3], undefined, "the far battleship is outside the leash: the brawler keeps its default");
  assert.equal(out[6], undefined, "nor does the closing EWAR hull fly off to it");
  assert.equal(out[7], undefined, "an EWAR hull whose module range is unknown picks nothing");
  // Inside the leash, the brawler takes the battleship it can hit.
  scene.getEntityByID(FAR_BS).position.x = LEASH_METERS - 5_000;
  const near = planFor();
  assert.equal(near[3], FAR_BS);
  assert.equal(near[6], FAR_BS);
});
