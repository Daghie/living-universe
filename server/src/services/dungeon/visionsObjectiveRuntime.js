"use strict";

// The mission contract and the in-dungeon objective chain are separate native
// contracts. Project the existing durable gameplay owners into chains 136,
// 138 and 139; presentation must never create kills, paid effects or rewards.
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { buildDict, buildList, buildFiletimeLong } = require("../_shared/serviceHelpers");
const NATIVE = require("./visionsObjectiveNative.json");
const sceneEpochs = new WeakMap(), sessionEpochs = new WeakMap(), publications = new WeakMap();
// Captured OnDungeonValues windows: mission4 rows 368580/406056/568652,
// mission6 rows 211383/239209/267392, mission8 rows 55008/179455.
// Their economic score/reward rules are not inferred from these deadlines.
const SPECS = Object.freeze({
  17183: { timers: { RepairDread: 180000, DestroyHostiles: 240000, NeutFlagship: 180000 } },
  17185: { timers: { DestroyHostiles: 180000, DefendTitan: 90000 } },
  17186: { timers: { Hack: 240000, DestroyFighters: 240000, DestroySupercarrier: 180000 } },
});
const runtime = () => require("./dungeonRuntime");

function contract(instance, template) {
  const policy = require("./visionsSceneRuntime").contract(template);
  const native = NATIVE.records[policy?.missionID], timings = SPECS[policy?.missionID];
  const defaults = native?.clientDefaults;
  const spec = native && { ...timings, dungeonID: native.ids.dungeonID, lobby: defaults.lobby_room_id,
    combat: defaults.r1_room_id || (policy.missionID === 17185 ? 33218 : 33221),
    r2: defaults.r2_room_id, r3: defaults.r3_room_id };
  if (!spec || !(Number(instance?.instanceID) > 0) || instance.templateID !== template.templateID ||
      Number(instance.sourceDungeonID) !== spec.dungeonID ||
      Number(instance.metadata?.missionContentID) !== policy.missionID ||
      instance.runtimeFlags?.missionRuntime !== true || instance.instanceScope !== "private" ||
      instance.ownership?.visibilityScope !== "private" ||
      !(Number(instance.ownership?.missionOwnerCharacterID) > 0) ||
      !["seeded", "active", "paused", "completed"].includes(instance.lifecycleState)) return null;
  return { ...spec, missionID: policy.missionID, policy, defaults };
}

function ownerShip(scene, instance) {
  const ownerID = Number(instance.ownership.missionOwnerCharacterID);
  return scene?.getDynamicEntities().find(entity => entity.session &&
    scene.sessions?.get(entity.session.clientID) === entity.session &&
    Number(entity.session.characterID || entity.session.charid) === ownerID &&
    Number(entity.dungeonCurrentInstanceID) === Number(instance.instanceID));
}

function actors(scene, instance, key) {
  return (scene?.getDynamicEntities() || []).filter(entity => entity.nativeNpc === true &&
    Number(entity.dungeonSiteInstanceID) === Number(instance.instanceID) &&
    entity.dungeonEncounterKey === `instance:${instance.instanceID}:${key}`);
}

function cleared(instance, key) {
  const state = instance.spawnState?.encounterStatesByKey?.[key];
  return Number(state?.spawnedAtMs) > 0 && Number(state.completedAtMs) > 0 &&
    Array.isArray(state.remainingEntityIDs) && state.remainingEntityIDs.length === 0;
}

function hackedCount(instance, spec) {
  return (spec.policy.hacks?.dunObjectIDs || []).filter(id =>
    instance.spawnState?.hackingContainers?.[`platform:${id}`]?.state === 2).length;
}

