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
function fixture(configOverride = null, backingStore = null) {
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
    const source = fs.readFileSync(absolute, "utf8");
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

test("live 1x -> 10x -> 1x keeps earned SP and recomputes skill and queue ends", () => {
  const f = fixture();
  f.setTime(120);
  assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 60);
  f.change(10);
  let snapshot = f.runtime.getQueueSnapshot(1);
  assert.equal(snapshot.projectedSkillMap.get(3300).trainedSkillPoints, 60);
  assert.equal(BigInt(snapshot.currentEntry.trainingEndTime), START + 158n * 10000000n);
  assert.equal(BigInt(snapshot.queueEndTime), START + 208n * 10000000n);
  f.setTime(150);
  assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 210);
  f.change(1);
  snapshot = f.runtime.getQueueSnapshot(1);
  assert.equal(snapshot.projectedSkillMap.get(3300).trainedSkillPoints, 210);
  assert.equal(BigInt(snapshot.currentEntry.trainingEndTime), START + 230n * 10000000n);
  assert.equal(BigInt(snapshot.queueEndTime), START + 730n * 10000000n);
  assert.equal(f.timers.at(-1).delay, 80100);
  f.setTime(160);
  assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 215);
});

test("offline active queues re-anchor; paused SP stays; online idle clients receive scaled attributes", () => {
  const f = fixture(); f.setTime(120); f.change(10);
  // Port 261108.1: count the Apply only. A later cold read of account 3 runs
  // stock's per-account MCT slot check, which enumerates queues by design.
  assert.equal(f.queueReads(), 1, "one stored queue enumeration per owner apply");
  assert.equal(f.runtime.getQueueSnapshot(2).projectedSkillMap.get(3300).trainedSkillPoints, 60);
  assert.equal(f.runtime.getQueueSnapshot(3).active, false);
  assert.equal(f.skills.get(3).get(3300).trainedSkillPoints, 0);
  for (const id of [1, 3, 4]) assert.ok(f.events.some(([name, characterID]) => name === "notifySkillDogmaAttributesChangedAsMultiEvent" && characterID === id), "attribute refresh for " + id);
  assert.ok(f.events.some(([name, characterID]) => name === "notifySkillQueueSaved" && characterID === 1));
});

test("no-op changes do not enumerate queues, persist or notify", () => {
  const f = fixture(); f.change(1);
  assert.equal(f.events.length, 0); assert.equal(f.queueReads(), 0);
});

test("config save failure keeps the old rate and earned progress", () => {
  const f = fixture(); f.setTime(120);
  f.config.saveConfig = () => { throw new Error("disk full"); };
  assert.throws(() => f.change(10), /disk full/);
  assert.equal(f.config.skillTrainingSpeed, 1);
  assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 60);
});

test("training speed persists through real manager recreation; environment wins", (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "training-speed-config-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const definition = require("../src/config/schema/gameplay").find((d) => d.key === "skillTrainingSpeed");
  const previous = process.env.EVEJS_SKILL_TRAINING_SPEED;
  delete process.env.EVEJS_SKILL_TRAINING_SPEED;
  t.after(() => { if (previous === undefined) delete process.env.EVEJS_SKILL_TRAINING_SPEED; else process.env.EVEJS_SKILL_TRAINING_SPEED = previous; });
  const make = () => createConfigManager({ rootDir, schemaDefinitions: [definition] });
  assert.equal(make().skillTrainingSpeed, 1, "schema default without env or saved value");
  make().saveConfig({ skillTrainingSpeed: 2.5 }, { domains: ["gameplay"] });
  assert.equal(make().skillTrainingSpeed, 2.5);
  process.env.EVEJS_SKILL_TRAINING_SPEED = "5";
  assert.equal(make().skillTrainingSpeed, 5);
  delete process.env.EVEJS_SKILL_TRAINING_SPEED;
  assert.equal(make().skillTrainingSpeed, 2.5);
  const policy = require(path.join(ROOT, "tools/Updater/update-policy.json"));
  assert.ok(policy.keepMine.includes("config/gameplay.json"));
});

// Expose the real private dispatcher only in this test VM. Requests are streams
// over injected seams: no socket, handshake, world DB or owner GET is involved.
function monitor() {
  const file = path.join(ROOT, "server/src/_secondary/luMonitor/server.js");
  const module = { exports: {} };
  vm.runInThisContext("(function(require,module,exports,__dirname){" + fs.readFileSync(file, "utf8") + '\nmodule.exports.httpTest={handleRequest,setToken(v){bridgeToken=v;}};})', { filename: file })(createRequire(file), module, module.exports, path.dirname(file));
  const config = { skillTrainingSpeed: 1, getConfigDefinitions: () => [{ key: "skillTrainingSpeed", configFile: "gameplay" }], getConfigStateSnapshot: () => ({ sources: { skillTrainingSpeed: "config/gameplay.json" } }) };
  const values = [];
  const seams = { config, skillTrainingControl: { setSkillTrainingSpeed(value) { values.push(value); config.skillTrainingSpeed = value; return { multiplier: value }; } } };
  return { api: module.exports.__testing, http: module.exports.httpTest, seams, values };
}

