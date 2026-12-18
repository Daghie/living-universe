"use strict";

// Brawler wings, against a fake grid.
//
// What is worth pinning is that five hulls land on one ship and keep landing
// on it: a wing that re-picks every pass is five ships changing their minds in
// unison, which is worse than no wings at all. Also the tier order -- enemy
// brawlers, then the enemy's line, the enemy commander last -- and the fact
// that a wing whose leader dies keeps working.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const wings = require(
  path.join(repoRoot, "server/src/_secondary/allianceAi/fleetBrawlerWings"),
);

function makeScene(entities = []) {
  const byID = new Map(entities.map((entity) => [entity.itemID, entity]));
  return {
    byID,
    getEntityByID: (entityID) => byID.get(Number(entityID) || 0) || null,
    kill(entityID) { byID.delete(Number(entityID) || 0); },
  };
}

function hull(itemID, x = 0) {
  return { itemID, kind: "ship", position: { x, y: 0, z: 0 } };
}

test("a fleet cuts into wings of five in spawn order", () => {
  const ids = Array.from({ length: 12 }, (_, index) => 9_000_001 + index);
  const { wings: cut, wingIndexByEntityID } = wings.assignWings(ids);
  assert.equal(cut.length, 3);
  assert.deepEqual(cut[0].memberIDs, ids.slice(0, 5));
  assert.deepEqual(cut[1].memberIDs, ids.slice(5, 10));
  assert.deepEqual(cut[2].memberIDs, ids.slice(10), "the last wing is short, not dropped");
  assert.equal(wingIndexByEntityID[ids[7]], 1);
});

test("junk in the member list does not make a wing out of nothing", () => {
  const { wings: cut } = wings.assignWings([0, null, -3, undefined]);
  assert.deepEqual(cut, []);
});

test("the wing leader is the lowest live hull, and promotes when it dies", () => {
  const scene = makeScene([hull(500), hull(300), hull(400)]);
  assert.equal(wings.resolveWingLeaderID(scene, [500, 300, 400]), 300);
  scene.kill(300);
  assert.equal(wings.resolveWingLeaderID(scene, [500, 300, 400]), 400);
  scene.kill(400);
  scene.kill(500);
  assert.equal(wings.resolveWingLeaderID(scene, [500, 300, 400]), 0);
});

// The tier order. A wing fights the melee it is in; the enemy's line is what
// is left when the melee is won; the commander is last, everywhere.

test("a wing takes the nearest enemy brawler over a nearer sniper", () => {
  const scene = makeScene([hull(10, 0), hull(20, 5_000), hull(30, 1_000), hull(40, 900)]);
  assert.equal(
    wings.pickWingTargetID(scene, scene.getEntityByID(10).position, {
      brawlerIDs: [20],
      lineIDs: [30],
      commanderID: 40,
    }),
    20,
    "the brawler at 5 km beats the sniper at 1 km",
  );
});

test("with the enemy brawlers dead a wing turns on the enemy line", () => {
  const scene = makeScene([hull(10, 0), hull(30, 1_000), hull(40, 900)]);
  assert.equal(
    wings.pickWingTargetID(scene, scene.getEntityByID(10).position, {
      brawlerIDs: [20],
      lineIDs: [30],
      commanderID: 40,
    }),
    30,
  );
});

test("the enemy commander is the last ship a wing shoots", () => {
  const scene = makeScene([hull(10, 0), hull(40, 900)]);
  assert.equal(
    wings.pickWingTargetID(scene, scene.getEntityByID(10).position, {
      brawlerIDs: [],
      lineIDs: [],
      commanderID: 40,
    }),
    40,
  );
});

test("a wing with nothing left to shoot picks nothing", () => {
  const scene = makeScene([hull(10, 0)]);
  assert.equal(
    wings.pickWingTargetID(scene, scene.getEntityByID(10).position, {
      brawlerIDs: [99],
      lineIDs: [98],
      commanderID: 97,
    }),
    0,
  );
});

// Stickiness is the whole reason the wings are worth having.

test("a wing keeps its target while it lives and stays on the leash", () => {
  const scene = makeScene([hull(10, 0), hull(20, 12_000), hull(21, 500)]);
  assert.equal(
    wings.pickWingTargetID(
      scene,
      scene.getEntityByID(10).position,
      { brawlerIDs: [20, 21], lineIDs: [], commanderID: 0 },
      20,
    ),
    20,
    "a nearer brawler does not pull the wing off its current one",
  );
});

test("a target that dies or runs past the leash is dropped", () => {
  const scene = makeScene([hull(10, 0), hull(20, 12_000), hull(21, 500)]);
  scene.kill(20);
  assert.equal(
    wings.pickWingTargetID(
      scene,
      scene.getEntityByID(10).position,
      { brawlerIDs: [20, 21], lineIDs: [], commanderID: 0 },
      20,
    ),
    21,
    "a dead target is re-picked",
  );

  const running = makeScene([hull(10, 0), hull(20, 90_000), hull(21, 500)]);
  assert.equal(
    wings.pickWingTargetID(
      running,
      running.getEntityByID(10).position,
      { brawlerIDs: [20, 21], lineIDs: [], commanderID: 0 },
      20,
      wings.BRAWLER_WING_LEASH_METERS,
    ),
    21,
    "a target 90 km away is not this wing's fight any more",
  );
});

// One pass over a fleet: what each wing shoots, given what it shot last.

test("every wing gets its own target, and wiped-out wings drop out", () => {
  const ourIDs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const scene = makeScene([
    ...ourIDs.map((itemID, index) => hull(itemID, index * 100)),
    hull(200, 20_000),
    hull(201, 60_000),
  ]);
  const { wings: cut } = wings.assignWings(ourIDs);
  const enemy = { brawlerIDs: [200, 201], lineIDs: [], commanderID: 0 };

  const first = wings.resolveWingTargets(scene, cut, enemy, {});
  assert.equal(Object.keys(first).length, 2, "two wings, two calls");

  for (const entityID of cut[0].memberIDs) scene.kill(entityID);
  const second = wings.resolveWingTargets(scene, cut, enemy, first);
  assert.equal(second[0], undefined, "a wing with nobody in it asks for nothing");
  assert.equal(second[1], first[1], "the surviving wing holds its call");
});

test("the whole pass is stable when nothing changed", () => {
  const ourIDs = [1, 2, 3, 4, 5];
  const scene = makeScene([
    ...ourIDs.map((itemID, index) => hull(itemID, index * 100)),
    hull(200, 8_000),
    hull(201, 9_000),
  ]);
  const { wings: cut } = wings.assignWings(ourIDs);
  const enemy = { brawlerIDs: [200, 201], lineIDs: [], commanderID: 0 };
  const first = wings.resolveWingTargets(scene, cut, enemy, {});
  assert.deepEqual(wings.resolveWingTargets(scene, cut, enemy, first), first);
});
