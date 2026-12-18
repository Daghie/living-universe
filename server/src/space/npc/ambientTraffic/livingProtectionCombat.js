"use strict";

const path = require("path");
const npcThreatMemory = require(path.join(__dirname, "../npcThreatMemory"));
const { createNpcOrderDispatch } = require(path.join(__dirname, "../npcOrderDispatch"));
const { canEntitiesInteractLocally } = require("../../destiny/identity/interactionScope");
const relations = require("../npcCombatRelations");
const npcTackle = require(path.join(__dirname, "../npcTackle"));
const escortObserve = require(path.join(__dirname, "./livingEscortObserve"));
const { resolveTackleClaims } = require(path.join(__dirname, "../../../_secondary/allianceAi/fleetTackleClaims"));

const ESCORT_RESPONSE_RADIUS_METERS = 250_000;
const INTERCEPT_RADIUS_METERS = 100_000;
// combat-w3 / combat-w2: a battleship-class call wing that has to warp after an attacker lands at its weapon range (<= 100 km) and holds
// it, instead of closing to 6 km. The helper is combat-w2's (npcFightFlying); until that module is in the tree a heavy is treated as any
// other hull.
let fightFlying;
function heavyArrivalRange(entity) {
  if (fightFlying === undefined) {
    try { fightFlying = require(path.join(__dirname, "../npcFightFlying")); } catch (error) {
      if (error.code !== "MODULE_NOT_FOUND") throw error;
      fightFlying = null;
    }
  }
  return fightFlying && typeof fightFlying.heavyArrivalRangeMeters === "function" ? Number(fightFlying.heavyArrivalRangeMeters(entity)) || 0 : 0;
}
const distance = (a, b) => a?.position && b?.position
  ? Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z) : Infinity;