test("Monitor advertises speed presets, accepts decimals and clamps at 1000x", () => {
  const f = monitor();
  const setting = f.api.readUniverseSettings(f.seams).settings.find((s) => s.id === "skillTrainingSpeed");
  assert.ok(setting, "training speed setting exists");
  assert.deepEqual(setting.choices, [1, 2, 5, 10, 25, 50, 100]);
  for (const [input, expected] of [[2.5, 2.5], [5000, 1000], [0.001, 0.01]]) {
    const result = f.api.applyUniverseSettings(f.seams, { expectedRevision: f.api.readUniverseSettings(f.seams).revision, changes: { skillTrainingSpeed: input } });
    assert.equal(result.body.ok, true);
    assert.equal(f.seams.config.skillTrainingSpeed, expected);
    assert.match(result.body.applied[0].message, new RegExp("Active.*" + expected + "x"));
  }
});

test("Monitor rejects invalid speed values and stale revisions before any write", () => {
  const f = monitor();
  for (const value of [0, -1, null, true, "", "10x", {}, [], Infinity, NaN]) {
    const result = f.api.applyUniverseSettings(f.seams, { expectedRevision: f.api.readUniverseSettings(f.seams).revision, changes: { skillTrainingSpeed: value } });
    assert.equal(result.body.ok, false, String(value));
  }
  const stale = f.api.applyUniverseSettings(f.seams, { expectedRevision: "stale", changes: { skillTrainingSpeed: 10 } });
  assert.equal(stale.statusCode, 409); assert.equal(f.values.length, 0);
});

test("environment override is disclosed and refuses a misleading live save", () => {
  const f = monitor();
  f.seams.config.getConfigStateSnapshot = () => ({ sources: { skillTrainingSpeed: "env" } });
  const result = f.api.applyUniverseSettings(f.seams, { expectedRevision: f.api.readUniverseSettings(f.seams).revision, changes: { skillTrainingSpeed: 10 } });
  assert.equal(result.body.ok, false);
  assert.match(result.body.refused[0].error, /EVEJS_SKILL_TRAINING_SPEED/);
  assert.equal(f.values.length, 0);
});

test("speed POST uses the existing bearer guard before body or setting writes", async () => {
  const f = monitor(); f.http.setToken("scratch-only");
  for (const authorized of [false, true]) {
    const payload = { expectedRevision: f.api.readUniverseSettings(f.seams).revision, changes: { skillTrainingSpeed: 10 } };
    const request = Readable.from([Buffer.from(JSON.stringify(payload))]);
    Object.assign(request, { method: "POST", url: "/universe/settings", headers: authorized ? { authorization: "Bearer scratch-only" } : {} });
    let status; let answer;
    const response = { writeHead(code) { status = code; }, end(body) { answer = JSON.parse(String(body)); } };
    await f.http.handleRequest(f.seams, request, response);
    assert.equal(status, authorized ? 200 : 401);
    assert.equal(f.values.length, authorized ? 1 : 0);
    if (authorized) assert.equal(answer.settings.find((s) => s.id === "skillTrainingSpeed").value, 10);
  }
});


test("fractional old-rate credit survives 1x -> 10x -> 1x without losing a whole SP", () => {
  const f = fixture();
  f.setTime(3); f.change(10); // 1.5 SP earned at 1x.
  f.setTime(6); f.change(1);  // 15 SP more at 10x, total 16.5.
  f.setTime(7);              // 0.5 SP more at 1x: exactly 17.
  for (const id of [1, 2]) assert.equal(f.runtime.getQueueSnapshot(id).projectedSkillMap.get(3300).trainedSkillPoints, 17);
});


test("fractional credit is retained even when the config write fails", () => {
  const f = fixture(); f.setTime(3);
  f.config.saveConfig = () => { throw new Error("disk full"); };
  assert.throws(() => f.change(10), /disk full/);
  f.setTime(4);
  assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 2);
});

test("fractional anchor across a booster expiry uses the rate on each side", () => {
  const f = fixture();
  for (const character of f.characters.values()) {
    character.characterAttributes.perception = 30;
    character.boosters = [{ typeID: 9000, startTime: String(START), expiryTime: String(START + 40000000n) }];
  }
  f.setTime(1); f.change(2); // 2/3 SP, then 4 SP during the next three seconds.
  f.setTime(4);
  for (const character of f.characters.values()) character.characterAttributes.perception = 20;
  f.change(1);
  f.setTime(7); // another 1.5 SP after expiry: floor(6 + 1/6) = 6.
  assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 6);
});


test("a fractional-anchor write failure refuses the new rate and retains old-rate SP", () => {
  const f = fixture(); f.setTime(3);
  let writes = 0;
  f.faults.queueWrite = () => {
    if (++writes === 1) throw new Error("anchor write failed");
  };
  assert.throws(() => f.change(10), /anchor write failed/);
  assert.equal(f.config.skillTrainingSpeed, 1);
  f.setTime(4);
  for (const id of [1, 2]) assert.equal(f.runtime.getQueueSnapshot(id).projectedSkillMap.get(3300).trainedSkillPoints, 2);
});


