"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { Readable } = require("node:stream");
const { createConfigManager } = require("../src/config/manager");
const ROOT = path.resolve(__dirname, "../..");
const MINUTE = 600000000n;
const START = 133000000000000000n;
const copy = (value) => structuredClone(value);

// Run the real queue projection, settlement, re-anchor and scheduler over owned
// in-memory rows. All engine dependencies are explicit; no store/server loads.
function fixture(configOverride = null, backingStore = null, sourceTransform = (text) => text) {
  let now = START;
  let version = 1;
  let queueReads = 0;
  const events = [];
  const metrics = { queueWrites: [], skillWrites: [], inventories: 0, inventoryRows: 0, sessionInventories: 0, sessionRows: 0, offlineLookups: 0, fallbackRows: 0, clientSends: [], flushRequests: [], snapshots: {}, serializedRows: {} };
  const dirty = new Set();
  const writeBacking = (table, rows) => { if (backingStore) { const result = backingStore.write(table, "/", rows); assert.equal(result.success, true); } };
  const activeTimers = new Set();
  let nativeNotifications = null;
  const faults = {};
  const timers = [];
  const config = configOverride || {
    skillTrainingSpeed: 1,
    getConfigStateSnapshot: () => ({ sources: { skillTrainingSpeed: "config/gameplay.json" } }),
    saveConfig(values, options) { events.push(["save", copy(values), copy(options)]); Object.assign(this, values); },
  };
  const omegaHistories = new Map();
  const characters = new Map([1, 2, 3, 4].map((id) => [id, { characterID: id, accountID: id, characterAttributes: { perception: 20, willpower: 20 } }]));
  const queues = Object.fromEntries([1, 2, 3].map((id) => [id, { active: id !== 3, activeStartTime: id !== 3 ? String(START) : null, queue: [{ typeID: 3300, toLevel: 1 }, { typeID: 3301, toLevel: 1 }] }]));
  const skills = new Map([1, 2, 3, 4].map((id) => [id, new Map([3300, 3301].map((typeID) => [typeID, { characterID: id, typeID, skillRank: 1, trainedSkillLevel: 0, skillLevel: 0, trainedSkillPoints: 0, skillPoints: 0 }]))]));
  const notifications = new Proxy({}, { get: (_target, name) => (...args) => { events.push([name, ...copy(args)]); if (faults.client === name) throw new Error("client delivery failed"); return nativeNotifications && nativeNotifications[name] ? nativeNotifications[name](...args) : true; } });
  const dependencies = {
    config,
    "utils/logger": { warn() {}, err() {} },
    gameStore: { getTableWriteGeneration: () => 0, flushTablesAsync(tables) { return tables.map((table) => this.flushTableAsync(table)); }, commitTables() { events.push(["commit"]); }, flushAllSync() {}, read: () => ({ success: true, data: {} }), write: () => ({ success: true }), flushTableAsync(table) { metrics.flushRequests.push(table); if (faults.flushResult) return { success: false, errorMsg: "owner flush refused" }; if (faults.flush) throw new Error("owner durability failed"); if (backingStore) return backingStore.flushTableAsync(table); if (!dirty.delete(table)) return { success: true }; const rows = table === "skillQueues" ? queues : table === "skills" ? Object.fromEntries([...skills].map(([id,map]) => [id,Object.fromEntries(map)])) : Object.fromEntries(characters); JSON.stringify(rows); metrics.snapshots[table] = (metrics.snapshots[table] || 0) + 1; metrics.serializedRows[table] = (metrics.serializedRows[table] || 0) + Object.keys(rows).length; return { success: true }; } },
    "common/machoErrors": { throwWrappedUserError(message) { throw new Error(message); } },
    "character/characterState": { getCharacterRecord: (id) => characters.get(Number(id)), readSharedCharacterRecord: (id) => characters.get(Number(id)), updateCharacterRecord(id, update) { characters.set(Number(id), update(characters.get(Number(id)))); dirty.add("characters"); return { success: true }; } },
    "skills/skillState": {
      getCharacterBaseSkillMap: (id) => copy(skills.get(Number(id)) || new Map()),
      getCharacterBaseSkills: (id) => [...(skills.get(Number(id)) || new Map()).values()].map(copy),
      getSkillMutationVersion: () => version,
      replaceCharacterSkillRecords(id, records) { if (faults.skillWrite) return { success: false, errorMsg: "owner skill write failed" }; metrics.skillWrites.push(Number(id)); skills.set(Number(id), new Map(records.map((r) => [r.typeID, copy(r)]))); if (Number(id) === faults.skillFaultCharacter && faults.skillMutateFailure) { if (faults.skillMutateFailure === "throw") throw new Error("owner skill write threw after mutation"); return { success: false, errorMsg: "owner skill write refused after mutation" }; } version++; dirty.add("skills"); writeBacking("skills", Object.fromEntries([...skills].map(([key, map]) => [key, Object.fromEntries(map)]))); const character = characters.get(Number(id)); if (character) { character.skillPoints = records.reduce((total, record) => total + record.skillPoints, 0); dirty.add("characters"); writeBacking("characters", Object.fromEntries(characters)); } return { success: true, data: records.map(copy) }; },
      getSkillTypeByID: (id) => ({ typeID: id, skillRank: 1 }),
    },
    "fitting/liveFittingState": { getTypeAttributeValue: (id, name) => name === "primaryAttribute" ? 167 : name === "secondaryAttribute" ? 168 : id === 9000 && name === "perceptionBonus" ? 10 : 0, getRequiredSkillRequirements: () => [] },
    "newEdenStore/storeState": { resolveCharacterAccountID: (id) => id, resolveOmegaLicenseState: () => ({ hasLicense: true }), getTrainingSlotsForAccount: () => 3, getOmegaTrainingHistory: (id) => omegaHistories.get(Number(id)) || [{ fromFileTime: "0", expiryFileTime: "18446744073709551615" }] },
    "dogma/implants/activeImplantModifiers": { applyActiveImplantAttributeBonuses: (a) => a },
    "_shared/serviceHelpers": { normalizeBigInt: (v, fallback = 0n) => v == null ? fallback : BigInt(v), currentFileTime: () => now, buildFiletimeLong: (v) => String(v) },
    "tcp/utils/marshal": { strVal: (v) => v },
    "training/skillQueueState": { getActiveQueueCharacterIDs: () => (metrics.inventories++, metrics.inventoryRows += Object.keys(queues).length, Object.entries(queues)).filter(([, q]) => q.active && q.queue.length > 0).map(([id]) => Number(id)), getAllQueueStates() { queueReads++; metrics.inventories++; metrics.inventoryRows += Object.keys(queues).length; return copy(queues); }, getCharacterQueueState: (id) => copy(queues[id] || { queue: [], active: false }), getQueueMutationVersion: () => version, setCharacterQueueState(id, state) { if (faults.queueWrite) faults.queueWrite(id, state); if (faults.queueResult) return { success: false, errorMsg: "owner queue refused" }; metrics.queueWrites.push(Number(id)); queues[id] = copy(state); version++; dirty.add("skillQueues"); writeBacking("skillQueues", copy(queues)); return { success: true }; } },
    "training/skillQueueNotifications": notifications,
    "training/skillCloneRestrictions": { ALPHA_MAX_TRAINING_SP: 5000000, getAlphaTrainingCapBreakdown: () => ({}), getMaxTrainableLevelForClone: () => 5, isSkillLevelRestrictedForClone: () => false, resolveCharacterCloneGrade: () => 1 },
    "certificates/skillChangeTracker": { recordRecentSkillPointChanges() {} },
    "chat/sessionRegistry": { getSessions: () => [{ characterID: 1 }, { characterID: 3 }, { characterID: 4 }] },
  };
  const loaded = new Map();
  function load(file) {
    if (loaded.has(file)) return loaded.get(file);
    const module = { exports: {} };
    const absolute = path.join(ROOT, file);
    const baseRequire = createRequire(absolute);
    const requireStub = (id) => {
      const normalized = String(id).replaceAll(path.sep, "/");
      for (const [suffix, value] of Object.entries(dependencies)) if (normalized === suffix || normalized.endsWith("/" + suffix)) return value;
      if (id === "../omegaTrainingIntervals") return baseRequire(id);
      if (id === "./skillTrainingMath") return load("server/src/services/skills/training/skillTrainingMath.js");
      if (id === "./skillQueueState") return dependencies["training/skillQueueState"];
      if (id === "./skillQueueNotifications") return notifications;
      if (id === "./skillCloneRestrictions") return dependencies["training/skillCloneRestrictions"];
      if (id === "path" || id.startsWith("node:") || normalized.endsWith("/common/numbers")) return baseRequire(id);
      throw new Error("Unexpected runtime dependency: " + id);
    };
    const raw = fs.readFileSync(absolute, "utf8"); const source = absolute.endsWith("skillQueueRuntime.js") ? sourceTransform(raw) : raw;
    vm.runInThisContext("(function(require,module,exports,__dirname,setImmediate,setTimeout,clearTimeout){" + source + "\n})", { filename: absolute })(requireStub, module, module.exports, path.dirname(absolute), () => {}, (_fn, delay) => { const timer = { delay, unref() {} }; timers.push(timer); activeTimers.add(timer); return timer; }, (timer) => { activeTimers.delete(timer); });
    loaded.set(file, module.exports);
    return module.exports;
  }
  const registry = load("server/src/services/chat/sessionRegistry.js");
  const sessions = [1, 3, 4].map((id) => ({ characterID: id, userid: id, socket: { destroyed: false }, sendNotification(...args) { metrics.clientSends.push({ id, args }); } }));
  for (const session of sessions) registry.register(session);
  const getSessions = registry.getSessions;
  registry.getSessions = () => { const rows = getSessions(); metrics.sessionInventories++; metrics.sessionRows += rows.length; return rows; };
  const find = registry.findSessionByCharacterID;
  registry.findSessionByCharacterID = (id, options = {}) => { if (!sessions.some((session) => session.characterID === id) && !options.indexedOnly) { metrics.offlineLookups++; metrics.fallbackRows += sessions.length; } return find(id, options); };
  dependencies["chat/sessionRegistry"] = registry;
  const notificationSource = fs.readFileSync(path.join(ROOT, "server/src/services/skills/training/skillQueueNotifications.js"), "utf8");
  const names = ["getLiveCharacterSession", "notifySkillQueueSaved", "notifySkillQueuePaused", "notifyMultipleCharacterTrainingUpdated", "notifySkillDogmaAttributesChangedAsMultiEvent"];
  const bodies = names.map((name) => { const start = notificationSource.indexOf("function " + name + "("); const end = notificationSource.indexOf("\n}", start) + 2; if (start < 0 || end <= start) throw new Error(name); return notificationSource.slice(start, end); }).join("\n");
  nativeNotifications = vm.runInThisContext("(function(sessionRegistry,toInt,buildSkillQueuePayload,buildSkillMutationAttributeMultiEventPairs,sendOnMultiEventPairs){" + bodies + ";return {" + names.join(",") + "};})")(registry, (v) => Math.trunc(Number(v) || 0), (entries) => entries, () => [1,2,3,4,5], (session, pairs) => { session.sendNotification("OnMultiEvent", "clientID", pairs); return true; });
  const runtime = load("server/src/services/skills/training/skillQueueRuntime.js");
  const change = (value) => typeof runtime.setSkillTrainingSpeed === "function" ? runtime.setSkillTrainingSpeed(value) : config.saveConfig({ skillTrainingSpeed: value }, { domains: ["gameplay"] });
  return { runtime, registry, sessions, metrics, activeTimers, math: load("server/src/services/skills/training/skillTrainingMath.js"), change, config, events, timers, queues, skills, characters, omegaHistories, faults, setTimeMilliseconds(ms) { now = START + BigInt(ms) * 10000n; }, setTime(seconds) { now = START + BigInt(seconds) * 10000000n; }, queueReads: () => queueReads };
}

