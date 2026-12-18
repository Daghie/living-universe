"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
const { createPlayerCorpMemberService } = require("../src/_secondary/playerCorporations/playerCorpMemberService");
const { createSkillTraining } = require("../src/_secondary/playerCorporations/playerCorpTraining");
const START_MS = Number((133000000000000000n - 116444736000000000n) / 10000n);
const copy = (value) => structuredClone(value);

// Reuse the unchanged native owner fixture, without registering its other tests.
// This file already established isolation before loading product modules.
const nativeFile = path.join(__dirname, "skillTrainingSpeedControl.test.js");
const nativeRequire = createRequire(nativeFile);
const nativeModule = { exports: {} };
vm.runInThisContext("(function(require,module,exports,__dirname){" + fs.readFileSync(nativeFile, "utf8") + "\nmodule.exports={fixture};})", { filename: nativeFile })(
  (id) => id === "node:test" ? () => {} : id === "./helpers/testEnv" ? () => {} : nativeRequire(id),
  nativeModule, nativeModule.exports, __dirname,
);

function fixture({ config = null, rows = null, repo = null, native = null } = {}) {
  const f = native || nativeModule.exports.fixture(config);
  let nowMs = START_MS;
  const metrics = { inventories: 0, visited: 0, saves: 0, flushes: 0, timers: 0, sideEffects: 0 };
  const faults = {};
  const data = rows || { members: Object.fromEntries([1, 2].map((id) => [id, {
    characterID: id, corporationID: 98000001, state: "active", careerRole: "combat",
    skills: {}, trainedThroughMs: START_MS,
  }])), wallets: {} };
  const memory = {
    read(table, key) {
      assert.equal(table, "playerCorpMembers");
      if (key === "/members") { metrics.inventories++; metrics.visited += Object.keys(data.members).length; }
      const found = key.split("/").filter(Boolean).reduce((node, part) => node && node[part], data);
      return { success: found !== undefined, data: found };
    },
    write(table, key, value) {
      assert.equal(table, "playerCorpMembers"); metrics.saves++;
      const fault = faults.write && faults.write(metrics.saves, key, value);
      if (fault === "refuse-before") return { success: false, errorMsg: "member write refused" };
      if (fault === "throw-before") throw new Error("member write threw");
      const parts = key.split("/").filter(Boolean);
      const parent = parts.slice(0, -1).reduce((node, part) => node[part] ||= {}, data);
      parent[parts.at(-1)] = copy(value);
      if (fault === "refuse-after") return { success: false, errorMsg: "member write refused after mutation" };
      if (fault === "throw-after") throw new Error("member write threw after mutation");
      return { success: true };
    },
    flushTableSync(table) {
      assert.equal(table, "playerCorpMembers"); metrics.flushes++;
      const fault = faults.flush && faults.flush(metrics.flushes);
      if (fault === "throw") throw new Error("member durability threw");
      return fault ? { success: false, errorMsg: "member durability refused" } : { success: true };
    },
  };
  const store = createPlayerCorpMemberStore({ repo: repo || memory });
  const ladder = [{ rungID: "rank-one", requirements: [{ typeID: 3300, level: 5 }] }];
  const training = createSkillTraining({ skillTrainingMath: f.math,
    liveFittingState: { getTypeAttributeValue: () => 1, getRequiredSkillRequirements: () => [] } });
  const forbidden = () => { metrics.sideEffects++; throw new Error("unrelated member side effect"); };
  const service = createPlayerCorpMemberService({ store, training,
    ladders: { getLadder: () => ladder }, sourceID: "cutover-test",
    pilotDirectory: new Proxy({}, { get: () => forbidden }), chatRuntime: new Proxy({}, { get: () => forbidden }),
    getCorporationRecord: forbidden, wallets: { post: forbidden },
    home: { resolve: forbidden }, DeadlineQueue: class {},
    now: () => nowMs, setTimer: forbidden, clearTimer: forbidden,
  });
  // Before the fix there is no registration, so this reaches the original
  // numerical RED (900 != 360), rather than failing on a missing API.
  const register = () => f.runtime.registerTrainingSpeedOwner && f.runtime.registerTrainingSpeedOwner(
    "playerCorporations", (change) => service.prepareTrainingSpeedChange(change),
  );
  const unregister = register();
  return { f, data, store, service, training, metrics, faults, register, unregister,
    setTime(seconds) { const ms = Math.round(seconds * 1000); nowMs = START_MS + ms; f.setTimeMilliseconds(ms); },
    settle(id) { return service.settleMember(id, nowMs); },
    points(id) { return Number(store.getMember(id).skills[3300]) || 0; },
  };
}

