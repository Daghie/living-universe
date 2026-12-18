"use strict";

// P9b crash row (port 261130.2 R-sweep): an asset-safety wrap acknowledged by
// handleStructureDestroyed() must be on disk before the caller is told it exists. The worker
// creates a wrap through the product path, prints ACK and SIGKILLs itself on the next line -
// before the 2 s debounce, before any persistence-worker slot. A fresh process then reads the
// SQLite store: the wrap row must be present with its item list, and the moved item must point
// at that wrap.
//
// RED on the wave-2 base 81654f59e: structureAssetSafetyState.writeWrapTable() wrote the root
// and returned { success: true, durable: true } without a flush, so the acknowledged wrap lived
// only in the game-store cache and the kill threw it away. GREEN on the P9b head, where the
// installed build's flushTableSync fence is restored.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");

const fixture = path.join(__dirname, "fixtures/portP9bAssetSafetyWrapCrashWorker.js");
const reader = path.join(__dirname, "fixtures/portP9bAssetSafetyWrapReader.js");
const DB = path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite");
const OWNER = 140000123;
const STRUCTURE_ID = 990000123;

test("an acknowledged asset-safety wrap survives SIGKILL (sync fence present)", () => {
  const result = spawnSync(process.execPath, ["--max-old-space-size=512", fixture], {
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" },
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined);
  assert.ok(
    stoppedByHardKill(result, "ACK asset-safety wrap"),
    `the kill must land right after the acknowledged wrap\n${result.stdout}\n${result.stderr}`,
  );
  const ackLine = result.stdout.split(/\r?\n/).find((line) => line.startsWith("ACK asset-safety wrap")) || "";
  const ack = JSON.parse(ackLine.slice("ACK asset-safety wrap".length).trim());
  assert.equal(ack.success, true, `the product path must acknowledge the wrap: ${ackLine}`);
  const ackWrap = ack.wraps[0];
  assert.ok(ackWrap && ackWrap.id > 0, `the wrap was created before the kill: ${ackLine}`);
  assert.equal(ack.movedItemIDs.length, 1, "the seeded item was moved into the wrap before the kill");

  assert.ok(DB && require("node:fs").existsSync(DB), `the isolated store exists at ${DB}`);
  // A fresh start opens the store read-write, so the committed WAL left by the
  // killed process is recovered exactly as a real restart would see it.
  const db = new Database(DB);
  try {
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
  } finally {
    db.close();
  }

  const itemID = Number(ack.movedItemIDs[0]);
  const read = spawnSync(process.execPath, ["--max-old-space-size=512", reader, String(ackWrap.id), String(itemID)], {
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" },
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(read.error, undefined);
  const readLine = String(read.stdout || "").split(/\r?\n/).find((line) => line.startsWith("READ ")) || "";
  assert.ok(readLine, `the fresh process must reload the store\n${read.stdout}\n${read.stderr}`);
  const state = JSON.parse(readLine.slice("READ ".length));
  assert.equal(state.found, true, `the acknowledged wrap is present after the crash: ${readLine}`);
  assert.equal(Number(state.wrap.assetWrapID), ackWrap.id, "the reloaded wrap is the acknowledged one");
  assert.equal(Number(state.wrap.ownerID), OWNER, "the wrap belongs to the collecting owner");
  assert.equal(Number(state.wrap.sourceStructureID), STRUCTURE_ID, "the wrap names its source structure");
  assert.equal(state.wrap.collectionState, "ready", "the wrap was completed before the ack");
  assert.deepEqual(state.wrap.itemIDs.map(Number), ack.movedItemIDs.map(Number), "the wrap names its items");
  assert.ok(state.wrap.legStates.every((status) => status === "committed"),
    "every collection leg is committed in the durable wrap");
  assert.ok(state.item, "the moved item is present after the crash");
  assert.equal(Number(state.item.locationID), Number(ackWrap.id), "the item points at the durable wrap");
  assert.equal(Number(state.item.ownerID), OWNER, "the item still belongs to its owner");
});
