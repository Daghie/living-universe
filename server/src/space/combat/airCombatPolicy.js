"use strict";

// Read-only combat policy. The tutorial owner commits all lesson/death intent: a pilot's AIR ship
// or capsule that dies with an accepted durable death plan dies by that plan.
const characters = require("../../services/character/characterState");
function deathReceipt(scene, entity) {
  const record = characters.getCharacterRecord(Number(entity?.ownerID));
  if (record?.shipID !== entity?.itemID) return null;
  return Object.values(record.authoredAirTutorial?.encounter?.combat?.deaths || {}).find(entry => entry.status === "accepted" && entry.plan.shipRecord.itemID === entity.itemID && entry.plan.shipRecord.ownerID === entity.ownerID && entry.sceneKey === scene?.sceneKey)?.plan || null;
}
module.exports = { deathReceipt };
