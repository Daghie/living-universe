"use strict";

const characters = require("../character/characterState");
const inventory = require("../inventory/itemStore");
const dungeon = require("../dungeon/dungeonRuntime");
const authority = require("../dungeon/dungeonAuthority");
const extraction = require("../mining/airMiningSettlement");
const { graphError } = require("../nodegraph/nodeGraphCompiler");
const { cloneValue: clone } = require("../../common/clone");
const TEMPLATE_ID = "evejs.air-tutorial:9245";
const ROCK_IDS = Object.freeze([1114285, 1114286, 1114287]);
const WRECK_OBJECT_ID = 1114288;
// Scene 2.1.01 counts the pilot as arrived only within 5,000 km of the client's
// "2.1._beacon_item_id", and steps 2.1.02-2.1.05 run only while that check passes. The site
// entity (entry_item_id_mining_dungeon) is shown only in the pilot's bubble, ~265 km from the
// warp-in point, so the client never has that ball. The site's big asteroid (this dungeon
// object, same spot as the site entity) is visible site-wide (content pack 1.0.4).
const BEACON_OBJECT_ID = 1114302;
const LOOT_BOX_TYPE_ID = 60784;
const ports = () => require("../dungeon/dungeonUniverseSiteService").airMiningPorts;
const runtime = () => require("../../space/runtime");
function ok(result) { if (!result?.success) throw graphError("AIR_MINING_ACTION_FAILED", result?.errorMsg); return result; }
function saveCharacter(characterID, state) {
  ok(characters.updateCharacterRecord(characterID, record => ({ ...record, authoredAirTutorial: clone(state) })));
  ok(require("../../gameStore").flushTableSync("characters"));
}
function siteFor(characterID) {
  const state = characters.getCharacterRecord(characterID)?.authoredAirTutorial;
  const site = state?.miningInstanceID && dungeon.getInstance(state.miningInstanceID);
  return site?.ownership?.characterID === characterID && site.templateID === TEMPLATE_ID && site.metadata?.operationKey === `air:${state.runID}:mining` && site.lifecycleState === "active" ? site : null;
}
function entities(scene, site) {
  return [...(scene?.staticEntitiesByID?.values() || []), ...(scene?.getDynamicEntities() || [])].filter(entity => entity.dungeonSiteInstanceID === site.instanceID);
}
function object(scene, site, objectID) { return entities(scene, site).find(entity => Number(entity.dunObjectID || entity.dungeonSourceObjectID) === Number(objectID)) || null; }
// The pilot's warp-in at the owned site: the site's position plus the installed pack's entry
// offset. Always computed afresh, so a pack that moves the entry also moves a saved run's warp.
function entryPosition(site) {
  if (!site) return null;
  const offset = authority.getTemplateByID(TEMPLATE_ID)?.airEncounter?.mining?.entryOffset;
  if (!offset || ["x", "y", "z"].some(axis => !Number.isFinite(offset[axis]))) throw graphError("AIR_MINING_ENTRY_MISSING");
  return { x: site.position.x + offset.x, y: site.position.y + offset.y, z: site.position.z + offset.z };
}
function beaconID(characterID) {
  const site = siteFor(characterID);
  return Number(site && object(runtime().scenes.get(site.solarSystemID), site, BEACON_OBJECT_ID)?.itemID) || null;
}
// The wreck can come back with a new item ID after the site was rebuilt or the server
// restarted. Graph values saved before still name the old one; they mean the current wreck.
function currentItemID(characterID, itemID) {
  const state = characters.getCharacterRecord(characterID)?.authoredAirTutorial;
  return state?.miningRetiredWreckIDs?.includes(Number(itemID)) && state.miningWreckID ? state.miningWreckID : Number(itemID);
}
// Step 2.1.05 wants the box from the site's wreck. Keep the remembered box while it still
// exists (in a station, or in a container or ship that still exists); otherwise the wreck was
// re-created, and EveJS seeds a site's loot only once, so a re-created wreck is empty: put the
// box back and remember that one.
function lootBoxIDs(state, wreckID) {
  const reachable = (id) => {
    const item = inventory.findItemById(id);
    return Boolean(item && (Number(item.locationID) < 1e9 || inventory.findItemById(item.locationID)));
  };
  if (state.miningSourceItemIDs?.some(reachable)) return state.miningSourceItemIDs;
  const boxes = () => inventory.listContainerItems(null, wreckID).filter(item => item.typeID === LOOT_BOX_TYPE_ID).map(item => item.itemID);
  if (!boxes().length) ok(inventory.grantItemsToOwnerLocation(1, wreckID, 5, [{ itemType: LOOT_BOX_TYPE_ID, quantity: 1 }]));
  return boxes();
}
function persist(site, updates) {
  dungeon.mergeSpawnState(site.instanceID, { airMining: { ...clone(dungeon.getInstance(site.instanceID).spawnState.airMining || {}), ...updates } });
  ok(require("../../gameStore").flushTableSync("dungeonRuntimeState"));
}
function purgeSite(characterID) {
  const site = siteFor(characterID);
  if (!site) return;
  extraction.reconcile(site.instanceID);
  const scene = runtime().scenes.get(site.solarSystemID);
  activeSites.delete(site.instanceID);
  for (const actor of entities(scene, site).filter(entity => entity.airMiningActorKey)) {
    ok(ports().remove(scene, actor, { broadcast: true, suppressWreck: true, reason: "air-cleanup" }));
  }
  ok(require("../dungeon/dungeonUniverseSiteService").purgePrivateOperationForCharacter(characterID, site.instanceID, site.metadata.operationKey));
  ok(require("../../gameStore").flushTableSync("dungeonRuntimeState"));
  require("../dungeon/operationSiteRuntime").removeOperationSpawnpointRecord(characterID, 2674);
}
function ensureSite(session, state, root = null) {
  if (!session._space) return state;
  let site = siteFor(state.characterID);
  if (state.miningInstanceID && !site) throw graphError("AIR_MINING_INSTANCE_STALE");
  if (site && site.solarSystemID !== Number(session.solarsystemid2 || session.solarsystemid)) throw graphError("AIR_MINING_SYSTEM_STALE");
  if (site) extraction.reconcile(site.instanceID);
  const result = ok(require("../dungeon/dungeonUniverseSiteService").spawnTemplateForSession(session, TEMPLATE_ID, {
    operationKey: `air:${state.runID}:mining`, broadcast: false, spawnEncounters: false,
    // 7 AU out, on the pilot's own lane (operationSiteRuntime.pilotLanePosition).
    markCurrentDungeonRoom: false,
    position: state.miningPosition || require("../dungeon/operationSiteRuntime").pilotLanePosition(session, 7 * 149597870700), spawnOffsetMeters: 7 * 149597870700,
  }));
  site = dungeon.getInstance(result.data.instance.instanceID);
  state.miningInstanceID = site.instanceID; state.miningPosition = site.position; state.miningSystemID = site.solarSystemID;
  // Skip must find an owned instance even when later actor creation fails.
  // Commit the site's inventory and runtime before publishing its pointer.
  ok(require("../../gameStore").flushTableSync("items"));
  ok(require("../../gameStore").flushTableSync("dungeonRuntimeState"));
  saveCharacter(state.characterID, state);
  const scene = runtime().getSceneForSession(session);
  ports().scope(scene, site);
  const template = authority.getTemplateByID(TEMPLATE_ID);
  if (!template?.airEncounter?.mining) throw graphError("AIR_MINING_CONTENT_VERSION_REQUIRED");
  // Tranquility creates the fleet when the pilot's warp to the site starts (atom 408, spawnFleet),
  // about 30 s before the pilot lands; the content pack's actor positions and velocities are for
  // that moment. A pilot already inside the site gets it at once.
  const inside = scene.getShipEntityForSession(session)?.dungeonCurrentInstanceID === site.instanceID;
  if (dungeon.getInstance(site.instanceID).spawnState.airMining?.fleetSpawned || inside) ports().actors(scene, site, template.airEncounter.actors);
  activeSites.set(site.instanceID, site.solarSystemID);
  const wreck = object(scene, site, WRECK_OBJECT_ID);
  if (!wreck) throw graphError("AIR_MINING_WRECK_MISSING");
  if (state.miningWreckID && state.miningWreckID !== wreck.itemID) {
    state.miningRetiredWreckIDs = [...new Set([...(state.miningRetiredWreckIDs || []), state.miningWreckID])].slice(-8);
  }
  state.miningWreckID = wreck.itemID;
  state.miningSourceItemIDs = lootBoxIDs(state, wreck.itemID);
  // Rebuild the graph's presentation policy before any resumed action or
  // native acquisition. The durable extraction ledger decides depletion.
  extraction.reconcile(site.instanceID, scene);
  const checkpoint = Number(characters.getCharacterRecord(state.characterID).serverNodeGraphCheckpoints?.[49]);
  const activeObjectID = ({ 50: ROCK_IDS[0], 51: ROCK_IDS[0], 52: ROCK_IDS[1], 56: ROCK_IDS[2] })[checkpoint];
  for (const id of ROCK_IDS) {
    const rock = object(scene, site, id);
    if (rock) ports().targetable(scene, rock, id === activeObjectID);
  }
  const reveal = [53, 54, 57].includes(checkpoint) || root?.blackboard?.dungeon_state === "loot_wreck" || root?.blackboard?.dungeon_state === "return_loot";
  if (Boolean(wreck.cloaked) === reveal) ports().cloak(scene, wreck, !reveal, { uncloakRenderFxOptions: UNCLOAK_FX });
  replayCommands(scene, site);
  require("../dungeon/operationSiteRuntime").registerOperationSpawnpointRecord({ characterID: state.characterID, siteID: 2674, solarSystemID: site.solarSystemID, spawnID: site.instanceID, dungeonInstanceID: site.instanceID, position: entryPosition(site) });
  saveCharacter(state.characterID, state);
  ok(require("../../gameStore").flushTableSync("dungeonRuntimeState"));
  return state;
}
// Saved fleet commands, applied again after a restart or once the fleet exists.
function replayCommands(scene, site) {
  for (const [group, command] of Object.entries(dungeon.getInstance(site.instanceID).spawnState.airMining?.commands || {})) {
    for (const selected of command.kind ? [command] : [command.movement, command.effect]) {
      if (selected) applyCommand(scene, site, group, selected, { replay: true });
    }
  }
}
function spawnFleet(scene, site) {
  if (!airState(site).fleetSpawned) persist(site, { fleetSpawned: true });
  ports().actors(scene, site, authority.getTemplateByID(TEMPLATE_ID).airEncounter.actors);
  replayCommands(scene, site);
}
function evidence(session, task, state) {
  const site = siteFor(state.characterID), ship = characters.getActiveShipRecord(state.characterID);
  if (!site || !ship || ship.ownerID !== state.characterID) return false;
  const inSite = session._space && runtime().getSceneForSession(session)?.getShipEntityForSession(session)?.dungeonCurrentInstanceID === site.instanceID;
  if (task === "2.1.01_enter_mining_site") return Boolean(inSite);
  const index = ["2.1.02_mine_asteroid_1", "2.1.03_mine_asteroid_2", "2.1.04_mine_asteroid_3"].indexOf(task);
  if (index >= 0) return Boolean(inSite && extraction.harvested(site.instanceID, ROCK_IDS[index]) >= 38);
  const record = characters.getCharacterRecord(state.characterID);
  const originalBox = state.miningSourceItemIDs?.some(id => { const item = inventory.findItemById(id); return item?.ownerID === state.characterID && item.typeID === 60784 && [ship.itemID, record.stationID].includes(item.locationID); });
  if (task === "2.1.05_loot_wreck") return Boolean(inSite && originalBox);
  // Back at the birth station (graph 732 docks at air_station_id), not at another station.
  if (task === "2.1.06_back_to_station") return Boolean(require("./airBirthLocation").atStation(session, state)
    && originalBox && ROCK_IDS.every(id => extraction.harvested(site.instanceID, id) >= 38));
  return false;
}
function scoped(context) {
  const { root, instance, session, parameters: p } = context;
  if (root.ownerKey !== "air" || root.graphID !== 711 || ![711, 737].includes(instance.graphID) || !session || session.characterID !== root.characterID || session.socket?.destroyed) throw graphError("AIR_MINING_GRAPH_FORBIDDEN");
  const site = siteFor(root.characterID);
  const scene = runtime().getSceneForSession(session) || (site && runtime().scenes.get(site.solarSystemID));
  if (!site || Number(session.solarsystemid2 || session.solarsystemid) !== site.solarSystemID || scene?.systemID !== site.solarSystemID || p.solar_system_id && Number(p.solar_system_id) !== site.solarSystemID || p.dungeon_spawn_id && Number(p.dungeon_spawn_id) !== site.instanceID || p.spawn_id && Number(p.spawn_id) !== site.instanceID) throw graphError("AIR_MINING_SCENE_FORBIDDEN");
  return { site, scene };
}
// The fleet's fake mining, as Tranquility shows it. A miner's beam starts once, with the
// arguments below: duration is the miner's distance to the rock's centre, 99 cycles, no
// module. Each miner starts its delay (content pack fakeMining.startDelaysByRock) after the
// miners' orbit command; a miner not listed for a rock starts in the tick that rock is mined
// out, and every miner starts at once on a rock that has no list. Nothing stops a beam between
// rocks, and a pilot arriving later is not shown beams that started before.
// The haulers escort Elias and make one trip to the Athanor (haulerCycle), timed from the
// miners' orbit command to the second rock. Pending steps are kept in the site's spawn state
// and run from the scene tick (tickScene).
const UNCLOAK_FX = Object.freeze({ start: true, active: false, argCount: 9 });
const activeSites = new Map();
function contract() { return authority.getTemplateByID(TEMPLATE_ID).airEncounter.mining; }
function airState(site) { return clone(dungeon.getInstance(site.instanceID).spawnState.airMining || {}); }
function actorByKey(scene, site, key) { return entities(scene, site).find(entity => entity.airMiningActorKey === key) || null; }
function centreDistance(a, b) { return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z); }
function startBeam(scene, actor, rock) {
  scene.broadcastSpecialFx(actor.itemID, "effects.Mining", {
    moduleID: actor.itemID, targetID: rock.itemID, exactArgs: true, isOffensive: false, start: true, active: 0,
    duration: centreDistance(actor.position, rock.position), repeat: contract().fakeMining.repeat, startTime: null, timeFromStart: 0, graphicInfo: null,
  }, actor);
}
function stopBeam(scene, actor, rockItemID) {
  scene.broadcastSpecialFx(actor.itemID, "effects.Mining", {
    moduleID: actor.itemID, targetID: rockItemID, exactArgs: true, isOffensive: false, start: false, active: 0,
    duration: null, repeat: null, startTime: null, timeFromStart: 0, graphicInfo: null, stopAfterTargetRemoved: true,
  }, actor);
}
function nowMs(scene) { return scene.getCurrentWallclockMs(); }
function planFakeMining(scene, site, state, actors, rock) {
  const objectID = Number(rock.dunObjectID || rock.dungeonSourceObjectID);
  const delays = contract().fakeMining.startDelaysByRock?.[String(objectID)];
  const anchor = state.orbitAt?.miners?.atMs ?? nowMs(scene);
  state.beams ||= {};
  state.pending = (state.pending || []).filter(step => step.kind !== "beam" && step.kind !== "beamOnRemoval");
  for (const actor of actors) {
    const key = actor.airMiningActorKey;
    if (state.beams[key]?.objectID === objectID) continue;
    if (!delays) { startBeam(scene, actor, rock); state.beams[key] = { objectID, itemID: rock.itemID }; continue; }
    if (delays[key] === undefined) { state.pending.push({ kind: "beamOnRemoval", actorKey: key, objectID }); continue; }
    // Half a second early: the step runs in the tick of its whole second.
    const atMs = anchor + delays[key] * 1000 - 500;
    if (atMs <= nowMs(scene)) { startBeam(scene, actor, rock); state.beams[key] = { objectID, itemID: rock.itemID }; }
    else state.pending.push({ kind: "beam", atMs, actorKey: key, objectID });
  }
}
function planHaulerCycle(scene, state) {
  const cycle = contract().haulerCycle;
  if (!cycle || state.haulerCycleStarted) return;
  const at = (seconds) => nowMs(scene) + seconds * 1000 - 500;
  state.haulerCycleStarted = true;
  state.pending = [...(state.pending || []),
    ...cycle.legs.map(leg => ({ kind: "haulerDock", atMs: at(leg.afterSeconds), actorKey: leg.actorKey })),
    { kind: "haulerCloak", atMs: at(cycle.cloakAfterSeconds) },
    { kind: "haulerUncloak", atMs: at(cycle.uncloakAfterSeconds) },
    { kind: "haulerEscort", atMs: at(cycle.returnAfterSeconds) }];
}
function escortHaulers(scene, site) {
  const cycle = contract().haulerCycle;
  const elias = entities(scene, site).find(entity => entity.typeID === cycle.escortTypeID && entity.airMiningActorKey);
  if (!elias) throw graphError("AIR_MINING_TARGET_MISSING");
  for (const hauler of entities(scene, site).filter(entity => entity.airMiningGroup === "haulers")) {
    if (!scene.followShipEntity(hauler, elias.itemID, cycle.escortRangeMeters)) throw graphError("AIR_MINING_MOVEMENT_REFUSED");
  }
}
function runStep(scene, site, state, step) {
  const cycle = contract().haulerCycle;
  const haulers = () => entities(scene, site).filter(entity => entity.airMiningGroup === "haulers");
  if (step.kind === "beam") {
    const actor = actorByKey(scene, site, step.actorKey), rock = object(scene, site, step.objectID);
    if (actor && rock) { startBeam(scene, actor, rock); state.beams = { ...state.beams, [step.actorKey]: { objectID: step.objectID, itemID: rock.itemID } }; }
  } else if (step.kind === "haulerDock") {
    const actor = actorByKey(scene, site, step.actorKey), dock = object(scene, site, cycle.dockObjectID);
    if (actor && dock) scene.followShipEntity(actor, dock.itemID, cycle.dockRangeMeters);
  } else if (step.kind === "haulerCloak") {
    for (const hauler of haulers()) ports().cloak(scene, hauler, true, { cloakMode: cycle.cloakMode, uncloakRange: cycle.uncloakRangeMeters, cloakSpecialFx: false });
  } else if (step.kind === "haulerUncloak") {
    for (const hauler of haulers()) {
      const offset = cycle.uncloakOffsets[hauler.airMiningActorKey];
      if (offset) ok(scene.teleportDynamicEntityToPoint(hauler, { x: site.position.x + offset.x, y: site.position.y + offset.y, z: site.position.z + offset.z }));
      ports().cloak(scene, hauler, false, { uncloakRenderFxOptions: UNCLOAK_FX });
    }
  } else if (step.kind === "haulerEscort") escortHaulers(scene, site);
}
// A rock was mined out and removed: the miners still waiting for it start their beam on it now.
function rockRemoved(scene, site, rock) {
  const state = airState(site);
  const waiting = (state.pending || []).filter(step => (step.kind === "beam" || step.kind === "beamOnRemoval") && step.objectID === rock.dunObjectID);
  if (!waiting.length) return;
  for (const step of waiting) {
    const actor = actorByKey(scene, site, step.actorKey);
    if (actor) { startBeam(scene, actor, rock); state.beams = { ...state.beams, [step.actorKey]: { objectID: rock.dunObjectID, itemID: rock.itemID } }; }
  }
  persist(site, { pending: state.pending.filter(step => !waiting.includes(step)), beams: state.beams });
}
function tickScene(scene) {
  for (const [instanceID, systemID] of activeSites) {
    if (systemID !== scene.systemID) continue;
    const site = dungeon.getInstance(instanceID);
    if (!site || site.lifecycleState !== "active") { activeSites.delete(instanceID); continue; }
    const state = airState(site), now = nowMs(scene);
    const due = (state.pending || []).filter(step => Number.isFinite(step.atMs) && step.atMs <= now).sort((a, b) => a.atMs - b.atMs);
    if (!due.length) continue;
    state.pending = state.pending.filter(step => !due.includes(step));
    for (const step of due) runStep(scene, site, state, step);
    persist(site, { pending: state.pending, beams: state.beams });
  }
}
function applyCommand(scene, site, group, command, options = {}) {
  const contractData = contract();
  const descriptor = contractData.allowedTargets[String(command.target)];
  const target = descriptor?.kind === "actorType" ? entities(scene, site).find(entity => entity.typeID === descriptor.typeID) : object(scene, site, descriptor?.dungeonObjectID);
  const actors = entities(scene, site).filter(entity => entity.airMiningGroup === group);
  // Distance comes from the current pack, also for a command saved by an older one.
  const authored = Object.values(contractData.commands || {}).find(entry => entry.kind === command.kind && entry.groups?.includes(group));
  if (authored) command = { ...command, rangeMeters: authored.rangeMeters };
  activeSites.set(site.instanceID, site.solarSystemID);
  if (command.kind === "startFakeMining" || command.kind === "stopFakeMining") {
    // Beams are never replayed: a returning pilot sees them start again only with the next rock.
    if (options.replay) return;
    const state = airState(site);
    if (command.kind === "startFakeMining") {
      if (!target) return;
      planFakeMining(scene, site, state, actors, target);
    } else {
      state.pending = (state.pending || []).filter(step => step.kind !== "beam" && step.kind !== "beamOnRemoval");
      for (const actor of actors) {
        const beam = state.beams?.[actor.airMiningActorKey];
        if (beam) stopBeam(scene, actor, beam.itemID);
      }
      state.beams = {};
    }
    persist(site, { pending: state.pending, beams: state.beams });
    return;
  }
  if (command.kind === "startHaulerCycle") { escortHaulers(scene, site); return; }
  if (!target) throw graphError("AIR_MINING_TARGET_MISSING");
  for (const actor of actors) {
    if (command.kind === "follow" && !scene.followShipEntity(actor, target.itemID, command.rangeMeters || 1000)) throw graphError("AIR_MINING_MOVEMENT_REFUSED");
    if (command.kind === "orbit" && !scene.orbitShipEntity(actor, target.itemID, command.rangeMeters || 500)) throw graphError("AIR_MINING_MOVEMENT_REFUSED");
  }
  if (command.kind === "orbit" && group === "miners" && !options.replay) {
    const state = airState(site);
    state.orbitAt = { ...state.orbitAt, miners: { target: command.target, atMs: nowMs(scene) } };
    if (Number(command.target) === contractData.haulerCycle?.anchorOrbitTarget) planHaulerCycle(scene, state);
    persist(site, { orbitAt: state.orbitAt, pending: state.pending || [], haulerCycleStarted: Boolean(state.haulerCycleStarted) });
  }
}
function choreography(scene, site, p) {
  const contract = authority.getTemplateByID(TEMPLATE_ID).airEncounter.mining;
  const binding = contract.messageBindings[p.message_key];
  if (!binding) throw graphError("AIR_MINING_COMMAND_FORBIDDEN");
  const state = clone(site.spawnState.airMining || {}), targets = state.targets || {};
  if (binding.kind === "target") {
    if (!contract.allowedTargets[String(p.message_value)]) throw graphError("AIR_MINING_TARGET_FORBIDDEN");
    targets[binding.group] = Number(p.message_value); persist(site, { targets }); return {};
  }
  const command = contract.commands[p.message_value];
  if (!command?.groups.includes(binding.group)) throw graphError("AIR_MINING_COMMAND_FORBIDDEN");
  const selected = { kind: command.kind, rangeMeters: command.rangeMeters, target: targets[binding.group] };
  const slot = ["startFakeMining", "stopFakeMining"].includes(command.kind) ? "effect" : command.kind === "stageTarget" ? "staged" : "movement";
  const commands = { ...state.commands, [binding.group]: { ...state.commands?.[binding.group], [slot]: selected } };
  persist(site, { commands });
  applyCommand(scene, site, binding.group, selected);
  return {};
}
function register(graphs, encounter) {
  const supports = ({ graphID, ownerKey }) => ownerKey === "air" && [711, 737].includes(graphID);
  for (const atomID of [214, 278, 408, 409, 457, 459, 460, 461, 464]) graphs.registerAtom(4, atomID, context => {
    const { root, session, parameters: p } = context;
    if (atomID === 278 && [685, 686].includes(root.graphID)) return encounter.message(context);
    if (atomID === 214 && root.ownerKey === "air" && root.graphID === 711 && !siteFor(root.characterID) && Number(p.spawn_id) === characters.getCharacterRecord(root.characterID)?.authoredAirTutorial?.miningInstanceID) return {};
    if (atomID === 409) {
      if (p.dungeon_id !== 9245) throw graphError("AIR_MINING_DUNGEON_FORBIDDEN");
      ensureSite(session, characters.getCharacterRecord(root.characterID).authoredAirTutorial, root);
    }
    const { scene, site } = scoped(context);
    if (atomID === 409) return { spawn_id: site.instanceID, beacon_id: site.spawnState.siteID, entry_position: entryPosition(site) };
    if (atomID === 408) {
      // "Warp to Site" while already inside: EveJS refuses it (DunCannotWarpWithinComplex), and
      // the failed action is replayed at every login. The pilot is already there: done.
      if (scene.getShipEntityForSession(session)?.dungeonCurrentInstanceID === site.instanceID) return {};
      spawnFleet(scene, site);
      // AIR's instance warps land unjittered. The graph's position is the entry saved at the
      // site's setup; a later pack can have moved it, so the warp goes to the current one.
      ok(runtime().warpToPoint(session, entryPosition(site), { destinationStaticInstanceID: site.instanceID, destinationDungeonSiteID: site.spawnState.siteID, stopDistance: 0, warpJitter: null, ignoreWarpCapacitorCost: true }));
      return {};
    }
    if (atomID === 278) return choreography(scene, site, p);
    if (atomID === 214) { purgeSite(root.characterID); return {}; }
    const entity = p.item_id ? scene.getEntityByID(currentItemID(root.characterID, p.item_id)) : object(scene, site, p.dungeon_object_id);
    if (!entity && atomID === 464 && ROCK_IDS.includes(Number(p.dungeon_object_id)) && extraction.harvested(site.instanceID, Number(p.dungeon_object_id)) >= 38) return {};
    if (!entity || entity.dungeonSiteInstanceID !== site.instanceID) throw graphError("AIR_MINING_OBJECT_FORBIDDEN");
    if ([457, 459].includes(atomID)) ports().targetable(scene, entity, atomID === 457);
    else if ([460, 461].includes(atomID)) ports().cloak(scene, entity, atomID === 460, { uncloakRenderFxOptions: UNCLOAK_FX });
    else if (atomID === 464) {
      if (extraction.harvested(site.instanceID, Number(p.dungeon_object_id)) < 38) throw graphError("AIR_MINING_ROCK_UNFINISHED");
      const rock = { itemID: entity.itemID, dunObjectID: Number(p.dungeon_object_id), position: { ...entity.position } };
      ok(ports().remove(scene, entity, { broadcast: true }));
      rockRemoved(scene, site, rock);
    }
    return {};
  }, atomID === 278 ? ({ graphID, ownerKey }) => ownerKey === "air" && [685, 686, 711, 737].includes(graphID) : supports);
  graphs.registerAtom(30, 458, context => { const { scene, site } = scoped(context); const entity = object(scene, site, context.parameters.dungeon_object_id); if (!entity) throw graphError("AIR_MINING_OBJECT_MISSING"); return { item_id: entity.itemID }; }, supports);
}
function retainOre(context) {
  const { site } = scoped(context), p = context.parameters;
  // The authored keep-114 clamp cannot destroy ore obtained elsewhere.
  if (p.type_id !== 60771 || p.quantity_to_keep !== 114 || Object.values(site.spawnState.airMining?.extractions || {}).reduce((sum, value) => sum + value.quantity, 0) > 114) throw graphError("AIR_MINING_QUANTITY_INVALID");
  return {};
}
module.exports = { TEMPLATE_ID, ROCK_IDS, siteFor, entryPosition, beaconID, ensureSite, evidence, register, purgeSite, retainOre, tickScene };