function stageFor(instance, spec, roomID) {
  if (instance.lifecycleState === "completed" || instance.objectiveState?.state === "completed") return "Complete";
  if (roomID === spec.lobby) return "Lobby";
  if (spec.missionID === 17186) {
    if (cleared(instance, "governor-aeon") && cleared(instance, "imperial-fighters")) return "Complete";
    if (hackedCount(instance, spec) === 3) return cleared(instance, "imperial-fighters") ? "DestroySupercarrier" : "DestroyFighters";
    return roomID === spec.combat ? "Hack" : "Wait";
  }
  if (spec.missionID === 17185) {
    // The existing paid cannon interaction can occur before fleet clearance.
    // Keep the outstanding fleet objective visible even if those later actors
    // have already retired; only all three durable outcomes mean completion.
    if (!cleared(instance, "state-screen")) return roomID === spec.combat ? "DestroyHostiles" : "Wait";
    if (cleared(instance, "executive-cannon") && cleared(instance, "plundering-haulers")) return "Complete";
    if (cleared(instance, "executive-cannon")) return "DestroyHaulers";
    return "DefendTitan";
  }
  if (cleared(instance, "flagship-naglfar")) return "Complete";
  if (!instance.spawnState?.visionsOfGreatness?.repairCompletedAtMs) return roomID === spec.combat ? "RepairDread" : "Wait";
  if (cleared(instance, "rebellion-screen")) return roomID === spec.r3 ? "NeutFlagship" : "EnterR3";
  return roomID === spec.r2 ? "DestroyHostiles" : "EnterR2";
}

// The captured slim groups are required by native objective type 70. Also
// supply them for accepted older packs, which omitted these fields. This is
// presentation metadata, scoped to the bound private mission and actor type.
function targetGroup(instance, template, entry) {
  const spec = contract(instance, template);
  if (!spec) return null;
  const typeID = Number(entry.typeID);
  if (spec.missionID === 17186 && typeID === 93313) return "fighters_target";
  if (spec.missionID === 17183 && [93952, 93945].includes(typeID)) return "enemy_fleet";
  if (spec.missionID === 17185 && [93946, 93953].includes(typeID)) return "enemy_fleet";
  if (spec.missionID === 17185 && typeID === 93938) return "enemy_hauler";
  return null;
}

function state(instance) { return instance.spawnState?.visionsOfGreatness?.objectives; }

function roomIDFor(spec, roomKey) {
  return roomKey === "room:entry" ? spec.lobby : Number(String(roomKey || "").split(":").pop());
}

function elapsedFor(saved, stage) {
  return Math.max(0, Number(saved?.elapsedByStage?.[stage] ?? (saved?.stage === stage ? saved.elapsedMs : 0)) || 0);
}

function continuesTimer(saved, stage, clock) {
  const previous = saved?.clock;
  return saved?.stage === stage && previous?.ownerPresent && clock.ownerPresent &&
    previous.sceneEpoch === clock.sceneEpoch && previous.sessionEpoch === clock.sessionEpoch &&
    Number.isFinite(previous.nowMs);
}

function marshal(value) {
  if (Array.isArray(value)) return buildList(value.map(marshal));
  if (value && typeof value === "object" && !value.type) return buildDict(Object.entries(value).map(([key, item]) => [key, marshal(item)]));
  return value;
}

function configureActor(entity, instance, template) {
  if (entity?.nativeNpc !== true || Number(entity.dungeonSiteInstanceID) !== Number(instance?.instanceID)) return false;
  const group = targetGroup(instance, template, entity);
  if (!group || entity.objectiveTargetGroup === group) return false;
  const store = require("../../space/npc/nativeNpcStore");
  const record = store.getNativeEntity(entity.itemID);
  if (record) {
    const saved = store.upsertNativeEntity({ ...record, objectiveTargetGroup: group }, { transient: record.transient === true });
    if (!saved?.success) throw new Error(saved?.errorMsg || "VISIONS_OBJECTIVE_GROUP_PENDING");
  }
  entity.objectiveTargetGroup = group;
  return true;
}

