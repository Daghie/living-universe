"use strict";

// The criminal flag of a Living Universe hull. An LU hull that activates an offensive module on an innocent
// player in high security is a criminal for 15 minutes, as a player would be: any player may shoot it without
// a Crimewatch consequence, and CONCORD answers it. Memory-only: nothing is saved, no client is told (an NPC
// has no Crimewatch state), a restart forgets it. Written and read by crimewatchState and by the NPC target
// admission (CONCORD may fight a flagged hull); not exposed to the pilot logic.
//
// Bound: one number per hull itemID, expired entries swept when the map passes SWEEP_AT and dropped on forget().
//
// Return fire: the players an LU hull acted on, kept for the limited-engagement length (5 min) so the victim
// may answer it without a criminal flag. At most MAX_VICTIMS players per hull (oldest dropped), hulls swept as above.

const CRIMINAL_TIMER_MS = 15 * 60_000;
const ENGAGEMENT_MS = 5 * 60_000;
const SWEEP_AT = 2_048;
const MAX_VICTIMS = 16;

const untilByItemID = new Map();
const victimsByItemID = new Map();
const attackersByItemID = new Map();

function itemIDOf(entity) {
  const id = Math.trunc(Number(entity && entity.itemID));
  return id > 0 ? id : 0;
}

function note(entity, nowMs) {
  const id = itemIDOf(entity);
  if (!id) return 0;
  const until = Number(nowMs) + CRIMINAL_TIMER_MS;
  if (untilByItemID.size >= SWEEP_AT && !untilByItemID.has(id)) {
    for (const [key, value] of untilByItemID) {
      if (value <= Number(nowMs)) untilByItemID.delete(key);
    }
  }
  untilByItemID.set(id, Math.max(untilByItemID.get(id) || 0, until));
  return untilByItemID.get(id);
}

// One bounded "character -> expiry" record per hull; the same shape serves both directions.
function noteCharacter(map, entity, characterID, nowMs) {
  const id = itemIDOf(entity);
  const characterKey = Math.trunc(Number(characterID));
  if (!id || !(characterKey > 0)) return;
  if (map.size >= SWEEP_AT && !map.has(id)) {
    for (const [key, characters] of map) {
      if (Math.max(...characters.values()) <= Number(nowMs)) map.delete(key);
    }
  }
  let characters = map.get(id);
  if (!characters) map.set(id, characters = new Map());
  characters.delete(characterKey);
  characters.set(characterKey, Number(nowMs) + ENGAGEMENT_MS);
  if (characters.size > MAX_VICTIMS) characters.delete(characters.keys().next().value);
}

function hasCharacter(map, entity, characterID, nowMs) {
  const characters = map.get(itemIDOf(entity));
  return Boolean(characters) && (characters.get(Math.trunc(Number(characterID))) || 0) > Number(nowMs);
}

function noteVictim(entity, characterID, nowMs) {
  noteCharacter(victimsByItemID, entity, characterID, nowMs);
}

function aggressedCharacter(entity, characterID, nowMs = Date.now()) {
  return hasCharacter(victimsByItemID, entity, characterID, nowMs);
}

// The mirror: a player acted on this hull. The hull may answer that player for the engagement window
// (limited engagement) without becoming a criminal.
function noteAttacker(entity, characterID, nowMs) {
  noteCharacter(attackersByItemID, entity, characterID, nowMs);
}

function wasAttackedBy(entity, characterID, nowMs = Date.now()) {
  return hasCharacter(attackersByItemID, entity, characterID, nowMs);
}

function criminalUntil(entity) {
  return untilByItemID.get(itemIDOf(entity)) || 0;
}

function isCriminal(entity, nowMs = Date.now()) {
  return criminalUntil(entity) > Number(nowMs);
}

function forget(entity) {
  untilByItemID.delete(itemIDOf(entity));
  victimsByItemID.delete(itemIDOf(entity));
  attackersByItemID.delete(itemIDOf(entity));
}

function size() {
  return untilByItemID.size;
}

function resetForTests() {
  untilByItemID.clear();
  victimsByItemID.clear();
  attackersByItemID.clear();
}

module.exports = {
  CRIMINAL_TIMER_MS,
  ENGAGEMENT_MS,
  MAX_VICTIMS,
  SWEEP_AT,
  aggressedCharacter,
  criminalUntil,
  forget,
  isCriminal,
  note,
  noteAttacker,
  noteVictim,
  resetForTests,
  size,
  wasAttackedBy,
};