test("unread hired members retain 360 SP across the real 120s cutover; native queues retain 60 SP", () => {
  const m = fixture(); m.setTime(120);
  assert.equal(m.settle(1).success, true);
  assert.equal(m.points(1), 60);
  m.f.change(10);
  assert.equal(m.f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 60);
  m.setTime(180);
  assert.equal(m.settle(1).success, true);
  assert.equal(m.settle(2).success, true);
  assert.equal(m.points(1), 360);
  assert.equal(m.points(2), 360, "reading a roster must not change earned SP");
});

function memberOnly(m) { for (const id of Object.keys(m.f.queues)) delete m.f.queues[id]; return m; }
function rawCredit(m, id, seconds) {
  const row = m.store.getMember(id);
  return (Number(row.skills[3300]) || 0) + Math.max(0, START_MS + seconds * 1000 - row.trainedThroughMs) * 30 * m.f.config.skillTrainingSpeed / 60000;
}

test("member-only changes and 1x -> 10x -> 1x retain read/unread progress", () => {
  const m = memberOnly(fixture()); m.setTime(120); m.settle(1); m.f.change(10);
  m.setTime(180); m.settle(1); m.f.change(1); m.setTime(240);
  m.settle(1); m.settle(2);
  assert.equal(m.points(1), 390); assert.equal(m.points(2), 390);
  assert.equal(m.f.activeTimers.size, 0); assert.equal(m.metrics.sideEffects, 0);
});

test("0.75 SP survives a fractional cutover and the return to 1x", () => {
  const m = memberOnly(fixture()); m.setTime(1.5); m.f.change(10);
  assert.equal(rawCredit(m, 2, 1.5), 0.75);
  m.setTime(2.5); m.settle(2); assert.equal(m.points(2), 5); m.f.change(1);
  m.setTime(3); m.settle(2); assert.equal(m.points(2), 6);
});

test("preset integer-second sequences retain exact whole SP", () => {
  const m = memberOnly(fixture()), choices = [1, 2, 5, 10, 25, 50, 100];
  let expected = 0;
  for (let step = 1; step <= 210; step++) {
    expected += 0.5 * m.f.config.skillTrainingSpeed;
    m.setTime(step); m.f.change(choices[step % choices.length]); m.settle(2);
    assert.equal(m.points(2), Math.floor(expected), "preset step " + step);
  }
});

test("repeated custom cutovers never add SP and lose less than one point per change", () => {
  const m = memberOnly(fixture()), choices = [0.01, 2.5, 17.3, 999, 0.3333, 1000, 1];
  let expected = 0;
  for (let step = 1; step <= 350; step++) {
    expected += 0.025 * 0.5 * m.f.config.skillTrainingSpeed;
    const seconds = step * 25 / 1000; m.setTime(seconds);
    const before = rawCredit(m, 2, seconds);
    m.f.change(choices[step % choices.length]);
    const after = rawCredit(m, 2, seconds);
    assert.ok(after <= before + 1e-8, "no creation at " + step + ": " + after + " > " + before);
    assert.ok(before - after < 1, "loss bound at " + step);
    assert.ok(after >= 0); m.settle(2);
    assert.ok(m.points(2) <= Math.floor(expected + 1e-8), "integral upper bound " + step);
    assert.ok(Math.floor(expected) - m.points(2) <= step, "cumulative loss " + step);
  }
});

test("reads, invalid, overridden and no-op changes never inventory members", () => {
  const m = memberOnly(fixture()); m.setTime(1); m.settle(1);
  m.f.runtime.getQueueSnapshot(1); m.f.change(1);
  for (const value of [0, -1, NaN, Infinity, "2"]) assert.throws(() => m.f.change(value));
  m.f.config.getConfigStateSnapshot = () => ({ sources: { skillTrainingSpeed: "env" } });
  assert.throws(() => m.f.change(10), /overrides/);
  assert.equal(m.metrics.inventories, 0); assert.equal(m.metrics.flushes, 0);
});

test("inactive, completed and absent members do not gain training or trigger writes", () => {
  const m = memberOnly(fixture());
  m.data.members[1].skills = { 3300: 256000 };
  m.data.members[2].state = "departed";
  const before = copy(m.data); m.setTime(120); m.f.change(10);
  assert.deepEqual(m.data, before); assert.equal(m.metrics.saves, 0); assert.equal(m.metrics.flushes, 0);
  const empty = memberOnly(fixture({ rows: { members: {}, wallets: {} } }));
  empty.setTime(120); empty.f.change(10);
  assert.equal(empty.metrics.inventories, 1); assert.equal(empty.metrics.flushes, 0);
  assert.equal(m.metrics.sideEffects, 0); assert.equal(empty.f.activeTimers.size, 0);
});

