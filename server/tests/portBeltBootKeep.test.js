"use strict";
// Port W8 M-B (29 Nov): the start-up belt reset dropped EVERY saved belt rock and the LU baseline seeders wrote the
// same rocks back. asteroidBeltBootKeep (off | duty | all) lets the reset keep a saved rock only when it equals,
// on every field except updatedAtMs, what the CURRENT generator would build for it (design 10.8-10.10, R32 MB-1..MB-6).
// Rows: (a) kept / dropped sets + the seeder then writes only the dropped rocks, (b) dropped or absent generation and
// a version-1 generation keep the stock drop, (c) a depleted rock spawns full in a built scene, (d) mode switch + env,
// (e) a rock whose generator output changed is dropped and spawns the current values, (f) built-scene equivalence
// against today (off) on every field except updatedAtMs, per-field predicate rows, bite rows (always-true predicate,
// a predicate that ignores originalQuantity).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

const database = require("../src/gameStore");
const mining = require("../src/services/mining/miningRuntimeState");
const T = mining.MINING_RUNTIME_TABLE;
const MARKER = "/beltGenerationsKept";
test.after(() => database._closeSqliteForTests());

const asteroids = () => require("../src/space/asteroids/asteroidService");
const asteroidData = () => require("../src/space/asteroids/asteroidData");
const clone = value => JSON.parse(JSON.stringify(value));
const NOW0 = 1_800_000_000_000, NOW1 = 1_800_000_900_000;
const ALWAYS_TRUE = () => true;
// A mutant of the predicate: ignores the size fields (the MB-1 "ignores ONLY updatedAtMs" bite).
const IGNORES_SIZE = (saved, pristine) => Object.keys(pristine).every(key =>
  ["updatedAtMs", "originalQuantity", "remainingQuantity"].includes(key) || saved[key] === pristine[key]);

const isMoon = row => row && row.resourceSource === "moon-belt";
const rocksOf = systemID => Object.fromEntries(Object.entries(mining.readPersistedSystemEntities(systemID)).filter(([, row]) => !isMoon(row)));
const sceneFor = (systemID, beltIDs) => {
  const entities = asteroids().buildSystemAsteroidEntities(systemID, { beltIDs }).data.entities.filter(row => !isMoon(row));
  const byID = new Map(entities.map(row => [row.itemID, row]));
  return { systemID, staticEntities: entities, getEntityByID: id => byID.get(id),
    removeStaticEntity(id) { byID.delete(id); this.staticEntities = this.staticEntities.filter(row => row.itemID !== id); },
    broadcastDestinyUpdates() {}, clearAllTargetingForEntity() {} };
};

let systemCursor = 0;
function pickSystem() {
  const world = require("../src/space/worldData");
  const candidates = world.getSolarSystems().map(row => row.solarSystemID)
    .filter(id => asteroidData().getBeltsForSystem(id).length >= 4);
  assert.ok(candidates.length > systemCursor + 1, "enough systems with 4 belts");
  return candidates[systemCursor++ * 7 % candidates.length];
}