// ---- Port 261126.2 F1: crash between the per-table skill flushes, then restart --------------------------------
// Stock commits skills/skillQueues/characters as ONE deferred submission; the LU lane takes one batch per table in FIFO
// order, so a crash persists a PREFIX of DURABLE_SKILL_TABLES. This runs the REAL skillQueueRuntime (above fixture),
// models the durable store as one snapshot per table (taken at each flush; a crash stops the flushes), restarts a fresh
// fixture from those snapshots and settles. Invariant: the completed skill is kept (level 1, 250 SP exactly once) and the
// queue no longer holds its entry.
const OLD_ORDER = (text) => text.replace(/const DURABLE_SKILL_TABLES = Object\.freeze\(\[[^\]]*\]\);/, 'const DURABLE_SKILL_TABLES = Object.freeze(["characters", "skillQueues", "skills"]);');

function durableModel(crashAfter) {
  const live = {}, durable = {}, flushed = [];
  return {
    live, durable, flushed,
    write(table, _path, rows) { live[table] = copy(rows); return { success: true }; },
    flushTableAsync(table) {
      if (flushed.length >= crashAfter) throw new Error("CRASH before flushing " + table);
      flushed.push(table); durable[table] = copy(live[table] || {}); return { success: true };
    },
    flushTableSync(table) { return this.flushTableAsync(table); },
  };
}