function buildValues(instance, template, scene = null, session = null, sampledSimTimeMs) {
  const spec = contract(instance, template);
  if (!spec || session && Number(session.characterID || session.charid) !== Number(instance.ownership.missionOwnerCharacterID)) return null;
  scene ||= require("../../space/runtime").scenes.get(Number(instance.solarSystemID));
  if (scene && Number(scene.systemID) !== Number(instance.solarSystemID)) return null;
  const saved = state(instance), ship = ownerShip(scene, instance);
  const roomID = roomIDFor(spec, ship?.dungeonCurrentRoomKey || saved?.roomKey);
  const stage = stageFor(instance, spec, roomID);
  const duration = spec.timers[stage];
  const elapsed = elapsedFor(saved, stage);
  const remaining = Math.max(0, (duration || 0) - elapsed);
  const nowMs = Math.trunc(sampledSimTimeMs ?? scene?.getCurrentSimTimeMs() ?? 0);
  const clock = { ownerPresent: Boolean(ship), sceneEpoch: sceneEpochs.get(scene),
    sessionEpoch: sessionEpochs.get(ship?.session) };
  const expired = remaining === 0 && saved?.stage === stage && Number.isFinite(saved.clock?.nowMs);
  const timerBaseMs = expired || continuesTimer(saved, stage, clock) ? saved.clock.nowMs : nowMs;
  const timerEndMs = timerBaseMs + remaining;
  const filetime = ms => buildFiletimeLong(scene?.getCurrentSessionFileTime && session
    ? scene.getCurrentSessionFileTime(session, ms)
    : 116444736000000000n + BigInt(Math.trunc(ms)) * 10000n);
  const values = { ...spec.defaults, dungeon_state: stage,
    // Captured deadlines are presentation policy only. Existing gameplay
    // receipts own completion; the bonus display never grants extra rewards.
    bonus_active: Number(remaining > 0 && timerEndMs > nowMs),
    bonus_progress: null, bonus_progress_max: null,
    timer: duration ? buildDict([["start_time", filetime(timerEndMs - duration)],
      ["end_time", filetime(timerEndMs)]]) : null };
  const actorID = key => actors(scene, instance, key)[0]?.itemID || null;
  if (spec.missionID === 17186) Object.assign(values, {
    fighter_objective_target_group: "fighters_target", supercarrier_item_id: actorID("governor-aeon"),
    hackables_hacked: hackedCount(instance, spec), hackables_hacked_max: 3,
  });
  if (spec.missionID === 17183) {
    const flagship = actors(scene, instance, "flagship-naglfar")[0];
    Object.assign(values, { r2_room_id: spec.r2, r3_room_id: spec.r3,
      destroy_hostiles_objective_target_group: "enemy_fleet", dreadnought_item_id: actorID("nuras-revelation"),
      "flagship.item_id": flagship?.itemID || null,
      flagship: buildDict([["item_id", flagship?.itemID || null]]), min_goal: 0, max_goal: 1,
      flagship_capacitor: flagship ? Math.trunc(require("../../space/runtime/entityCapacitor").getEntityCapacitorAmount(flagship)) : 0,
      flagship_capacitor_max: flagship ? Math.trunc(Number(flagship.capacitorCapacity)) || 1 : 1 });
  }
  if (spec.missionID === 17185) Object.assign(values, {
    destroy_hostiles_objective_target_group: "enemy_fleet", hauler_objective_target_group: "enemy_hauler",
    titan_item_id: actorID("federation-erebus"), planetary_defence_item_id: actorID("executive-cannon"),
    haulers_escaped: Object.values(instance.spawnState?.requiredActorRetirements || {}).filter(row =>
      row.reason === "depart" && /^plundering-haulers:[1-3]$/.test(row.contentKey)).length,
    haulers_escaped_max: 3, haulers_escaped_max_bonus: 2,
  });
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, marshal(value)]));
}

function epoch(map, object) {
  if (!map.has(object)) map.set(object, crypto.randomUUID());
  return map.get(object);
}

// The parts of the saved objective state that change only at a transition:
// stage, room, owner presence, the scene and session, other stages' windows,
// and whether the current window has run out. The running countdown itself is
// left out, because it moves on every site tick.
function transitionState(saved, spec) {
  if (!saved) return null;
  const { elapsedMs, elapsedByStage, clock, ...rest } = saved;
  const otherStages = { ...elapsedByStage };
  delete otherStages[saved.stage];
  const duration = spec.timers[saved.stage] || 0;
  return { ...rest, otherStages, sceneEpoch: clock?.sceneEpoch, sessionEpoch: clock?.sessionEpoch,
    ownerPresent: clock?.ownerPresent, expired: duration > 0 && elapsedMs >= duration };
}

