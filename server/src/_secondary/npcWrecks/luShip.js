"use strict";

// Is this native hull one of Living Universe's own ships (faction and pirate pilots, corp members,
// hired crews, alliance fleets)? Everything else is a stock NPC and drops exactly what stock EveJS
// drops. The wreck add-on (luNpcWrecks.js) and the loot add-on (luNpcLoot.js) both ask here.

const LU_OPERATOR_KINDS = new Set([
  "livingUniverse",
  "living_universe", // the same pilots as owners of a managed mining fleet
  "livingSalvageRecovery",
  "ambientTraffic",
  "allianceAi",
  "liveEvent",
  "industrial_hireling",
  "player_corp_op",
  "player_corp_idle",
  "player_corp_haul",
  "player_corp_flight",
  "player_corp_combat_view",
]);
// The Imperial Procession flies without a pilot or an operator kind.
const LU_PROFILE_PREFIXES = ["imperial_procession_"];

function carriesLuMark(row) {
  return Boolean(row) && (
    Boolean(row.livingUniverseActorID) ||
    Boolean(row.livingUniverseFlightID) ||
    row.livingUniversePirate === true ||
    Boolean(row.capsuleerOwnerKind) ||
    Number(row.npcPilotCharacterID) > 0 ||
    LU_OPERATOR_KINDS.has(String(row.operatorKind || "")) ||
    LU_PROFILE_PREFIXES.some((prefix) => String(row.profileID || "").startsWith(prefix))
  );
}

function isLuShip(shipEntity, nativeEntityRecord = null) {
  return carriesLuMark(shipEntity) || carriesLuMark(nativeEntityRecord);
}

module.exports = { LU_OPERATOR_KINDS, isLuShip };
