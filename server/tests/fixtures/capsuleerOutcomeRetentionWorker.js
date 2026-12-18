"use strict";
require("../helpers/testEnv")();
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const database = require("../../src/gameStore");
assert.equal(database.isMutationDetectorEnabled(), false, "standalone measurements use the production persistence path");
const { createTableRepository } = require("../../src/gameStore/tableRepository");
const { createRecoveryStorage } = require("../../src/_secondary/capsuleerRecovery/state");
const { createDestructionOutcomes } = require("../../src/_secondary/capsuleerRecovery/outcomes");

const COUNT = 1024, started = performance.now(), flushMs = [];
const repo = createTableRepository("in-space", { strict: true });
const flush = repo.flushTableSync;
repo.flushTableSync = table => {
  const at = performance.now(); const result = flush(table); flushMs.push(performance.now() - at); return result;
};
const storage = createRecoveryStorage(repo);
storage.list = () => { throw Error("UNBOUNDED_HISTORY_CLONE"); };
const actor = i => ({ itemID: i + 1, systemID: 30000140, index: i });
const describe = entity => ({ ownerKind: "livingUniverse", pilotID: `pilot-${entity.index}`,
  issueToken: `original-fit-${entity.index}`, generation: 0, worldCreatedAtMs: 100,
  continuation: { flightID: `flight-${entity.index}`, route: Array(64).fill(30000140) } });
let intakes = 0;
const ports = { storage, describe, identify: describe, entitySnapshot: entity => entity,
  commitRemoval: () => true,
  consume(row) {
    const id = row.pilot.pilotID, previous = storage.get("pilots", id);
    if (previous?.lossID === row.id) return true;
    intakes++;
    storage.put("pilots", id, { id, version: 1, ownerPilotID: id, lossID: row.id, phase: "home", intakeCount: 1 });
    return true;
  },
  canCompact: row => storage.get("pilots", row.pilot.pilotID)?.phase === "complete",
};
let outcomes = createDestructionOutcomes(ports);
function drain(now) {
  let visited = 0, batches = 0;
  for (;;) {
    const result = outcomes.tick(now, { limit: 64, budgetMs: 8, clock: () => 0 });
    assert.ok(result.visited <= 64); batches++; visited += result.visited;
    if (!result.visited) return { visited, batches, queued: result.queued };
  }
}
function size() {
  const db = new DatabaseSync(path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite"), { readOnly: true });
  try { return db.prepare("SELECT count(*) AS rows, sum(length(json)) AS bytes FROM capsuleerRecoveryState WHERE key LIKE ?")
    .get("capsuleerOutcomesV1\x1f%"); }
  finally { db.close(); }
}
const stage = process.argv[2];
let work, before, after;
if (stage === "seed") {
  for (let i = 0; i < COUNT; i++) {
    const wreckID = 90000 + i;
    const cargo = Array.from({ length: 48 }, (_, j) => ({ typeID: 1000 + j, quantity: 125,
      flagID: 5, itemName: "Representative cargo payload", moduleState: { condition: 1 } }));
    const fittedModules = Array.from({ length: 24 }, (_, j) => ({ itemID: 40000 + j,
      typeID: 2000 + j, flagID: 27 + j, moduleState: { damage: 0, charge: 1 } }));
    const row = outcomes.prepare(actor(i), { wreckID, cargo, fittedModules,
      wreck: { wreckID, expiresAtMs: i === 1 ? 20000 : 1000 },
      wreckItems: cargo.map((item, j) => ({ ...item, wreckID, wreckItemID: wreckID * 100 + j })) }, 1);
    outcomes.confirm(row.id, true, 10);
  }
  work = drain(10); assert.equal(intakes, COUNT); assert.equal(work.queued, COUNT);
  for (let i = 1; i < COUNT; i++) {
    const id = `pilot-${i}`, row = storage.get("pilots", id);
    storage.put("pilots", id, { ...row, phase: "complete" });
  }
  before = size(); after = before;
} else if (stage === "compact") {
  before = size(); outcomes.load();
  assert.equal(outcomes.status().loadedRows, COUNT);
  work = drain(1000); after = size();
  assert.equal(work.visited, COUNT - 1); assert.equal(work.queued, 2);
  assert.equal(outcomes.resume(actor(0)).compactedAtMs, undefined, "active clone recovery keeps its frozen evidence");
  assert.equal(outcomes.resume(actor(1)).compactedAtMs, undefined, "a live wreck keeps its frozen evidence");
  assert.ok(after.bytes < before.bytes / 10);
} else if (stage === "finish") {
  before = size();
  const pending = storage.get("pilots", "pilot-0");
  storage.put("pilots", pending.id, { ...pending, phase: "complete" });
  work = drain(61000); after = size(); assert.equal(work.queued, 0);
  outcomes = createDestructionOutcomes(ports); outcomes.load();
  assert.equal(outcomes.status().loadedRows, 0); assert.equal(outcomes.status().indexedEntities, 0);
  assert.deepEqual(outcomes.tick(62000), { visited: 0, queued: 0 });
  for (let i = 0; i < COUNT; i += 17) {
    const row = outcomes.resume(actor(i));
    assert.equal(row.phase, "complete"); assert.ok(row.compactedAtMs);
    assert.deepEqual(row.evidence, { wreckID: 90000 + i });
    outcomes.confirm(row.id, true, 62000);
    assert.equal(storage.get("pilots", row.pilot.pilotID).intakeCount, 1);
  }
  assert.equal(intakes, 0, "cold restarts/replays never apply another loss intake");
} else throw Error("Unknown stage");
assert.equal(database.flushAllSync().success, true);
flushMs.sort((a, b) => a - b);
console.log("RESULT=" + JSON.stringify({ stage, deaths: COUNT, intakes, before, after, work,
  status: outcomes.status(), elapsedMs: performance.now() - started, rss: process.memoryUsage().rss,
  heapUsed: process.memoryUsage().heapUsed, flushes: flushMs.length,
  flushP50Ms: flushMs[Math.floor(flushMs.length / 2)], flushP95Ms: flushMs[Math.floor(flushMs.length * .95)],
  flushMaxMs: flushMs.at(-1) }));
database.shutdown("capsuleer-retention-cold-stage");
