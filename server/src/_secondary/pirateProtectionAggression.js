"use strict";

// The live victim witnesses actual aggression; an unwitnessed loss still cannot
// invent an attacker or its strength. Evidence stays on the existing bounded,
// persisted flight reports, with no per-hit world scan or separate cache.
const MAX_ATTACKERS = 64;

function createPirateProtectionAggression(d) {
  return function aggression(target, attacker, now) {
    if (!d.enabled() || !target?.livingUniverseFlightID || !attacker?.itemID) return false;
    const state = d.state(), flight = state?.flights[target.livingUniverseFlightID];
    const actor = state?.actors[target.livingUniverseActorID];
    const systemID = Number(target.systemID), attackerID = Number(attacker.itemID);
    // Pirate and empire worker corporations alike (#329, owner rule 27 Oct).
    const factionID = d.factionID(flight?.homeCorporationID);
    if (!flight?.materialized || flight.phase === "docked" || flight.encounterID ||
        !actor || !["miner", "hauler"].includes(actor.role) ||
        actor.flightID !== flight.flightID || !flight.actorIDs?.includes(actor.actorID) ||
        Number(actor.liveEntityID) !== Number(target.itemID) ||
        Number(actor.lastRecordedLossEntityID) === Number(target.itemID) ||
        Number(actor.corporationID) !== Number(flight.homeCorporationID) ||
        !factionID || Number(actor.factionID) !== factionID ||
        !systemID || systemID !== Number(flight.currentSystemID) ||
        !Number.isSafeInteger(attackerID) || attackerID <= 0 || attackerID === Number(target.itemID)) return false;
    const attackerActor = state.actors[attacker.livingUniverseActorID];
    const attackerFaction = attackerActor && Number(attackerActor.liveEntityID) === attackerID
      ? Number(attackerActor.factionID) : Number(attacker.warFactionID || attacker.factionID);
    if (attackerFaction === factionID) return false;

    const id = `aggression:${flight.flightID}:${systemID}`;
    const previous = flight.securityReports?.find(r => r.id === id && now < r.expiresAtMs);
    const attackers = previous?.attackerEntityIDs || [];
    if (attackers.includes(attackerID) || attackers.length >= MAX_ATTACKERS) return false;
    // One hull lookup per new attacker serves both its mass and its class.
    const type = d.itemType(attacker.typeID);
    // A caller that only knows the attacker's mass (calls.report with `mass`) names it directly.
    const mass = Number(attacker.mass) > 0 ? Number(attacker.mass) : Number(type?.mass);
    const strength = (previous?.strength || 0) + (mass > 0 ? Math.sqrt(mass / 1_000_000) : 0);
    // The class the response is sized against: the highest attacker so far (owner choice, 28 Oct).
    const attackerClass = d.attackerClass ? d.highestClass([previous?.attackerClass, d.attackerClass(attacker, type)]) : null;
    // New attackers enrich one call without extending it. Repeated hits neither
    // rewrite the row nor repeat hull measurements. Expiry admits a fresh call.
    // The anchor the victim flew to when first shot is the attack spot (#329).
    return d.report(flight, { id, source: "witness", systemID, strength,
      anchorID: previous ? previous.anchorID : d.anchor?.(flight),
      attackerEntityIDs: [...attackers, attackerID], replace: Boolean(previous),
      ...(attackerClass ? { attackerClass } : {}),
      lifetimeMs: previous ? previous.expiresAtMs - now : d.lifetimeMs }, now);
  };
}

module.exports = { createPirateProtectionAggression };
