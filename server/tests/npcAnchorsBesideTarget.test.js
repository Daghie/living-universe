"use strict";
require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildSpawnStatesBesideTarget } = require("../src/space/npc/npcAnchors");

// mulberry32, seed 356
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const dot = (a, b) => (a.x * b.x) + (a.y * b.y) + (a.z * b.z);
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const TRIALS = 500;
// anchor radius -> defender sits at radius + 8 km on a random side (as the producer spawns it)
const ANCHORS = [["belt 165 km", 165_000], ["belt 45 km", 45_000], ["station 30 km", 30_000], ["gate 3.4 km", 3_400], ["generated site 1 m", 1]];

for (const [label, radius] of ANCHORS) {
  test(`R1/R3/R3b ${label}: ${TRIALS} seeded wings stay beside the defender, away from the anchor body`, t => {
    const rng = seeded(356 + radius);
    t.mock.method(Math, "random", rng);
    const anchor = { x: 1e9, y: -2e9, z: 3e9 };
    let crowded = 0, outOfBound = 0, backwards = 0, tooClose = 0, insideAnchor = 0;
    for (let trial = 0; trial < TRIALS; trial += 1) {
      const side = Math.random() * 2 - 1, phi = Math.random() * 2 * Math.PI, ring = Math.sqrt(1 - side * side);
      const dir = { x: ring * Math.cos(phi), y: side, z: ring * Math.sin(phi) };
      const defender = { x: anchor.x + dir.x * (radius + 8_000), y: anchor.y + dir.y * (radius + 8_000), z: anchor.z + dir.z * (radius + 8_000) };
      for (const wing of [0, 1, 2]) {
        const meters = 28_000 + wing * 4_000;
        const states = buildSpawnStatesBesideTarget(defender, anchor, 5, meters);
        assert.equal(states.length, 5);
        for (let a = 0; a < states.length; a += 1) for (let b = a + 1; b < states.length; b += 1) if (dist(states[a].position, states[b].position) < 800) crowded += 1;
        for (const s of states) {
          const d = dist(s.position, defender);
          if (d > meters + 2_000 || d < meters - 1_900) outOfBound += 1;
          if (d < 2_000) tooClose += 1;
          if (dist(s.position, anchor) < radius) insideAnchor += 1;
          if (radius > 1_000 && dot(sub(s.position, defender), sub(defender, anchor)) < 0) backwards += 1;
        }
      }
    }
    console.log(`ℹ ${label}: trials=${TRIALS}x3 wings x5 hulls; outOfBound=${outOfBound} backwards=${backwards} tooClose=${tooClose} insideAnchor=${insideAnchor} crowded=${crowded}`);
    assert.equal(outOfBound, 0, "every hull is within 28+4i km (+2 km) of the defender lead");
    assert.equal(backwards, 0, "dot(P-D, D-anchor) >= 0");
    assert.equal(tooClose, 0, "none within 2 km of the defender");
    assert.equal(insideAnchor, 0, "none inside the anchor body");
    assert.equal(crowded, 0, "no two hulls of a wing closer than 800 m");
  });
}

test("R1b wings keep >= 5 km apart when the earlier wing points are passed", t => {
  t.mock.method(Math, "random", seeded(3560));
  const anchor = { x: 0, y: 0, z: 0 }, defender = { x: 50_000, y: 0, z: 0 };
  let tooNear = 0;
  for (let trial = 0; trial < TRIALS; trial += 1) {
    const placed = [];
    for (const wing of [0, 1, 2]) {
      const states = buildSpawnStatesBesideTarget(defender, anchor, 1, 28_000 + wing * 4_000,
        { avoid: placed, minSeparationMeters: 6_000 });
      for (const other of placed) if (dist(states[0].position, other) < 5_000) tooNear += 1;
      placed.push(states[0].position);
    }
  }
  console.log(`ℹ R1b: pairs closer than 5 km = ${tooNear} of ${TRIALS * 3}`);
  assert.equal(tooNear, 0);
});

test("R3 target within 1 km of the anchor centre: any bearing, bound still holds", t => {
  t.mock.method(Math, "random", seeded(77));
  const seen = { pos: 0, neg: 0 };
  for (let trial = 0; trial < 200; trial += 1) {
    const [s] = buildSpawnStatesBesideTarget({ x: 100, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, 1, 28_000);
    assert.ok(Math.abs(dist(s.position, { x: 100, y: 0, z: 0 }) - 28_000) <= 2_000);
    if (s.position.x >= 100) seen.pos += 1; else seen.neg += 1;
  }
  assert.ok(seen.pos > 20 && seen.neg > 20, JSON.stringify(seen));
});

test("R7 no target point -> null (caller keeps the anchor placement)", () => {
  assert.equal(buildSpawnStatesBesideTarget(null, { x: 0, y: 0, z: 0 }, 2, 28_000), null);
  assert.equal(buildSpawnStatesBesideTarget({ x: 1, y: NaN, z: 0 }, { x: 0, y: 0, z: 0 }, 2, 28_000), null);
});
