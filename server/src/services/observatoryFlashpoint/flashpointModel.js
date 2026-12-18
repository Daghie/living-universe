"use strict";

// Encounter decisions are independent of scene hydration. A missing Ball is
// recovered from a live slot; only an accepted destruction retires the slot.
const clone = value => structuredClone(value);
const { createRng } = require("../../common/random");
const terminal = state => ["completed", "failed"].includes(state.phase);
function expand(entries, prefix, roomKey, role) {
  return (entries || []).flatMap((entry, index) => Array.from({ length: Math.max(1, Number(entry.count) || 1) }, (_, ordinal) => ({
    ...clone(entry), key: `${prefix}:${entry.key || index + 1}:${ordinal + 1}`,
    cohortKey: `${prefix}:${String(entry.key || prefix).split(":").slice(0, -1).join(":") || prefix}`,
    roomKey, role: entry.role || role, status: "alive", entityID: null,
  })));
}
function addSlots(state, entries) {
  for (const entry of entries) if (!state.slots[entry.key]) state.slots[entry.key] = entry;
}
function initial(config, empire, nowMs) {
  if (!config.waveSets[empire]) throw new Error("FLASHPOINT_EMPIRE_INVALID");
  const state = { version: 1, phase: "lobby", empire, createdAtMs: nowMs, policy: clone(config),
    pocketStartedAtMs: null, failureAtMs: null, dreadStartedAtMs: null,
    completedAtMs: null, reinforcementTriggered: false, dreadWaves: 0,
    slots: {}, rewardParticipants: [], health: {}, loot: {}, lastBoundaryAtMs: null };
  addSlots(state, expand(config.waveSets[empire].lobby || [], "lobby", config.entryRoomKey, "lobby"));
  addSlots(state, expand((config.lobbyFriendly || []).map(entry => ({ ...entry, role: "lobbyFriendly" })),
    "lobby-friendly", config.entryRoomKey, "lobbyFriendly"));
  return state;
}
function enterPocket(original, config, nowMs) {
  if (original.phase !== "lobby") return original;
  const state = clone(original);
  state.phase = "guards";
  state.pocketStartedAtMs = nowMs;
  addSlots(state, expand(config.waveSets[state.empire].initial, "initial", config.roomKey, "initial"));
  const observatory = config.structures.observatory;
  addSlots(state, [{ ...clone(observatory), key: "observatory", role: "observatory", roomKey: config.roomKey,
    status: "alive", entityID: null }]);
  for (let index = 0; index < 6; index += 1) {
    const angle = index * Math.PI / 3;
    const authored = config.boundarySentries?.[index];
    addSlots(state, [{ ...clone(authored || config.boundarySentry), key: `boundary:${index + 1}`, role: "werpost",
      roomKey: config.roomKey, status: "alive", entityID: null, positionOffset: authored?.positionOffset || {
        x: observatory.positionOffset.x + Math.cos(angle) * 65000,
        y: (observatory.positionOffset.y || 0) + Math.sin(angle) * 65000,
        z: observatory.positionOffset.z || 0 } }]);
  }
  return state;
}
function reinforce(state, config) {
  if (state.reinforcementTriggered) return;
  state.reinforcementTriggered = true;
  addSlots(state, expand(config.waveSets[state.empire].reinforcement, "reinforcement", config.roomKey, "reinforcement"));
}
function damage(original, key, config) {
  if (terminal(original) || !original.slots[key] || original.slots[key].status !== "alive") return original;
  const state = clone(original);
  if (key.startsWith("initial:")) reinforce(state, config);
  return state;
}
function startDread(state, config, nowMs) {
  state.phase = "dread";
  state.dreadStartedAtMs = nowMs;
  const rng = createRng(`flashpoint-dread:${state.empire}:${state.createdAtMs}`);
  const minimum = Number(config.dreadSpawnDistanceMeters?.min || 0);
  const maximum = Number(config.dreadSpawnDistanceMeters?.max || 40000);
  const range = minimum + rng() * Math.max(0, maximum - minimum), angle = rng() * Math.PI * 2;
  addSlots(state, [{ key: "enemy-dread", typeID: config.dreadnoughts[state.empire], role: "enemyDread",
    ownerID: 500027, factionID: 500027,
    empireFactionID: ({ amarr: 500003, caldari: 500001, gallente: 500004, minmatar: 500002 })[state.empire], roomKey: config.roomKey,
    status: "alive", entityID: null, positionOffset: {
      x: (config.structures.observatory.positionOffset.x || 0) + Math.cos(angle) * range,
      y: (config.structures.observatory.positionOffset.y || 0) + Math.sin(angle) * range,
      z: config.structures.observatory.positionOffset.z || 0 } }]);
  state.dreadWaves = 1;
  addSlots(state, expand(config.waveSets[state.empire].dreadReinforcements?.[0] || config.waveSets[state.empire].reinforcement,
    "dread-wave:1", config.roomKey, "dreadGuard"));
}
function kill(original, key, config, nowMs, participants = []) {
  if (terminal(original) || !original.slots[key] || original.slots[key].status === "dead" ||
      !mayDamage(original, original.slots[key].role)) return original;
  const state = clone(original), slot = state.slots[key];
  slot.status = "dead";
  slot.killedAtMs = nowMs;
  if (key.startsWith("initial:")) reinforce(state, config);
  if (state.phase === "guards") {
    const initial = Object.values(state.slots).filter(row => row.key.startsWith("initial:"));
    if (initial.length && initial.every(row => row.status === "dead") && state.failureAtMs == null) {
      state.failureAtMs = nowMs + (config.timers.failureMs || 45 * 60 * 1000);
    }
    const guards = Object.values(state.slots).filter(row => /^(initial|reinforcement):/.test(row.key));
    const dead = guards.filter(row => row.status === "dead").length;
    const threshold = config.dreadTriggerKills || guards.length;
    if (guards.length && dead >= threshold) startDread(state, config, nowMs);
  }
  if (key === "enemy-dread") {
    state.phase = "observatory";
    state.dreadKilledAtMs = nowMs;
    addSlots(state, expand(config.waveSets[state.empire].postDread, "post-dread", config.roomKey, "postDread"));
    addSlots(state, [{ ...clone(config.friendlyDread), key: "friendly-dread", role: "friendlyDread",
      roomKey: config.roomKey, status: "alive", entityID: null,
      positionOffset: config.friendlyDread.positionOffset || { x: -40000, y: 0, z: 0 } }]);
    for (const [index, x] of [-15000, 15000].entries()) addSlots(state, [{ ...clone(config.structures.pylons?.[index] || config.structures.pylon),
      key: `pylon:${index + 1}`, role: "pylon", roomKey: config.roomKey, status: "alive", entityID: null,
      positionOffset: config.structures.pylons?.[index]?.positionOffset || { x, y: 0, z: 15000 } }]);
  }
  if (key === "observatory" && original.phase === "observatory") {
    state.phase = "completed";
    state.completedAtMs = nowMs;
    state.rewardParticipants = [...new Set(participants.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b);
  }
  return state;
}
function advance(original, config, nowMs) {
  if (terminal(original)) return original;
  const state = clone(original);
  if (state.failureAtMs != null && nowMs >= state.failureAtMs) {
    state.phase = "failed";
    state.failedAtMs = state.failureAtMs;
    return state;
  }
  if (state.phase === "dread" && state.dreadWaves === 1) {
    const wave = Object.values(state.slots).filter(slot => slot.key.startsWith("dread-wave:1:"));
    if (wave.length && wave.every(slot => slot.status === "dead")) {
      state.dreadWaves = 2;
      addSlots(state, expand(config.waveSets[state.empire].dreadReinforcements?.[1] || config.waveSets[state.empire].reinforcement,
        "dread-wave:2", config.roomKey, "dreadGuard"));
    }
  }
  return state;
}
function siege(state, config, nowMs) {
  if (state.phase !== "dread" || state.dreadStartedAtMs == null) return { active: false, cycle: 0, super: false };
  const elapsed = nowMs - state.dreadStartedAtMs - (config.timers.firstSiegeMs || 30000);
  if (elapsed < 0) return { active: false, cycle: 0, super: false };
  const duration = config.timers.siegeMs || 180000, cooldown = config.timers.cooldownMs || 120000;
  const cycle = Math.floor(elapsed / (duration + cooldown)) + 1;
  return { active: elapsed % (duration + cooldown) < duration, cycle,
    super: cycle >= (config.timers.superSiegeCycle || 3) };
}
function mayDamage(state, role) {
  if (!state) return false;
  if (role === "werpost") return false;
  if (role === "pylon") return state.phase === "observatory";
  if (role === "observatory") return state.phase === "observatory";
  return !terminal(state);
}
module.exports = { initial, enterPocket, damage, kill, advance, siege, mayDamage, expand, terminal };
