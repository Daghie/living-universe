"use strict";
const GALLENTE = 500004;
const CALDARI = 500001;
const CAPTURE_MS = 15 * 60 * 1000;
const RADIUS = 30000;
const MAX_NPC_WAVES = 5;
const DELAYED_REPLACEMENT_REASON = "fw_capture_replacement";
const ISSUERS = Object.freeze({ [GALLENTE]: 1000181, [CALDARI]: 1000180 });
const SPAWN_FACTIONS = Object.freeze({
  gallente_fw_open: GALLENTE, caldari_fw_open: CALDARI,
});
const OPEN_POLICY = Object.freeze({
  factions: Object.freeze([CALDARI, GALLENTE]),
  captureMs: CAPTURE_MS,
  radius: RADIUS,
  npcWaves: MAX_NPC_WAVES,
  npcRespawnMs: 180_000,
  npcCount: 2,
  npcTypes: Object.freeze({ [CALDARI]: 32972, [GALLENTE]: 32973 }),
  lp: 30_000,
  capacity: 5,
  vp: 350,
});
function directionFor(faction, policy = OPEN_POLICY) {
  if (faction === policy.factions[0]) return -1;
  if (faction === policy.factions[1]) return 1;
  return 0;
}
function npcReplacementDelay(policy, npcFactionID, occupierID) {
  if (!occupierID || !policy.npcRespawnMsByRole) return policy.npcRespawnMs;
  return policy.npcRespawnMsByRole[npcFactionID === occupierID ? "occupier" : "opponent"];
}
function resolveNpcSlot(encounterKey, typeID, policy) {
  const match = /^fw-open:([1-9]\d*):(0|[1-9]\d*)$/.exec(encounterKey || "");
  if (!match || !policy) return null;
  const faction = Number(match[1]);
  const index = Number(match[2]);
  if (!directionFor(faction, policy) || !Number.isSafeInteger(index) ||
      index >= policy.npcCount || policy.npcTypes[faction] !== Number(typeID)) return null;
  return { key: `${faction}:${index}`, faction, index };
}
function advance(progress, faction, elapsedMs, policy = OPEN_POLICY) {
  const direction = directionFor(faction, policy);
  if (!direction) return progress;
  return Math.max(-policy.captureMs, Math.min(policy.captureMs, progress + direction * Math.max(0, elapsedMs)));
}
function reward(faction, system, count, policy = OPEN_POLICY, operationalState) {
  const base = faction === system.occupier && system.score === 0 ? 0 : policy.lp;
  const percent = policy.operationalLp ? ({ FL: 150, SL: 100, BL: 1 }[operationalState] ?? 100) : 100;
  return Math.floor(base * percent * Math.min(policy.capacity, count) / (100 * Math.max(1, count)));
}
module.exports={GALLENTE,CALDARI,CAPTURE_MS,RADIUS,MAX_NPC_WAVES,DELAYED_REPLACEMENT_REASON,ISSUERS,SPAWN_FACTIONS,OPEN_POLICY,directionFor,npcReplacementDelay,resolveNpcSlot,advance,reward};
