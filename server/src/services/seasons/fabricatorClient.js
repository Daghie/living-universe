"use strict";

const { buildDict, buildList, buildFiletimeLong } = require("../_shared/serviceHelpers");
const { getWallclockNowMs } = require("../../space/runtime/runtimeClock");
const log = require("../../utils/logger");
const { MIN_CASH_OUT_WAVE } = require("./fabricatorModel");

const DUNGEON_ID = 13890;
const FILETIME_EPOCH = 116444736000000000n;
const publications = new WeakMap();

function filetime(milliseconds, scene, session) {
  return buildFiletimeLong(scene?.getCurrentSessionFileTime && session
    ? scene.getCurrentSessionFileTime(session, milliseconds)
    : FILETIME_EPOCH + BigInt(Math.trunc(milliseconds)) * 10000n);
}

function dungeonState(state) {
  if (state.phase === "failed") return "FailureAbandoned";
  if (state.phase === "cashed") return state.wave >= 100 ? "Success" : "FailureResigned";
  if (state.phase === "break") {
    // The native Cooldown objective says "Fabricator Vulnerable". Keep that
    // objective hidden during the locked breaks before the fifth clear.
    if (state.wave < MIN_CASH_OUT_WAVE) return "Wave";
    return state.wave >= 100 ? "WaveLimitReached" : "Cooldown";
  }
  return state.phase === "wave" ? "Wave" : "Initialising";
}

function siteEntities(scene, instance) {
  if (!scene) return [];
  const dynamic = typeof scene.getDynamicEntities === "function"
    ? scene.getDynamicEntities() : [...(scene.dynamicEntities?.values() || [])];
  return [...dynamic, ...(Array.isArray(scene.staticEntities) ? scene.staticEntities : [])]
    .filter(entity => Number(entity.dungeonSiteInstanceID) === Number(instance.instanceID));
}

function fields(instance, scene = null, now = scene?.getCurrentSimTimeMs?.() ?? getWallclockNowMs(), session = null) {
  const state = instance.spawnState?.fabricator || { phase: "idle", wave: 0 };
  const entities = siteEntities(scene, instance);
  const core = entities.find(entity => entity.fabricatorRole === "core");
  const vulnerable = state.phase === "wave" && state.bonus && !state.bonus.chosen;
  const bonusIDs = vulnerable ? entities.filter(entity => entity.fabricatorRole === "bonus")
    .map(entity => entity.dunObjectID || entity.itemID) : [];
  // The recovered Horde Mode graph exposes the original three threat labels.
  const difficulty = state.capital || state.rampancy >= 72 ? "Hard"
    : state.rampancy >= 12 ? "Medium" : "Easy";
  const hasStart = typeof state.startedAtMs === "number" && Number.isFinite(state.startedAtMs);
  const hasDeadline = state.phase === "break" && state.wave >= MIN_CASH_OUT_WAVE &&
    state.wave < 100 && Number.isFinite(state.deadline);
  const terminal = ["cashed", "failed"].includes(state.phase);
  // A late observer must see the earned duration rather than time spent waiting
  // at the wreck. The client graph supplies a stop flag, not an end timestamp.
  const durationStart = terminal && hasStart && typeof state.endedAtMs === "number"
    ? now - Math.max(0, state.endedAtMs - state.startedAtMs) : state.startedAtMs;
  return {
    dungeon_state: dungeonState(state),
    difficulty_tier: difficulty,
    hide_easy: difficulty !== "Easy",
    hide_medium: difficulty !== "Medium",
    hide_hard: difficulty !== "Hard",
    wave_number: state.wave || 0,
    wave_number_max: 100,
    duration_start_time: hasStart ? filetime(durationStart, scene, session) : null,
    duration_stop_timer: terminal,
    initial_timer: null,
    cooldown_timer: hasDeadline ? buildDict([
      ["start_time", filetime(state.deadline - 20000, scene, session)],
      ["end_time", filetime(state.deadline, scene, session)],
    ]) : null,
    stability: state.unstableAt === null || state.unstableAt === undefined ? 30
      : Math.max(0, 30 - Math.floor(Math.max(0, now - state.unstableAt) / 1000)),
    stability_max: 30,
    structure_object_id: core ? core.dunObjectID || core.itemID : null,
    // These breaks keep the Wave objective, so clear its tracked group to
    // reset the native hostile counter before the next wave is added.
    objective_target_group: state.phase === "break" && state.wave < MIN_CASH_OUT_WAVE ? "" : "horde_target",
    buff_structure_active: bonusIDs.length > 0,
    buff_structure_vulnerable_list: buildList(bonusIDs),
    dungeon_completed: state.phase === "cashed",
  };
}

function values(instance, scene = null, now, session = null) {
  return buildDict(Object.entries(fields(instance, scene, now, session)));
}

function signature(payload) {
  return JSON.stringify(payload, (_key, value) => typeof value === "bigint" ? String(value) : value);
}

function publish(scene, instance, now = getWallclockNowMs()) {
  if (!scene || !instance) return 0;
  const tracking = require("../dungeon/dungeonTrackingRuntime");
  let count = 0;
  for (const session of scene.sessions?.values() || []) {
    if (typeof session.sendNotification !== "function") continue;
    const current = tracking.resolveTrackedDungeonForSession(scene, session);
    if (Number(current?.instance?.instanceID) !== Number(instance.instanceID)) continue;
    let byInstance = publications.get(session);
    if (!byInstance) publications.set(session, byInstance = new Map());
    let record = byInstance.get(instance.instanceID);
    if (!record) byInstance.set(instance.instanceID, record = {});
    record.latest = { instance, now };
    if (record.pending) continue;
    const key = signature(fields(instance, scene, now, session));
    if (record.sent === key) continue;
    record.pending = true;
    const send = () => {
      record.pending = false;
      const tracked = tracking.resolveTrackedDungeonForSession(scene, session);
      if (Number(tracked?.instance?.instanceID) !== Number(instance.instanceID)) return;
      const latest = record.latest;
      // Re-resolve after the queue: a pilot may leave and re-enter this site
      // while newer kills are committed. Never replay the earlier snapshot.
      const sendNow = Math.max(latest.now, scene.getCurrentSimTimeMs?.() ?? latest.now);
      const payload = fields(tracked.instance, scene, sendNow, session);
      const nextKey = signature(payload);
      if (record.sent === nextKey) return;
      try {
        if (tracking.sendDungeonValuesNotification(session, DUNGEON_ID, payload)) record.sent = nextKey;
      } catch (error) {
        // A disconnected observer must not park or advance the encounter.
        log.debug(`[Fabricator] Objective update deferred: ${error.message}`);
      }
    };
    // Entry notices and AddBalls leave in this same post-Destiny queue. Coalesce
    // multiple kills in a tick and publish only after those client identities.
    if (!(scene.sessions.get(session.clientID) === session &&
        typeof scene.afterDestinyBatch === "function" && scene.afterDestinyBatch(session, send))) send();
    count++;
  }
  return count;
}

module.exports = { DUNGEON_ID, fields, values, publish, dungeonState };