// Fresh fixture on its own system: 3 belts with a saved version-2 generation and a fully seeded rock row each, then
// the specific tampering the rows need. Returns the belts, the saved rows (the 'before' snapshot) and the tamper map.
function fixture() {
  database.ensureTable(T);
  mining.resetPersistedBeltAsteroidState(); // writes the keep marker (as on every boot after the first)
  const systemID = pickSystem();
  const belts = asteroidData().getBeltsForSystem(systemID).slice(0, 3);
  for (const belt of belts) {
    const collector = { systemID, staticEntities: [], addStaticEntity(entity) { this.staticEntities.push(entity); return true; } };
    asteroids()._testing.populateBeltField(collector, belt);
  }
  const beltIDs = belts.map(belt => Number(belt.itemID));
  assert.equal(mining.ensurePersistedAsteroidBaselines(systemID, { beltIDs, nowMs: NOW0, flush: false }).success, true);
  const rows = rocksOf(systemID);
  const byBelt = beltIDs.map(beltID => Object.keys(rows).filter(key => Number(rows[key].beltID) === beltID));
  assert.ok(byBelt.every(keys => keys.length >= 16), `rocks per belt: ${byBelt.map(keys => keys.length)}`);
  const write = (key, patch) => {
    rows[key] = { ...rows[key], ...patch };
    assert.equal(database.write(T, `/systems/${systemID}/entities/${key}`, rows[key]).success, true);
  };
  const tamper = { depleted: byBelt[0][0], half: byBelt[0][1], otherGeneration: byBelt[0][2], resized: byBelt[0][3] };
  write(tamper.depleted, { remainingQuantity: 0, revision: 1, updatedAtMs: NOW0 + 5 });
  write(tamper.half, { remainingQuantity: Math.max(1, Math.floor(rows[tamper.half].originalQuantity / 2)), revision: 1 });
  write(tamper.otherGeneration, { resourceGeneration: rows[tamper.otherGeneration].resourceGeneration + 1 });
  write(tamper.resized, { originalQuantity: rows[tamper.resized].originalQuantity + 10, remainingQuantity: rows[tamper.resized].originalQuantity + 10 });
  // belt 1: the generator output changed (an older catalog froze another ore into index 0): rock 0 must be re-drawn.
  const generation = mining.readPersistedBeltGeneration(systemID, beltIDs[1]);
  const first = asteroids().buildSystemAsteroidEntities(systemID, { beltIDs: [beltIDs[1]] }).data.entities
    .filter(row => !isMoon(row)).sort((left, right) => left.itemID - right.itemID)[0];
  const changedKey = String(first.itemID);
  const oldType = generation.typeIDs[0];
  assert.equal(Number(rows[changedKey].yieldTypeID), oldType, "index 0 is the rock whose ore the old catalog froze");
  const newType = generation.typeIDs.find(id => id !== oldType);
  assert.ok(newType, "a second ore type exists for the generator-changed rock");
  // persistBeltGeneration never overwrites a saved generation, so write the row directly (as beltResetSurveyWorker does)
  assert.equal(database.write(T, `/systems/${systemID}/belts/${beltIDs[1]}`, { ...generation, typeIDs: [newType, ...generation.typeIDs.slice(1)] }).success, true);
  tamper.generatorChanged = changedKey;
  // belt 2: only updatedAtMs differs (older seed time) on every rock: all stay.
  for (const key of byBelt[2]) write(key, { updatedAtMs: 1 });
  return { systemID, beltIDs, byBelt, tamper, newType, oldType,
    before: clone(rows), generations: beltIDs.map(id => clone(mining.readPersistedBeltGeneration(systemID, id))),
    restore() {
      assert.equal(database.write(T, `/systems/${systemID}/entities`, clone(this.before)).success, true);
      beltIDs.forEach((id, i) => assert.equal(database.write(T, `/systems/${systemID}/belts/${id}`, clone(this.generations[i])).success, true));
      // The keep marker's CURRENT version (owner 28 Nov: version 2 = redrawn). A version-1 marker
      // means "drop every saved generation once", so restoring it as 1 made the next reset drop the
      // fixture's own generations and rows (f), the bite row and row (d) went red on 34390aca8 --
      // pre-existing red, not a keep-path defect (go1q 41 reproduction: unchanged on base).
      assert.equal(database.write(T, MARKER, { version: 2, sinceMs: 1 }).success, true);
    } };
}

function expectedKept(fx) {
  const dropped = new Set([fx.tamper.depleted, fx.tamper.half, fx.tamper.otherGeneration, fx.tamper.resized, fx.tamper.generatorChanged]);
  return new Set(Object.keys(fx.before).filter(key => !dropped.has(key)));
}
const lines = [];
const report = (...parts) => lines.push(parts.join(" "));
test.after(() => { for (const line of lines) console.log(line); });

