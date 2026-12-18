"use strict";

// b31 save-fence P5 (measurement only). The b24 save-queue window says how long
// the worker's commits took, summed over every table. At 10k the question is
// which table's batches are big and slow (npcRuntimeState full rewrites vs
// livingCorporationStock custody batches), so the window now splits per table:
// batches, MB acknowledged, and the worker's commit ms (avg / max) per batch.
// No save result changes. Controller-level, real worker thread.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");

const rows = (prefix, count, size) =>
  Array.from({ length: count }, (_, i) => [`${prefix}${i}`, JSON.stringify({ i, pad: "x".repeat(size) })]);

test("P5 the save-queue window splits batches, MB and commit ms per table, then resets", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-savequeue-bytable-"));
  const dbPath = path.join(root, "queue.sqlite");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 8000 });
  t.after(async () => {
    await controller.shutdown();
    sqliteStore.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const warm = controller.submitDirect(dbPath, "warm", rows("w", 1, 10), []);
  assert.equal(controller.waitDirect(warm.seq, 8000).durable, true);
  await delay(100);
  controller.takeSaveQueueWindow();

  const ops = [
    controller.submitDirect(dbPath, "npcRuntimeState", rows("n", 200, 2000), []),
    controller.submitDirect(dbPath, "npcRuntimeState", rows("m", 10, 100), []),
    controller.submitDirect(dbPath, "livingCorporationStock", rows("s", 20, 100), []),
  ];
  for (const op of ops) assert.equal(controller.waitDirect(op.seq, 8000).durable, true);
  await delay(200);
  const window = controller.takeSaveQueueWindow();
  const byTable = window.byTable || {};
  assert.deepEqual(Object.keys(byTable).sort(), ["livingCorporationStock", "npcRuntimeState"],
    "one entry per table that committed in the window");
  const npc = byTable.npcRuntimeState || {}, stock = byTable.livingCorporationStock || {};
  assert.equal(npc.batches, 2);
  assert.equal(stock.batches, 1);
  assert.ok(npc.mb > 0.35 && npc.mb < 0.5, `npcRuntimeState MB acknowledged (${npc.mb})`);
  assert.ok(npc.mb > stock.mb);
  for (const row of [npc, stock]) {
    assert.ok(row.commitMsMax >= row.commitMsAvg && row.commitMsAvg >= 0, JSON.stringify(row));
  }
  assert.deepEqual(controller.takeSaveQueueWindow().byTable, {}, "taking the window resets it");
});
