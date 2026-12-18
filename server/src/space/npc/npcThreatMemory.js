"use strict";

const path = require("path");
const { getNpcCombatPort } = require(path.join(__dirname, "./npcScenePort"));

// Combat memory belongs to this live controller, never a saved hull or a reused ID.
const memories = new WeakMap();
const MEMORY_MS = 60_000;
const MAX_ATTACKERS = 64;
const SWITCH_RATIO = 1.2;
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0
  ? Number(value) : 0;

// The last projection this module has already accounted for, so a projection it wrote itself
// is never folded back in as a second attacker -- a drone's hit keys on the launching hull
// while the projection names the drone.
const projections = new WeakMap();

function projected(controller, targetID, ownerID, lastAtMs) {
  projections.set(controller, { targetID, ownerID, lastAtMs });
}

// A controller restored from the store, or one a test or a verify script stamped by hand,
// carries the single-aggressor projection and no list. Folding it in here is what makes this
// memory the only store a reader has to consult: there is no second answer to fall back to,
// so there is no branch choosing between them.
function adopt(controller) {
  const entries = memories.get(controller) || null;
  const targetID = positive(controller.lastAggressorID);
  const lastAtMs = Number(controller.lastAggressedAtMs);
  if (!targetID || !Number.isFinite(lastAtMs) || lastAtMs <= 0) return entries;
  const ownerID = positive(controller.lastAggressorOwnerID);
  const seen = projections.get(controller);
  if (seen && seen.targetID === targetID && seen.ownerID === ownerID &&
      seen.lastAtMs === lastAtMs) return entries;
  projected(controller, targetID, ownerID, lastAtMs);
  const adopted = entries || new Map();
  if (!entries) memories.set(controller, adopted);
  const entry = adopted.get(targetID);
  if (entry) {
    entry.ownerID = ownerID || entry.ownerID;
    entry.lastAtMs = Math.max(entry.lastAtMs, lastAtMs);
  } else {
    adopted.set(targetID, { targetID, ownerID, damageDone: 0, lastAtMs });
  }
  return adopted;
}

function read(controller, nowMs) {
  return controller ? adopt(controller) : null;
}

// Readers never delete. Alliance defence reads on wall time while the combat loop writes on
// scene time, and a reader that pruned would drop a live threat out from under the other
// clock. `note` is the only place an entry leaves the map.
function live(controller, nowMs) {
  const entries = read(controller, nowMs);
  if (!entries) return [];
  const out = [];
  for (const entry of entries.values()) {
    const age = nowMs - entry.lastAtMs;
    if (age >= 0 && age <= MEMORY_MS) out.push(entry);
  }
  return out.sort((a, b) => b.damageDone - a.damageDone || b.lastAtMs - a.lastAtMs ||
    a.targetID - b.targetID);
}

function note(controller, attackerID, nowMs, options = {}) {
  attackerID = positive(attackerID);
  if (!controller || !attackerID || !Number.isFinite(nowMs)) return;
  let entries = read(controller, nowMs);
  if (!entries) memories.set(controller, entries = new Map());
  for (const [key, entry] of entries) {
    if (nowMs - entry.lastAtMs > MEMORY_MS) entries.delete(key);
  }
  const targetID = positive(options.sourceShipID) || attackerID;
  let entry = entries.get(targetID);
  if (!entry) {
    entry = { targetID, ownerID: positive(options.attackerOwnerID), damageDone: 0,
      lastAtMs: nowMs };
    entries.set(targetID, entry);
  }
  entry.ownerID = positive(options.attackerOwnerID) || entry.ownerID;
  entry.lastAtMs = Math.max(entry.lastAtMs, nowMs);
  const damage = Number(options.damageDone);
  if (Number.isFinite(damage) && damage > 0) entry.damageDone += damage;
  if (entries.size > MAX_ATTACKERS) {
    // A stream of token hits must not evict the ship doing the damage.
    const weakest = [...entries.values()].sort((a, b) =>
      a.damageDone - b.damageDone || a.lastAtMs - b.lastAtMs || b.targetID - a.targetID)[0];
    entries.delete(weakest.targetID);
  }
}

function ownerID(entity) {
  return positive(entity?.session?.characterID || entity?.pilotCharacterID ||
    entity?.characterID || entity?.npcPilotCharacterID ||
    (["drone", "fighter"].includes(entity?.kind)
      ? entity.controllerOwnerID || entity.ownerID : 0));
}

