"use strict";

// Blackboard contract of objective chain 83 and client graph 886. The graph
// listens for these state names; arbitrary labels leave its phase tasks idle.
const { buildDict, buildList, buildFiletimeLong } = require("../_shared/serviceHelpers");
const catalog = require("./flashpointCatalog");
const FILETIME_EPOCH = 116444736000000000n;

function timer(startAtMs, endAtMs) {
  if (!Number.isFinite(startAtMs) || !Number.isFinite(endAtMs)) return null;
  return buildDict([
    ["start_time", buildFiletimeLong(FILETIME_EPOCH + BigInt(Math.trunc(startAtMs)) * 10000n)],
    ["end_time", buildFiletimeLong(FILETIME_EPOCH + BigInt(Math.trunc(endAtMs)) * 10000n)],
  ]);
}

function target(slot) {
  return slot?.status === "alive" && Number(slot.entityID) > 0
    ? buildDict([["item_id", Number(slot.entityID)], ["type_id", Number(slot.typeID)]])
    : null;
}

function dungeonState(state) {
  if (state.phase !== "lobby") return {
    guards: "Phase 1",
    dread: "Phase 2",
    observatory: "Phase 3",
    completed: "Success",
    failed: "Failure",
  }[state.phase] || "Default";
  const guards = Object.values(state.slots || {}).filter(slot => slot.key?.startsWith("lobby:"));
  return guards.length && guards.every(slot => slot.status === "dead") ? "Unlocked" : "Default";
}

function siegeTimers(state, config, nowMs) {
  if (state.phase !== "dread" || !Number.isFinite(state.dreadStartedAtMs))
    return { siege_counter: 0, siege_mode_timer: null, cooldown_timer: null };
  const firstAtMs = state.dreadStartedAtMs + config.timers.firstSiegeMs;
  if (nowMs < firstAtMs) return {
    siege_counter: 0,
    siege_mode_timer: null,
    cooldown_timer: timer(state.dreadStartedAtMs, firstAtMs),
  };
  const cycleMs = config.timers.siegeMs + config.timers.cooldownMs;
  const index = Math.max(0, Math.floor((nowMs - firstAtMs) / cycleMs));
  const startsAtMs = firstAtMs + index * cycleMs;
  const endsAtMs = startsAtMs + config.timers.siegeMs;
  return {
    siege_counter: index + 1,
    siege_mode_timer: nowMs < endsAtMs ? timer(startsAtMs, endsAtMs) : null,
    cooldown_timer: nowMs >= endsAtMs ? timer(endsAtMs, startsAtMs + cycleMs) : null,
  };
}

function pylonCounter(instance, state, config, scene) {
  if (Number.isFinite(state.subpylonCounter)) return state.subpylonCounter;
  if (!scene) return Number(state.subpylonCounter) || 0;
  const { isEntityCloaked } = require("../../space/runtime/shipCloak");
  const { isEntityInActiveWarp } = require("../../space/destiny/simulation/warpPhase");
  const pylons = Object.values(state.slots || {}).filter(slot => slot.role === "pylon" && slot.status === "alive")
    .map(slot => scene.getEntityByID?.(slot.entityID)).filter(Boolean);
  const players = [...(scene.dynamicEntities?.values() || [])].filter(ship =>
    ship.kind === "ship" && !ship.nativeNpc && ship.groupID !== 29 &&
    Number(ship.session?.characterID || ship.session?.charid) > 0 &&
    Number(ship.dungeonCurrentInstanceID) === Number(instance.instanceID) &&
    ship.dungeonCurrentRoomKey === config.roomKey &&
    !isEntityCloaked(ship) && !isEntityInActiveWarp(ship) && Number(ship.ownerID) > 0);
  return pylons.reduce((count, pylon) => Math.max(count, new Set(players.filter(ship =>
    Math.hypot(ship.position.x - pylon.position.x, ship.position.y - pylon.position.y,
      ship.position.z - pylon.position.z) <= config.pylonRadiusMeters)
    .map(ship => Number(ship.session.characterID || ship.session.charid))).size), 0);
}

// The tracking runtime marshals this outer dictionary. Nested target/timer
// objects must already be real Python dictionaries, and group IDs real lists.
function values(instance, nowMs = Date.now(), options = {}) {
  const state = instance?.spawnState?.observatoryFlashpoint;
  if (!state) return null;
  const config = state.policy || catalog.CONFIG;
  const terminal = ["completed", "failed"].includes(state.phase);
  const slots = Object.values(state.slots || {});
  const observatory = slots.find(slot => slot.role === "observatory");
  const dread = slots.find(slot => slot.role === "enemyDread");
  const failureAtMs = terminal ? null : state.failureAtMs;
  const result = {
    dungeon_state: dungeonState(state),
    lobby_room_id: 27464,
    gate_object_id: 1098354,
    enemy_group_id: buildList([4034]),
    structure: target(observatory),
    enemy_dread: target(dread),
    enemy_dread_on_grid: dread?.status === "alive" && Number(dread.entityID) > 0 ? 1 : 0,
    subpylon_type_id: 52700,
    subpylon_counter: terminal ? 0 : pylonCounter(instance, state, config, options.scene),
    subpylon_counter_max: config.pylonPilotsForFriendlySiege,
    subpylons_destroyed: slots.filter(slot => slot.role === "pylon" && slot.status === "dead").length,
    failure_timer: Number.isFinite(failureAtMs)
      ? timer(failureAtMs - config.timers.failureMs, failureAtMs) : null,
    siege_counter_max: config.timers.superSiegeCycle,
    ...siegeTimers(state, config, nowMs),
  };
  return result;
}

module.exports = { values, dungeonState, siegeTimers };
