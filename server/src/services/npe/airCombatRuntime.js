"use strict";

// AIR owns the lesson journal; combat, inventory and clone owners own its effects.
const characters = require("../character/characterState");
const inventory = require("../inventory/itemStore");
const jobs = require("./airEncounterJobs");
const { graphError } = require("../nodegraph/nodeGraphCompiler");
const { cloneValue } = require("../../common/clone");
const events = require("../nodegraph/nodeGraphEvents");
const space = () => require("../../space/runtime");
const encounter = () => require("./airEncounterRuntime");
const death = () => require("../../space/shipDestruction");
const scene2 = () => require("./airScene2");
function ok(result) { if (!result?.success) throw graphError("AIR_COMBAT_OWNER_FAILED", result?.errorMsg); return result; }
function content() { return require("../dungeon/dungeonAuthority").getTemplateByID("evejs.air-tutorial:9105")?.airEncounter; }
function state(characterID) { return jobs.state(characterID)?.encounter?.combat || {}; }
function update(characterID, mutate) { jobs.update(characterID, value => { value.encounter.combat = mutate(value.encounter.combat || {}); return value; }); }
function context(session) { return encounter().scoped(session, 2433); }
function actors(scene, site) { return scene.getDynamicEntities().filter(entity => entity.airNpeOwnerCharacterID === site.ownership.characterID && entity.airNpeInstanceID === site.instanceID); }
function slot(scene, site, key) { return actors(scene, site).find(entity => entity.airEncounterSlot === key); }
function lesson(scene, site, role) { const key = scene2().lessonKeys()[role]; return Array.isArray(key) ? key.map(one => slot(scene, site, one)) : slot(scene, site, key); }
// After a restart, the fight as far as it had come (airScene2).
function restore(session) {
  const characterID = Number(session.characterID), current = state(characterID);
  if (current.deaths?.pod?.status === "complete" || !session._space) return;
  // Before the fleet has landed (scene 1.2 starts during its warp) there is nothing to restore;
  // the next tutorial check after landing restores it.
  let scope;
  try { scope = context(session); } catch { return; }
  scene2().restore(scope.scene, scope.site, session);
}
// A scene ship died (airScene2): the lesson's frigate and cruiser are its evidence.
function noteDeath(characterID, key, entity) {
  const keys = scene2().lessonKeys();
  if (![keys.frigate, keys.cruiser, ...keys.battleships].includes(key)) return;
  update(characterID, value => { value.destroyed ||= {}; value.destroyed[key] = { typeID: entity.typeID, itemID: entity.itemID }; return value; });
  const session = require("../chat/sessionRegistry").findSessionByCharacterID(characterID);
  if (session) queueProgress(session, null, { killed: key }).catch(error => require("../../utils/logger").warn(`[AirCombat] progress after ${key}: ${error.message}`));
}
function effect(session, target, typeID) {
  const ship = space().getSceneForSession(session)?.getShipEntityForSession(session);
  return [...ship?.activeModuleEffects?.values() || []].some(entry => Number(entry.targetID) === target?.itemID && Number(entry.moduleTypeID || inventory.findItemById(entry.moduleID)?.typeID) === typeID);
}
// Steps the server completes itself once their evidence holds: the client reports them only
// once, and a report refused at that moment is never repeated.
//  - frigates_destroyed: the client's graph 753 reports it when it sees the frigate explode
//    (its "1.2.04.01 - Frigate Exploded" datapoint, then client_complete_task), as on TQ, about
//    two seconds after the kill. The server completes it only where that listener could not
//    see the kill: a frigate already dead when the step starts, or a later session (a relog).
//  - cruiser_destroyed: the client's graph 754 shows conversation 3784 when it sees the cruiser
//    explode, pauses five seconds and reports it. The server completes it, after the same five
//    seconds, only where that listener could not see the kill: a cruiser shot down before the
//    frigate (before its step), or a later session (a relog).
//  - player_dead: reported while the pilot is still being moved from the pod to the station,
//    when the station check can still fail; refused then, scene 1.3 never starts. Completed
//    right after the pod death is settled (that moves the pilot) and at every tutorial check.
const SERVER_COMPLETED_TASKS = Object.freeze(["frigates_destroyed", "cruiser_destroyed", "player_dead"]);
// The server's completion jobs for the two kills; the cruiser's waits for graph 754's own pause.
const KILL_PROGRESS = Object.freeze({
  frigates_destroyed: { key: "combat-progress:frigates", lesson: "frigate", clientGraphID: 753, delayMs: 0 },
  cruiser_destroyed: { key: "combat-progress:cruiser", lesson: "cruiser", clientGraphID: 754, delayMs: 5000 },
});
// Sessions whose client saw the frigate or the cruiser die during its step: their client reports it.
const killReportSessions = { frigates_destroyed: new WeakSet(), cruiser_destroyed: new WeakSet() };
// Sessions that saw their pod death: their client completes player_dead after its death scene.
// A later session (a relog before that) no longer has the client graph, and the server completes it.
const podDeathSessions = new WeakSet();
async function resumeAfterPodDeath(session) {
  if (session && !podDeathSessions.has(session)) await queueProgress(session);
}
async function queueProgress(session, root = null, options = {}) {
  const characterID = Number(session?.characterID), current = jobs.state(characterID);
  if (current?.status !== "active" || current.phaseGraphID !== 686) return;
  root ||= characters.getCharacterRecord(characterID)?.serverNodeGraphs?.[current.rootID];
  if (!root || root.ownerKey !== "air" || root.graphID !== 686 || root.stopped || !SERVER_COMPLETED_TASKS.includes(root.activeTask) || !evidence(session, root.activeTask)) return;
  if (root.activeTask === "player_dead") {
    await jobs.enqueue(characterID, "combat-progress:player-dead", 0, { rootID: root.instanceID });
    return;
  }
  const kill = KILL_PROGRESS[root.activeTask], reported = killReportSessions[root.activeTask];
  if (options.killed === scene2().lessonKeys()[kill.lesson]) reported.add(session);
  if (reported.has(session)) return;
  const { scene, site, ship } = context(session);
  // A kill the client's listener did not see (made before the step started, or
  // in an earlier session): reconciled through a durable job.
  await jobs.enqueue(characterID, kill.key, kill.delayMs, {
    rootID: root.instanceID, sceneKey: scene.sceneKey, instanceID: site.instanceID,
    shipID: ship.itemID, operationID: 2433,
  });
}
function evidence(session, task) {
  const characterID = Number(session.characterID), current = state(characterID), active = characters.getActiveShipRecord(characterID);
  if (task === "player_dead") return current.deaths?.pod?.status === "complete" && Number(characters.getCharacterRecord(characterID)?.stationID) === Number(current.deaths.pod.plan.homeStationID) && active?.itemID !== current.deaths.pod.plan.shipRecord.itemID;
  try {
    const { scene, site, entity, ship } = context(session);
    if (task === "player_in_pod") return current.deaths?.ship?.status === "complete" && active?.itemID === current.deaths.ship.capsuleID && inventory.isCapsuleTypeID(active.typeID) && scene.sceneKey === current.deaths.ship.sceneKey;
    if (ship.itemID !== jobs.state(characterID).encounter.boardingHullID || entity.mode === "WARP" || scene.hasQueuedWarpOrder(entity)) return false;
    if (task === "frigates_arrived") {
      const point = content().entryOffset;
      return jobs.state(characterID).encounter.fleetTransition?.status === "complete" && encounter().companionSpecs().every(spec => {
        const companion = slot(scene, site, spec.key);
        return companion && companion.mode !== "WARP" && !scene.hasQueuedWarpOrder(companion) &&
          Math.hypot(companion.position.x - site.position.x - point.x, companion.position.y - site.position.y - point.y, companion.position.z - site.position.z - point.z) <= 100000;
      });
    }
    if (task === "orbiting_balin") return entity.mode === "ORBIT" && Number(entity.targetEntityID) === slot(scene, site, "balin")?.itemID;
    const keys = scene2().lessonKeys();
    if (task === "fleet_arrived") return Boolean(jobs.state(characterID).encounter.scene2?.spawned) && [keys.frigate, keys.cruiser, ...keys.battleships].every(key => current.destroyed?.[key] || Boolean(slot(scene, site, key)));
    if (task === "frigates_destroyed") return Boolean(current.destroyed?.[keys.frigate]);
    // Order-independent: the lesson asks for both (cruiser webbed and destroyed; battleship hit
    // and ECM'd), but a pilot who did them in another order, or whose ECM activation was
    // refused, must not get stuck. Either one moves the lesson on.
    if (task === "cruiser_destroyed") return Boolean(current.destroyed?.[keys.cruiser]);
    if (task === "player_engaged_battleship") return Boolean(current.battleshipDamaged || current.ecmActivated);
  } catch { return false; }
  return false;
}
function authorizeCommand(session, root, value) {
  if (root.graphID !== 686) return false;
  try {
    const { scene, site, ship } = context(session);
    if (ship.itemID !== jobs.state(root.characterID).encounter.boardingHullID) return false;
    if (value === "cruiser_webbed") {
      const webbed = root.activeTask === "cruiser_destroyed" && (state(root.characterID).webbed || effect(session, lesson(scene, site, "cruiser"), 30328));
      // On TQ the fleet turns on this report (airScene2's "webbed").
      if (webbed) scene2().pilotDid(root.characterID, "webbed");
      return webbed;
    }
    const condition = inventory.getShipConditionState(ship);
    return ["armor_damaged", "armor_healed"].includes(value) && ["frigates_destroyed", "cruiser_destroyed", "player_engaged_battleship"].includes(root.activeTask) && (value === "armor_damaged" ? condition.armorDamage > 0 : condition.armorDamage === 0);
  } catch { return false; }
}
async function message({ root, session, parameters: p }) {
  if (root.ownerKey !== "air" || root.graphID !== 686 || Number(session?.characterID) !== root.characterID) throw graphError("AIR_COMBAT_GRAPH_FORBIDDEN");
  const { characterID, scene, site } = context(session);
  if (Number(p.dungeon_spawn_id) !== site.instanceID || Number(p.solar_system_id) !== scene.systemID) throw graphError("AIR_COMBAT_MESSAGE_SCOPE");
  if (p.message_key === "PLAYER_IN_ANOMALY_RANGE" && p.message_value === "True") return {};
  if (p.message_key === "SPAWN_UNIDENTIFIED_FLEET" && p.message_value === "True") { scene2().spawn(scene, site, session); return {}; }
  if (p.message_key === "FRIGATES_DESTROYED" && p.message_value === "True") { if (!evidence(session, "frigates_destroyed")) throw graphError("AIR_FRIGATES_ALIVE"); update(characterID, value => ({ ...value, stage: "cruiser" })); return {}; }
  // The client reports the web once, when it sees it active; record it if the module event
  // was missed rather than refusing the one-time report.
  if (p.message_key === "WEB_ACTIVATED" && p.message_value === "True") { if (!state(characterID).webbed) update(characterID, value => ({ ...value, webbed: true })); return {}; }
  if (p.message_key === "CRUISER_WEBBED" && p.message_value === "True") { if (!evidence(session, "cruiser_destroyed")) throw graphError("AIR_CRUISER_ALIVE"); return {}; }
  // The battleships kill the pilot's ship and then the capsule (airScene2, from the server graph's
  // player_in_pod task); the deaths are prepared here, durable, before they happen.
  if (p.message_key === "ECM_ACTIVATED" && p.message_value === "True") { if (!evidence(session, "player_engaged_battleship")) throw graphError("AIR_BATTLESHIP_COMBAT_REQUIRED"); acceptDeath(session, "ship"); return {}; }
  if (p.message_key === "PLAYER_IN_POD" && p.message_value === "True") { if (!evidence(session, "player_in_pod")) throw graphError("AIR_CAPSULE_HANDOFF_REQUIRED"); acceptDeath(session, "pod"); return {}; }
  // TQ's dungeon does nothing on these: Balin keeps to his shield transfers (airScene2).
  if (p.message_key === "BALIN_REPAIR_ARMOR" && ["True", "False"].includes(p.message_value)) return {};
  throw graphError("AIR_COMBAT_MESSAGE_UNSUPPORTED", p.message_key);
}
function acceptDeath(session, kind) {
  const { scene, site, entity, ship, characterID } = context(session);
  if (state(characterID).deaths?.[kind]) return;
  const key = `air:${jobs.state(characterID).runID}:death:${kind}`;
  const source = lesson(scene, site, "battleships")[0];
  if (!source) throw graphError("AIR_LETHAL_PAIR_MISSING");
  // On TQ neither leaves a wreck.
  const plan = death().prepareDurableShipDeath(entity, cloneValue(ship), key, scene, session, { suppressWreck: true });
  plan.airDeathKey = key;
  plan.cloneImplants = cloneValue(characters.getCharacterRecord(characterID).implants || []);
  ok(require("../../gameStore").flushTableSync("items"));
  update(characterID, value => { value.deaths ||= {}; value.deaths[kind] = { status: "accepted", plan, sceneKey: scene.sceneKey, source: { itemID: source.itemID, typeID: source.typeID, nativeNpc: true, ownerID: source.ownerID, corporationID: source.corporationID } }; return value; });
}
// The client plays its pod death scene on OnPlayerPodDeath while the pilot is still in space:
// the pod explodes, the scene is kept for the clone transition, and the screen fades to white
// over 600 ms (evespacescene/playerdeath.py). A session change into the station in the same
// moment makes it skip all that and dock normally (gameui, ToHangarTransition), so the pilot is
// moved one Destiny tick after the pod's destruction.
const POD_DEATH_RESPAWN_DELAY_MS = 1000;
function settleDeath(characterID, kind, session) {
  const record = state(characterID).deaths?.[kind];
  if (!record || record.status === "complete") return { success: true };
  const plan = record.plan, originalID = plan.shipRecord.itemID, scene = space().scenes.get(record.sceneKey), entity = scene?.getEntityByID(originalID);
  // An accepted receipt is irrevocable. It only names the original hull/pod.
  if (entity && session?._space?.shipID === originalID && characters.getActiveShipRecord(characterID)?.itemID === originalID) {
    ok(death().destroySessionShip(session, { deathReceipt: plan, attackerEntity: record.source, destructionReason: "air-tutorial", sessionChangeReason: "combat", deferRespawn: kind === "pod" }));
    require("../../space/runtime/scriptedTimelines").notifyScriptedDeath(scene, entity, null);
    // The pod explodes now; the move to the home station follows a tick later (death:pod-respawn).
    if (kind === "pod") return { success: true, respawnAfterMs: POD_DEATH_RESPAWN_DELAY_MS };
  }
  ok(death().finishDurableShipDeathHandoff(plan));
  const settled = ok(death().settleDurableShipDeath(plan));
  if (kind === "pod") ok(death().finishDurablePodDeath(plan, session));
  const killmail = require("../killmail/killmailState").createKillmailRecordIdempotent({ killTime: plan.destroyedAtFiletime, solarSystemID: plan.systemID, victimCharacterID: characterID, victimCorporationID: plan.victimCorporationID, victimAllianceID: plan.victimAllianceID, victimShipTypeID: plan.shipRecord.typeID, victimDamageTaken: 0, finalCharacterID: null, attackers: [{ characterID: null, corporationID: record.source.corporationID, shipTypeID: record.source.typeID, damageDone: 0, finalBlow: true }], items: plan.loot.items }, plan.key);
  if (!killmail?.killID) throw graphError("AIR_DEATH_KILLMAIL_FAILED");
  ok(require("../../gameStore").flushTablesSync(["items", "characters", "insuranceContracts", "notifications"]));
  if (scene?.getEntityByID(originalID)) scene.removeDynamicEntity(originalID, { broadcast: true });
  update(characterID, value => { value.deaths[kind] = { ...value.deaths[kind], status: "complete", killID: killmail.killID, debrisID: settled.data.debrisID, ...(kind === "ship" ? { capsuleID: characters.getActiveShipRecord(characterID)?.itemID } : {}) }; return value; });
  return { success: true };
}
async function completeTask(session, root, task, clientGraphID = 753) {
  // Use the installed completion route and its ordinary authority checks.
  // A duplicate client acknowledgment can win first; the next job is stale.
  try {
    await require("../nodegraph/nodeGraphRuntime").processClientMessage(session, clientGraphID, root.instanceID, "client_complete_task", task);
  } catch (error) {
    const committed = characters.getCharacterRecord(root.characterID)?.serverNodeGraphs?.[root.instanceID];
    // The native client can win between our precheck and the serialized
    // graph dispatch. Only that committed transition makes a refusal stale.
    if (error.code !== "NODEGRAPH_TASK_FORBIDDEN" || !committed || committed.activeTask === task) throw error;
    return { success: true, stale: true };
  }
  return { success: true };
}
async function handleJob(session, key, job) {
  if (key.startsWith("death:")) {
    const settled = settleDeath(job.characterID, job.kind, session);
    if (settled.respawnAfterMs) {
      await jobs.enqueue(job.characterID, "death:pod-respawn", settled.respawnAfterMs, { ...job });
      return { success: true };
    }
    // The pilot is at the home station: the rescue and combat sites go. The client's pod death
    // graph (757) plays the death scene with Aura's "You are a capsuleer" line and then completes
    // player_dead itself; completed here, chapter 1.3's "Welcome back" cut that scene short.
    if (job.kind === "pod" && settled.success) { encounter().retireSites(job.characterID); encounter().releaseVoidSystem(job.characterID); }
    if (job.kind === "pod" && session) podDeathSessions.add(session);
    // The tutorial stopped while this hull's death was pending: no pod death follows it, so
    // the capsule is taken home here.
    if (job.kind === "ship" && settled.success && (jobs.state(job.characterID)?.status !== "active" || !require("./tutorialRuntime").getCharacterTutorialSnapshot(job.characterID).canPlayTutorial)) {
      encounter().leaveVoidSystem(job.characterID);
      encounter().dockAtBirthStation(job.characterID);
    }
    return settled;
  }
  if (key === "combat-progress:player-dead") {
    const root = characters.getCharacterRecord(Number(session?.characterID))?.serverNodeGraphs?.[job.rootID];
    if (!root || root.ownerKey !== "air" || root.graphID !== 686 || root.stopped || root.activeTask !== "player_dead") return { success: true, stale: true };
    if (!evidence(session, "player_dead")) return { success: true, deferred: true };
    return completeTask(session, root, "player_dead");
  }
  const [task, kill] = Object.entries(KILL_PROGRESS).find(([, entry]) => entry.key === key) || [];
  if (kill) {
    const root = characters.getCharacterRecord(Number(session?.characterID))?.serverNodeGraphs?.[job.rootID];
    if (!root || root.ownerKey !== "air" || root.graphID !== 686 || root.stopped || root.activeTask !== task) return { success: true, stale: true };
    let scope; try { scope = context(session); } catch { return { success: true, deferred: true }; }
    if (scope.scene.sceneKey !== job.sceneKey || scope.site.instanceID !== job.instanceID || scope.ship.itemID !== job.shipID) return { success: true, deferred: true };
    if (!evidence(session, task)) return { success: true, deferred: true };
    return completeTask(session, root, task, kill.clientGraphID);
  }
  throw graphError("AIR_COMBAT_JOB_UNKNOWN", key);
}
events.subscribe(async (session, event, details) => {
  if (event === "air.player-destroyed") {
    const characterID = Number(session?.characterID);
    const receipt = Object.entries(state(characterID).deaths || {}).find(([, entry]) => entry.status === "accepted" && entry.plan.key === details.key && !inventory.findItemById(entry.plan.shipRecord.itemID));
    if (!receipt) return;
    // The pod explodes now; the pilot is moved home a tick later (death:pod-respawn).
    if (receipt[0] === "pod") {
      if (session) podDeathSessions.add(session);
      await jobs.enqueue(characterID, "death:pod-respawn", POD_DEATH_RESPAWN_DELAY_MS, { critical: true, characterID, kind: "pod" });
      return;
    }
    // Finish after the native caller reserves its actual combat killmail.
    await Promise.resolve();
    settleDeath(characterID, receipt[0], session);
    return;
  }
  if (!["air.weapon-damage", "inventory.module-activated"].includes(event) || !session?._space) return;
  const characterID = Number(session.characterID), current = jobs.state(characterID);
  if (current?.status !== "active" || current.phaseGraphID !== 686) return;
  let scope; try { scope = context(session); } catch { return; }
  const target = details.target;
  if (!target || target.airNpeOwnerCharacterID !== characterID || target.airNpeInstanceID !== scope.site.instanceID) return;
  if (scope.ship.itemID !== current.encounter.boardingHullID) return;
  const keys = scene2().lessonKeys();
  // The pilot's first module on the frigate: on TQ the frigate turns on the pilot (airScene2).
  if (event === "inventory.module-activated" && target.airEncounterSlot === keys.frigate) scene2().pilotDid(characterID, "attacked:frigate", true);
  const proof = state(characterID);
  if (event === "air.weapon-damage" && (target.typeID !== 57803 || details.damage <= 0 || proof.battleshipDamaged)) return;
  if (event === "inventory.module-activated" && !(details.typeID === 30328 && target.typeID === 57802 && !proof.webbed || details.typeID === 1957 && target.typeID === 57803 && !proof.ecmActivated)) return;
  update(characterID, value => {
    if (event === "air.weapon-damage") value.battleshipDamaged = true;
    if (event === "inventory.module-activated" && details.typeID === 30328) value.webbed = true;
    if (event === "inventory.module-activated" && details.typeID === 1957) value.ecmActivated = true;
    return value;
  });
});
// After a restart: a death that happened and was not settled is settled now. One still to come
// comes from the fight (restore).
// A death about to be dealt (airScene2) has its durable plan first.
function ensureDeath(characterID, kind) {
  if (state(characterID).deaths?.[kind]) return;
  const session = require("../chat/sessionRegistry").findSessionByCharacterID(characterID);
  if (session) acceptDeath(session, kind);
}
// The pilot's hold is taken back while a death is under way: what was accepted is settled now
// without them, as at server start.
function settleWithoutPilot(characterID) {
  for (const kind of ["ship", "pod"]) if (state(characterID).deaths?.[kind]?.status === "accepted") ok(settleDeath(characterID, kind, null));
}
// An accepted death due now with nobody of the scene to deal it (airScene2).
function dieNow(characterID, kind) {
  if (state(characterID).deaths?.[kind]?.status !== "accepted") return;
  jobs.enqueue(characterID, `death:${kind}`, 0, { critical: true, characterID, kind }).catch(error => require("../../utils/logger").warn(`[AirCombat] ${kind} death: ${error.message}`));
}
// At server start: the scene that would have dealt an accepted death on its tick went down with
// the server, so the death is settled now, the pilot logged in or not.
async function reconcileAccepted(characterID) {
  for (const [kind, entry] of Object.entries(state(characterID).deaths || {})) if (entry.status === "accepted") await jobs.enqueue(characterID, `death:${kind}`, 0, { critical: true, characterID, kind });
}
jobs.registerRecovery(reconcileAccepted);
module.exports = { restore, noteDeath, dieNow, ensureDeath, settleWithoutPilot, evidence, authorizeCommand, message, handleJob, state, reconcileAccepted, queueProgress, resumeAfterPodDeath };