test("(a) all: only the rocks equal to the current generator stay saved, bytes untouched; the seeder then writes just the dropped ones", { skip }, () => {
  const fx = fixture();
  const result = mining.resetPersistedBeltAsteroidState({ keepMode: "all" });
  const after = rocksOf(fx.systemID);
  const want = expectedKept(fx);
  assert.deepEqual(new Set(Object.keys(after)), want, "kept set == unmined, same-generation, same-size rocks");
  for (const key of want) assert.deepEqual(after[key], fx.before[key], `rock ${key} is byte-equal (updatedAtMs included)`);
  assert.equal(result.keepMode, "all");
  assert.equal(result.rocksKept, want.size);
  assert.equal(result.entitiesCleared, Object.keys(fx.before).length - want.size);
  const seeded = mining.ensurePersistedAsteroidBaselines(fx.systemID, { beltIDs: fx.beltIDs, nowMs: NOW1, flush: false });
  assert.equal(seeded.data.seededCount, 5, "the seeder writes only the 5 dropped rocks");
  report(`W8-A kept=${result.rocksKept} dropped=${result.entitiesCleared} reseeded=${seeded.data.seededCount} of ${Object.keys(fx.before).length}`);
});

test("(a2) no input: the same fixture under the stock reset drops all (RED anchor: this is what the base does)", { skip }, () => {
  const fx = fixture();
  const result = mining.resetPersistedBeltAsteroidState();
  assert.deepEqual(rocksOf(fx.systemID), {});
  assert.equal(result.entitiesCleared, Object.keys(fx.before).length);
  const seeded = mining.ensurePersistedAsteroidBaselines(fx.systemID, { beltIDs: fx.beltIDs, nowMs: NOW1, flush: false });
  assert.equal(seeded.data.seededCount, Object.keys(fx.before).length);
});

test("(b) a dropped or missing generation, a version-1 generation, and the first boot keep the stock drop", { skip }, () => {
  const fx = fixture();
  // belt 2 has no saved generation: its rocks are dropped (the generator would read the rocks: circular)
  assert.equal(database.remove(T, `/systems/${fx.systemID}/belts/${fx.beltIDs[2]}`).success, true);
  // belt 0 generation is version 1: the generator would WRITE (upgrade) it, so the rocks are dropped
  const gen0 = clone(fx.generations[0]);
  assert.equal(database.write(T, `/systems/${fx.systemID}/belts/${fx.beltIDs[0]}`, { ...gen0, version: 1 }).success, true);
  mining.resetPersistedBeltAsteroidState({ keepMode: "all" });
  const after = rocksOf(fx.systemID);
  for (const key of [...fx.byBelt[0], ...fx.byBelt[2]]) assert.equal(after[key], undefined, `rock ${key} of a belt without a usable generation is dropped`);
  const keptBelt1 = fx.byBelt[1].filter(key => key !== fx.tamper.generatorChanged);
  assert.deepEqual(new Set(Object.keys(after)), new Set(keptBelt1), "belt 1 (version 2) still keeps its pristine rocks");
  // first boot on this build (no marker): generations are dropped by #608, so nothing qualifies
  fx.restore();
  assert.equal(database.remove(T, MARKER).success, true);
  const first = mining.resetPersistedBeltAsteroidState({ keepMode: "all" });
  assert.deepEqual(rocksOf(fx.systemID), {}, "marker absent: every rock dropped as today");
  assert.equal(first.rocksKept, 0);
  assert.ok(first.generationsDropped >= 3);
});

test("(c)+(e) a depleted rock spawns full in a built scene; a generator-changed rock spawns the current ore; kept rocks need no re-seed", { skip }, () => {
  const fx = fixture();
  mining.resetPersistedBeltAsteroidState({ keepMode: "all" });
  assert.equal(mining.ensurePersistedAsteroidBaselines(fx.systemID, { beltIDs: fx.beltIDs, nowMs: NOW1, flush: false }).success, true);
  const scene = sceneFor(fx.systemID, fx.beltIDs);
  const cache = mining.ensureSceneMiningState(scene);
  const depleted = cache.byEntityID.get(Number(fx.tamper.depleted));
  assert.ok(depleted.remainingQuantity > 0 && depleted.remainingQuantity === depleted.originalQuantity, "(c) the depleted rock is full again");
  assert.ok(scene.getEntityByID(Number(fx.tamper.depleted)), "(c) the depleted rock is in the scene");
  const changed = cache.byEntityID.get(Number(fx.tamper.generatorChanged));
  assert.equal(changed.yieldTypeID, fx.newType, "(e) the generator-changed rock spawns the CURRENT ore");
  assert.notEqual(changed.yieldTypeID, fx.oldType);
  assert.equal(changed.remainingQuantity, changed.originalQuantity);
});

