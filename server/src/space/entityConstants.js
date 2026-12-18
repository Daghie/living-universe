"use strict";

// Canonical entity-type values carried on entity.npcEntityType / profile
// entityType records and compared across the NPC, combat, security, bounty and
// destiny paths.
//
// Scope note: several unrelated namespaces spell one of these values the same
// way — the /concord chat command token, the insurance CONCORD loss reason, the
// gate-skin material race hint, and the CONCORD hardware family. Those are
// distinct concepts that merely share a spelling and deliberately do NOT use
// these constants, so renaming an entity type here cannot silently change them.
const ENTITY_TYPE = Object.freeze({
  NPC: "npc",
  CONCORD: "concord",
  PLAYER: "player",
  // Target-class lists (autoAggroTargetClasses, npcControlState's allowed set)
  // draw from this same namespace and include drones.
  DRONE: "drone",
});

const CONCORD_RESPONSE_SPAWN_GROUP_ID = "concord_crimewatch_response";

// Which NPC actor kind an entity is, or null if it is not an NPC at all.
//
// Reading npcEntityType is the whole of the NPC half of crimewatch's
// getEntityActorKind, and it is pure -- deciding that something IS a player
// needs a character lookup, and therefore the gameStore, which is why the two
// halves live apart. Anything that only needs "is this an NPC" should call this
// and stay out of that require graph.
function resolveNpcActorKind(entity) {
  if (!entity) {
    return null;
  }
  const npcEntityType = String(
    entity.npcEntityType ||
    entity.entityType ||
    "",
  ).trim().toLowerCase();
  if (npcEntityType === ENTITY_TYPE.CONCORD) {
    return ENTITY_TYPE.CONCORD;
  }
  return npcEntityType ? ENTITY_TYPE.NPC : null;
}

module.exports = {
  CONCORD_RESPONSE_SPAWN_GROUP_ID,
  ENTITY_TYPE,
  resolveNpcActorKind,
};
