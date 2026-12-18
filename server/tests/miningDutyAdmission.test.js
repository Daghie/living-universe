require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const { hasOtherOreOperation, resolveMiningAnchor, holdDeparture } = require("../src/space/npc/ambientTraffic/livingMiningDuty");
const world = require("./helpers/livingWorld");

test("an existing world's second ore fleet waits at the dock for the same site", () => {
  const runtime = createLivingUniverseRuntime({ log: { warn() {}, info() {} } });
  const waiting = world.flight("waiting", [], { phase: "docked", nextTransitionAtMs: 1 });
  const working = world.flight("working", [], { phase: "duty", resourceFamily: "ore" });
  const route = { kind: "duty", systemID: working.currentSystemID, dutyAnchorID: 88 };
  working.miningManifest = { systemID: route.systemID, beltID: route.dutyAnchorID, resourceFamily: "ore" };
  world.installUniverse({ runtime, flights: [waiting, working] });
  runtime.machines.tickVirtual({ scenes: new Map() }, route, waiting, 1000);
  assert.equal(waiting.phase, "docked");
  assert.equal(waiting.lastTransitionReason, "waiting-for-ore-system");
  assert.equal(waiting.nextTransitionAtMs, 16000);
  assert.equal(holdDeparture({ working, waiting }, waiting, 1000, { kind: "network" }), false,
    "a relocating miner must be allowed to leave an occupied system");
  working.phase = "docked";
  assert.equal(hasOtherOreOperation({ working, waiting }, waiting), false);
});

test("ice and gas neither block ore nor wait on it", () => {
  const ore = world.flight("ore", [], { phase: "duty", resourceFamily: "ore" });
  for (const family of ["ice", "gas"]) {
    const other = world.flight(family, [], { phase: "duty", resourceFamily: family });
    assert.equal(hasOtherOreOperation({ ore, other }, ore), false);
    assert.equal(hasOtherOreOperation({ ore, other }, other), false);
  }
});

test("landing chooses a live compatible rock in the assigned belt", () => {
  const belt = { itemID: 1, radius: 50000, position: { x: 0, y: 0, z: 0 } };
  const rocks = [2, 3, 4, 5].map(itemID => ({ itemID, beltID: itemID === 2 ? 9 : 1,
    position: { x: itemID * 100, y: 0, z: 0 } }));
  const mining = { getMineableState: (_scene, id) => ({ remainingQuantity: id === 3 ? 0 : 100,
    yieldKind: id === 4 ? "ice" : "ore" }) };
  assert.equal(resolveMiningAnchor({ staticEntities: rocks }, belt, {}, mining), rocks[3]);
  assert.equal(resolveMiningAnchor({ staticEntities: [] }, belt, {}, mining).radius, 0);
});
