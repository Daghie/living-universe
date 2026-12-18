"use strict";
require("./helpers/isolatedGameStore");

// A stood-down hired crew whose hulls capsuleer recovery refused to remove
// stayed in space with nothing tracking it, and its next order spawned the
// same pilots a second time.
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/_secondary/capsuleerRecovery/nativeOwners");
const { _testing } = require("../src/services/mining/miningNpcOperations");

function adopt(itemID, operatorKind) {
  const ship = { itemID };
  const scene = { getEntityByID: (entityID) => (entityID === itemID ? ship : null) };
  _testing.adoptManagedPilotIdentity(scene, [itemID], {
    operatorKind,
    livingUniverseActorID: `actor_${itemID}`,
    pilotIdentity: { characterID: 90000001, characterName: "Crew Pilot" },
  });
  return ship;
}

test("a hired crew pilot is removed without a capsuleer owner", () => {
  const crewShip = adopt(8, "industrial_hireling");
  assert.equal(crewShip.livingUniverseActorID, "actor_8");
  assert.equal(crewShip.capsuleerOwnerKind, "industrialHirelings");
  assert.deepEqual(owners.beforeRemove(crewShip, {}), { success: true });
});

test("an LU mining flight pilot keeps capsuleer recovery: removal still needs its owner", () => {
  const luShip = adopt(9, "living_universe");
  assert.equal(luShip.capsuleerOwnerKind, undefined);
  assert.deepEqual(
    owners.beforeRemove(luShip, {}),
    { success: false, errorMsg: "CAPSULEER_SAFE_RETURN_OWNER_REQUIRED" },
  );
});