test("(c) a re-boot leaves the rows byte-equal: boot 2 keeps every rock boot 1 re-seeded and seeds nothing", { skip }, () => {
  const fx = fixture();
  const boot = nowMs => {
    mining.resetPersistedBeltAsteroidState({ keepMode: "all" });
    const seeded = mining.ensurePersistedAsteroidBaselines(fx.systemID, { beltIDs: fx.beltIDs, nowMs, flush: false });
    return { rows: clone(rocksOf(fx.systemID)), seeded: seeded.data.seededCount };
  };
  const one = boot(NOW1), two = boot(NOW1 + 60000);
  assert.ok(one.seeded > 0);
  assert.equal(two.seeded, 0, "nothing to write on the second boot");
  assert.deepEqual(two.rows, one.rows, "rows byte-equal, updatedAtMs included");
});

test("(f) built-scene equivalence: after reset + seed + scene build, all on every field except updatedAtMs equals off (today)", { skip }, () => {
  const fx = fixture();
  const run = mode => {
    fx.restore();
    mining.resetPersistedBeltAsteroidState({ keepMode: mode });
    assert.equal(mining.ensurePersistedAsteroidBaselines(fx.systemID, { beltIDs: fx.beltIDs, nowMs: NOW1, flush: false }).success, true);
    const scene = sceneFor(fx.systemID, fx.beltIDs);
    const cache = mining.ensureSceneMiningState(scene);
    const states = {};
    for (const [id, state] of cache.byEntityID) if (!isMoon(state)) states[id] = clone(state);
    return { states, rows: clone(rocksOf(fx.systemID)), spawned: scene.staticEntities.map(row => row.itemID).sort() };
  };
  const today = run("off"), kept = run("all");
  const strip = rows => Object.fromEntries(Object.entries(rows).map(([key, row]) => { const { updatedAtMs, ...rest } = row; return [key, rest]; }));
  assert.ok(Object.keys(today.states).length >= 48);
  assert.deepEqual(strip(kept.states), strip(today.states), "scene state: same keyed set, same fields");
  assert.deepEqual(strip(kept.rows), strip(today.rows), "saved rows: same keyed set, same fields");
  assert.deepEqual(kept.spawned, today.spawned, "same rocks spawn in the scene");
  const differing = Object.keys(kept.rows).filter(key => kept.rows[key].updatedAtMs !== today.rows[key].updatedAtMs);
  assert.ok(differing.length > 0 && differing.length < Object.keys(kept.rows).length);
  report(`W8-F rows=${Object.keys(kept.rows).length} updatedAtMs-differs=${differing.length} (kept rocks keep their old stamp; today stamps the seed time)`);
});

test("predicate ignores ONLY updatedAtMs: a one-field change drops a rock, an updatedAtMs change keeps it", { skip }, () => {
  const fx = fixture();
  const keys = fx.byBelt[2]; // all of belt 2 carry the old updatedAtMs stamp already
  const fields = [["revision", 3], ["visualTypeID", null], ["resourcePolicyRevision", null], ["yieldTypeID", null],
    ["unitVolume", null], ["originalQuantity", null], ["remainingQuantity", -1], ["originalRadius", null],
    ["siteInstanceID", 5], ["fieldStyleID", "other"], ["lastCargoCommit", "abc"], ["resourceGeneration", null], ["yieldKind", "gas"]];
  assert.ok(keys.length >= fields.length + 2);
  const mutated = new Map();
  fields.forEach(([field, value], index) => {
    const key = keys[index], row = fx.before[key];
    const next = value === null ? row[field] + 1 : value === -1 ? row.originalQuantity - 1 : value;
    mutated.set(key, field);
    assert.equal(database.write(T, `/systems/${fx.systemID}/entities/${key}`, { ...row, [field]: next }).success, true);
  });
  const result = mining.resetPersistedBeltAsteroidState({ keepMode: "all" });
  const after = rocksOf(fx.systemID);
  for (const [key, field] of mutated) assert.equal(after[key], undefined, `a changed ${field} drops the rock`);
  for (const key of keys.filter(key => !mutated.has(key))) assert.deepEqual(after[key], fx.before[key], `rock ${key}: only updatedAtMs differs, kept`);
  assert.ok(result.rocksKept >= keys.length - fields.length);
});

