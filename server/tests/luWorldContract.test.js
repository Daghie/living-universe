"use strict";

const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const contract = require("../../tools/lu-update/worldContract");
const levels = require("../../tools/lu-update/worldLevel");
const current = { populationRevision: 21, territoryVersion: 1, storageSchemaVersion: 6,
  legacyStorageSchemaVersions: [2, 3, 4, 5], rowSplitRevision: 2 };
const baseline = { id: "0001-baseline", level: 1, contentHash: "a".repeat(64), contract: {
  source: { populationRevision: 21, territoryVersion: 1, storageSchemaVersions: [1, 2, 3, 4, 5, 6] },
  target: { populationRevision: 21, territoryVersion: 1, storageSchemaVersion: 6, rowSplitRevision: 2 },
} };

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-world-contract-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function snapshot(fields = {}) {
  return { ok: true, present: true, empty: false, preservationHash: "original-state",
    contract: { populationRevision: 21, territoryVersion: 1, storageSchemaVersion: 2 }, ...fields };
}

function plan(view, options = {}) {
  return contract.planWorldMigration({ target: current, sourceLevel: 0, targetLevel: 1, steps: [baseline],
    inspect: () => view, ...options });
}

test("release and runtime share an explicit contract, without inventing one for a legacy release", t => {
  const root = temporary(t);
  assert.equal(contract.readCodeContract(root), null);
  const file = path.join(root, contract.CONTRACT_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(current));
  assert.deepEqual(contract.readCodeContract(root), current);
  fs.writeFileSync(file, JSON.stringify({ ...current, populationRevision: "21" }));
  assert.throws(() => contract.readCodeContract(root), /populationRevision/);
});

test("registered format migration plans from actual saved contract and retains its evidence", () => {
  const result = plan(snapshot());
  assert.equal(result.ok, true);
  assert.equal(result.source.storageSchemaVersion, 2);
  assert.equal(result.target.storageSchemaVersion, 6);
  assert.equal(result.sourceEvidence, "original-state");
  assert.deepEqual(result.pending.map(step => step.id), [baseline.id]);
});

test("a skipped-release chain needs each named source/target edge", () => {
  const next = { id: "0002-policy", level: 2, contract: {
    source: { populationRevision: 21, territoryVersion: 1, storageSchemaVersion: 6 },
    target: { populationRevision: 22, territoryVersion: 1, storageSchemaVersion: 6 },
  } };
  const result = plan(snapshot(), { target: { ...current, populationRevision: 22 }, targetLevel: 2, steps: [baseline, next] });
  assert.equal(result.ok, true);
  assert.equal(result.pending.length, 2);
  assert.equal(plan(snapshot(), { target: { ...current, populationRevision: 22 }, targetLevel: 2, steps: [next] }).ok, false);
});

test("old unsupported gameplay data, torn data and missing custody never become a fresh world", () => {
  const old = plan(snapshot({ contract: { populationRevision: 17, territoryVersion: null, storageSchemaVersion: 2 } }));
  assert.equal(old.ok, false);
  assert.equal(old.code, "LU_MIGRATION_PATH_UNSUPPORTED");
  assert.match(old.message, /Nothing was changed/);
  assert.equal(plan({ ok: false, code: "LU_POPULATION_TORN", reason: "missing cold rows" }).code, "LU_POPULATION_TORN");
  assert.equal(plan({ ok: false, code: "LU_POPULATION_MISSING_WITH_CUSTODY", reason: "existing stock history" }).ok, false);
});

test("empty NPC state permits first genesis only after the authoritative reader establishes no old custody", () => {
  assert.equal(plan({ ok: true, present: false, empty: true, contract: null }).fresh, true);
  assert.equal(plan({ ok: false, reason: "stock history exists" }).ok, false);
});

test("no step can implicitly fix a populated incompatible save just by raising world-data level", () => {
  const result = plan(snapshot(), { steps: [{ id: "0001-only-level", level: 1 }] });
  assert.equal(result.ok, false);
  assert.equal(result.code, "LU_MIGRATION_PATH_UNSUPPORTED");
});

test("postconditions re-read actual target instead of trusting declared step output", () => {
  assert.equal(contract.validateTarget({ target: current, inspect: () => snapshot() }).ok, false);
  assert.equal(contract.validateTarget({ target: current, allowLegacyStorage: true, inspect: () => snapshot() }).ok, true);
  assert.equal(contract.validateTarget({ target: current, inspect: () => snapshot({ contract: current }) }).ok, true);
});

function migrationFixture(t) {
  const root = temporary(t), file = path.join(root, "world.sqlite"), stepDir = path.join(root, "steps");
  fs.mkdirSync(stepDir);
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE characters (key TEXT PRIMARY KEY, json TEXT); INSERT INTO characters VALUES ('player','{\"skillProgress\":91}')");
  db.close();
  const stepFile = path.join(stepDir, "0001-preserve.js");
  fs.writeFileSync(stepFile, "module.exports={level:1,description:'fixture',check(){return true},apply(db){db.exec(\"DELETE FROM characters\")}};");
  return { file, stepDir, stepFile };
}

test("a preservation failure observes uncommitted writes and rolls them back before receipt/level advance", t => {
  const f = migrationFixture(t);
  assert.throws(() => levels.runMigrations({ dbPath: f.file, steps: levels.loadSteps(f.stepDir),
    beforeStep: ({ db }) => db.prepare("SELECT json FROM characters WHERE key='player'").get().json,
    afterStep: ({ db, before }) => { assert.equal(db.prepare("SELECT json FROM characters WHERE key='player'").get()?.json, before, "lost player progress"); },
  }), /lost player progress/);
  const db = new DatabaseSync(f.file, { readOnly: true });
  try { assert.equal(db.prepare("SELECT count(*) n FROM characters").get().n, 1); }
  finally { db.close(); }
  assert.equal(levels.readWorldLevel(f.file).level, 0);
  assert.deepEqual(levels.readWorldLevel(f.file).appliedSteps, []);
});

test("applied migration content is immutable and replay does not apply it twice", t => {
  const f = migrationFixture(t);
  const steps = levels.loadSteps(f.stepDir);
  assert.equal(levels.runMigrations({ dbPath: f.file, steps }).ran.length, 1);
  assert.equal(levels.runMigrations({ dbPath: f.file, steps }).ran.length, 0);
  fs.appendFileSync(f.stepFile, "\n// changed after release\n");
  // A release is loaded in a fresh process; invalidate the fixture module cache.
  delete require.cache[require.resolve(f.stepFile)];
  assert.throws(() => levels.runMigrations({ dbPath: f.file, steps: levels.loadSteps(f.stepDir) }),
    error => error.code === "LU_MIGRATION_HISTORY_CHANGED");
});