function tick(scene, instance, template, sampledSimTimeMs) {
  const spec = contract(instance, template);
  if (!spec || Number(scene?.systemID) !== Number(instance.solarSystemID)) return false;
  const changedActors = [];
  for (const entity of scene.getDynamicEntities()) {
    if (entity.nativeNpc === true && Number(entity.dungeonSiteInstanceID) === Number(instance.instanceID) &&
        configureActor(entity, instance, template)) changedActors.push(entity);
  }
  if (changedActors.length) scene.broadcastSlimItemChanges(changedActors);
  const ship = ownerShip(scene, instance), previous = state(instance);
  if (!previous && !ship) return false;
  const nowMs = Math.trunc(sampledSimTimeMs ?? scene.getCurrentSimTimeMs());
  const present = Boolean(ship) && ["seeded", "active"].includes(instance.lifecycleState);
  const roomKey = ship?.dungeonCurrentRoomKey || previous?.roomKey || "";
  const stage = stageFor(instance, spec, roomIDFor(spec, roomKey));
  const clock = { sceneEpoch: epoch(sceneEpochs, scene),
    sessionEpoch: ship ? epoch(sessionEpochs, ship.session) : null, ownerPresent: present };
  // A return through the lobby pauses each existing stage's window instead
  // of buying a new full countdown on every room re-entry.
  const duration = spec.timers[stage] || 0;
  const previousElapsedMs = Math.min(duration, elapsedFor(previous, stage));
  const running = present && previousElapsedMs < duration;
  let elapsedMs = previousElapsedMs;
  if (running && continuesTimer(previous, stage, clock)) {
    const elapsedDeltaMs = Math.min(duration - previousElapsedMs, Math.max(0, nowMs - previous.clock.nowMs));
    elapsedMs += elapsedDeltaMs;
    // Stop the durable clock at the deadline even if this tick overshoots it.
    clock.nowMs = previous.clock.nowMs + elapsedDeltaMs;
  } else {
    clock.nowMs = running || previous?.stage !== stage ? nowMs : previous.clock?.nowMs ?? nowMs;
  }
  const elapsedByStage = { ...previous?.elapsedByStage };
  if (previous?.stage && spec.timers[previous.stage]) elapsedByStage[previous.stage] = elapsedFor(previous, previous.stage);
  if (duration) elapsedByStage[stage] = elapsedMs;
  const next = { version: 1, stage, roomKey, elapsedMs, elapsedByStage, clock };
  let current = instance;
  // A durable save flushes the whole dungeon instance to SQLite on the game
  // thread (about 30 KB and 70-85 ms for a Visions instance). Save transitions
  // durably; a countdown that only moved stays in the store's normal flush.
  if (!isDeepStrictEqual(previous, next)) {
    const durable = !isDeepStrictEqual(transitionState(previous, spec), transitionState(next, spec));
    current = runtime().mergeSpawnState(instance.instanceID,
      { visionsOfGreatness: { ...instance.spawnState?.visionsOfGreatness, objectives: next } },
      durable ? { nowMs, durable: true, force: true } : { nowMs });
  }
  if (!publications.has(scene)) publications.set(scene, new WeakMap());
  const sent = publications.get(scene);
  // A fresh transport and a rebased session clock both need a fresh snapshot.
  // Retain acknowledgement only after a send succeeds, so a failed delivery
  // remains retryable without creating another gameplay outcome.
  for (const session of scene.sessions?.values() || []) {
    const values = buildValues(current, template, scene, session, nowMs);
    if (!values || Number(scene.getShipEntityForSession?.(session)?.dungeonCurrentInstanceID) !== Number(instance.instanceID)) continue;
    const signature = JSON.stringify([instance.instanceID, values], (_, value) => typeof value === "bigint" ? value.toString() : value);
    if (sent.get(session) === signature) continue;
    if (require("./dungeonTrackingRuntime").sendDungeonValuesNotification(session, spec.dungeonID, values)) sent.set(session, signature);
  }
  return true;
}

module.exports = { contract, buildValues, tick, targetGroup, configureActor };
