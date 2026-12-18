"use strict";

require("./helpers/testEnv")();
// Its scenes carry no world data (stock 261115.2 agent scenery reads dungeonAuthority).
require("./helpers/noAgentScenery").stubAgentScenery();
const test = require("node:test");
const assert = require("node:assert/strict");

const { __testing } = require("../src/space/npc/npcBehaviorLoop");
const registry = require("../src/space/npc/npcRegistry");

const SYSTEM_ID = 30000140;

function buildGrid() {
  const rat = {
    itemID: 9101,
    kind: "ship",
    npcEntityType: "npc",
    nativeNpc: true,
    mode: "STOP",
    position: { x: 0, y: 0, z: 0 },
    radius: 0,
  };
  const miner = {
    itemID: 9102,
    kind: "ship",
    npcEntityType: "npc",
    nativeNpc: true,
    npcRole: "miner",
    mode: "STOP",
    position: { x: 5_000, y: 0, z: 0 },
    radius: 0,
  };
  const scene = {
    systemID: SYSTEM_ID,
    dynamicEntities: new Map([[rat.itemID, rat], [miner.itemID, miner]]),
    getEntityByID: (entityID) =>
      [rat, miner].find((entity) => entity.itemID === Number(entityID)) || null,
    getCurrentSimTimeMs: () => 1_000,
  };
  return { scene, rat, miner };
}

// Authored pirate behaviour profiles enumerate only players and drones, which
// silently outranked every hostility rule: a rat that was allowed to shoot the
// crew never looked at it. The scan admits a declared-hostile pair regardless,
// without opening enumeration to NPCs at large.
test("a pirate finds a crew the player-only aggro classes would have hidden", () => {
  const { scene, rat, miner } = buildGrid();
  registry.registerController({ entityID: rat.itemID, systemID: SYSTEM_ID });
  registry.registerController({ entityID: miner.itemID, systemID: SYSTEM_ID });
  try {
    const options = { allowedTargetClasses: ["player", "drone"] };
    assert.equal(__testing.findNearestCombatTarget(scene, rat, 0, options), null);
    rat.warFactionID = 500010;
    assert.equal(__testing.findNearestCombatTarget(scene, rat, 0, options), miner);
    // An unrelated NPC on the same grid stays invisible to the same scan.
    delete miner.npcRole;
    assert.equal(__testing.findNearestCombatTarget(scene, rat, 0, options), null);
  } finally {
    registry.unregisterController(rat.itemID);
    registry.unregisterController(miner.itemID);
  }
});