async function runCrash(crashAfter, transform) {
  const model = durableModel(crashAfter);
  const f = fixture(null, model, transform);
  const jobs = []; f.runtime.bindDurableScheduler({ async schedule(job) { jobs.push(job); }, async cancel() {} });
  const first = f.runtime.getQueueSnapshot(1).currentEntry;
  const end = BigInt(first.trainingEndTime);
  f.setTimeMilliseconds(Number((end - START) / 10000n) + 1000);
  const job = { jobID: f.runtime.buildDurableQueueJobID(1, end), payload: { characterID: 1, trainingEndTime: String(end) } };
  let crashed = false;
  try { await f.runtime.handleDurableQueueCompletion(job); } catch (error) { crashed = /CRASH/.test(error.message); }
  f.runtime.unbindDurableScheduler();
  return { model, crashed, end, timeMs: Number((end - START) / 10000n) + 1000 };
}

function restart(model, timeMs) {
  const f = fixture();
  if (model.durable.skillQueues) { for (const key of Object.keys(f.queues)) delete f.queues[key]; Object.assign(f.queues, copy(model.durable.skillQueues)); }
  if (model.durable.skills) { f.skills.clear(); for (const [id, rows] of Object.entries(model.durable.skills)) f.skills.set(Number(id), new Map(Object.entries(rows).map(([typeID, record]) => [Number(typeID), record]))); }
  f.runtime.clearSnapshotCache?.();
  f.setTimeMilliseconds(timeMs);
  f.runtime.settleCharacterTraining(1);
  const skill = f.skills.get(1).get(3300);
  return { level: skill.trainedSkillLevel, points: skill.trainedSkillPoints, queue: (f.queues[1].queue || []).map((entry) => entry.typeID) };
}

for (const crashAfter of [0, 1, 2, 3]) {
  test("restart after a crash following " + crashAfter + " of 3 skill-table flushes keeps the completed skill once and a consistent queue", async () => {
    const run = await runCrash(crashAfter);
    assert.deepEqual(run.model.flushed, ["skills", "characters", "skillQueues"].slice(0, crashAfter), "flush order = the lane order");
    assert.equal(run.crashed, crashAfter < 3);
    const after = restart(run.model, run.timeMs);
    assert.equal(after.level, 1, "skill 3300 kept, level 1");
    assert.equal(after.points, 250, "250 SP once, no double grant");
    assert.ok(!after.queue.includes(3300), "the completed entry is no longer queued");
    assert.ok(after.queue.length <= 1);
  });
}

test("MUTANT order [characters, skillQueues, skills]: a crash after 2 flushes LOSES the completed skill", async () => {
  const run = await runCrash(2, OLD_ORDER);
  assert.deepEqual(run.model.flushed, ["characters", "skillQueues"]);
  const after = restart(run.model, run.timeMs);
  assert.equal(after.level, 0, "skills never saved");
  assert.ok(!after.queue.includes(3300), "but the queue entry is gone: nothing repairs it");
});
