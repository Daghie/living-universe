"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

test("accepted orders have distinct IDs; refusals preserve the standing order", { skip }, () => {
  const engine = require("../src/modApi");
  void engine.space; // Match server boot: the runtime owns NPC service initialization.
  const registry = require("../src/space/npc/npcRegistry");
  const controller = registry.registerController({ entityID: 900009001, systemID: 30000142 });
  try {
    const first = engine.npcService.issueManualOrder(controller.entityID, { type: "stop", orderID: "forged" });
    assert.equal(first.success, true);
    assert.equal(controller.manualOrder.orderID, first.orderID);
    assert.notEqual(first.orderID, "forged");
    const refused = engine.npcService.issueManualOrder(controller.entityID, { type: "typo" });
    assert.equal(refused.success, false);
    assert.equal(controller.manualOrder.orderID, first.orderID);
    const second = engine.npcService.issueManualOrder(controller.entityID, { type: "stop" });
    assert.notEqual(second.orderID, first.orderID);
    assert.equal(controller.manualOrder.orderID, second.orderID);
    engine.npcService.clearManualOrder(controller.entityID);
    assert.equal(controller.manualOrder, null);
    const resumed = engine.npcService.issueManualOrder(controller.entityID, null);
    assert.equal(resumed.success, true);
    assert.notEqual(resumed.orderID, second.orderID);
    assert.equal(controller.manualOrder, null);
  } finally {
    registry.unregisterController(controller.entityID);
  }
  assert.equal(engine.npcService.issueManualOrder(controller.entityID, { type: "stop" }).success, false);
});

test("commands report refusals, successful queries and unknown commands explicitly", { skip }, async () => {
  const chat = require("../src/modApi").chatCommands;
  // EVE.js 0.12.9 widened the contract: a handler may be async, and /npcclear
  // is the first one that is. Settling here is the assertion that a promise
  // still resolves to the same {handled, success} shape a sync handler returns.
  for (const command of ["/npc nonsense", "/npc 999999", "/solar", "/npcclear radius 20"]) {
    const result = await chat.executeChatCommand({}, command, null, {});
    assert.equal(result.handled, true, command);
    assert.equal(result.success, false, command);
  }
  // Port 261223.2: these answers are stock's own. They do not say whether they did it or refused (no success flag).
  for (const [command, message] of [
    ["/does-not-exist", /^Unknown command: \/does-not-exist\. Use \/help\./],
    ["/iteminfo 0", /^Usage: \/item <itemID>$/],
    ["/session", /^No active character session\.$/],
    ["/hangar", /^No active character session\.$/],
    ["/help", /^Commands:.*\/help/],
  ]) {
    const result = await chat.executeChatCommand({}, command, null, {});
    assert.equal(result.handled, true, command);
    assert.equal("success" in result, false, command);
    assert.match(result.message, message, command);
  }
  assert.deepEqual(chat.executeChatCommand({}, "ordinary chat", null, {}), { handled: false });
});

test("all six owner events fire with gates off and isolate a throwing listener", { skip }, () => {
  const runtime = require("../src/space/runtime");
  const { host, POINTS } = require("../src/extensions");
  const seen = new Map();
  host.reset();
  for (const point of Object.values(POINTS)) {
    host.onNotify(point, () => { throw new Error("test listener failure"); });
    host.onNotify(point, (a, b, c) => { seen.set(point, [a, b, c]); });
  }
  try {
    const session = { clientID: "mod-api-attach", characterID: 0, solarsystemid: 30000142 };
    runtime.attachSession(session,
      { itemID: 900009010, typeID: 670, spaceState: { position: { x: 0, y: 0, z: 0 } } },
      { systemID: 30000142, reconcileUniverseSites: false, broadcast: false });
    assert.equal(seen.get(POINTS.SPACE_SCENE_OBSERVED)[1], session);
    const scene = runtime.ensureScene(30000142);
    const entity = { itemID: 900009011, typeID: 670, kind: "ship", ownerID: 0,
      position: { x: 0, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, mode: "STOP" };
    scene.spawnDynamicEntity(entity, { broadcast: false });
    const destroyed = runtime._testing.destroyCombatEntityForTesting(scene, entity, { destructionNowMs: 1 });
    assert.equal(destroyed.success, true);
    assert.equal(seen.get(POINTS.SPACE_ENTITY_DESTROYED)[1], entity);
    seen.delete(POINTS.SPACE_ENTITY_DESTROYED);
    assert.equal(runtime._testing.destroyCombatEntityForTesting(null, null).success, false);
    assert.equal(seen.has(POINTS.SPACE_ENTITY_DESTROYED), false);
    runtime.detachSession({ clientID: "mod-api-detach", characterID: 0, _space: { systemID: 1, shipID: 0 } });
    assert.ok(seen.has(POINTS.SPACE_SESSION_DETACHING));
    const empty = runtime.ensureScene(30000144);
    runtime.disembarkSession({ clientID: "mod-api-empty", characterID: 0, _space: { systemID: empty.systemID, shipID: 0 } }, {});
    assert.equal(seen.get(POINTS.SPACE_SCENE_UNOBSERVED)[0], empty);
    runtime.tick();
    for (const point of [POINTS.SPACE_TICK_AMBIENT, POINTS.SPACE_TICK_TELEMETRY]) {
      assert.equal(seen.get(point)[0], runtime);
      assert.equal(typeof seen.get(point)[1], "number");
    }
  } finally {
    host.reset();
  }
});
