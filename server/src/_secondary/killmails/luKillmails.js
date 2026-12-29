"use strict";

// Living Universe's side of a killmail. space/combat/killmailTracker.js is stock's and asks here who
// the simulated pilots on it are. Ordinary NPCs stay nameless, as in stock.

const npcThreatMemory = require("../../space/npc/npcThreatMemory");
const { getControllerByEntityID } = require("../../space/npc/npcRegistry");

const positiveInt = (value, fallback) => {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
};

// The living pilot flying this hull, or null. Keyed on livingUniverseFlightID, which only living
// flights carry: hired and mining crews reuse livingUniverseActorID, and their losses are not a
// player's kills. As a victim the pilot is named, so the kill reaches the killer's combat log. As an
// attacker the ID stays server-side (the LU Monitor reads it): bounties, kill rights and standings
// never see it.
function livingPilotID(entity) {
  return entity && entity.livingUniverseFlightID ? positiveInt(entity.npcPilotCharacterID, null) : null;
}

// Read off the killer itself: two LU pilots of one corporation, hull and weapon share a ledger row,
// which keeps the first pilot's ID.
function finalBlowFields(finalIdentity) {
  const pilotID = positiveInt(finalIdentity && finalIdentity.livingPilotCharacterID, 0);
  return pilotID ? { finalLivingPilotCharacterID: pilotID } : {};
}

// basePrice is the price of one portion (ore, ammunition: 100 or more); a killmail counts units.
function unitPrice(type) {
  return (Number(type && type.basePrice) || 0) / Math.max(1, Math.trunc(Number(type && type.portionSize) || 1));
}

// Damage is remembered by the NPC that took it (who to shoot back at).
function noteDamage(attackerEntity, targetEntity, damageDone, whenMs) {
  npcThreatMemory.note(getControllerByEntityID(targetEntity.itemID), attackerEntity?.itemID, whenMs, {
    damageDone,
    attackerOwnerID: npcThreatMemory.ownerID(attackerEntity),
    sourceShipID: npcThreatMemory.sourceShipID(attackerEntity),
  });
}

// A short-lived tool can have shut the store down before the pending killmail work is looked up;
// reading then would take the world's lock again and exit holding it.
function storeIsClosing() {
  return require("../../gameStore").isShutdownInProgress();
}

// The real player behind the final blow, by session; 0 for a simulated one. LU drones and fighters
// carry made-up character IDs, which must never collect standings.
function actingPlayerID(attackerEntity) {
  return require("../../services/character/factionHostilityRuntime")
    .resolveAttackerPlayerCharacterID(attackerEntity || null) || 0;
}

// After stock's standing loss. Best effort: the kill records in any case.
function noteNpcKill(targetEntity, attackerEntity, isNpcVictim, whenMs) {
  let playerID = 0;
  try { playerID = actingPlayerID(attackerEntity); } catch (_error) { return; }
  if (!(playerID > 0)) return;
  if (isNpcVictim) {
    try {
      // The victim faction's enemies like the killer a little more (setting-gated).
      require("../../services/character/factionKillStandingRuntime").recordNpcFactionStandingGains(
        targetEntity, playerID, { nowMs: whenMs, systemID: positiveInt(targetEntity.systemID, 0) });
    } catch (_error) { /* best effort */ }
  }
  if (targetEntity.livingUniverseActorID && targetEntity.livingUniverseFlightID) {
    try {
      // Stamped in Living Universe time by the ledger; whenMs is the scene's.
      require("../../space/npc/ambientTraffic/livingKillCreditLedger")
        .recordPlayerKillCredit(String(targetEntity.livingUniverseActorID), playerID);
    } catch (_error) { /* best effort */ }
  }
}

module.exports = { actingPlayerID, finalBlowFields, livingPilotID, noteDamage, noteNpcKill, storeIsClosing, unitPrice };
