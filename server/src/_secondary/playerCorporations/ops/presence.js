"use strict";

// Whether a real player of a corp is in space in a system: a session in the
// system's scene, flying (an undocked ship), whose character is a player of
// the corp and not one of its NPC members. A player controlling a structure
// is not flying: the EveJS server then puts the structure's ID in
// `_space.shipID` and marks `_space.observerKind` as "structure". What the CEO's op mail asks when
// an op stops working (lib/ops/opMail).

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// scene: eve.js's scene for the system ({ sessions: Map }), or null.
// playerCharacterIDs: the characters in the corp. isNpcMember(characterID).
function playerInSpace({ scene, playerCharacterIDs, isNpcMember = () => false }) {
  if (!scene || !(scene.sessions instanceof Map) || scene.sessions.size === 0) return false;
  const corpPlayers = new Set((playerCharacterIDs || []).map((id) => toPositiveInt(id, 0)).filter(Boolean));
  for (const session of scene.sessions.values()) {
    const characterID = toPositiveInt(session && (session.characterID || session.charid), 0);
    if (!characterID || !corpPlayers.has(characterID) || isNpcMember(characterID)) continue;
    const space = session._space;
    if (space && space.observerKind === "structure") continue;
    if (toPositiveInt(space && space.shipID, 0)) return true;
  }
  return false;
}

module.exports = { playerInSpace };