test("offline resume reads do not double-count and a paused queue earns only after resuming", () => {
  const f = fixture(); f.setTime(120); f.change(10);
  f.setTime(150);
  for (let read = 0; read < 2; read++) {
    assert.equal(f.runtime.getQueueSnapshot(2).projectedSkillMap.get(3300).trainedSkillPoints, 210);
    assert.equal(f.runtime.getQueueSnapshot(3).projectedSkillMap.get(3300).trainedSkillPoints, 0);
    assert.equal(f.runtime.getQueueSnapshot(3).active, false);
  }
  f.change(1);
  assert.equal(f.runtime.getQueueSnapshot(2).projectedSkillMap.get(3300).trainedSkillPoints, 210);
  f.runtime.saveQueue(3, f.queues[3].queue, { activate: true });
  assert.equal(f.runtime.getQueueSnapshot(3).projectedSkillMap.get(3300).trainedSkillPoints, 0);
  f.setTime(160);
  for (let read = 0; read < 2; read++) {
    assert.equal(f.runtime.getQueueSnapshot(2).projectedSkillMap.get(3300).trainedSkillPoints, 215);
    assert.equal(f.runtime.getQueueSnapshot(3).projectedSkillMap.get(3300).trainedSkillPoints, 5);
  }
});

test("multiplier JSON strings are rejected without applying or changing active state", () => {
  const f = monitor();
  for (const value of ["10", "2.5", "0x10", "Infinity", "NaN"]) {
    const result = f.api.applyUniverseSettings(f.seams, { expectedRevision: f.api.readUniverseSettings(f.seams).revision, changes: { skillTrainingSpeed: value } });
    assert.equal(result.body.ok, false, value);
    assert.equal(f.seams.config.skillTrainingSpeed, 1);
  }
  assert.equal(f.values.length, 0);
  assert.equal(f.api.DEFAULT_HOST, "127.0.0.1");
});


test("native implant/remap re-anchor functions keep their new-dev bytes", () => {
  const crypto = require("node:crypto");
  const source = fs.readFileSync(path.join(ROOT, "server/src/services/skills/training/skillQueueRuntime.js"), "utf8");
  // Port 261108.1: stock added the atTime parameter (MCT expiry pause) to the
  // first two; these digests are the stock-261126.2 bytes, unmodified by LU.
  const expected = {
    buildRebasedTrainingRecord: "55945d48bc4dbacde3c9e0c4e784021f78bed486998c3250327a9eb37c0bf5bf",
    rebaseActiveTrainingProgress: "ee1bf62d64d9fb57ea4316184dba99d6538da412ca85f46cf22ca0aad32dea19",
    prepareQueueForAttributeChange: "db2beb5fe78610a7e057625d5fc02c764328e67ec2199e425cf4ad66e08dc42a",
    syncQueueAfterAttributeChange: "d078e8eb4787aec3321ccbf810d6d5e254baa9a339b49c7adeca3ddbd90c2dd8",
  };
  for (const [name, digest] of Object.entries(expected)) {
    const start = source.indexOf("function " + name + "(");
    const end = source.indexOf("\n}", start) + 2;
    assert.ok(start >= 0 && end > start, name);
    assert.equal(crypto.createHash("sha256").update(source.slice(start, end)).digest("hex"), digest, name);
  }
});

test("native attribute-change hook retains its existing whole-SP floor behavior", () => {
  const f = fixture(); f.setTime(3); // Native hook has always rebased 1.5 to 1 SP.
  const result = f.runtime.prepareQueueForAttributeChange(1);
  assert.equal(result.rebasedSkill.trainedSkillPoints, 1);
  f.runtime.syncQueueAfterAttributeChange(1);
  assert.equal(f.config.skillTrainingSpeed, 1);
  assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 1);
  f.setTime(4);
  assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 1);
});


// FINAL17:13: no gain; cumulative loss <= effective changes. Use exact rational
// comparisons for custom-rate bounds; normal preset sequences have exact tests.
function assertPrecisionCredit(credited, integral, rate, initial = 0, detail = "", changes = 1) {
  const whole = BigInt(initial) + integral / 200000n;
  const actual = BigInt(credited);
  detail += " " + JSON.stringify({ credited, expectedFloor: String(whole), integralNumerator: String(integral), rateHundredths: String(rate), initial });
  assert.ok(actual <= whole, "never gain: " + detail);
  assert.ok(actual >= 0n, "never negative: " + detail);
  const error = whole - actual;
  assert.ok(error >= 0n && error <= BigInt(changes), "loss bounded by effective changes: " + detail);
}

