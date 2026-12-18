"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createBaselineCoverage } = require("../src/_secondary/asteroidBaselineCoverage");
const coverage = createBaselineCoverage({
  canPersist: entity => entity?.kind === "asteroid" && !entity.dungeon,
  entityID: entity => Number(entity.itemID) || 0,
});

test("baseline coverage preserves exhausted rows and sees replacement, deletion and new rocks immediately", () => {
  const generated = [{ itemID: 1, kind: "asteroid" }];
  const saved = { 1: { remainingQuantity: 0, receipts: ["mined"] } };
  assert.deepEqual(coverage(generated, saved), { entities: saved, generatedCount: 1, seededCount: 0 });
  saved[1].remainingQuantity = 12;
  assert.equal(coverage(generated, saved).entities[1].remainingQuantity, 12);
  saved[1] = { remainingQuantity: 7 };
  assert.equal(coverage(generated, saved).entities[1].remainingQuantity, 7);
  delete saved[1];
  assert.equal(coverage(generated, saved), null, "a deleted row takes the native seeding path again");
  saved[1] = { remainingQuantity: 0 };
  generated.push({ itemID: 2, kind: "asteroid" });
  assert.equal(coverage(generated, saved), null, "an additional authored rock still needs a baseline");
  assert.equal(coverage(generated, {}), null, "replacement of the ledger cannot retain old coverage");
});

test("baseline coverage ignores nonpersistent content and keeps native generated counts", () => {
  const generated = [{ itemID: 1, kind: "asteroid" }, { itemID: 2, kind: "asteroid", dungeon: true },
    { itemID: 3, kind: "beacon" }, { itemID: 0, kind: "asteroid" }];
  const saved = { 1: { remainingQuantity: 0 } };
  assert.equal(coverage(generated, saved).generatedCount, 2);
  assert.equal(coverage(null, saved).generatedCount, 0);
});

test("native reseeding of a covered belt avoids copying 5000 unrelated saved histories", t => {
  let copiedHistories = 0, writes = 0, flushes = 0;
  const saved = { 1: { entityID: 1, remainingQuantity: 0, originalQuantity: 100 } };
  for (let index = 0; index < 5000; index++) saved[1000 + index] = {
    entityID: 1000 + index, remainingQuantity: 0,
    get receipts() { copiedHistories++; return ["already-mined"]; },
  };
  const repositories = require("../src/gameStore/tableRepository");
  const original = repositories.createTableRepository;
  t.mock.method(repositories, "createTableRepository", (domain, ...args) => domain === "service:mining" ? {
    read: () => ({ success: true, data: saved }),
    write: () => { writes++; return { success: true }; },
    flushTableAsync: () => { flushes++; return { success: true }; },
  } : original(domain, ...args));
  t.mock.method(require("../src/space/asteroids"), "buildSystemAsteroidEntities", () => ({
    success: true, data: { entities: [{ itemID: 1, kind: "asteroid" }], beltIDs: [10] },
  }));
  const mining = require("../src/services/mining/miningRuntimeState");
  for (let pass = 0; pass < 2; pass++) {
    const result = mining.ensurePersistedAsteroidBaselines(30000001, { beltIDs: [10] });
    assert.equal(result.success, true);
    // P5-a: a covered belt writes no baseline row, so the boot seeding byte report is 0.
    assert.deepEqual(result.data, { systemID: 30000001, beltIDs: [10], generatedCount: 1,
      seededCount: 0, persistedCount: 5001, bytes: 0 });
  }
  assert.equal(copiedHistories, 0, "covered belts never traverse unrelated receipt histories");
  assert.equal(writes, 0);
  assert.equal(flushes, 0);
  assert.equal(saved[1].remainingQuantity, 0, "the saved depleted row wins over the full authored baseline");
});