function sourceShipID(entity) {
  return ["drone", "fighter"].includes(entity?.kind)
    ? positive(entity.controllerID || entity.launcherID || entity.sourceShipID) : 0;
}

// An aggression event, as opposed to the damage ledger above: a caller that knows both who
// shot and on which clock. It is the only writer of the single-aggressor projection, so the
// projection can never disagree with the list, and the store and the handful of consumers
// that genuinely want one attacker keep reading the field they always read.
function noteAggression(controller, attackerID, nowMs, options = {}) {
  attackerID = positive(attackerID);
  if (!controller || !attackerID || !Number.isFinite(nowMs)) return;
  note(controller, attackerID, nowMs, options);
  const attackerOwnerID = positive(options.attackerOwnerID);
  if (nowMs >= Number(controller.lastAggressedAtMs || 0)) {
    controller.lastAggressorID = attackerID;
    controller.lastAggressorOwnerID = attackerOwnerID || positive(controller.lastAggressorOwnerID);
  }
  controller.lastAggressedAtMs = Math.max(Number(controller.lastAggressedAtMs) || 0, nowMs);
  projected(controller, positive(controller.lastAggressorID),
    positive(controller.lastAggressorOwnerID), Number(controller.lastAggressedAtMs));
}

function has(controller) { return Boolean(read(controller)); }
function clear(controller) { memories.delete(controller); projections.delete(controller); }

// Is anybody shooting this hull right now, whoever it is.
function active(controller, nowMs) { return live(controller, nowMs).length > 0; }

// The whole threat list, the ship doing the most damage first. What a defence fleet or an
// escort wants: it answers the hull actually killing the thing it is protecting, and falls
// down the list when that one is off grid.
function threats(controller, nowMs) { return live(controller, nowMs); }

// The one attacker that shot most recently, for the callers that can only carry one.
function lastAggressor(controller, nowMs) {
  let latest = null;
  for (const entry of live(controller, nowMs)) {
    if (!latest || entry.lastAtMs > latest.lastAtMs) latest = entry;
  }
  return latest;
}

function matches(controller, target, nowMs) {
  const pilotID = ownerID(target);
  return live(controller, nowMs).some(entry => entry.targetID === positive(target?.itemID) ||
    (pilotID > 0 && pilotID === entry.ownerID));
}

function select(controller, scene, nowMs, eligible) {
  const entries = live(controller, nowMs);
  if (!entries.length) return null;
  // Resolved once: this walks every hull on grid once per ranking, and per-think
  // on the targeting path, so the lookup does not belong inside either loop.
  const port = getNpcCombatPort(scene);
  const candidates = new Map();
  let ownerTargets;
  const findOwnerTarget = pilotID => {
    if (!ownerTargets) {
      ownerTargets = new Map();
      const wanted = new Set(entries.map(entry => entry.ownerID));
      for (const candidate of port.entities()) {
        const candidateOwner = ownerID(candidate);
        if (candidate.kind !== "ship" || !candidateOwner || !wanted.has(candidateOwner) ||
            !eligible(candidate)) continue;
        const previous = ownerTargets.get(candidateOwner);
        if (!previous || candidate.itemID < previous.itemID) ownerTargets.set(candidateOwner, candidate);
      }
    }
    return ownerTargets.get(pilotID) || null;
  };
  for (const entry of entries) {
    let target = port.entity(entry.targetID);
    if (!target || !eligible(target)) {
      target = entry.ownerID > 0 ? findOwnerTarget(entry.ownerID) : null;
    }
    if (!target) continue;
    const current = candidates.get(target.itemID);
    if (current) current.damageDone += entry.damageDone;
    else candidates.set(target.itemID, { target, damageDone: entry.damageDone });
  }
  const ranked = [...candidates.values()].sort((a, b) =>
    b.damageDone - a.damageDone || a.target.itemID - b.target.itemID);
  const best = ranked[0];
  if (!best) return null;
  const current = candidates.get(positive(controller.currentTargetID));
  if (current && best.damageDone <= current.damageDone * SWITCH_RATIO) return current;
  return best;
}

module.exports = { note, noteAggression, read, live, has, clear, active, threats, lastAggressor,
  matches, select, ownerID, sourceShipID, MEMORY_MS, MAX_ATTACKERS, SWITCH_RATIO };