test("1000 seeded custom sequences obey the approved per-change loss and one-second deadline bounds", () => {
  const seed = 0x52b21020;
  let randomState = seed;
  const random = (limit) => { randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0; return Math.floor(randomState / 0x100000000 * limit); };
  const multipliers = [1, 50, 100, 200, 500, 1000, 2500, 5000, 10000, 100000]; // hundredths
  const seenMultipliers = new Set();
  for (let sequence = 0; sequence < 1000; sequence++) {
    const f = fixture();
    const initial = f.math.getSkillPointsForLevel(16, 4);
    const destination = f.math.getSkillPointsForLevel(16, 5);
    for (const id of [1, 2]) {
      Object.assign(f.skills.get(id).get(3300), { skillRank: 16, skillLevel: 4, trainedSkillLevel: 4, skillPoints: initial, trainedSkillPoints: initial });
      f.queues[id].queue = [{ typeID: 3300, toLevel: 5 }, { typeID: 3301, toLevel: 1 }];
    }
    let timeMs = 0; let rate = 100; let integral = 0n; let changes = 0;
    for (let step = 0; step < 12; step++) {
      const elapsed = 1 + random(1500);
      timeMs += elapsed;
      integral += BigInt(elapsed * rate); // SP numerator / 200000, exactly.
      f.setTimeMilliseconds(timeMs);
      const detail = JSON.stringify({ seed, sequence, step, timeMs, rate, integral: String(integral) });
      for (const id of [1, 2]) assertPrecisionCredit(f.runtime.getQueueSnapshot(id).projectedSkillMap.get(3300).trainedSkillPoints, integral, BigInt(rate), initial, "before change " + detail, changes);
      const previousRate = rate;
      rate = multipliers[random(multipliers.length)];
      if (rate !== previousRate) changes++;
      seenMultipliers.add(rate);
      f.change(rate / 100);
      for (const id of [1, 2]) {
        const snapshot = f.runtime.getQueueSnapshot(id);
        assertPrecisionCredit(snapshot.projectedSkillMap.get(3300).trainedSkillPoints, integral, BigInt(rate), initial, "after change " + detail + " newRate=" + rate, changes);
        const remaining = BigInt(destination - initial) * 200000n - integral;
        const end = START + BigInt(timeMs) * 10000n + remaining * 10000n / BigInt(rate);
        const queueEnd = end + 250n * 2000000000n / BigInt(rate);
        const difference = (a, b) => a > b ? a - b : b - a;
        assert.ok(difference(BigInt(snapshot.queueEntries[0].trainingEndTime), end) <= 10000000n, "skill end within 1s " + detail);
        assert.ok(difference(BigInt(snapshot.queueEntries[1].trainingEndTime), queueEnd) <= 10000000n, "queue end within 1s " + detail);
      }
    }
  }
  assert.equal(seenMultipliers.size, multipliers.length, "all rate choices exercised");
});

test("speed change at the exact skill completion instant credits it once and starts the next skill", () => {
  const f = fixture(); f.setTime(500); f.change(10);
  const snapshot = f.runtime.getQueueSnapshot(1);
  assert.equal(snapshot.projectedSkillMap.get(3300).trainedSkillPoints, 250);
  assert.equal(snapshot.currentEntry.trainingTypeID, 3301);
  assert.equal(snapshot.projectedSkillMap.get(3301).trainedSkillPoints, 0);
  assert.equal(BigInt(snapshot.currentEntry.trainingEndTime), START + 550n * 10000000n);
  assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3301).trainedSkillPoints, 0);
});

test("a native attribute change between speed changes retains the correct integral", () => {
  const f = fixture(); f.setTime(120); f.change(10);
  f.setTime(150); f.runtime.prepareQueueForAttributeChange(1);
  f.characters.get(1).characterAttributes.perception = 30;
  f.runtime.syncQueueAfterAttributeChange(1);
  f.setTime(151); f.change(1); f.setTime(152);
  assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 217);
});

test("reloading saved config and serialized queue rows preserves fractional SP and deadlines", (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "training-speed-restart-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const definition = require("../src/config/schema/gameplay").find((d) => d.key === "skillTrainingSpeed");
  const make = () => createConfigManager({ rootDir, schemaDefinitions: [definition] });
  const first = fixture(make()); first.setTime(3); first.change(10); first.setTime(6);
  const before = first.runtime.getQueueSnapshot(1);
  const stateFile = path.join(rootDir, "training-rows.json");
  fs.writeFileSync(stateFile, JSON.stringify({ queues: first.queues, skills: [...first.skills].map(([id, map]) => [id, [...map]]), characters: [...first.characters] }));
  const rows = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const second = fixture(make());
  Object.assign(second.queues, rows.queues);
  second.skills.clear(); for (const [id, records] of rows.skills) second.skills.set(id, new Map(records));
  second.characters.clear(); for (const [id, record] of rows.characters) second.characters.set(id, record);
  second.setTime(6);
  const after = second.runtime.getQueueSnapshot(1);
  assert.equal(second.config.skillTrainingSpeed, 10);
  assert.equal(after.projectedSkillMap.get(3300).trainedSkillPoints, before.projectedSkillMap.get(3300).trainedSkillPoints);
  assert.equal(after.currentEntry.trainingEndTime, before.currentEntry.trainingEndTime);
  assert.equal(after.queueEndTime, before.queueEndTime);
  first.change(1); second.change(1); first.setTime(7); second.setTime(7);
  assert.equal(first.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 17);
  assert.equal(second.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 17);
});


test("low/high/low credit stays within the approved per-change loss bound", () => {
  const f = fixture(); f.change(0.01);
  f.setTimeMilliseconds(1); f.change(1000); // 0.000005 SP at the old rate.
  f.setTimeMilliseconds(3); f.change(0.01); // Exactly 1 SP at the high rate.
  f.setTimeMilliseconds(200002); // Another 0.999995 SP: exactly 2 total.
  assertPrecisionCredit(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 400000n, 1n, 0, "extreme low/high/low", 3);
});


test("a low-to-high transition never creates the next whole SP by rounding its anchor up", () => {
  const f = fixture(); f.change(0.01); f.setTimeMilliseconds(199999);
  assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 0);
  f.change(1000);
  assertPrecisionCredit(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 199999n, 100000n);
});