test("bite: an always-true predicate keeps the depleted rock (rows (c) and (e) go RED); a predicate that ignores the size fields keeps the resized rock", { skip }, () => {
  const fx = fixture();
  mining.resetPersistedBeltAsteroidState({ keepMode: "all", predicate: ALWAYS_TRUE });
  assert.ok(rocksOf(fx.systemID)[fx.tamper.depleted], "always-true keeps the depleted rock");
  assert.equal(mining.ensurePersistedAsteroidBaselines(fx.systemID, { beltIDs: fx.beltIDs, nowMs: NOW1, flush: false }).success, true);
  const scene = sceneFor(fx.systemID, fx.beltIDs);
  const cache = mining.ensureSceneMiningState(scene);
  const depleted = cache.byEntityID.get(Number(fx.tamper.depleted));
  assert.equal(depleted.remainingQuantity, 0, "(c) would be RED: the depleted rock stays empty");
  assert.equal(scene.getEntityByID(Number(fx.tamper.depleted)), undefined);
  assert.equal(cache.byEntityID.get(Number(fx.tamper.generatorChanged)).yieldTypeID, fx.oldType, "(e) would be RED: the stale ore stays");
  fx.restore();
  mining.resetPersistedBeltAsteroidState({ keepMode: "all", predicate: IGNORES_SIZE });
  const after = rocksOf(fx.systemID);
  assert.ok(after[fx.tamper.resized], "a predicate that ignores originalQuantity keeps the resized rock (the real one drops it, row (a))");
});

test("(d) modes: off == stock byte-equal; duty keeps only the named duty belts; an unknown mode is off", { skip }, () => {
  const fx = fixture();
  const snapshotAfter = options => {
    fx.restore();
    const result = options === undefined ? mining.resetPersistedBeltAsteroidState() : mining.resetPersistedBeltAsteroidState(options);
    return { node: clone(mining.readPersistedSystemEntities(fx.systemID)), belts: clone(database.read(T, `/systems/${fx.systemID}/belts`).data),
      result: { ...result, keepMode: undefined, rocksKept: undefined } };
  };
  const stock = snapshotAfter(undefined);
  assert.deepEqual(snapshotAfter({ keepMode: "off" }), stock, "off == today, including the return value");
  assert.deepEqual(snapshotAfter({ keepMode: "bogus" }), stock, "unknown mode = off");
  assert.deepEqual(snapshotAfter({ keepMode: "duty" }), stock, "duty with no duty belts named = off");
  assert.deepEqual(snapshotAfter({ keepMode: "duty", dutyBeltIDs: [] }), stock);
  const stockSeededAll = Object.keys(fx.before).length;
  fx.restore();
  const duty = mining.resetPersistedBeltAsteroidState({ keepMode: "duty", dutyBeltIDs: () => new Set([fx.beltIDs[2], 999999999]) });
  const after = rocksOf(fx.systemID);
  assert.deepEqual(new Set(Object.keys(after)), new Set(fx.byBelt[2]), "duty keeps only the pristine rocks of belt 2");
  assert.equal(duty.rocksKept, fx.byBelt[2].length);
  assert.equal(duty.entitiesCleared, stockSeededAll - fx.byBelt[2].length);
  assert.equal(duty.keepMode, "duty");
  assert.deepEqual(mining.normalizeBeltBootKeepMode("ALL"), "all");
  assert.deepEqual(mining.normalizeBeltBootKeepMode(undefined), "off");
});