for (const mode of ["refuse-before", "throw-before", "refuse-after", "throw-after"]) {
  test("member " + mode + " restores every attempted row and refuses config publication", () => {
    const m = fixture(), before = copy(m.data); m.setTime(120);
    m.faults.write = (call) => call === 2 ? mode : null;
    assert.throws(() => m.f.change(10), /member write/);
    assert.deepEqual(m.data, before); assert.equal(m.f.config.skillTrainingSpeed, 1);
    assert.equal(m.metrics.inventories, 1); assert.equal(m.metrics.saves, 4); assert.equal(m.metrics.flushes, 1);
    m.setTime(180); m.settle(2); assert.equal(m.points(2), 90);
  });
}

for (const mode of ["refuse", "throw"]) {
  test("member durability " + mode + " restores rows, old rate and fractional progress", () => {
    const m = fixture(), before = copy(m.data); m.setTime(1.5);
    m.faults.flush = (call) => call === 1 ? mode : null;
    assert.throws(() => m.f.change(10), /member durability/);
    assert.deepEqual(m.data, before); assert.equal(m.f.config.skillTrainingSpeed, 1);
    assert.equal(m.metrics.saves, 4); assert.equal(m.metrics.flushes, 2);
    m.setTime(2); m.settle(2); assert.equal(m.points(2), 1);
  });
}

for (const mode of ["before", "after", "refusal", "refusal-after"]) {
  test("config failure " + mode + " restores members and the old setting", () => {
    const m = fixture(), before = copy(m.data), save = m.f.config.saveConfig;
    let failed = false;
    m.f.config.saveConfig = function (...args) {
      if (!failed) { failed = true; if (mode === "after" || mode === "refusal-after") save.apply(this, args);
        if (mode === "refusal" || mode === "refusal-after") return { success: false }; throw new Error("config failed " + mode); }
      return save.apply(this, args);
    };
    m.setTime(120); assert.throws(() => m.f.change(10), /config|setting/);
    assert.deepEqual(m.data, before); assert.equal(m.f.config.skillTrainingSpeed, 1);
    assert.equal(m.metrics.inventories, 1); assert.equal(m.metrics.saves, 4); assert.equal(m.metrics.flushes, 2);
    assert.equal(m.f.runtime.getQueueSnapshot(1).projectedSkillMap.get(3300).trainedSkillPoints, 60);
  });
}

test("native owner refusal before member commit never writes staged member rows", () => {
  const m = fixture(), before = copy(m.data); m.setTime(120); m.f.faults.queueResult = true;
  assert.throws(() => m.f.change(10), /queue/);
  assert.deepEqual(m.data, before); assert.equal(m.metrics.saves, 0); assert.equal(m.metrics.flushes, 0);
  assert.equal(m.f.config.skillTrainingSpeed, 1);
});

test("a named registration replaces the same owner and old unregistration cannot remove it", () => {
  const m = memberOnly(fixture());
  const removeCurrent = m.register();
  assert.equal(m.unregister(), false, "the old registration cannot erase its replacement");
  m.setTime(120); m.f.change(10); assert.equal(m.metrics.inventories, 1);
  assert.equal(removeCurrent(), true); m.setTime(180); m.f.change(1);
  assert.equal(m.metrics.inventories, 1, "unregistered owner is not retained or called");
});

test("serialized member anchors and real saved config survive recreation", (t) => {
  const os = require("node:os"), { createConfigManager } = require("../src/config/manager");
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hired-cutover-restart-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const previous = process.env.EVEJS_SKILL_TRAINING_SPEED; delete process.env.EVEJS_SKILL_TRAINING_SPEED;
  t.after(() => { if (previous === undefined) delete process.env.EVEJS_SKILL_TRAINING_SPEED; else process.env.EVEJS_SKILL_TRAINING_SPEED = previous; });
  const definition = require("../src/config/schema/gameplay").find((entry) => entry.key === "skillTrainingSpeed");
  const make = () => createConfigManager({ rootDir, schemaDefinitions: [definition] });
  const first = memberOnly(fixture({ config: make() })); first.setTime(1.5); first.f.change(10);
  const rowsFile = path.join(rootDir, "members.json"); fs.writeFileSync(rowsFile, JSON.stringify(first.data));
  const second = memberOnly(fixture({ config: make(), rows: JSON.parse(fs.readFileSync(rowsFile, "utf8")) }));
  second.setTime(2.5); second.settle(2);
  assert.equal(second.f.config.skillTrainingSpeed, 10); assert.equal(second.points(2), 5);
  second.f.change(1); second.setTime(3); second.settle(2); assert.equal(second.points(2), 6);
});