test("1000 low/high cycles stay within the approved cumulative loss bound", () => {
  const f = fixture(); const initial = f.math.getSkillPointsForLevel(16, 4);
  Object.assign(f.skills.get(1).get(3300), { skillRank: 16, skillLevel: 4, trainedSkillLevel: 4, skillPoints: initial, trainedSkillPoints: initial });
  f.queues[1].queue = [{ typeID: 3300, toLevel: 5 }, { typeID: 3301, toLevel: 1 }];
  f.change(0.01); let timeMs = 0;
  for (let step = 0; step < 1000; step++) {
    f.setTimeMilliseconds(timeMs + 1); f.change(1000);
    timeMs += 3; f.setTimeMilliseconds(timeMs); f.change(0.01);
  }
  f.setTimeMilliseconds(timeMs + 199999);
  assertPrecisionCredit(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 200200999n, 1n, initial, "1000 extreme cycles", 2001);
});

// Normal preset sequences are exact, independently from the custom-rate bound.
test("1000 seeded normal preset sequences conserve exact integer SP and queue deadlines", () => {
  let seed = 0x102021;
  const random = (limit) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % limit; };
  const rates = [1, 2, 5, 10, 25, 50, 100];
  for (let sequence = 0; sequence < 1000; sequence++) {
    const f = fixture(); const initial = f.math.getSkillPointsForLevel(16, 4);
    const destination = f.math.getSkillPointsForLevel(16, 5);
    for (const id of [1, 2]) {
      Object.assign(f.skills.get(id).get(3300), { skillRank: 16, skillLevel: 4, trainedSkillLevel: 4, skillPoints: initial, trainedSkillPoints: initial });
      f.queues[id].queue = [{ typeID: 3300, toLevel: 5 }, { typeID: 3301, toLevel: 1 }];
    }
    let time = 0; let rate = 1; let halfPoints = 0;
    for (let step = 0; step < 12; step++) {
      const elapsed = (1 + random(3)) * 60; time += elapsed; halfPoints += elapsed * rate;
      f.setTime(time);
      const expected = initial + Math.floor(halfPoints / 2);
      for (const id of [1, 2]) assert.equal(f.runtime.getQueueSnapshot(id).projectedSkillMap.get(3300).trainedSkillPoints, expected, sequence + ":" + step + " before " + JSON.stringify({ time, rate, halfPoints, anchor: f.queues[id].activeStartTime, entry: f.runtime.getQueueSnapshot(id).currentEntry }, (_key, value) => typeof value === "bigint" ? String(value) : value));
      rate = rates[random(rates.length)]; f.change(rate);
      for (const id of [1, 2]) {
        const snapshot = f.runtime.getQueueSnapshot(id);
        assert.equal(snapshot.projectedSkillMap.get(3300).trainedSkillPoints, expected, sequence + ":" + step + " after");
        const remainingHalfPoints = BigInt((destination - initial) * 2 - halfPoints);
        const expectedEnd = START + BigInt(time) * 10000000n + remainingHalfPoints * 10000000n / BigInt(rate);
        const expectedQueueEnd = expectedEnd + 5000000000n / BigInt(rate);
        const difference = (a, b) => a > b ? a - b : b - a;
        assert.ok(difference(BigInt(snapshot.currentEntry.trainingEndTime), expectedEnd) <= 10000n, "preset skill end within 1ms");
        assert.ok(difference(BigInt(snapshot.queueEndTime), expectedQueueEnd) <= 10000n, "preset queue end within 1ms");
      }
    }
  }
});

function populateUnrelatedQueues(f, count) {
  for (let id = 100; id < 100 + count; id++) f.queues[id] = { active: false, activeStartTime: null, queue: [] };
}
function attachScheduler(f, reject = false) {
  const jobs = new Map(); const scheduled = []; const cancelled = [];
  const scheduler = { async schedule(job) { if (reject) throw new Error("owner scheduler refused"); scheduled.push(job); jobs.set(job.jobID, job); }, async cancel(id) { cancelled.push(id); jobs.delete(id); } };
  f.runtime.bindDurableScheduler(scheduler);
  return { jobs, scheduled, cancelled };
}

test("speed cutover uses one inventory and one final anchor per active queue, no offline client walks", () => {
  const f = fixture(); populateUnrelatedQueues(f, 5000); f.setTime(3);
  const duplicate = { ...f.sessions[0] }; f.registry.register(duplicate);
  f.change(10);
  assert.equal(f.metrics.inventories, 1); assert.equal(f.metrics.inventoryRows, 5003);
  assert.deepEqual(f.metrics.queueWrites.sort(), [1, 2]);
  assert.equal(f.metrics.offlineLookups, 0); assert.equal(f.metrics.fallbackRows, 0);
  assert.ok(!f.events.some(([name, id]) => String(name).startsWith("notify") && id === 2), "no offline notification owner calls");
  for (const id of [1, 3, 4]) assert.equal(f.events.filter(([name, who]) => name === "notifySkillDogmaAttributesChangedAsMultiEvent" && who === id).length, 1);
  assert.equal(f.activeTimers.size, 2, "only active queues have completion timers");
  assert.equal(f.events.filter(([name]) => name === "notifyMultipleCharacterTrainingUpdated").length, 0, "reuse online inventory, no account rescans");
  assert.equal(f.metrics.sessionInventories, 1);
  for (const id of [1, 3, 4]) assert.equal(f.metrics.clientSends.filter((send) => send.id === id && send.args[0] === "OnMultipleCharactersTrainingUpdated").length, 1);
  f.setTime(4); f.change(1); assert.equal(f.activeTimers.size, 2, "replacement timers leave no orphan handles");
});

