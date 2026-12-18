"use strict";

const characters = require("../character/characterState");
const inventory = require("../inventory/itemStore");
const custody = require("../inventory/itemCustody");
const dungeon = require("../dungeon/dungeonRuntime");
const authority = require("../dungeon/dungeonAuthority");
const jobs = require("./airEncounterJobs");
const scene1 = require("./airScene1");
const log = () => require("../../utils/logger");
const { graphError } = require("../nodegraph/nodeGraphCompiler");
const { cloneValue } = require("../../common/clone");
const { resolveSessionCharacterID } = require("../_shared/sessionIdentity");
const AU = 149597870700;
let callbacks = {};
const space = () => require("../../space/runtime");
const service = () => require("../dungeon/dungeonUniverseSiteService");
const ports = () => service().airEncounterPorts;
function ok(result) { if (!result?.success) throw graphError("AIR_ENCOUNTER_OWNER_FAILED", result?.errorMsg); return result; }
function offset(base, vector) { return { x: base.x + vector.x, y: base.y + vector.y, z: base.z + vector.z }; }
// Each pilot's own void system (activity/voidSystems), given up after its default hold (DEFAULT_RECLAIM_AFTER_MS).
const VOID_OWNER = "air-tutorial";
function voidSystems() { return require("../activity/voidSystems"); }
function template(operationID) { return authority.getTemplateByID(`evejs.air-tutorial:${operationID === 2423 ? 9103 : 9105}`); }
function siteFor(characterID, operationID) {
  const current = jobs.state(characterID), site = dungeon.getInstance(current?.encounter?.sites?.[operationID]?.instanceID);
  return site?.ownership?.characterID === characterID && site.lifecycleState === "active"
    && site.metadata?.operationKey === `air:${current.runID}:encounter:${operationID}` ? site : null;
}
function actors(scene, site) { return (scene?.getDynamicEntities() || []).filter(entity => entity.dungeonSiteInstanceID === site?.instanceID && entity.airEncounterSlot); }
function actor(scene, site, slot) { return actors(scene, site).find(entity => entity.airEncounterSlot === slot); }
// Where the pilot's sites are: the reserved void system, or the birth system for a pilot on the
// ordinary path. entry.systemID always stays the birth location.
function sitesSystemID(encounter) { return encounter.sites?.[2423]?.systemID || encounter.entry.systemID; }
// A refused entry keeps the reservation while the pilot plays in the ordinary system, so the
// reservation alone does not say where the pilot is.
function inVoidSystem(encounter, systemID) { return Boolean(encounter.voidSystemID) && Number(systemID) === encounter.voidSystemID; }
// The ordinary path's sites. The client turns every ball at rest to face the system's centre, so the
// rescue site goes on TQ's ray from it (operationSiteRuntime.pilotRayPosition, on the pilot's own
// lane, 3 AU farther out than the pilot): the Astero and the scenery the cameras ride on (Balin's
// landing) are then turned as on TQ. The fight site stands where TQ has it from the rescue site,
// 316,000 km off, so the fleet's warp runs TQ's way and length; that far off the ray its balls
// face less than 0.03 degrees from TQ's.
function ordinarySitePosition(session, operationID, encounter) {
  const rescue = template(2423).airEncounter.voidSitePosition, fight = template(2433).airEncounter.voidSitePosition;
  const placed = encounter.sites?.[2423]?.position;
  if (operationID === 2433 && placed) return offset(placed, { x: fight.x - rescue.x, y: fight.y - rescue.y, z: fight.z - rescue.z });
  return require("../dungeon/operationSiteRuntime").pilotRayPosition(session, template(operationID).airEncounter.voidSitePosition, 3 * AU);
}
function ensureSite(session, operationID) {
  const characterID = resolveSessionCharacterID(session), current = jobs.state(characterID);
  const stored = current.encounter.sites?.[operationID];
  const laneOffset = (operationID === 2423 ? 3 : 2) * AU;
  const result = ok(service().spawnTemplateForSession(session, template(operationID).templateID, {
    operationKey: `air:${current.runID}:encounter:${operationID}`, broadcast: false, spawnEncounters: false,
    // A site already placed keeps its place. In the pilot's own void system a new site goes where
    // TQ has it (the pack's voidSitePosition; no other pilot is in that system). On the ordinary
    // path it goes on TQ's own ray from the system's centre (ordinarySitePosition).
    markCurrentDungeonRoom: false,
    position: stored?.position || (inVoidSystem(current.encounter, space().getSceneForSession(session)?.systemID)
      ? template(operationID).airEncounter.voidSitePosition
      : ordinarySitePosition(session, operationID, current.encounter)),
    spawnOffsetMeters: laneOffset,
  }));
  const site = result.data.instance;
  if (stored && stored.instanceID !== site.instanceID) throw graphError("AIR_ENCOUNTER_INSTANCE_STALE");
  ok(require("../../gameStore").flushTableSync("dungeonRuntimeState"));
  jobs.update(characterID, value => { value.encounter.sites ||= {}; value.encounter.sites[operationID] = { instanceID: site.instanceID, position: site.position, systemID: site.solarSystemID }; return value; });
  const point = offset(site.position, template(operationID).airEncounter.entryOffset);
  require("../dungeon/operationSiteRuntime").registerOperationSpawnpointRecord({ characterID, siteID: operationID, solarSystemID: site.solarSystemID, spawnID: site.instanceID, dungeonInstanceID: site.instanceID, position: point });
  return site;
}
function createBoardingHull(session, site) {
  const characterID = resolveSessionCharacterID(session), current = jobs.state(characterID), entry = current.encounter.entry;
  const previous = current.encounter.boardingHullID;
  if (previous) return inventory.findItemById(previous);
  const granted = ok(custody.transfer({ items: { typeID: 58745, quantity: 1, options: { singleton: 1, itemName: "AIR Civilian Astero" } },
    to: custody.custodyRef.ownerLocation(characterID, entry.stationID, 4), actor: characterID,
    reason: custody.CUSTODY_REASON.AIR_ENCOUNTER_GRANT, idempotencyKey: `air:${current.runID}:boarding-hull` }));
  let hull = inventory.findItemById(granted.data.items[0].itemID);
  if (hull.locationID === entry.stationID) {
    ok(require("../ship/starterShipFittingState").ensureStarterShipDefaultFit(characterID, entry.stationID, hull));
    ok(inventory.updateShipItem(hull.itemID, item => ({ ...item, conditionState: { ...item.conditionState, damage: 0, shieldCharge: 0, armorDamage: 0.375 } })));
    const position = offset(site.position, template(2423).airEncounter.boardingShipOffset);
    const spaceState = { systemID: site.solarSystemID, position, direction: { x: 1, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, mode: "STOP", speedFraction: 0 };
    const moved = ok(custody.transfer({ items: [{ itemID: hull.itemID }],
      from: custody.custodyRef.ownerLocation(characterID, entry.stationID, 4),
      to: custody.custodyRef.inSpace(characterID, site.solarSystemID, spaceState), options: { destinationItemPatch: { spaceState } },
      actor: characterID, reason: custody.CUSTODY_REASON.AIR_ENCOUNTER_GRANT, idempotencyKey: `air:${current.runID}:boarding-location` }));
    hull = inventory.findItemById(hull.itemID);
    for (const change of [...granted.data.changes || [], ...moved.data.changes || []]) if (change.item) characters.syncInventoryItemForSession(session, change.item, change.previousData || {}, { emitCfgLocation: true });
  }
  if (hull.ownerID !== characterID || hull.locationID !== site.solarSystemID || hull.flagID !== 0) throw graphError("AIR_BOARDING_HULL_CUSTODY_CONFLICT");
  ok(require("../../gameStore").flushTableSync("items"));
  jobs.update(characterID, value => { value.encounter.boardingHullID = hull.itemID; return value; });
  return hull;
}
function placeCapsuleAtSite(scene, capsule, site) {
  ok(scene.teleportDynamicEntityToPoint(capsule, offset(site.position, template(2423).airEncounter.entryOffset), { direction: capsule.direction }));
  ports().scopeShip(capsule, site, 2423);
}
function prepareEntryCapsule(session, phase, record, ship, publish = true) {
  const characterID = resolveSessionCharacterID(session);
  const stationID = Number(record.stationID);
  // Ordinary creation supplies a rookie hull. Only an unstarted, docked AIR
  // opening may leave that hull in its hangar and adopt a native capsule.
  if (phase.graphID !== 685 || Number(record.serverNodeGraphCheckpoints?.[49] || 0) !== 0 ||
      session._space || Number(session.stationid || session.stationID) !== stationID ||
      !ship || ship.ownerID !== characterID || ship.locationID !== stationID || ship.flagID !== inventory.ITEM_FLAGS.HANGAR) {
    throw graphError("AIR_ENTRY_CAPSULE_REQUIRED");
  }
  const capsule = ok(inventory.ensureCapsuleForCharacter(characterID, stationID));
  // A restart must find the capsule before the character can point at it.
  ok(require("../../gameStore").flushTableSync("items"));
  ok(inventory.setActiveShipForCharacter(characterID, capsule.data.itemID));
  const persisted = require("../../gameStore").flushTableSync("characters");
  if (!persisted.success) {
    ok(inventory.setActiveShipForCharacter(characterID, ship.itemID));
    ok(persisted);
  }
  // Also prime a capsule left by a prior failed save, before publishing shipid.
  if (publish) characters.syncInventoryItemForSession(session, capsule.data,
    { locationID: 0, flagID: 0, quantity: 0, singleton: 0, stacksize: 0 }, { emitCfgLocation: true });
  ok(characters.activateShipForSession(session, capsule.data.itemID, { emitNotifications: publish, logSelection: true }));
  return characters.getActiveShipRecord(characterID);
}
function prepareForSelection(session, current) {
  if (current.status !== "active" || session._space || !session.stationid ||
      current.encounter?.entry.status === "complete") return;
  if (!template(2423)?.airEncounter?.scene1 || !template(2423).airEncounter.voidSitePosition || !template(2433)?.airEncounter?.voidSitePosition) throw graphError("AIR_ENCOUNTER_CONTENT_REQUIRED");
  const characterID = resolveSessionCharacterID(session), record = characters.getCharacterRecord(characterID);
  let ship = characters.getActiveShipRecord(characterID);
  if (!current.encounter) {
    if (!inventory.isCapsuleTypeID(ship?.typeID) || Number(session.shipid || session.shipID) !== ship?.itemID) {
      ship = prepareEntryCapsule(session, { graphID: 685 }, record, ship, false);
    }
    if (!inventory.isCapsuleTypeID(ship?.typeID) || !record.stationID) throw graphError("AIR_ENTRY_CAPSULE_REQUIRED");
    // No free void system: the field stays absent and the pilot plays in the ordinary system.
    const voidSystemID = voidSystems().claim({ owner: VOID_OWNER, key: characterID, characterIDs: [characterID] })?.systemID;
    current.encounter = { entry: { shipID: ship.itemID, stationID: record.stationID, systemID: record.solarSystemID }, ...(voidSystemID ? { voidSystemID } : {}), sites: {}, jobs: {} };
    jobs.update(characterID, () => cloneValue(current));
  }
  if (ship?.itemID !== current.encounter.entry.shipID || !inventory.isCapsuleTypeID(ship?.typeID)) throw graphError("AIR_ENTRY_CAPSULE_REQUIRED");
  // The run and its hold disagree only after a crash between the two writes. The pilot then plays on
  // the ordinary path and any hold left is freed, so nobody is let into a system the run does not hold.
  const held = voidSystems().find(VOID_OWNER, characterID)?.systemID ?? null;
  if ((current.encounter.voidSystemID ?? null) !== held) {
    delete current.encounter.voidSystemID;
    jobs.update(characterID, value => { delete value.encounter.voidSystemID; return value; });
    releaseVoidSystem(characterID);
  }
  // Use the native transition owner, but defer client presentation to the
  // initial selection plan and normal space restore. Publishing a hangar first
  // races its inventory loads against the subsequent automatic undock.
  // The capsule starts on the rescue site's arrival point, where placeCapsuleAtSite puts it.
  const reserved = current.encounter.voidSystemID, rescue = template(2423).airEncounter;
  const destination = reserved ? { systemID: reserved, position: offset(rescue.voidSitePosition, rescue.entryOffset), direction: { x: 1, y: 0, z: 0 } } : null;
  ok(require("../../space/transitions").undockSession(session, { deferInitialSelection: true, destination }));
  ok(require("../../gameStore").flushTableSync("items"));
  ok(require("../../gameStore").flushTableSync("characters"));
}
async function ensure(session, current, phase, root = null) {
  if (![685, 686].includes(phase.graphID)) return current;
  const characterID = resolveSessionCharacterID(session);
  if (!template(2423)?.airEncounter?.scene1 || !template(2433)?.airEncounter) throw graphError("AIR_ENCOUNTER_CONTENT_REQUIRED");
  if (!current.encounter) {
    const record = characters.getCharacterRecord(characterID);
    let ship = characters.getActiveShipRecord(characterID);
    if ((!inventory.isCapsuleTypeID(ship?.typeID) || Number(session.shipid || session.shipID) !== ship?.itemID) && record.stationID) {
      ship = prepareEntryCapsule(session, phase, record, ship);
    }
    if (!inventory.isCapsuleTypeID(ship?.typeID) || !record.stationID) throw graphError("AIR_ENTRY_CAPSULE_REQUIRED");
    current.encounter = { entry: { shipID: ship.itemID, stationID: record.stationID, systemID: record.solarSystemID }, sites: {}, jobs: {} };
    jobs.update(characterID, () => cloneValue(current));
  }
  current = jobs.state(characterID);
  if (phase.graphID === 686 && current.encounter.combat?.deaths?.pod?.status === "complete") { await jobs.resume(characterID); await require("./airCombatRuntime").resumeAfterPodDeath(session); return current; }
  if (current.encounter.entry.status !== "complete") {
    if (!session._space) {
      // Selection could not put the pilot in the void system, so this is the ordinary path after all.
      // The run lets go of the system before the hold does: a crash in between leaves a hold no run
      // uses, never a run pointing at a system nobody holds. The hold is looked up by holder every
      // time, so a release that failed is tried again on the next attempt.
      if (current.encounter.voidSystemID) jobs.update(characterID, value => { delete value.encounter.voidSystemID; return value; });
      releaseVoidSystem(characterID);
      ok(require("../../space/transitions").undockSession(session));
    }
    const scene = space().getSceneForSession(session), site = ensureSite(session, 2423);
    ensureSite(session, 2433);
    const hull = createBoardingHull(session, site);
    if (!scene.getEntityByID(hull.itemID)) ok(space().spawnDynamicInventoryEntity(site.solarSystemID, hull.itemID));
    const entity = scene.getEntityByID(hull.itemID);
    Object.assign(entity, { dungeonSiteInstanceID: site.instanceID, airNpeOwnerCharacterID: characterID, airNpeInstanceID: site.instanceID, airNpeOperationID: 2423 });
    placeCapsuleAtSite(scene, scene.getShipEntityForSession(session), site);
    jobs.update(characterID, value => { value.encounter.entry.status = "complete"; return value; });
  }
  current = jobs.state(characterID);
  if (session._space && Number(session.solarsystemid2 || session.solarsystemid) === sitesSystemID(current.encounter)) {
    const scene = space().getSceneForSession(session), site = siteFor(characterID, phase.graphID === 685 ? 2423 : 2433);
    if (!site) throw graphError("AIR_ENCOUNTER_SITE_STALE");
    ensureSite(session, 2423); ensureSite(session, 2433);
    const shipDeath = current.encounter.combat?.deaths?.ship;
    const pilotEntity = scene.getShipEntityForSession(session);
    if (phase.graphID === 686 && shipDeath?.status === "complete" && pilotEntity?.itemID === shipDeath.capsuleID &&
        Math.hypot(pilotEntity.position.x - site.position.x, pilotEntity.position.y - site.position.y, pilotEntity.position.z - site.position.z) <= 1000000) {
      ports().scopeShip(pilotEntity, site, 2433);
    }
    // The move to the site is applied by the next scene tick and saved after it, so a disconnect or
    // a crash can lose it after the entry was marked complete. A void system has no station to go
    // to and no other way to the site, so the move is repeated here if the capsule is off the site.
    if (phase.graphID === 685 && inVoidSystem(current.encounter, scene.systemID) && pilotEntity?.itemID === current.encounter.entry.shipID &&
        pilotEntity.mode !== "WARP" && !scene.hasQueuedMovementChange(pilotEntity) &&
        Math.hypot(pilotEntity.position.x - site.position.x, pilotEntity.position.y - site.position.y, pilotEntity.position.z - site.position.z) > 1000000) {
      placeCapsuleAtSite(scene, pilotEntity, site);
    }
    if (phase.graphID === 685) {
      scene1.backdrop(scene, site);
      const hull = inventory.findItemById(current.encounter.boardingHullID);
      if (hull?.flagID === 0 && hull.locationID === scene.systemID && !scene.getEntityByID(hull.itemID)) ok(space().spawnDynamicInventoryEntity(scene.systemID, hull.itemID));
      // Older runs recorded the consumed spawn command as per-companion arrival jobs.
      if (!current.encounter.scene1?.spawn && Object.keys(current.encounter.jobs || {}).some(key => key.startsWith("arrival:"))) {
        jobs.update(characterID, value => { value.encounter.scene1 = { ...value.encounter.scene1, spawn: true }; return value; });
        current = jobs.state(characterID);
      }
      // After a restart the companions that had arrived are back where they landed.
      if (current.encounter.scene1?.spawn && !current.encounter.fleetTransition) scene1.restore(scene, site, session);
    }
    // At the combat site they are back where TQ's fleet warp landed them.
    // Not the ones the fight has taken (airScene2).
    if (phase.graphID === 686) {
      const gone = new Set(require("./airScene2").goneKeys(characterID));
      scene1.restoreAtCombatSite(scene, site, companionSpecs().map(spec => spec.key).filter(key => !gone.has(key)));
    }
  }
  if (phase.graphID === 685) handleBoarding(session);
  if (phase.graphID === 686 && session._space) {
    require("./airCombatRuntime").restore(session);
  }
  await jobs.resume(characterID);
  return jobs.state(characterID);
}
// The fleet that warps to the combat site with the pilot (TQ's scene 1 departure).
function companionSpecs() {
  return scene1.fleetKeys().map(key => ({ key }));
}
function handleBoarding(session) {
  const characterID = resolveSessionCharacterID(session), current = jobs.state(characterID);
  if (current?.status !== "active" || !current.encounter || characters.getActiveShipRecord(characterID)?.itemID !== current.encounter.boardingHullID) return;
  const scene = space().getSceneForSession(session), site = siteFor(characterID, 2423), entity = scene?.getShipEntityForSession(session);
  if (!site || scene.systemID !== site.solarSystemID || !entity || entity.ownerID !== characterID || Math.hypot(entity.position.x - site.position.x, entity.position.y - site.position.y, entity.position.z - site.position.z) > 1000000) return;
  ports().scopeShip(entity, site, 2423);
}
function blackboard(characterID) {
  const one = siteFor(characterID, 2423), two = siteFor(characterID, 2433);
  return { void_solar_system_id: one?.solarSystemID, spawn_id_dungeon_1: one?.instanceID, spawn_id_dungeon_2: two?.instanceID,
    entry_point_dungeon_1: one && offset(one.position, template(2423).airEncounter.entryOffset),
    entry_point_dungeon_2: two && offset(two.position, template(2433).airEncounter.entryOffset),
    entry_item_id_dungeon_1: one?.spawnState.siteID, entry_item_id_dungeon_2: two?.spawnState.siteID,
    target_item_id: jobs.state(characterID)?.encounter?.boardingHullID, target_type_id: 58745 };
}
function scoped(session, operationID = 2423) {
  const characterID = resolveSessionCharacterID(session), site = siteFor(characterID, operationID), scene = space().getSceneForSession(session);
  const ship = characters.getActiveShipRecord(characterID), entity = scene?.getShipEntityForSession(session);
  if (!site || scene?.systemID !== site.solarSystemID || !ship || ship.ownerID !== characterID || entity?.itemID !== ship.itemID || entity.session !== session || entity.dungeonCurrentInstanceID !== site.instanceID)
    throw graphError("AIR_ENCOUNTER_SCENE_FORBIDDEN");
  return { characterID, site, scene, ship, entity };
}
function evidence(session, task) {
  try {
    const { characterID, scene, site, ship } = scoped(session);
    const current = jobs.state(characterID), hull = current.encounter.boardingHullID;
    if (["board_ship", "ship_hud"].includes(task)) return ship.itemID === hull;
    if (task === "start_repairing") {
      // Native graph 748 acknowledges approaching Balin once, while repairs
      // are still running. Graph 749 owns the subsequent full-armour gate.
      // Rejecting that one-shot acknowledgement strands the client in 748.
      return ship.itemID === hull && current.encounter.repairStarted && actor(scene, site, "balin")?.mode !== "WARP";
    }
    if (task === "balin_warping") {
      // ShipHealth (client atom 172) rounds the armour fraction to a whole
      // percentage. Shields are not part of graph 749's departure condition.
      const armorPercent = Number((1 - inventory.getShipConditionState(ship).armorDamage).toFixed(2)) * 100;
      return ship.itemID === hull && armorPercent === 100 && Boolean(current.encounter.repairStarted && actor(scene, site, "balin")) && scene1.companionKeys().every(key => {
        const companion = actor(scene, site, key);
        return companion && companion.mode !== "WARP" && !scene.hasQueuedWarpOrder(companion);
      });
    }
  } catch { return false; }
  return false;
}
function authorizeCommand(session, root, value) {
  return root.graphID === 685 && root.activeTask === "start_repairing" && value === "balin_repairing" && evidence(session, "ship_hud");
}
function repair(session) {
  const { scene, site, characterID } = scoped(session), balin = actor(scene, site, "balin");
  if (!balin || balin.mode === "WARP") throw graphError("AIR_REPAIR_COMPANION_NOT_READY");
  if (jobs.state(characterID).encounter.repairStarted) return;
  jobs.update(characterID, value => { value.encounter.repairStarted = true; return value; });
  scene1.repair(scene, site, session);
}
async function message(context) {
  const { root, session, parameters: p } = context;
  if (root.graphID === 686) return require("./airCombatRuntime").message(context);
  if (root.ownerKey !== "air" || root.graphID !== 685 || resolveSessionCharacterID(session) !== root.characterID) throw graphError("AIR_ENCOUNTER_GRAPH_FORBIDDEN");
  const { scene, site, entity, characterID } = scoped(session);
  if (p.dungeon_spawn_id !== site.instanceID || p.solar_system_id !== scene.systemID) throw graphError("AIR_ENCOUNTER_MESSAGE_SCOPE");
  const common = { sceneKey: scene.sceneKey, instanceID: site.instanceID, operationID: 2423, shipID: entity.itemID, rootID: root.instanceID };
  // TQ's graph sends both in the same instant; the companions' arrival starts once.
  if (["BALIN_WARP_TO_SITE_1", "BALIN_SPAWN"].includes(p.message_key) && p.message_value === "ENABLED") {
    if (!jobs.state(characterID).encounter.scene1?.spawn) {
      jobs.update(characterID, value => { value.encounter.scene1 = { ...value.encounter.scene1, spawn: true }; return value; });
      scene1.spawn(scene, site, session);
    }
    return {};
  }
  if (p.message_key === "BALIN_REPAIR_PLAYER" && p.message_value === "ENABLED") { repair(session); return {}; }
  if (p.message_key === "BALIN_WARP_TO_SITE_2" && p.message_value === "ENABLED") {
    if (!evidence(session, "balin_warping")) throw graphError("AIR_FLEET_NOT_READY");
    const destination = siteFor(characterID, 2433);
    if (jobs.state(characterID).encounter.fleetTransition) return {};
    jobs.update(characterID, value => { value.encounter.fleetTransition = { status: "prepared", shipID: entity.itemID, sourceInstanceID: site.instanceID, destinationInstanceID: destination.instanceID }; return value; });
    // As on TQ, everyone aligns on the combat site, and warps there 18 ticks after this message.
    // The scene sends the tick's Warping FX ahead of the warp orders, as TQ did.
    // Each warp goes with the pilot's session of that tick (a reconnect replaces this one).
    scene1.depart(scene, site, session, destination, (ship, key, point, warpFactor) => key === "pilot"
      ? pilotDeparts(scene1.liveSession(characterID, session), point, destination, warpFactor, common, { warpingFxSent: true })
      : companionDeparts(scene, scene1.liveSession(characterID, session), ship, point, destination, warpFactor, { warpingFxSent: true }));
    await jobs.enqueue(characterID, "fleet-warp", 0, common);
    return {};
  }
  throw graphError("AIR_ENCOUNTER_MESSAGE_UNSUPPORTED", p.message_key);
}
// A fleet-warp job run again after its completion was lost: chapter 1.2 (or a later one) already
// runs on the job's root, so nothing is left to do. The departure itself is the scene's own
// timeline (scene1.depart, resumePending), which this job never touches.
function fleetWarpCommitted(session, job) {
  const characterID = resolveSessionCharacterID(session), current = jobs.state(characterID), transition = current?.encounter?.fleetTransition;
  const record = characters.getCharacterRecord(characterID), root = record?.serverNodeGraphs?.[job.rootID];
  const phase = require("./airTutorialDefinition").phaseForCheckpoint(record?.serverNodeGraphCheckpoints?.[49]);
  return Boolean(transition && transition.shipID === job.shipID && transition.sourceInstanceID === job.instanceID &&
    current.rootID === job.rootID && root && root.ownerKey === "air" && root.characterID === characterID &&
    root.graphID !== 685 && phase && phase.graphID !== 685);
}
async function handleJob(session, key, job) {
  if (key.startsWith("death:")) return require("./airCombatRuntime").handleJob(session, key, job);
  if (!require("./tutorialRuntime").getCharacterTutorialSnapshot(resolveSessionCharacterID(session)).canPlayTutorial) return { success: true, stale: true };
  // These older jobs have been replaced by the durable scene spawn flags and the authored timelines.
  if (key.startsWith("arrival:") || key.startsWith("reinforcement:")) return { success: true, stale: true };
  if (key.startsWith("combat-progress:")) return require("./airCombatRuntime").handleJob(session, key, job);
  if (key === "fleet-warp" && fleetWarpCommitted(session, job)) return { success: true, duplicate: true };
  let context;
  if (key === "fleet-arrival") {
    const characterID = resolveSessionCharacterID(session), scene = space().getSceneForSession(session), site = siteFor(characterID, 2433), entity = scene?.getShipEntityForSession(session);
    if (!scene || !site || scene.systemID !== site.solarSystemID || entity?.itemID !== job.shipID) return { success: true, deferred: true };
    context = { characterID, scene, site, entity };
  } else try { context = scoped(session, job.operationID); } catch { return { success: true, deferred: true }; }
  const { scene, site, entity, characterID } = context;
  const current = jobs.state(characterID), root = characters.getCharacterRecord(characterID).serverNodeGraphs?.[job.rootID];
  if (scene.sceneKey !== job.sceneKey || site.instanceID !== job.instanceID || entity.itemID !== job.shipID || !root || root.ownerKey !== "air") return { success: true, stale: true };
  if (key === "fleet-warp") {
    if (!root.stopped || root.activeTask !== "frigates_arrived") throw graphError("AIR_FLEET_GRAPH_NOT_STOPPED");
    // Scene 1.2 starts now, as on TQ with the message, before the fleet warps. Its client graph
    // switches off full stop / warp (command set 6) when it starts and switches them on again
    // on "Dungeon Entered" for the combat site (9105); its first step waits for the warp to
    // finish. Started after landing, the pilot is already in 9105: the switch-on runs before
    // the switch-off and Stop stays disabled for the whole scene.
    ok(characters.updateCharacterRecord(characterID, record => ({ ...record, serverNodeGraphCheckpoints: { ...record.serverNodeGraphCheckpoints, 49: 16 } })));
    ok(require("../../gameStore").flushTableSync("characters"));
    await callbacks.ensureForSession(session);
    return { success: true };
  }
  if (key === "fleet-arrival") {
    // Landing can recover a missed chapter handoff once the old graph has stopped.
    if (root.graphID === 685 && (!root.stopped || root.activeTask !== "frigates_arrived")) {
      return { success: true, retry: true };
    }
    const point = offset(site.position, template(2433).airEncounter.entryOffset);
    if (entity.mode === "WARP" || scene.hasQueuedWarpOrder(entity) || entity.dungeonCurrentInstanceID !== site.instanceID || Math.hypot(entity.position.x - point.x, entity.position.y - point.y, entity.position.z - point.z) > 100000) return { success: true, retry: true };
    ports().scopeShip(entity, site, 2433);
    jobs.update(characterID, value => { value.encounter.fleetTransition.status = "complete"; return value; });
    ok(characters.updateCharacterRecord(characterID, record => ({ ...record, serverNodeGraphCheckpoints: { ...record.serverNodeGraphCheckpoints, 49: 16 } })));
    ok(require("../../gameStore").flushTableSync("characters"));
    await callbacks.ensureForSession(session); return { success: true };
  }
  throw graphError("AIR_ENCOUNTER_JOB_UNKNOWN", key);
}
// The 2423 -> 2433 move is the server's warp, as on TQ: each ship to its own point at the combat
// site at TQ's warp factor, unjittered, with no warp capacitor.
function warpOptions(scene, characterID, destination, warpFactor) {
  // On either path the two sites stand as far apart as on TQ (316,000 km), inside each other's
  // deadspace sphere as far as the warp restriction can tell, and this scripted warp is the way
  // from one to the other.
  return { destinationStaticInstanceID: destination.instanceID, destinationDungeonSiteID: destination.spawnState.siteID, stopDistance: 0, warpJitter: null, ignoreWarpCapacitorCost: true,
    ...(warpFactor ? { warpSpeedAU: warpFactor / 1000 } : {}), ignoreDeadspaceWarpRestriction: true };
}
function warpPilot(scene, session, point, destination, warpFactor, extra = {}) {
  const ship = scene.getShipEntityForSession(session);
  if (!ship || ship.mode === "WARP" || scene.hasQueuedWarpOrder(ship) ||
      Math.hypot(ship.position.x - point.x, ship.position.y - point.y, ship.position.z - point.z) <= 100000) return;
  const result = scene.warpToPoint(session, point, { ...warpOptions(scene, resolveSessionCharacterID(session), destination, warpFactor), ...extra });
  if (!result?.success) throw graphError("AIR_PLAYER_WARP_FAILED", result?.errorMsg);
}
function pilotDeparts(session, point, destination, warpFactor, common, extra = {}) {
  const scene = space().getSceneForSession(session), characterID = resolveSessionCharacterID(session);
  // A pilot away at the warp tick stays "prepared": the reconnect warps them (resumePending).
  if (!scene?.getShipEntityForSession(session)) return;
  warpPilot(scene, session, point, destination, warpFactor, extra);
  jobs.update(characterID, value => { value.encounter.fleetTransition.status = "warping"; return value; });
  // Not awaited: the scene's tick goes on; the job settles once the pilot has landed.
  jobs.enqueue(characterID, "fleet-arrival", 1000, { ...common, operationID: 2433, instanceID: destination.instanceID }).catch(error => log().warn(`[AirEncounter] fleet arrival job: ${error.message}`));
}
// A companion goes with the combat site from now on (one that already has is left as it is).
function companionDeparts(scene, session, ship, point, destination, warpFactor, extra = {}) {
  if (ship.airNpeInstanceID === destination.instanceID) return;
  if (ship.mode !== "WARP" && !scene.hasQueuedWarpOrder(ship)) {
    // The pilot may be away: the companion's own owner is the pilot.
    const live = resolveSessionCharacterID(session) ? { session } : {};
    const result = scene.warpDynamicEntityToPoint(ship, point, { ...warpOptions(scene, ship.airNpeOwnerCharacterID, destination, warpFactor), ...live, ...extra });
    if (!result?.success) throw graphError("AIR_COMPANION_WARP_FAILED", result?.errorMsg);
  }
  Object.assign(ship, { dungeonSiteInstanceID: destination.instanceID, dungeonSiteID: destination.spawnState.siteID, airNpeInstanceID: destination.instanceID, airNpeOperationID: 2433 });
}
// What the fight left there goes with the sites: the NPCs' wrecks and the pilot's own wreck and
// corpse. Left behind, a later pilot's site on the freed lane or void system showed them.
function removeFightRemains(scene, belongs) {
  for (const entity of scene.getDynamicEntities()) {
    if (![186, 14].includes(Number(entity.groupID)) || !belongs(entity)) continue;
    const nativeWreck = require("../../space/npc/nativeNpcWreckService");
    if (require("../../space/npc/nativeNpcStore").getNativeWreck(entity.itemID)) ok(nativeWreck.destroyNativeWreck(entity.itemID, { broadcast: true }));
    else {
      scene.removeDynamicEntity(entity.itemID, { allowSessionOwned: true, broadcast: true });
      if (inventory.findItemById(entity.itemID)) ok(inventory.removeInventoryItem(entity.itemID, { removeContents: true }));
    }
  }
}
// The pilot woke at the home station after the pod death: the rescue and combat sites and their
// ships are done with, and go (the tutorial's jobs and state stay).
function retireSites(characterID) {
  const current = jobs.state(characterID);
  if (!current?.encounter) return;
  // Scene 2 stops with its sites, whatever retires them (pod death, skip).
  require("./airScene2").end(characterID);
  const scene = space().scenes.get(sitesSystemID(current.encounter));
  const instanceIDs = Object.values(current.encounter.sites || {}).map(site => site.instanceID);
  if (scene) {
    require("../../space/runtime/scriptedTimelines").cancelSiteTimelines(scene, instanceIDs);
    // Each carries its site's scope.
    removeFightRemains(scene, entity => [entity.dungeonSiteInstanceID, entity.airNpeInstanceID].some(id => instanceIDs.includes(Number(id))));
    ports().retire(scene, characterID, instanceIDs);
  }
  ok(require("../../gameStore").flushTableSync("items"));
  for (const operationID of [2423, 2433]) {
    const site = siteFor(characterID, operationID);
    if (site) ok(service().purgePrivateOperationForCharacter(characterID, site.instanceID, site.metadata.operationKey));
    require("../dungeon/operationSiteRuntime").removeOperationSpawnpointRecord(characterID, operationID);
  }
  ok(require("../../gameStore").flushTableSync("dungeonRuntimeState"));
}
function liveSession(characterID) {
  const found = require("../chat/sessionRegistry").findSessionByCharacterID(characterID);
  return found?.socket?.destroyed ? null : found;
}
// The tutorial ended with the pilot still in the void system. It has no station, gate or celestial,
// and the pod death that normally takes the pilot home will not come, so the pilot goes to the birth
// station now (the rescue hull stays behind: takeBackBoardingHull). An accepted death keeps its own
// route: a pod death ends at the home station, and a hull's death, which nothing may pre-empt, comes
// back here once it has settled (airCombatRuntime).
function leaveVoidSystem(characterID, { force = false } = {}) {
  const encounter = jobs.state(characterID)?.encounter, systemID = encounter?.voidSystemID, deaths = encounter?.combat?.deaths;
  if (!systemID || !force && (deaths?.pod || deaths?.ship?.status === "accepted")) return;
  ok(voidSystems().leave(characterID, encounter.entry.stationID, liveSession(characterID)));
  releaseVoidSystem(characterID);
  ok(require("../../gameStore").flushTablesSync(["items", "characters"]));
}
// The rescue hull (the Astero) is lost in scene 2, so a pilot who stops the tutorial before that
// death does not keep it either, on either path: one flying it goes to the birth station and steps
// into a capsule there, and the hull goes with its fit, boarded or not. Once the hull's death is
// accepted, that death takes the hull.
function takeBackBoardingHull(characterID) {
  const encounter = jobs.state(characterID)?.encounter, hull = encounter && inventory.findItemById(encounter.boardingHullID);
  if (!hull || encounter.combat?.deaths?.ship) return;
  const { stationID } = encounter.entry, session = liveSession(characterID);
  if (characters.getActiveShipRecord(characterID)?.itemID === hull.itemID) {
    if (session?._space) ok(require("../../space/transitions").jumpSessionToStation(session, stationID));
    const capsule = ok(inventory.ensureCapsuleForCharacter(characterID, stationID)).data;
    if (session && !session._space && Number(session.stationid || session.stationID) === stationID) {
      characters.syncInventoryItemForSession(session, capsule, { locationID: 0, flagID: 0, quantity: 0, singleton: 0, stacksize: 0 }, { emitCfgLocation: true });
      ok(characters.activateShipForSession(session, capsule.itemID, { emitNotifications: true, logSelection: true }));
    } else {
      ok(inventory.setActiveShipForCharacter(characterID, capsule.itemID));
      // Offline in the birth system (the ordinary path): the pilot wakes up at the station.
      if (Number(characters.getCharacterRecord(characterID)?.stationID) !== stationID) {
        const world = require("../../space/worldData"), system = world.getSolarSystemByID(world.getStationByID(stationID).solarSystemID);
        ok(characters.updateCharacterRecord(characterID, record => ({ ...record, stationID, structureID: null, solarSystemID: system.solarSystemID,
          constellationID: system.constellationID, regionID: system.regionID, worldSpaceID: 0 }), { expectedLocationTransitionReason: "station-jump" }));
      }
    }
  }
  space().scenes.get(Number(hull.locationID))?.removeDynamicEntity(hull.itemID, { broadcast: true });
  const removed = ok(inventory.removeInventoryItem(hull.itemID, { removeContents: true }));
  if (session) for (const change of removed.data?.changes || []) {
    const state = change?.removed === true && change.previousData && inventory.buildRemovedItemNotificationState(change.previousData);
    if (state) characters.syncInventoryItemForSession(session, state, change.previousData, { emitCfgLocation: true });
  }
  ok(require("../../gameStore").flushTablesSync(["items", "characters"]));
}
// A pilot who stops the tutorial in the opening goes to the birth station, as on Tranquility. The
// void path's leave and the hull's return dock them already; this is the ordinary path's capsule
// (the scenes run in the birth system), online or not. Later chapters fly in ordinary space and
// move nobody; a death under way takes the pilot home itself.
function dockAtBirthStation(characterID) {
  const current = jobs.state(characterID), encounter = current?.encounter, deaths = encounter?.combat?.deaths;
  if (!encounter || current.phaseGraphID && ![685, 686].includes(current.phaseGraphID) || deaths?.pod || deaths?.ship?.status === "accepted") return;
  const { stationID } = encounter.entry, record = characters.getCharacterRecord(characterID), ship = characters.getActiveShipRecord(characterID);
  if (!ship || record?.stationID || record?.structureID) return;
  const session = liveSession(characterID);
  if (session) {
    if (session._space) ok(require("../../space/transitions").jumpSessionToStation(session, stationID));
    return;
  }
  const scene = space().scenes.get(Number(ship.locationID));
  if (scene?.getEntityByID(ship.itemID)) scene.removeDynamicEntity(ship.itemID, { allowSessionOwned: true, broadcast: true });
  ok(inventory.dockShipToStation(ship.itemID, stationID));
  const world = require("../../space/worldData"), system = world.getSolarSystemByID(world.getStationByID(stationID).solarSystemID);
  ok(characters.updateCharacterRecord(characterID, value => ({ ...value, stationID, structureID: null, solarSystemID: system.solarSystemID,
    constellationID: system.constellationID, regionID: system.regionID, worldSpaceID: 0 }), { expectedLocationTransitionReason: "station-jump" }));
  ok(require("../../gameStore").flushTablesSync(["items", "characters"]));
}
// Clears what the fight left behind and hands the system back. Asks by holder, not by the
// encounter's system: long after this pilot's tutorial that system may be someone else's.
function releaseVoidSystem(characterID) {
  const lease = voidSystems().find(VOID_OWNER, characterID);
  if (lease) ok(voidSystems().release(lease.systemID, lease));
}
// The tutorial was skipped at character selection, or was skipped and its cleanup has not run yet.
// The pilot goes home now, before the selection is built around where they are.
function leaveBeforeSelection(characterID) {
  const encounter = jobs.state(characterID)?.encounter, deaths = encounter?.combat?.deaths;
  if (!encounter || deaths?.pod || deaths?.ship?.status === "accepted") return;
  if (encounter.voidSystemID) { retireSites(characterID); leaveVoidSystem(characterID); }
  takeBackBoardingHull(characterID);
  dockAtBirthStation(characterID);
}
// A pilot gone for longer than a hold lasts starts over: back at the birth station in a capsule,
// nothing of the run left, and the next login is a first login with a new run and system. Only
// pilots who have not died yet hold a system, so this is at most the first two scenes, and the
// boarding hull is the only thing those grant. A new run ID leaves the old run's jobs stale. Every
// step can be repeated, and the hold goes last, so a crash part-way is finished at the next login.
function restartAfterAbsence(lease) {
  const characterID = Number(lease.key);
  let encounter = jobs.state(characterID)?.encounter, deaths = encounter?.combat?.deaths;
  // Claimed, but the run never came to use it.
  if (encounter?.voidSystemID !== lease.systemID) { releaseVoidSystem(characterID); return true; }
  // A death under way is settled now, without the pilot, as at server start. A pod death ends the
  // scenes and takes them home; a hull death alone leaves them in the capsule, and they start over.
  if (deaths?.ship?.status === "accepted" || deaths?.pod?.status === "accepted") {
    require("./airCombatRuntime").settleWithoutPilot(characterID);
    ({ encounter } = jobs.state(characterID)); deaths = encounter.combat.deaths;
  }
  // The pod death has taken the pilot home, and its own cleanup did not get as far as freeing the
  // system. That cleanup is finished here; the run goes on, past the scenes a restart would repeat.
  if (deaths?.pod?.status === "complete") { retireSites(characterID); releaseVoidSystem(characterID); return true; }
  if (!require("./tutorialRuntime").getCharacterTutorialSnapshot(characterID).canPlayTutorial) { leaveBeforeSelection(characterID); return true; }
  retireSites(characterID);
  const { stationID } = encounter.entry;
  ok(voidSystems().leave(characterID, stationID));
  const hull = inventory.findItemById(encounter.boardingHullID);
  if (hull) {
    if (characters.getActiveShipRecord(characterID)?.itemID === hull.itemID) {
      ok(inventory.setActiveShipForCharacter(characterID, ok(inventory.ensureCapsuleForCharacter(characterID, stationID)).data.itemID));
    }
    space().scenes.get(Number(hull.locationID))?.removeDynamicEntity(hull.itemID, { broadcast: true });
    ok(inventory.removeInventoryItem(hull.itemID, { removeContents: true }));
  }
  ok(characters.updateCharacterRecord(characterID, record => ({
    ...record, airNpeState: 1, authoredAirTutorial: null,
    serverNodeGraphCheckpoints: { ...record.serverNodeGraphCheckpoints, 49: 0 },
    serverNodeGraphs: Object.fromEntries(Object.entries(record.serverNodeGraphs || {}).filter(([, root]) => root.ownerKey !== "air")),
  })));
  ok(require("../../gameStore").flushTablesSync(["items", "characters"]));
  releaseVoidSystem(characterID);
  return true;
}
async function cleanup(characterID) {
  await jobs.cancel(characterID);
  retireSites(characterID);
  leaveVoidSystem(characterID);
  takeBackBoardingHull(characterID);
  dockAtBirthStation(characterID);
  // A death accepted before the skip still comes (nothing may pre-empt it), with no battleship
  // left to deal it, as after a restart (airCombatRuntime reconcileAccepted). Once a hull's death
  // has settled, its job takes the capsule home.
  await require("./airCombatRuntime").reconcileAccepted(characterID);
}
jobs.registerHandler(handleJob);
module.exports = { ensure, prepareForSelection, blackboard, evidence, authorizeCommand, message, cleanup, retireSites, leaveBeforeSelection, leaveVoidSystem, dockAtBirthStation, releaseVoidSystem, restartAfterAbsence, siteFor, companionSpecs, handleBoarding,
  scoped,
  async resumePending(session) {
    const characterID = resolveSessionCharacterID(session);
    const current = await ensure(session, jobs.state(characterID), { graphID: 685 });
    // The fleet's departure was under way when the pilot left: it is lost with the scene's
    // timeline, so everyone who has not arrived warps to their point now.
    const transition = current.encounter.fleetTransition;
    if (["prepared", "warping"].includes(transition?.status)) {
      const scene = space().getSceneForSession(session), source = siteFor(characterID, 2423), destination = siteFor(characterID, 2433);
      if (source && destination && scene?.systemID === destination.solarSystemID &&
          scene.getShipEntityForSession(session)?.itemID === transition.shipID && !scene1.departing(scene, source)) {
        const roots = characters.getCharacterRecord(characterID).serverNodeGraphs || {};
        // Chapter 686 can already be running on the same root when departure is recovered.
        const rootID = roots[current.rootID]?.ownerKey === "air" ? current.rootID :
          Object.values(roots).find(root => root.ownerKey === "air" && root.graphID === 685)?.instanceID;
        if (!rootID) throw graphError("AIR_FLEET_ROOT_MISSING");
        const common = { sceneKey: scene.sceneKey, instanceID: source.instanceID, operationID: 2423, shipID: transition.shipID, rootID };
        for (const [key, point, warpFactor] of scene1.departureWarps(destination)) {
          if (key === "pilot") {
            if (transition.status === "prepared" || !current.encounter.jobs?.["fleet-arrival"]) pilotDeparts(session, point, destination, warpFactor, common);
            else warpPilot(scene, session, point, destination, warpFactor);
            continue;
          }
          const companion = scene1.shipEntity(scene, source, key);
          if (companion) companionDeparts(scene, session, companion, point, destination, warpFactor);
        }
      }
    }
    await jobs.resume(characterID);
  },
  waiting(characterID) { return ["prepared", "warping"].includes(jobs.state(characterID)?.encounter?.fleetTransition?.status); },
  configure(value) { callbacks = value; } };