test("(d2) schema + env override: key asteroidBeltBootKeep ships 'all' (owner decision 29 Nov: visited belts stay visible), env EVEJS_ASTEROID_BELT_BOOT_KEEP overrides, the hint is written, bootstrap passes it only inside the startup-reset branch", () => {
  const entry = require("../src/config/schema/xeve.js").find(row => row.key === "asteroidBeltBootKeep");
  assert.ok(entry, "schema entry");
  assert.equal(entry.defaultValue, "all");
  assert.deepEqual(entry.allowedValues, ["off", "duty", "all"]);
  assert.equal(entry.envVar, "EVEJS_ASTEROID_BELT_BOOT_KEEP");
  assert.match(entry.description, /duty: keep only/);
  assert.match(entry.validValues, /off, duty or all/);
  // The option is read in LU's own start file; bootstrap hands its answer to the reset.
  const { beltKeepOptions } = require("../src/_secondary/luBoot");
  const optionsFor = value => {
    const warned = [];
    const { keepMode } = beltKeepOptions({ config: { asteroidBeltBootKeep: value }, log: { warn: line => warned.push(line) }, load: require,
      miningRuntimeState: require("../src/services/mining/miningRuntimeState") });
    return { keepMode, warned };
  };
  const unknown = optionsFor("bogus");
  assert.equal(unknown.keepMode, "off", "unknown value = stock drop");
  assert.equal(unknown.warned.length, 1, "unknown value warns");
  assert.match(unknown.warned[0], /unknown asteroidBeltBootKeep/);
  for (const mode of ["off", "duty", "all"]) assert.deepEqual(optionsFor(mode), { keepMode: mode, warned: [] });
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, "../../config/xeve.json"), "utf8"));
  assert.equal(shipped.livingUniverse.asteroidBeltBootKeep, "all");
  const probe = env => {
    const run = spawnSync(process.execPath, ["-e",
      "require('./tests/helpers/testEnv')(); process.stdout.write('V=' + require('./src/config').asteroidBeltBootKeep);"], {
      encoding: "utf8", cwd: path.join(__dirname, ".."), timeout: 120000, env: Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([, value]) => value !== undefined)) });
    assert.equal(run.status, 0, run.stderr);
    return /V=(.*)$/.exec(run.stdout)[1];
  };
  assert.equal(probe({ EVEJS_ASTEROID_BELT_BOOT_KEEP: undefined }), "all", "default");
  assert.equal(probe({ EVEJS_ASTEROID_BELT_BOOT_KEEP: "all" }), "all", "env all");
  assert.equal(probe({ EVEJS_ASTEROID_BELT_BOOT_KEEP: "off" }), "off", "env off (rollback)");
  const bootstrap = fs.readFileSync(path.join(__dirname, "../bootstrap.js"), "utf8").replace(/\r\n/g, "\n");
  const branch = bootstrap.slice(bootstrap.indexOf("config.asteroidBeltStartupReset === true"));
  assert.match(branch.slice(0, 2500), /resetPersistedBeltAsteroidState\(\s*luBoot\.beltKeepOptions\(\{ \.\.\.luContext, miningRuntimeState \}\),?\s*\)/);
  assert.equal((bootstrap.match(/resetPersistedBeltAsteroidState\(/g) || []).length, 1, "the reset has one call site, inside the startup-reset branch");
  assert.ok(bootstrap.indexOf("resetPersistedBeltAsteroidState(") > bootstrap.indexOf("config.asteroidBeltStartupReset === true"));
});

test("duty belt set for the start-up: authored duty belts and one regional belt per station system, no generated ice or pirate sites", { skip }, () => {
  const specs = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").plan.ALL_DUTY_ROUTE_SPECS;
  const belts = specs.filter(route => route && !route.generatedResourceSite).map(route => route.dutyAnchorID);
  assert.ok(belts.length > 100, `${belts.length} duty belts`);
  for (const id of [40008922, 40009232, 40176371]) assert.ok(belts.includes(id), `authored duty belt ${id}`);
  assert.ok(belts.every(id => id < 5_000_000_000_000), "no generated-site anchor ids");
  report(`W8-DUTY duty belts=${belts.length}`);
});