test("zero-fraction active queues receive exactly one final cutover anchor", () => {
  const f = fixture(); f.setTime(120); f.change(10);
  assert.deepEqual(f.metrics.queueWrites.sort(), [1, 2]);
  assert.equal(f.queues[1].activeStartTime, String(START + 1200000000n));
  f.setTime(121); assert.equal(f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 65);
});

test("durable mode repairs active jobs only and coalesces dirty-table materialization", async () => {
  const f = fixture(); populateUnrelatedQueues(f, 5000); const scheduler = attachScheduler(f); f.setTime(3);
  await f.change(10);
  assert.equal(scheduler.scheduled.length, 2); assert.equal(scheduler.jobs.size, 2);
  assert.deepEqual(scheduler.scheduled.map((job) => job.payload.characterID).sort(), [1, 2]);
  assert.deepEqual(f.metrics.snapshots, { characters: 1, skillQueues: 1, skills: 1 });
  assert.equal(f.metrics.offlineLookups, 0); assert.equal(f.metrics.sessionInventories, 1);
  f.setTime(4); await f.change(1);
  assert.equal(scheduler.jobs.size, 2); assert.equal(scheduler.cancelled.length, 2);
  f.runtime.unbindDurableScheduler();
});

test("skill-owner failure is refused before config publication", () => {
  const f = fixture(); f.setTime(3); f.faults.skillWrite = true;
  assert.throws(() => f.change(10), /owner skill write failed/);
  assert.equal(f.config.skillTrainingSpeed, 1); assert.ok(!f.events.some(([name]) => name === "save"));
});

test("queue-owner returned refusal is an owning error, not a relog warning", () => {
  const f = fixture(); f.setTime(3); f.faults.queueResult = true;
  assert.throws(() => f.change(10), /owner queue refused/);
  assert.equal(f.config.skillTrainingSpeed, 1); assert.ok(!f.events.some(([name]) => name === "save"));
});

test("durability and scheduler owner failures reject instead of becoming client warnings", async () => {
  for (const fault of ["flush", "flushResult", "scheduler"]) {
    const f = fixture(); attachScheduler(f, fault === "scheduler");
    if (fault !== "scheduler") f.faults[fault] = true;
    f.setTime(3);
    await assert.rejects(async () => f.change(10), /owner (durability failed|flush refused|scheduler refused)/, fault);
    f.runtime.unbindDurableScheduler();
  }
});

test("optional client-delivery failure leaves a successful rate with a display warning", async () => {
  const f = fixture(); f.faults.client = "notifySkillDogmaAttributesChangedAsMultiEvent";
  f.setTime(3); const result = await f.change(10);
  assert.equal(result.multiplier, 10); assert.ok(result.warnings.some((warning) => /client delivery failed/.test(warning)));
  assert.equal(f.activeTimers.size, 2);
});

test("GET, invalid and effective-no-op requests do no queue, save or scheduling work", async () => {
  const f = fixture(); const panel = monitor(); panel.seams.config = f.config; panel.seams.skillTrainingControl = { setSkillTrainingSpeed: f.change };
  panel.api.readUniverseSettings(panel.seams);
  for (const value of [0, -1, NaN, Infinity, "10", {}, null]) {
    const reply = await panel.api.applyUniverseSettings(panel.seams, { expectedRevision: panel.api.readUniverseSettings(panel.seams).revision, changes: { skillTrainingSpeed: value } });
    assert.equal(reply.body.ok, false);
  }
  const reply = await panel.api.applyUniverseSettings(panel.seams, { expectedRevision: panel.api.readUniverseSettings(panel.seams).revision, changes: { skillTrainingSpeed: 1 } });
  assert.equal(reply.body.ok, true); assert.equal(f.events.length, 0); assert.equal(f.metrics.inventories, 0); assert.equal(f.metrics.sessionInventories, 0); assert.equal(f.activeTimers.size, 0);
});

test("Monitor awaits durable owner repair and reports a rejected owner operation", async () => {
  for (const fail of [false, true]) {
    const panel = monitor(); panel.seams.skillTrainingControl.setSkillTrainingSpeed = async (value) => { if (fail) throw new Error("owner scheduler refused"); panel.seams.config.skillTrainingSpeed = value; return { multiplier: value }; };
    const reply = await panel.api.applyUniverseSettings(panel.seams, { expectedRevision: panel.api.readUniverseSettings(panel.seams).revision, changes: { skillTrainingSpeed: 10 } });
    assert.equal(reply.body.ok, !fail);
    if (fail) assert.match(reply.body.refused[0].error, /owner scheduler refused/);
    else assert.match(reply.body.applied[0].message, /Active skill training speed: 10x/);
  }
});

