"use strict";
// /gatejumpin hulls must not fight back (Installer run 20261029-171912: a Sansha's Minion locked the
// player at t+11 and broke the jump cloak): they are made passive BEFORE they jump in.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const spaceRuntime = require("../src/space/runtime");
const npcService = require("../src/space/npc");
const npcEngagementPolicy = require("../src/space/npc/npcEngagementPolicy");
const gateTravel = require("../src/_secondary/livingGateTravel");
const { handleGateJumpInCommand } = require("../src/services/chat/commands/npcCommands");

test("/gatejumpin makes the spawned hulls passive before they jump in", (t) => {
  const calls = [];
  const gate = { itemID: 50001, kind: "stargate", position: { x: 0, y: 0, z: 0 }, itemName: "Gate" };
  const scene = { staticEntities: [gate], getShipEntityForSession: () => ({ position: { x: 100, y: 0, z: 0 } }) };
  t.mock.method(spaceRuntime, "getSceneForSession", () => scene);
  t.mock.method(npcService.runtime, "spawnBatchForSession", () => ({ success: true,
    data: { spawned: [{ entity: { itemID: 7 } }, { entity: { itemID: 8 } }] } }));
  t.mock.method(npcService, "setBehaviorOverrides", (id, overrides) => { calls.push(["passive", id, overrides]); return { success: true }; });
  t.mock.method(gateTravel, "createLivingGateTravel", () => ({
    jumpIn: ({ entityIDs }) => { calls.push(["jumpIn", [...entityIDs]]); return { placed: entityIDs.map((entityID) => ({ entityID })), cloakUntilMs: 1 }; },
  }));
  const result = handleGateJumpInCommand({}, "2", null, { emitChatFeedback: false });
  assert.equal(result.success, true, result.message);
  assert.deepEqual(calls.map((call) => call[0]), ["passive", "passive", "jumpIn"], "passive first, then the jump-in");
  assert.deepEqual(calls.slice(0, 2).map((call) => call[1]), [7, 8]);
  assert.deepEqual(calls[0][2], npcEngagementPolicy.getPassiveOverrides());
  assert.deepEqual(calls[2][1], [7, 8]);
});
