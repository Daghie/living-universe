"use strict";

// LU C50b: the NPC miners whose ore is left to the background save: no journal and no waiting
// save per laser cycle. Every other miner, and every kind not on the list, mines the exact way.
// `transient` is required: a hull that is saved itself goes through a safe return at start, which
// refuses a hold that is behind the ore ledger (ambientTraffic/miningSafeReturns.js).
// An op of a player's corporation and a hired contract stay exact (their pay reads the journal).
// EVEJS_NPC_ORE_BATCH=0 turns this off (support switch, no player setting).
const BATCHED_KINDS = new Set(["livingUniverse", "player_corp_idle", "allianceAi", "liveEvent",
  "startup_industrial_crew"]);

function isBatchedOreShip(entity, effectState = null) {
  return process.env.EVEJS_NPC_ORE_BATCH !== "0" &&
    entity?.nativeNpc === true && entity.transient === true &&
    BATCHED_KINDS.has(entity.operatorKind) &&
    !effectState?.corpPaidMining && !entity.corpIssuedMiningHull;
}

module.exports = { isBatchedOreShip };
