"use strict";

// The Carbon planner flies an assigned orbit plane.
//
// npcOrbitPlane.test.js pins how a plane rides an order down to scene.orbit;
// this pins what the destiny layer does with it. Two seams:
//
//   the orbit command stores the plane on the entity -- direction folded in,
//   normalized -- and a plain orbit clears a stale one
//
//   the Carbon orbit planner confines the hull to the assigned plane instead
//   of the plane it derives from the low bits of the itemID
//
// The stock client may solve NPC orbits locally from the itemID-derived
// plane. Whether the override reads smooth or rubber-bands on grid is a
// live-client question; these tests pin the server's half of the contract.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  createMovementSubwarpCommands,
} = require(path.join(
  repoRoot,
  "server/src/space/destiny/commands/subwarpCommands",
));

// ---------------------------------------------------------------------------
// The orbit command stores the plane
// ---------------------------------------------------------------------------

// Plain vector math, so the factory can run against entities on a workbench
// instead of a scene.
const vectorDeps = {
  addVectors: (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }),
  subtractVectors: (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }),
  scaleVector: (v, s) => ({ x: v.x * s, y: v.y * s, z: v.z * s }),
  crossProduct: (a, b) => ({
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }),
  cloneVector: (v, fallback) => {
    const source = v || fallback || { x: 0, y: 0, z: 0 };
    return {
      x: Number(source.x) || 0,
      y: Number(source.y) || 0,
      z: Number(source.z) || 0,
    };
  },
  normalizeVector: (v, fallback) => {
    const length = v ? Math.sqrt(v.x ** 2 + v.y ** 2 + v.z ** 2) : 0;
    if (!(length > 0.000000001)) {
      return fallback ? { ...fallback } : { x: 1, y: 0, z: 0 };
    }
    return { x: v.x / length, y: v.y / length, z: v.z / length };
  },
  buildPerpendicular: (v) =>
    Math.abs(v.x) < 0.9 ? { x: 0, y: -v.z, z: v.y } : { x: v.z, y: 0, z: -v.x },
  toFiniteNumber: (value, fallback) =>
    Number.isFinite(Number(value)) ? Number(value) : fallback,
  toInt: (value, fallback) => {
    const n = Math.trunc(Number(value));
    return Number.isFinite(n) ? n : fallback;
  },
  roundNumber: (value) => Math.round(Number(value) || 0),
  summarizeVector: (v) => v,
  DEFAULT_UP: { x: 0, y: 1, z: 0 },
  armMovementTrace: () => {},
  logMovementDebug: () => {},
  persistShipEntity: () => {},
  clearTrackingState: () => {},
};

const HULL_ID = 9_300_001;
const TARGET_ID = 9_300_002;
const PLANE = { x: 0, y: 2, z: 0 }; // deliberately unnormalized

function makeWorkbench() {
  const hull = {
    itemID: HULL_ID,
    kind: "ship",
    mode: "STOP",
    position: { x: 9_000, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    speedFraction: 1,
  };
  const target = {
    itemID: TARGET_ID,
    kind: "ship",
    position: { x: 0, y: 0, z: 0 },
  };
  const entities = new Map([[HULL_ID, hull], [TARGET_ID, target]]);
  const runtime = {
    getEntityByID: (entityID) => entities.get(Number(entityID)) || null,
    getCurrentSimTimeMs: () => 100_000,
    dispatchConfiguredSubwarpMovement: () => {},
    scheduleWatcherMovementAnchor: () => {},
    // 261028: a command's updates go to its Ball's Grid bubble history.
    queueBubbleHistory: () => {},
  };
  return { hull, target, runtime };
}

const commands = createMovementSubwarpCommands(vectorDeps);

test("an orbit with a plane stores it on the hull, unit length, direction folded in", () => {
  const { hull, runtime } = makeWorkbench();
  assert.equal(
    commands.orbitShipEntity(runtime, hull, TARGET_ID, 8_000, {
      orbitPlaneNormal: { ...PLANE },
      orbitDirection: -1,
    }),
    true,
  );
  assert.deepEqual(
    hull.orbitPlaneNormal,
    { x: 0, y: -1, z: 0 },
    "unit length, sign carrying the direction",
  );
});

// ---------------------------------------------------------------------------
// The Carbon planner flies the assigned plane
// ---------------------------------------------------------------------------

// 261028: Destiny moves on retail's Evolve, one integration per Ball per tick;
// the plane is read in evolve.js orbitalAxis().
const { evolve } = require(path.join(
  repoRoot,
  "server/src/space/destiny/simulation/evolve",
));

function makeSimShip(itemID, overrides = {}) {
  return {
    itemID,
    kind: "ship",
    mode: "STOP",
    position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    targetPoint: { x: 0, y: 0, z: 0 },
    targetEntityID: null,
    maxVelocity: 300,
    mass: 10_000_000,
    inertia: 1,
    radius: 100,
    speedFraction: 1,
    ...overrides,
  };
}

const SIM_TICKS = 20;

// An orbiter whose whole state lies in the target's XZ plane. Confined to an
// assigned plane normal of +/-Y, everything it does stays in XZ; on the stock
// itemID-derived plane it does not. Returns the largest |y| the orbiter's
// position or velocity reaches over SIM_TICKS Evolves.
function orbiterMaxOutOfPlane(orbiterOverrides = {}) {
  const anchor = makeSimShip(1001);
  const orbiter = makeSimShip(1002, {
    mode: "ORBIT",
    position: { x: 4_000, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 180 },
    targetEntityID: 1001,
    orbitDistance: 2_500,
    maxVelocity: 420,
    ...orbiterOverrides,
  });
  const balls = new Map([[1001, anchor], [1002, orbiter]]);
  let maxY = 0;
  for (let tick = 1; tick <= SIM_TICKS; tick += 1) {
    evolve({
      balls: [anchor, orbiter],
      currentTime: tick,
      endSimTimeMs: tick * 1000,
      getBall: (id) => balls.get(Number(id)) || null,
      isInDeadBubble: () => false,
    });
    maxY = Math.max(
      maxY,
      Math.abs(orbiter.position.y),
      Math.abs(orbiter.velocity.y),
    );
  }
  return maxY;
}

test("an assigned plane confines the orbit to that plane", () => {
  const maxY = orbiterMaxOutOfPlane({
    orbitPlaneNormal: { x: 0, y: 1, z: 0 },
  });
  assert.equal(maxY, 0, "nothing may pull the hull out of its plane");
});

test("without an assigned plane the stock itemID pick still flies", () => {
  const maxY = orbiterMaxOutOfPlane();
  assert.notEqual(
    maxY,
    0,
    "the itemID-derived plane is tilted; a hull on it leaves XZ immediately",
  );
});

test("a plain orbit clears a stale assigned plane", () => {
  const { hull, runtime } = makeWorkbench();
  commands.orbitShipEntity(runtime, hull, TARGET_ID, 8_000, {
    orbitPlaneNormal: { ...PLANE },
    orbitDirection: 1,
  });
  assert.ok(hull.orbitPlaneNormal, "the plane was stored");
  commands.orbitShipEntity(runtime, hull, TARGET_ID, 12_000, {});
  assert.equal(
    hull.orbitPlaneNormal,
    null,
    "an orbit that names no plane goes back to the stock pick",
  );
});