// Recent local aggression outranks unprovoked pirate sightings. The escort answers the
// whole threat list, with the ship doing the most damage first. Threat memory owns expiry.
// Orders pass through the existing NPC combat and target-admission port.
function createProtectionCombat(d) {
  const dispatch = createNpcOrderDispatch({ npc: () => d.npc() });
  // Committed to a warp: in mode WARP, or its order waits in the scene's movement queue
  // for the next Destiny tick (EveJS 261028; this was mode, warpState or pendingWarp).
  const warping = (scene, entity) => entity.mode === "WARP" ||
    (typeof scene?.hasQueuedWarpOrder === "function" && scene.hasQueuedWarpOrder(entity));
  function visible(source, target, radius, scene) {
    if (!target || target.itemID === source.itemID || warping(scene, target) ||
        Number(target.isCloaked ?? target.cloakMode ?? target.cloaked) > 0 ||
        distance(source, target) > radius || !canEntitiesInteractLocally(source, target)) return false;
    if (source.bubbleID && target.bubbleID && source.bubbleID !== target.bubbleID) return false;
    const relation = relations.between(source, target, d.npc().getControllerByEntityID(source.itemID),
      d.npc().getControllerByEntityID(target.itemID));
    return relation !== "friendly" && relation !== "neutral";
  }
  function contacts(flight, now, members = null, defenders = []) {
    if (!d.npc || !d.entity || !flight.materialized) return [];
    const scene = d.scene?.(flight);
    now = scene?.getCurrentSimTimeMs() ?? now;
    members ||= d.live(flight);
    const damageByTargetID = new Map();
    for (const entity of [...members, ...defenders]) {
      const controller = d.npc().getControllerByEntityID(entity.itemID);
      for (const threat of npcThreatMemory.threats(controller, now)) {
        const target = d.entity(flight, threat.targetID);
        if (!members.some(member => visible(member, target, ESCORT_RESPONSE_RADIUS_METERS, scene))) continue;
        damageByTargetID.set(threat.targetID,
          (damageByTargetID.get(threat.targetID) || 0) + threat.damageDone);
      }
    }
    // Query each occupied bubble once. The fallback scans this scene once,
    // never the world or once per escort hull.
    const bubbles = new Set(members.map(e => e.bubbleID).filter(Boolean));
    const candidates = scene && bubbles.size && scene.getDynamicEntitiesInBubble
      ? [...bubbles].flatMap(id => scene.getDynamicEntitiesInBubble(id))
      : scene?.dynamicEntities?.values() || scene?.getDynamicEntities?.() || [];
    const friendlyIDs = new Set([...members, ...defenders].map(e => e.itemID));
    for (const target of candidates) {
      if (target.kind !== "ship" || friendlyIDs.has(target.itemID) || damageByTargetID.has(target.itemID)) continue;
      if (target.livingUniversePirate !== true &&
          d.npc().getControllerByEntityID(target.itemID)?.operatorKind !== "asteroidBeltRat") continue;
      if (members.some(member => visible(member, target, INTERCEPT_RADIUS_METERS, scene))) damageByTargetID.set(target.itemID, -1);
    }
    return [...damageByTargetID.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([targetID]) => targetID);
  }
  // #329: the wing sent to fight an attacker. A drone counts as the ship that
  // launched it, so recalling drones does not end the fight. Only ships still
  // in space in the attack system are present; docked, dead or departed are not.
  function attackersPresent(systemID, ids) {
    const found = new Set();
    for (const id of ids) {
      const entity = d.entity({ currentSystemID: systemID }, id);
      const shipID = npcThreatMemory.sourceShipID(entity);
      const ship = shipID ? d.entity({ currentSystemID: systemID }, shipID) : entity;
      if (ship) found.add(ship.itemID);
    }
    return [...found];
  }
  function observeBranch(defenders, branch, targetIDs, near, contacts) {
    for (const hull of defenders) escortObserve.note(hull, "branch", { branch, targets: targetIDs || "none", near, contacts });
  }
  // On grid the wing focuses the first attacker it can reach; otherwise it warps
  // after one inside the same system, as a follow order that may warp.
  function engageAttackers(guards, order, targetIDs, now) {
    const scene = d.scene?.(guards[0]);
    const defenders = guards.flatMap(guard => d.live(guard))
      .filter(e => !warping(scene, e));
    if (!defenders.length) { clear(order); return; }
    const targets = targetIDs.map(id => d.entity(guards[0], id)).filter(t => t &&
      !(Number(t.isCloaked ?? t.cloakMode ?? t.cloaked) > 0));
    if (!targets.length) { clear(order); return; }
    const near = targets.filter(t => !warping(scene, t) && defenders.some(m =>
      distance(m, t) <= ESCORT_RESPONSE_RADIUS_METERS && canEntitiesInteractLocally(m, t) &&
      (!m.bubbleID || !t.bubbleID || m.bubbleID === t.bubbleID)));
    // b22 D3 (#364 part 2): which branch the wing took, one INFO line per change per hull (logging only).
    observeBranch(defenders, near.length ? "attack" : "follow", (near.length ? near : targets).map(t => t.itemID).join(","),
      near.length, targets.length);
    if (near.length) {
      engageWithTackle(order.ownerID, defenders, near.map(t => t.itemID));
      return;
    }
    // A heavy lands (the warp ends) at that range; every other hull keeps landing beside the target and closing.
    defenders.forEach((entity, index) => {
      const heavyRange = heavyArrivalRange(entity);
      dispatch.followOne(order.ownerID, entity.itemID, targets[0].itemID, heavyRange || 6000 + index * 1500,
        ESCORT_RESPONSE_RADIUS_METERS, heavyRange);
    });
  }
  // A marked attacker this patrol has on its own grid, not warping or cloaked.
  function meets(guard, ids) {
    const scene = d.scene?.(guard);
    const ships = d.live(guard).filter(e => !warping(scene, e));
    return ids.filter(id => {
      const t = d.entity(guard, id);
      return t && !warping(scene, t) &&
        !(Number(t.isCloaked ?? t.cloakMode ?? t.cloaked) > 0) && ships.some(m =>
          distance(m, t) <= ESCORT_RESPONSE_RADIUS_METERS && canEntitiesInteractLocally(m, t) &&
          (!m.bubbleID || !t.bubbleID || m.bubbleID === t.bubbleID));
    });
  }
  // Owner, 28 Oct 2026: each wing's tackler holds one target, one tackler per
  // target, dealt by the alliance fleets' claim rule (the focus target first).
  // A tackler left over once every target is held fights as a normal wing hull.
  // Everyone else keeps the focus target exactly as before.
  function engageWithTackle(ownerID, defenders, targetIDs) {
    const tacklerIDs = defenders.filter(npcTackle.isWingTackler).map(e => e.itemID);
    const claims = tacklerIDs.length
      ? resolveTackleClaims({ tacklerIDs, hostileIDs: targetIDs, primaryTargetID: targetIDs[0] }) : {};
    const held = new Set();
    const rest = [];
    for (const entity of defenders) {
      if (!tacklerIDs.includes(entity.itemID)) { rest.push(entity.itemID); continue; }
      const claimID = Number(claims[entity.itemID]) || 0;
      const tackle = claimID > 0 && !held.has(claimID);
      if (tackle) held.add(claimID);
      dispatch.issueOne(ownerID, entity.itemID, { type: "attack", targetID: tackle ? claimID : targetIDs[0],
        allowWeapons: true, tackle });
    }
    if (rest.length) dispatch.engage({ ownerID, targetIDs, spread: false, allowWeapons: true, entityIDs: rest });
  }
  function clear(order) {
    dispatch.clear({ ownerID: order.ownerID });
  }
  // The whole escort focuses the head of the threat list rather than spreading:
  // the point is to get the ship killing the client off it, not to trade evenly.
  function engage(client, guards, order, now) {
    const members = client.materialized ? d.live(client) : [];
    const defenders = guards.flatMap(guard => {
      const journey = guard.missionJourney;
      const ships = d.live(guard);
      if (journey && (journey.status !== "arrived" || journey.pending)) {
        dispatch.clear({ ownerID: order.ownerID, entityIDs: ships.map(e => e.itemID) });
        return [];
      }
      const scene = d.scene?.(guard);
      return ships.filter(e => !warping(scene, e));
    });
    if (!defenders.length) { clear(order); return; }
    const targets = contacts(client, now, members, defenders);
    // b22 D3 (#364 part 2): the escort's attack-vs-follow-miner choice, one INFO line per change per hull (logging only).
    observeBranch(defenders, targets.length ? "attack" : "follow", targets.join(","), targets.length, targets.length);
    if (!targets.length) {
      if (!members.length || !d.scene?.(client)) { clear(order); return; }
      defenders.forEach((entity, index) => dispatch.followOne(order.ownerID, entity.itemID,
        members[index % members.length].itemID, 6000 + index * 1500));
      return;
    }
    engageWithTackle(order.ownerID, defenders, targets);
  }
  return { contacts, engage, clear, attackersPresent, engageAttackers, meets };
}
module.exports = { createProtectionCombat };
