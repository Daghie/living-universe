"use strict";

const model = require("./flashpointModel");
const dungeon = () => require("../dungeon/dungeonRuntime");
const service = () => require("../dungeon/dungeonUniverseSiteService");
const catalog = () => require("./flashpointCatalog");
const rewards = () => require("./flashpointRewards");
const config = instance => read(instance)?.policy || catalog().CONFIG || catalog().ENCOUNTER;
const clone = value => structuredClone(value);
const phases = ["amarr", "caldari", "gallente", "minmatar"];
const sceneClocks = new WeakMap();
const pendingRewards = new Map();
const lastValuesByScene = new WeakMap();
const distance = (a, b) => a && b ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : Infinity;
const add = (a, b) => ({ x: Number(a?.x || 0) + Number(b?.x || 0),
  y: Number(a?.y || 0) + Number(b?.y || 0), z: Number(a?.z || 0) + Number(b?.z || 0) });
const character = entity => Number(entity?.session?.characterID || entity?.session?.charid ||
  entity?.pilotCharacterID || entity?.controllerOwnerID || entity?.characterID || entity?.ownerID || 0);
const actingCharacter = entity => Number(entity?.session?.characterID || entity?.session?.charid || 0);

function isSite(instance) {
  return Boolean(instance && instance.templateID === catalog().TEMPLATE_ID);
}
function resolveInstance(entity) {
  const id = Number(entity?.dungeonSiteInstanceID || entity?.dungeonCurrentInstanceID || entity?.flashpointInstanceID);
  if (!id) return null;
  const ref = dungeon().getInstanceRef(id);
  return isSite(ref) ? dungeon().getInstance(id) : null;
}
function read(instance) {
  return instance?.spawnState?.observatoryFlashpoint || null;
}
function save(instance, state, nowMs) {
  dungeon().mergeSpawnState(instance.instanceID, { observatoryFlashpoint: state },
    { durable: true, force: true, nowMs });
  return state;
}
function rootOf(scene, instance) {
  return scene.getEntityByID?.(Number(instance.metadata?.siteID)) || service().buildSiteEntity(instance);
}
function anchor(instance, root, roomKey = config(instance).roomKey) {
  // Accepted encounters retain their admitted geometry across catalog updates.
  return add(root.position, roomKey === config(instance).roomKey ? config(instance).roomOffset : null);
}
function center(instance, root) {
  return add(anchor(instance, root), config(instance).structures.observatory.positionOffset);
}
function all(scene, instance) {
  return [...(scene.dynamicEntities?.values() || []), ...(scene.staticEntitiesByID?.values() || [])]
    .filter(entity => Number(entity.dungeonSiteInstanceID || entity.flashpointInstanceID) === Number(instance.instanceID) && entity.flashpointKey);
}
function playerShips(scene, instance, root, includeCloaked = false) {
  const point = center(instance, root);
  return [...(scene.dynamicEntities?.values() || [])].filter(entity => entity.kind === "ship" &&
    !entity.nativeNpc && entity.session && Number.isSafeInteger(actingCharacter(entity)) && actingCharacter(entity) > 0 && entity.groupID !== 29 &&
    Number(entity.dungeonCurrentInstanceID) === Number(instance.instanceID) &&
    entity.dungeonCurrentRoomKey === config(instance).roomKey &&
    distance(entity.position, point) <= (config(instance).pocketRadiusMeters || 60000) &&
    (includeCloaked || !require("../../space/runtime/shipCloak").isEntityCloaked(entity)) &&
    !require("../../space/destiny/simulation/warpPhase").isEntityInActiveWarp(entity));
}
function initialState(instance, nowMs) {
  const requested = String(instance.metadata?.empire || instance.metadata?.observatoryEmpire || "").toLowerCase();
  return model.initial(config(instance), phases.includes(requested) ? requested : phases[instance.instanceID % phases.length], nowMs);
}
function ensureState(instance, nowMs) {
  return read(instance) || save(instance, initialState(instance, nowMs), nowMs);
}
function tag(entity, instance, slot) {
  Object.assign(entity, { flashpointKey: slot.key, flashpointRole: slot.role,
    flashpointInstanceID: instance.instanceID, dungeonMaterializedSiteContent: true,
    dungeonSiteInstanceID: instance.instanceID, dungeonSiteID: instance.metadata?.siteID,
    dungeonSiteContentKey: slot.key, dungeonEncounterKey: `flashpoint:${slot.key}` });
  return entity;
}
function remove(scene, entity) {
  const result = service().flashpointPorts.remove(scene, entity, { broadcast: true,
    suppressWreck: true, suppressBounty: true, suppressStandings: true });
  return typeof result === "boolean" ? { success: result } : result;
}
let profilesByType = null;
function nativeProfile(typeID) {
  if (!profilesByType) profilesByType = new Map(require("../../space/npc/npcService").listNpcProfiles()
    .map(profile => [Number(profile.shipTypeID), profile]));
  const profile = profilesByType.get(Number(typeID));
  if (!profile) throw new Error(`FLASHPOINT_NATIVE_PROFILE_MISSING:${typeID}`);
  return profile;
}
function spawnActor(scene, instance, root, slot, state) {
  const ports = service().flashpointPorts;
  let entity;
  const room = anchor(instance, root, slot.roomKey);
  const ordinal = Object.keys(state.slots).indexOf(slot.key);
  const offset = slot.positionOffset || { x: 15000 + Math.cos(ordinal * 2.399963) * 18000,
    y: Math.sin(ordinal * 2.399963) * 18000, z: 0 };
  if (["observatory", "pylon", "werpost"].includes(slot.role)) {
    entity = ports.structure(scene, instance, root, { key: `flashpoint:${slot.key}` },
      [{ ...slot, key: slot.key, positionOffset: offset }], { anchorPosition: room, broadcast: false })[0]?.entity;
  } else {
    const npc = require("../../space/npc/npcService");
    const point = slot.position || add(room, offset);
    const friendly = slot.role === "friendlyDread" || slot.role === "lobbyFriendly";
    const result = npc.spawnNpcBatchInSystem(scene.systemID, {
      profileQuery: nativeProfile(slot.typeID).profileID, amount: 1, transient: true,
      runtimeKind: "nativeCombat", position: point, spawnStateOverride: { position: point },
      skipInitialBehaviorTick: true, broadcast: false,
      behaviorOverrides: { autoAggro: !friendly, aggressionRangeMeters: 250000, leashRangeMeters: 250000,
        allowTargetSwitching: !friendly, targetSwitchIntervalMs: 20000, targetSwitchChanceToNotSwitch: 0.25,
        autoAggroTargetClasses: friendly ? ["npc"] : slot.key.startsWith("lobby:") ? ["player", "npc"] : ["player"],
        allowFriendlyNpcTargets: true },
      entityScopeMetadata: { dungeonMaterializedSiteContent: true, dungeonSiteInstanceID: instance.instanceID,
        dungeonSiteID: root.itemID, dungeonSiteContentKey: slot.key, dungeonEncounterKey: `flashpoint:${slot.key}` },
    });
    entity = result?.data?.spawned?.[0]?.entity;
    if (!entity) throw new Error(`FLASHPOINT_NATIVE_SPAWN_FAILED:${slot.typeID}:${result?.errorMsg || "unknown"}`);
    if (slot.ownerID) entity.ownerID = slot.ownerID;
    if (slot.factionID || slot.ownerID) entity.factionID = slot.factionID || slot.ownerID;
    if (slot.corporationID) entity.corporationID = slot.corporationID;
    if (friendly) entity.bounty = 0;
    const controller = require("../../space/npc/npcRegistry").getControllerByEntityID(entity.itemID);
    if (controller) {
      controller.operatorKind = "observatoryFlashpoint";
      const candidates = [...(scene.dynamicEntities?.values() || [])].filter(ship => ship.kind === "ship" && !ship.nativeNpc &&
        ship.session && Number(ship.dungeonCurrentInstanceID) === Number(instance.instanceID) && ship.dungeonCurrentRoomKey === slot.roomKey)
        .sort((a, b) => a.itemID - b.itemID);
      if (!friendly && candidates.length) {
        let hash = 2166136261;
        for (const char of `${instance.instanceID}:${slot.cohortKey || slot.key}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
        const retained = candidates.find(candidate => candidate.itemID === slot.preferredTargetID);
        slot.preferredTargetID = (retained || candidates[hash % candidates.length]).itemID;
        controller.preferredTargetID = slot.preferredTargetID;
      }
    }
    npc.scheduleNpcController(entity.itemID, 0);
  }
  if (!entity) throw new Error(`FLASHPOINT_STRUCTURE_SPAWN_FAILED:${slot.typeID}`);
  tag(entity, instance, slot);
  if (slot.conditionState) entity.conditionState = clone(slot.conditionState);
  if (slot.health) Object.assign(entity, clone(slot.health));
  if (slot.position) entity.position = clone(slot.position);
  slot.entityID = entity.itemID;
  scene.broadcastAddBalls?.([entity]);
  return entity;
}
function snapshot(entity, slot) {
  if (entity.conditionState) slot.conditionState = clone(entity.conditionState);
  if (entity.position) slot.position = clone(entity.position);
  slot.health = Object.fromEntries(["shieldCapacity", "armorHP", "structureHP"]
    .filter(key => Number.isFinite(entity[key])).map(key => [key, entity[key]]));
}
function reconcileActors(scene, instance, root, state) {
  const byKey = new Map(all(scene, instance).map(entity => [entity.flashpointKey, entity]));
  for (const slot of Object.values(state.slots)) {
    let entity = byKey.get(slot.key);
    if (slot.status === "dead" || model.terminal(state)) {
      if (entity) remove(scene, entity);
      continue;
    }
    entity ||= spawnActor(scene, instance, root, slot, state);
    tag(entity, instance, slot);
    snapshot(entity, slot);
  }
}
function applySiege(scene, instance, state, nowMs) {
  const enemy = model.siege(state, config(instance), nowMs);
  const pylons = all(scene, instance).filter(entity => entity.flashpointRole === "pylon");
  const root = rootOf(scene, instance);
  const ships = root ? playerShips(scene, instance, root) : [];
  state.subpylonCounter = pylons.reduce((maximum, pylon) => Math.max(maximum,
    new Set(ships.filter(ship => distance(ship.position, pylon.position) <= config(instance).pylonRadiusMeters)
      .map(actingCharacter)).size), 0);
  const friendlySiege = state.subpylonCounter >= config(instance).pylonPilotsForFriendlySiege;
  for (const entity of all(scene, instance)) {
    if (entity.flashpointRole === "lobbyFriendly") {
      const controller = require("../../space/npc/npcRegistry").getControllerByEntityID(entity.itemID);
      const pilot = [...(scene.dynamicEntities?.values() || [])].find(ship => ship.kind === "ship" && !ship.nativeNpc &&
        distance(ship.position, entity.position) < 250000 &&
        require("../character/standingRuntime").getCharacterRawStanding(character(ship), 500026) < 0);
      const target = pilot || all(scene, instance).find(other => other.flashpointKey.startsWith("lobby:"));
      if (controller) { controller.preferredTargetID = target?.itemID || 0; controller.nextThinkAtMs = 0; }
      continue;
    }
    if (!["enemyDread", "friendlyDread"].includes(entity.flashpointRole)) continue;
    const active = entity.flashpointRole === "enemyDread" ? enemy.active : friendlySiege;
    const factor = active ? Number(config(instance).dreadDamageMultiplier || 5.25) *
      (enemy.super && entity.flashpointRole === "enemyDread" ? Number(config(instance).superSiegeDamageMultiplier || 1.15) : 1) : 1;
    const changed = entity.flashpointSieged !== active || entity.flashpointSiegeMultiplier !== factor;
    entity.flashpointSieged = active;
    entity.flashpointSiegeMultiplier = factor;
    if (changed) {
      scene.refreshShipEntityDerivedState?.(entity);
      scene.broadcastSpecialFX?.(entity.itemID, entity.itemID, 0, 0, 0, "effects.SiegeMode", active, active, active, 180000);
    }
    if (entity.flashpointRole === "friendlyDread") {
      const observatory = all(scene, instance).find(row => row.flashpointRole === "observatory");
      const controller = require("../../space/npc/npcRegistry").getControllerByEntityID(entity.itemID);
      const hostilePilot = ships.find(ship => require("../character/standingRuntime").getCharacterRawStanding(character(ship), 500026) < 0);
      const hostile = hostilePilot || observatory || all(scene, instance).find(row => row.nativeNpc && row.flashpointRole !== "friendlyDread");
      if (controller && hostile) { controller.preferredTargetID = hostile.itemID; controller.nextThinkAtMs = 0; }
    }
  }
  const eligible = new Set(ships.filter(ship => pylons.some(pylon => distance(ship.position, pylon.position) <= 5000)).map(ship => ship.itemID));
  const owners = new Set((root ? playerShips(scene, instance, root, true) : []).map(actingCharacter));
  for (const ship of scene.dynamicEntities?.values() || []) {
    if (ship.nativeNpc || !["ship", "drone"].includes(ship.kind)) continue;
    const drone = ship.kind === "drone" && owners.has(character(ship)) &&
      pylons.some(pylon => distance(ship.position, pylon.position) <= config(instance).pylonRadiusMeters);
    const enabled = state.phase === "observatory" && (eligible.has(ship.itemID) || drone);
    if (ship.flashpointPylonBonus !== enabled && (enabled || ship.flashpointBuffInstanceID === instance.instanceID)) {
      ship.flashpointPylonBonus = enabled;
      ship.flashpointBuffInstanceID = enabled ? instance.instanceID : null;
      scene.refreshShipEntityDerivedState?.(ship);
      if (ship.session) require("../../space/runtime/commandBurst").notifyCommandBurstDbuffStateToSession(
        scene, ship.session, ship, nowMs);
    }
  }
}
function processBoundary(scene, instance, root, state, nowMs) {
  if (model.terminal(state) || state.phase === "lobby") return;
  if (state.lastBoundaryAtMs != null && nowMs - state.lastBoundaryAtMs < 1000) return;
  const elapsed = state.lastBoundaryAtMs == null ? 1000 : Math.min(5000, nowMs - state.lastBoundaryAtMs);
  state.lastBoundaryAtMs = nowMs;
  const point = center(instance, root);
  const targets = [...(scene.dynamicEntities?.values() || [])].filter(entity => !entity.nativeNpc && entity.kind === "ship" &&
    Number(entity.dungeonCurrentInstanceID) === Number(instance.instanceID) && entity.dungeonCurrentRoomKey === config(instance).roomKey &&
    distance(entity.position, point) > (config(instance).boundaryRadiusMeters || config(instance).pocketRadiusMeters || 60000) &&
    !require("../../space/destiny/simulation/warpPhase").isEntityInActiveWarp(entity));
  if (!targets.length) return;
  const sentries = all(scene, instance).filter(entity => entity.flashpointRole === "werpost");
  const preferred = targets.filter(target => ![831, 541].includes(Number(target.groupID)));
  const candidates = preferred.length ? preferred : targets;
  for (const sentry of sentries) {
    const slot = state.slots[sentry.flashpointKey];
    if (!slot) continue;
    let target = targets.find(candidate => candidate.itemID === slot.boundaryTargetID);
    // Once a sentry acquires a ship it keeps that ship until it leaves the
    // boundary, dies, or disappears. Interceptors/interdictors are a fallback.
    target ||= [...candidates].sort((a, b) => distance(a.position, sentry.position) - distance(b.position, sentry.position) || a.itemID - b.itemID)[0];
    if (!target) continue;
    slot.boundaryTargetID = target.itemID;
    slot.boundaryShotAtMs = nowMs;
    save(instance, state, nowMs);
    const amount = 10000 * elapsed / 1000 / 4 * (Number(target.groupID) === 1972 ? 15 : 1);
    require("../../space/runtime/targetDamageApplication").applyWeaponDamageToTarget(
      scene, sentry, target, { em: amount, thermal: amount, kinetic: amount, explosive: amount }, nowMs,
      { action: "observatory-flashpoint-boundary" });
  }
}
function syncLootBubbles(scene, instance, state, loot) {
  if (!scene.getInterdictionVolumes) return;
  for (const [key, defaultRange] of [["dreadWreckID", 15000], ["observatoryWreckID", 15000]]) {
    const id = Number(loot?.[key] || state.loot?.[key]);
    if (!id) continue;
    const entity = scene.getEntityByID?.(id);
    if (!entity) scene.getInterdictionVolumes().removeVolume(id);
    else scene.getInterdictionVolumes().addVolume(entity.position, { rangeMeters: defaultRange,
      volumeID: id, scopeSource: entity, typeID: entity.typeID, source: "observatory-flashpoint-wreck" });
  }
}
function commitTerminal(scene, instance, state, nowMs) {
  if (state.phase === "completed") {
    if (!pendingRewards.has(instance.instanceID)) {
      // settleRewards seals its receipt synchronously. Async wallet failures
      // retain that durable outbox and are recovered on a later tick/startup.
      const delivery = Promise.resolve(rewards().settleRewards(instance, state.rewardParticipants, state.completedAtMs))
        .catch(error => require("../../utils/logger").warn(`[ObservatoryFlashpoint] Reward delivery deferred: ${error.message}`))
        .finally(() => pendingRewards.delete(instance.instanceID));
      pendingRewards.set(instance.instanceID, delivery);
    }
    if (rewards().materializeLoot) {
      const loot = rewards().materializeLoot(scene, dungeon().getInstance(instance.instanceID) || instance, state, nowMs);
      if (loot) state.loot = { ...state.loot, ...loot };
    }
  }
  if (model.terminal(state)) {
    const latest = dungeon().getInstance(instance.instanceID);
    if (latest.lifecycleState !== state.phase) dungeon().setLifecycleState(instance.instanceID, state.phase, { nowMs, durable: true });
    require("./flashpointUniverse").reconcile({ nowMs, excludeSystemID: instance.solarSystemID });
  }
}
function publishValues(scene, instance, nowMs) {
  const current = dungeon().getInstance(instance.instanceID) || instance;
  const projected = values(current, nowMs, { scene });
  if (!projected) return;
  let previous = lastValuesByScene.get(scene);
  if (!previous) { previous = new Map(); lastValuesByScene.set(scene, previous); }
  if (require("node:util").isDeepStrictEqual(previous.get(instance.instanceID), projected)) return;
  require("../dungeon/dungeonTrackingRuntime").notifyDungeonValuesForScene(scene, current, projected);
  previous.set(instance.instanceID, clone(projected));
}
function tick(scene, instance, nowMs = Date.now()) {
  if (!isSite(instance)) return false;
  sceneClocks.set(scene, nowMs);
  const root = rootOf(scene, instance);
  if (!root) return true;
  let state = clone(ensureState(instance, nowMs));
  const entered = [...(scene.dynamicEntities?.values() || [])].some(entity => !entity.nativeNpc &&
    Number(entity.dungeonCurrentInstanceID) === Number(instance.instanceID) && entity.dungeonCurrentRoomKey === config(instance).roomKey);
  if (entered) state = model.enterPocket(state, config(instance), nowMs);
  state = model.advance(state, config(instance), nowMs);
  save(instance, state, nowMs);
  const lobby = Object.values(state.slots).filter(slot => slot.key.startsWith("lobby:"));
  if (lobby.length && lobby.every(slot => slot.status === "dead")) {
    const gate = dungeon().getInstance(instance.instanceID)?.gateStatesByKey?.[config(instance).gateKey];
    if (gate && gate.state === "locked") dungeon().unlockGate(instance.instanceID, config(instance).gateKey, { nowMs, durable: true });
  }
  reconcileActors(scene, instance, root, state);
  for (const entity of scene.dynamicEntities?.values() || []) {
    if (!entity.nativeNpc && isCloakBlocked(entity) && require("../../space/runtime/shipCloak").isEntityNormalCloaked(entity))
      scene.forceDecloakEntity?.(entity, all(scene, instance).find(actor => actor.flashpointRole === "observatory"),
        { nowMs, reason: "observatory-flashpoint-proximity" });
  }
  processBoundary(scene, instance, root, state, nowMs);
  applySiege(scene, instance, state, nowMs);
  // Health and stable membership are saved after hydration as well as damage.
  save(instance, state, nowMs);
  if (rewards().materializeLoot) {
    const loot = rewards().materializeLoot(scene, dungeon().getInstance(instance.instanceID) || instance, state, nowMs);
    if (loot) { state.loot = { ...state.loot, ...loot }; save(instance, state, nowMs); }
  }
  syncLootBubbles(scene, instance, state, state.loot);
  publishValues(scene, instance, nowMs);
  commitTerminal(scene, instance, state, nowMs);
  return true;
}
function initializeActor(scene, instance, declaration, entity) {
  if (!isSite(instance)) return false;
  const slot = read(instance)?.slots?.[declaration?.key];
  if (!slot) return false;
  tag(entity, instance, slot);
  return true;
}
function canDamage(target) {
  if (!target?.flashpointKey) return true;
  if (["dreadWreck", "observatoryWreck"].includes(target.flashpointRole)) return true;
  if (target.flashpointRole === "cache") return false;
  const instance = resolveInstance(target);
  return model.mayDamage(read(instance), target.flashpointRole);
}
function damageMultiplier(source, weaponKind) {
  return Number(source?.flashpointSiegeMultiplier || 1) *
    (activePylonBonus(source) && (weaponKind === "launcher" || source.kind === "drone") ? 2 : 1);
}
function activePylonBonus(source) {
  if (!source?.flashpointPylonBonus || !source.flashpointBuffInstanceID) return false;
  const instance = dungeon().getInstance(source.flashpointBuffInstanceID), state = read(instance);
  return Boolean(state?.phase === "observatory" && Object.values(state.slots).some(slot =>
    slot.role === "pylon" && slot.status === "alive" && distance(source.position,
      slot.position || add(add(instance.position, config(instance).roomOffset), slot.positionOffset)) <= config(instance).pylonRadiusMeters));
}
function mergeClientDbuffState(entity, entries = []) {
  if (entity?.kind !== "ship" || !activePylonBonus(entity)) return entries;
  const merged = new Map(entries), existing = merged.get(2103);
  if (!existing || Number(existing[0]) <= 100) merged.set(2103, [100, null]);
  return [...merged].sort((a, b) => a[0] - b[0]);
}
function noteDamage(scene, source, target, amount, nowMs = Date.now()) {
  if (!(amount > 0) || !target?.flashpointKey) return;
  const instance = resolveInstance(target);
  if (!instance) return;
  let state = clone(ensureState(instance, nowMs));
  const slot = state.slots[target.flashpointKey];
  if (!slot) return;
  state = model.damage(state, target.flashpointKey, config(instance));
  snapshot(target, state.slots[target.flashpointKey]);
  save(instance, state, nowMs);
}
function noteRepair(scene, source, target, amount, nowMs = Date.now()) {
  // Current Flashpoints reward eligible pilots in the room. Repairs still
  // persist actor health so a reconnect cannot undo assistance to the ally.
  if (!(amount > 0) || !target?.flashpointKey) return;
  const instance = resolveInstance(target);
  if (!instance) return;
  const state = clone(read(instance));
  const slot = state?.slots?.[target.flashpointKey];
  if (!slot) return;
  snapshot(target, slot);
  save(instance, state, nowMs);
}
function destroyed(scene, entity, options = {}) {
  if (!entity?.flashpointKey) return null;
  const instance = resolveInstance(entity);
  if (!instance) return null;
  const nowMs = options.destructionNowMs ?? sceneClocks.get(scene) ?? Date.now();
  const state = ensureState(instance, nowMs), slot = state.slots[entity.flashpointKey];
  if (!slot) return null;
  const ordinaryNpc = entity.nativeNpc && slot.role !== "enemyDread";
  if (slot.status === "dead") return ordinaryNpc ? null : remove(scene, entity) || { success: true };
  if (!model.mayDamage(state, slot.role)) return { success: false, errorMsg: "FLASHPOINT_INVULNERABLE" };
  const root = rootOf(scene, instance);
  const participants = root ? playerShips(scene, instance, root).map(actingCharacter) : [];
  const next = model.kill(state, slot.key, config(instance), nowMs, participants);
  next.slots[slot.key].position = clone(entity.position);
  save(instance, next, nowMs);
  // The durable kill precedes the native owner's ordinary destruction. It
  // retains the navy wreck, salvage, bounty and standing behavior, and a scene
  // reload cannot infer an earned kill from the NPC merely disappearing.
  if (ordinaryNpc) return null;
  const removed = remove(scene, entity);
  if (!removed || removed.success !== true) return removed || { success: false, errorMsg: "FLASHPOINT_REMOVAL_FAILED" };
  if (next.phase !== state.phase) tick(scene, dungeon().getInstance(instance.instanceID), nowMs);
  return { success: true, data: { entity, observatoryFlashpoint: true } };
}
function gatePreflight(scene, instance) {
  if (!isSite(instance)) return null;
  const state = read(instance);
  return model.terminal(state || {}) ? "This Observatory Flashpoint has ended." : null;
}
function gateClaim(instance, session, gate, nowMs = Date.now()) {
  if (!isSite(instance)) return;
  save(instance, model.enterPocket(ensureState(instance, nowMs), config(instance), nowMs), nowMs);
}
function openCache(session, container, nowMs = Date.now()) {
  return rewards().openCache?.(session, container, nowMs) || null;
}
function shipModifiers(entity) {
  const result = [];
  if (entity?.flashpointSieged) {
    const fitting = require("../fitting/liveFittingState");
    const source = fitting.getTypeAttributeMap(entity.typeID);
    const effect = fitting.getEffectTypeRecord(6885);
    const key = `flashpoint-siege:${entity.itemID}`;
    for (const entry of effect?.modifierInfo || []) {
      // Native weapon damage is applied by the common combat hook for both
      // turret and launcher paths. Every other NPC siege modifier uses its
      // exact pinned operation, including ECM's PostAssign rather than Mul.
      if ([64, 212].includes(Number(entry.modifiedAttributeID))) continue;
      const value = Number(source?.[entry.modifyingAttributeID]);
      if (!Number.isFinite(value)) throw new Error(`FLASHPOINT_SIEGE_ATTRIBUTE_MISSING:${entity.typeID}:${entry.modifyingAttributeID}`);
      result.push({ modifiedAttributeID: Number(entry.modifiedAttributeID), value, operation: Number(entry.operation),
        stackingPenalized: false, modifierSourceKey: key });
    }
  }
  return result;
}
function moduleSources(entity) {
  if (entity?.kind === "drone" || !activePylonBonus(entity)) return [];
  // Precursor, energy, hybrid and projectile turret groups receive the same
  // single proximity source. Overlapping pylons never stack their bonus.
  return [{ sourceKind: "system", sourceAttributes: { 9880000100: 100 }, sourceEffects: [{ modifierInfo:
    [53, 55, 74, 1986].map(groupID => ({ func: "LocationGroupModifier", domain: "shipID", groupID,
      modifiedAttributeID: 64, modifyingAttributeID: 9880000100, operation: 6, stackingPenalized: false })) }] }];
}
function isWarpBlocked(entity) { return entity?.flashpointSieged === true; } // Wrecks use ordinary interdiction volumes.
function isMicroJumpBlocked(entity) {
  const instance = resolveInstance(entity);
  const state = read(instance);
  if (!state || model.terminal(state)) return false;
  if ([config(instance).roomKey, config(instance).entryRoomKey].includes(entity.dungeonCurrentRoomKey)) return true;
  const observatory = add(add(instance.position, config(instance).roomOffset), config(instance).structures.observatory.positionOffset);
  return distance(entity.position, instance.position) <= 250000 ||
    distance(entity.position, observatory) <= (config(instance).observatoryDisruptionRadiusMeters || 500000);
}
function canComplete(instance) { return !isSite(instance); }
function isCloakBlocked(entity) {
  const instance = resolveInstance(entity), state = read(instance);
  if (!state || model.terminal(state)) return false;
  const point = add(add(instance.position, config(instance).roomOffset), config(instance).structures.observatory.positionOffset);
  return distance(entity.position, point) <= (config(instance).observatoryDisruptionRadiusMeters || 500000);
}
function acceptsAssistance(target, family) {
  if (target?.flashpointRole !== "pylon" || !["remoteArmor", "remoteShield", "remoteHull"].includes(family)) return false;
  const instance = resolveInstance(target), state = read(instance);
  return Boolean(state?.phase === "observatory" && state.slots[target.flashpointKey]?.status === "alive");
}
function values(instance, nowMs = Date.now(), options = {}) {
  return require("./flashpointClient").values(instance, nowMs, options);
}
function beforePurge(instance) {
  if (!isSite(instance)) return;
  if (rewards().beforePurge) rewards().beforePurge(instance);
}
async function recoverPending() {
  await Promise.all([...pendingRewards.values()]);
  if (rewards().recoverPending) await rewards().recoverPending();
}
function restoreScene(scene, instance, nowMs = Date.now()) { return tick(scene, instance, nowMs); }
function processTrade(session, itemID, args) { return rewards().processTrade(session, itemID, args); }
function isSupportedCache(session, itemID) { return rewards().isSupportedCache(session, itemID); }
function restoreLootEntity(scene, entity, nowMs) { return rewards().restoreLootEntity(scene, entity, nowMs); }
function removeLootEntity(scene, entity) { return rewards().removeLootEntity(scene, entity); }
function releaseScene(scene) {
  const ids = new Set(allSceneActors(scene).map(entity => Number(entity.dungeonSiteInstanceID)));
  for (const id of ids) {
    const instance = dungeon().getInstance(id);
    if (!isSite(instance) || !read(instance)) continue;
    const state = clone(read(instance));
    for (const entity of all(scene, instance)) {
      const slot = state.slots[entity.flashpointKey];
      if (slot?.status === "alive") snapshot(entity, slot);
    }
    save(instance, state, sceneClocks.get(scene) ?? Date.now());
  }
}
function allSceneActors(scene) {
  return [...(scene.dynamicEntities?.values() || []), ...(scene.staticEntitiesByID?.values() || [])]
    .filter(entity => entity.flashpointKey);
}

module.exports = { isSite, tick, initializeActor, canDamage, damageMultiplier, noteDamage, noteRepair, destroyed,
  gatePreflight, gateClaim, openCache, shipModifiers, moduleSources, isWarpBlocked, isMicroJumpBlocked, isCloakBlocked, acceptsAssistance,
  mergeClientDbuffState,
  canComplete, values, beforePurge, recoverPending, restoreScene, restoreLootEntity, removeLootEntity, processTrade, isSupportedCache, releaseScene,
  _testing: { read, initialState, playerShips, snapshot, clearCaches: () => { profilesByType = null; } } };