// Back the same feature fixture with the real isolated gameStore. Count actual
// full diffs / row materialization / journal handoffs, not public flush calls.
test("real store coalesces speed cutover materialization and handoffs once per dirty table", async (t) => {
  const store = require("../src/gameStore");
  const sqlite = require("../src/gameStore/sqliteStore");
  t.after(() => store._closeSqliteForTests());
  for (const count of [2, 12]) {
    for (const table of ["characters", "skills", "skillQueues"]) { store.ensureTable(table); store.write(table, "/", {}); }
    store.flushAllSync();
    const f = fixture(null, store); populateUnrelatedQueues(f, 2000);
    for (let id = 5; id < count + 3; id++) {
      f.characters.set(id, { ...f.characters.get(2), characterID: id, accountID: id });
      f.skills.set(id, copy(f.skills.get(2)));
      f.queues[id] = copy(f.queues[2]);
    }
    // Include an unrelated row population in both dirty owner tables.
    store.write("skillQueues", "/", copy(f.queues));
    store.write("skills", "/", Object.fromEntries([...f.skills].map(([id, map]) => [id, Object.fromEntries(map)])));
    store.flushAllSync();
    const materializations = {}; const handoffs = {}; const serialized = {};
    const realExplode = sqlite.explodeToRows; const realEnqueue = sqlite.enqueuePersistenceOperation;
    t.mock.method(sqlite, "explodeToRows", function(table, snapshot) { const rows = realExplode.call(this, table, snapshot); materializations[table] = (materializations[table] || 0) + 1; serialized[table] = (serialized[table] || 0) + Object.keys(rows).length; return rows; });
    // b22 A2: one handoff = one journal INSERT (legacy lane) or one worker submit (direct lane).
    require("./helpers/journalTap").tapJournal(t, table => { handoffs[table] = (handoffs[table] || 0) + 1; });
    const before = { ...store._flushStatsForTests };
    const jobs = attachScheduler(f); f.setTime(3); await f.change(10);
    assert.equal(jobs.jobs.size, count);
    assert.deepEqual(materializations, { characters: 1, skillQueues: 1, skills: 1 });
    assert.deepEqual(handoffs, { characters: 1, skillQueues: 1, skills: 1 });
    assert.equal(store._flushStatsForTests.full - before.full, 3);
    assert.equal(store._flushStatsForTests.partial - before.partial, 0);
    t.diagnostic(JSON.stringify({ activeQueues: count, unrelatedQueues: 2000, requests: f.metrics.flushRequests.length, materializations, serialized, handoffs }));
    sqlite.explodeToRows = realExplode; sqlite.enqueuePersistenceOperation = realEnqueue;
    f.runtime.unbindDurableScheduler(); store.flushAllSync();
  }
});

test("native eleven-second floating floor is unchanged by the speed-only control", () => {
  const f = fixture();
  assert.equal(f.math.getEstimatedSkillPointsAtTime(0, 250, START, START + 110000000n, 300), 54);
  assert.equal(Math.floor(11 / 60 * 300), 54);
});

test("genuine old-rate completions are separate from final speed-anchor writes", () => {
  const f = fixture(); f.setTime(1000); const result = f.change(10);
  assert.equal(result.reanchored, 0, "both queues completed before cutover");
  assert.deepEqual(f.metrics.queueWrites.sort(), [1, 2], "native completion writes only; no synthetic anchors");
  assert.equal(f.activeTimers.size, 0);
  const saved = f.events.findIndex(([name]) => name === "save");
  assert.ok(saved >= 0);
  assert.ok(!f.events.slice(saved + 1).some(([name, id]) => String(name).startsWith("notify") && id === 2), "no offline client work added by cutover after native completions");
});

for (const durable of [false, true]) test("elapsed wall time during a slow config save reduces " + (durable ? "durable" : "local") + " completion delay", async () => {
  const f = fixture(); const jobs = durable ? attachScheduler(f) : null;
  f.setTime(120);
  const save = f.config.saveConfig;
  f.config.saveConfig = function (...args) { save.apply(this, args); f.setTime(130); };
  const before = Date.now(); await f.change(10); const after = Date.now();
  assert.equal(f.skills.get(1).get(3300).trainedSkillPoints, 60, "old-rate earned SP frozen at the common cutover");
  const snapshot = f.runtime.getQueueSnapshot(1);
  assert.equal(snapshot.projectedSkillMap.get(3300).trainedSkillPoints, 110, "ten elapsed seconds accrue once at new rate");
  assert.equal(BigInt(snapshot.currentEntry.trainingEndTime), START + 1580000000n);
  if (durable) {
    for (const job of jobs.jobs.values()) assert.ok(job.dueAtMs >= before + 28100 && job.dueAtMs <= after + 28100, "durable job uses remaining time at repair, not at cutover");
    f.runtime.unbindDurableScheduler();
  } else {
    assert.equal(f.activeTimers.size, 2);
    for (const timer of f.activeTimers) assert.equal(timer.delay, 28100, "ten seconds spent saving do not postpone completion");
  }
});