test("actual Apply inventories one large roster and groups real snapshots and all dirty-row serialization", (t) => {
  const backing = require("../src/gameStore"), sqlite = require("../src/gameStore/sqliteStore");
  t.after(() => backing._closeSqliteForTests());
  for (const [count, full] of [[2, false], [12, true]]) {
    const rows = { members: {}, wallets: {} };
    for (let id = 1; id <= 5000 + count; id++) rows.members[id] = { characterID: id,
      corporationID: 98000001, state: id <= count ? "active" : "departed", careerRole: "combat",
      skills: {}, trainedThroughMs: START_MS, workMarker: "member:" + id };
    for (let id = 1; id <= 1000; id++) rows.wallets[id] = { characterID: id, balance: 0, workMarker: "wallet:" + id };
    backing.ensureTable("playerCorpMembers"); backing.write("playerCorpMembers", "/", rows); backing.flushTableSync("playerCorpMembers");
    const counts = { inventories: 0, visits: 0, clones: 0, saves: 0, flushes: 0, fullSnapshots: 0, materializedRows: 0, serializedRows: 0, serializedKeys: new Set() };
    let inFlush = false;
    const repo = {
      read(table, key) {
        const result = backing.read(table, key);
        if (key !== "/members") return result;
        counts.inventories++;
        return { ...result, data: new Proxy(result.data, { get(target, prop) {
          const value = target[prop]; if (!value || typeof value !== "object") return value;
          counts.visits++;
          return new Proxy(value, { get(row, field) {
            if (field === "toJSON") return () => { counts.clones++; return row; };
            return row[field];
          } });
        } }) };
      },
      write(table, key, value) { counts.saves++; return backing.write(table, key, value); },
      flushTableSync(table) { counts.flushes++; inFlush = true; try { return backing.flushTableSync(table); } finally { inFlush = false; } },
    };
    const stringify = JSON.stringify, explode = sqlite.explodeToRows;
    t.mock.method(JSON, "stringify", function (value, ...args) {
      if (inFlush && value && typeof value.workMarker === "string") { counts.serializedRows++; counts.serializedKeys.add(value.workMarker); }
      return stringify.call(this, value, ...args);
    });
    t.mock.method(sqlite, "explodeToRows", function (table, ...args) {
      const values = explode.call(this, table, ...args);
      if (inFlush && table === "playerCorpMembers") { counts.fullSnapshots++; counts.materializedRows += Object.keys(values).length; }
      return values;
    });
    // Unrelated dirties include a write of an unchanged wallet: serialization
    // must be charged even when it generates no persistence upsert.
    const originalWallet = copy(rows.wallets[17]);
    for (let id = 1; id <= 17; id++) backing.write("playerCorpMembers", "/wallets/" + id,
      { ...rows.wallets[id], balance: id });
    backing.write("playerCorpMembers", "/wallets/17", originalWallet);
    assert.equal(backing.read("playerCorpMembers", "/wallets/17").data.balance, 0);
    if (full) backing.write("playerCorpMembers", "/", copy(backing.read("playerCorpMembers", "/").data), { force: true });
    const m = memberOnly(fixture({ repo })); m.setTime(120); m.f.change(10);
    assert.equal(counts.inventories, 1); assert.equal(counts.visits, 5000 + count); assert.equal(counts.clones, 5000 + count);
    assert.equal(counts.saves, count); assert.equal(counts.flushes, 1);
    assert.equal(counts.fullSnapshots, full ? 1 : 0);
    const dirty = full ? 6000 + count : 17 + count;
    assert.equal(counts.serializedKeys.size, dirty, "all and only the dirty rows, including unrelated wallets, are serialized");
    assert.ok(counts.serializedRows >= dirty && counts.serializedRows <= 3 * dirty, "charge actual serialization, including owner/mutation checks");
    t.diagnostic(JSON.stringify({ members: 5000 + count, trainable: count, full, ...counts, serializedKeys: counts.serializedKeys.size }));
    JSON.stringify = stringify; sqlite.explodeToRows = explode;
  }
});

test("Monitor reports a member owner failure as a refusal with the old value", () => {
  const m = fixture(), before = copy(m.data); m.setTime(120);
  m.faults.flush = (call) => call === 1 ? "refuse" : null;
  const api = require("../src/_secondary/luMonitor/server").__testing;
  const seams = { config: m.f.config, skillTrainingControl: m.f.runtime };
  const result = api.applyUniverseSettings(seams, {
    expectedRevision: api.readUniverseSettings(seams).revision,
    changes: { skillTrainingSpeed: 10 },
  });
  assert.equal(result.body.ok, false);
  assert.deepEqual(result.body.applied, []);
  assert.match(result.body.refused[0].error, /member durability/);
  assert.equal(m.f.config.skillTrainingSpeed, 1);
  assert.deepEqual(m.data, before);
});