// Real skillState changes its live cache row before the owning repository write.
// A refusal/throw at that boundary must not leave old anchors counting SP twice.
test("mutate-then-refuse skill owner restores failed and earlier prepared characters before retry", async () => {
  for (const durable of [false, true]) for (const failedID of [1, 2]) for (const mode of ["refuse", "throw"]) {
    const f = fixture(); if (durable) attachScheduler(f);
    f.setTime(3); f.faults.skillFaultCharacter = failedID; f.faults.skillMutateFailure = mode;
    await assert.rejects(async () => f.change(10), /owner skill write (refused|threw) after mutation/);
    assert.equal(f.config.skillTrainingSpeed, 1);
    assert.ok(!f.events.some(([name]) => name === "save"), "failed owner never publishes config");
    for (const id of [1, 2]) for (let read = 0; read < 3; read++) {
      assert.equal(f.runtime.getQueueSnapshot(id).projectedSkillMap.get(3300).trainedSkillPoints, 1, JSON.stringify({durable,failedID,mode,id,read}) + " exactly floor(1.5), not2");
    }
    assert.equal(f.skills.get(failedID).get(3300).trainedSkillPoints, 0, "failed live row restored");
    assert.equal(f.queues[failedID].activeStartTime, String(START), "failed character retains its original anchor");
    f.setTime(4);
    for (const id of [1, 2]) assert.equal(f.runtime.getQueueSnapshot(id).projectedSkillMap.get(3300).trainedSkillPoints, 2);
    delete f.faults.skillMutateFailure;
    await f.change(10);
    for (const id of [1, 2]) assert.equal(f.runtime.getQueueSnapshot(id).projectedSkillMap.get(3300).trainedSkillPoints, 2, "retry conserves old earnedSP");
    f.setTime(5);
    for (const id of [1, 2]) assert.equal(f.runtime.getQueueSnapshot(id).projectedSkillMap.get(3300).trainedSkillPoints, 7, "retry accrues once at10x");
    if (durable) f.runtime.unbindDurableScheduler();
  }
});

// New-dev Omega history must also bound the speed-only fractional anchor.
for (const refuseSave of [false, true]) test("speed anchor across historical Omega expiry conserves SP" + (refuseSave ? " after refused save" : " at the new rate"), () => {
  const f = fixture();
  for (const id of [1, 2]) f.omegaHistories.set(id, [{ fromFileTime: "0", expiryFileTime: String(START + 10000000n) }]);
  f.setTime(2); // 0.5 SP before expiry plus 0.25 SP after it.
  if (refuseSave) {
    f.config.saveConfig = () => { throw new Error("Omega cutover save refused"); };
    assert.throws(() => f.change(0.01), /Omega cutover save refused/);
    assert.equal(f.config.skillTrainingSpeed, 1);
  } else {
    assert.equal(f.change(0.01).multiplier, 0.01);
  }
  for (const id of [1, 2]) assert.equal(f.runtime.getQueueSnapshot(id).projectedSkillMap.get(3300).trainedSkillPoints, 0, "floor(0.75), no point gained by crossing expiry");
  f.setTime(refuseSave ? 3 : 204);
  for (const id of [1, 2]) assert.equal(f.runtime.getQueueSnapshot(id).projectedSkillMap.get(3300).trainedSkillPoints, 1, "old-rate or new-rate integral accrues once after cutover");
});


const { SOURCES, settingSourceConfig } = require("./helpers/settingSourceConfig");
for (const { layer, source } of SOURCES.filter((entry) => entry.shadowed)) {
  test("real " + layer + " layer blocks training speed before settlement or save", (t) => {
    const config = settingSourceConfig(t, layer, true);
    assert.equal(config.config.getConfigStateSnapshot().sources.skillTrainingSpeed, source);
    const f = fixture(config.config);
    f.setTime(120);
    const before = { queues: copy(f.queues), skills: copy(f.skills), characters: copy(f.characters), bytes: config.bytes() };
    assert.throws(() => f.change(10), /overrides this setting/);
    assert.deepEqual({ queues: f.queues, skills: f.skills, characters: f.characters, bytes: config.bytes() }, before);
    assert.equal(f.queueReads(), 0, "override refusal precedes the queue inventory");
    assert.deepEqual(f.metrics.queueWrites, []);
    assert.deepEqual(f.metrics.skillWrites, []);
    assert.equal(f.metrics.sessionInventories, 0);

    const panel = monitor();
    panel.seams.config = config.config;
    const settings = panel.api.readUniverseSettings(panel.seams);
    const setting = settings.settings.find((entry) => entry.id === "skillTrainingSpeed");
    assert.equal(setting.source, source);
    assert.equal(setting.shadowed, true);
    const result = panel.api.applyUniverseSettings(panel.seams, {
      expectedRevision: settings.revision, changes: { skillTrainingSpeed: 10 },
    });
    assert.equal(result.body.ok, false);
    assert.match(result.body.refused[0].error, /overrides this setting/);
    assert.deepEqual(panel.values, [], "Monitor must refuse before invoking the training owner");
    assert.deepEqual(config.bytes(), before.bytes);
  });
}

test("live change hands each online client the multiplier it held, to both attribute notices; offline gets none", () => {
  const f = fixture(); f.setTime(120);
  f.change(10);
  for (const name of ["notifySkillDogmaAttributesChangedAsMultiEvent", "notifySkillTrainingSpeedAttributeChanges"]) {
    for (const id of [1, 3, 4]) assert.deepEqual(f.events.filter(([n, who]) => n === name && who === id).map((e) => e[2]), [{ previousMultiplier: 1 }], name + " " + id);
    assert.ok(!f.events.some(([n, who]) => n === name && who === 2), name + " offline");
  }
  f.events.length = 0;
  f.change(1);
  for (const name of ["notifySkillDogmaAttributesChangedAsMultiEvent", "notifySkillTrainingSpeedAttributeChanges"]) {
    for (const id of [1, 3, 4]) assert.deepEqual(f.events.filter(([n, who]) => n === name && who === id).map((e) => e[2]), [{ previousMultiplier: 10 }], name + " " + id);
  }
});
