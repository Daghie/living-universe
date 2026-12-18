"use strict";

// Port 261130.2 P9c crash row (design ruling D0): the installed 261126.2 build
// made a native NPC change durable before answering. Stock 261130.2 removed the
// per-command fence, so bindNpcOperation acknowledges `durable: true` from the
// write-back cache. A hard kill then loses the binding and a restarted world
// re-admits the entity as unbound.
//
// The parent runs the ACK stage in a child process with the production world
// store role on an attested scratch store. The child seeds a native entity,
// flushes the seed, calls bindNpcOperation, and SIGKILLs itself the instant the
// call returns - before any timer/debounce slot can flush. A second, fresh
// process reads the row back. On the wave2 base the row has no
// incursionOperationID (RED); with the P9c fence restored it does (GREEN).
//
// This file doubles as its own worker: `node portP9cFenceCrash.test.js ack` and
// `... verify` are the child stages, so the row adds no second fixture file.

require("./helpers/testEnv")();

const fs = require("node:fs");
const path = require("node:path");
const stage = process.argv[2];

const ENTITY_ID = 980000009301;
const OPERATION_ID = "port-p9c-crash-op";
const SCOPE = {
  typeID: 17703,
  systemID: 30000142,
  dungeonSiteInstanceID: 900301,
  dungeonSiteContentKey: "port-p9c-crash-site",
};

function requireStore() {
  return require("../src/gameStore");
}

function requireNpcStore() {
  return require("../src/space/npc/nativeNpcStore");
}

function seedEntity(store) {
  const stored = {
    itemID: ENTITY_ID,
    entityID: ENTITY_ID,
    typeID: SCOPE.typeID,
    nativeNpc: true,
    systemID: SCOPE.systemID,
    dungeonSiteInstanceID: SCOPE.dungeonSiteInstanceID,
    dungeonSiteContentKey: SCOPE.dungeonSiteContentKey,
    transient: false,
  };
  const written = store.upsertNativeEntity(stored, { transient: false });
  if (!written.success) throw new Error("seed failed: " + written.errorMsg);
  return stored;
}

if (stage === "ack") {
  const database = requireStore();
  const store = requireNpcStore();
  seedEntity(store);
  const seedFlush = database.flushTableSync("npcEntities");
  if (!seedFlush.success) throw new Error("seed flush failed: " + seedFlush.errorMsg);
  console.log("SEED-DURABLE");
  const entity = {
    itemID: ENTITY_ID,
    entityID: ENTITY_ID,
    typeID: SCOPE.typeID,
    nativeNpc: true,
    dungeonSiteInstanceID: SCOPE.dungeonSiteInstanceID,
    dungeonSiteContentKey: SCOPE.dungeonSiteContentKey,
  };
  const result = require("../src/space/npc/nativeNpcService").bindNpcOperation(entity, OPERATION_ID);
  console.log("BIND " + JSON.stringify({ success: result.success, durable: result.durable, errorMsg: result.errorMsg || null }));
  if (!result.success) process.exit(3);
  console.log("ACK " + OPERATION_ID);
  // The acknowledged change must already be on disk. Kill without unwinding or
  // giving any timer a turn: this is the crash the fence exists for.
  process.kill(process.pid, "SIGKILL");
  process.exit(4); // not reached under a real SIGKILL
} else if (stage === "verify") {
  const store = requireNpcStore();
  const row = store.getNativeEntity(ENTITY_ID);
  const evidence = {
    present: Boolean(row),
    operationID: row && row.incursionOperationID,
    durableKey: row && row.incursionOperationID === OPERATION_ID,
  };
  console.log("EVIDENCE " + JSON.stringify(evidence));
  if (!evidence.durableKey) process.exit(2);
  console.log("VERIFY-OK");
} else {
  // node --test parent mode.
  const test = require("node:test");
  const assert = require("node:assert/strict");
  const os = require("node:os");
  const { spawnSync } = require("node:child_process");
  const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
  const { stoppedByHardKill } = require("./helpers/hardKill");
  const reference = require("./helpers/referenceData").linkReferenceData();
  const SELF = path.join(__dirname, "portP9cFenceCrash.test.js");

  test("an acknowledged native NPC operation binding survives SIGKILL immediately after the call returns",
    { skip: reference.available ? false : reference.reason }, (t) => {
      const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portp9c-crash-"));
      const dataDir = path.join(root, "data");
      fs.mkdirSync(dataDir, { recursive: true });
      // The child runs as the production world owner against this attested
      // scratch store, exactly as a real world process owns npcEntities.
      fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({
        schemaVersion: 1,
        kind: "evejs-test-store",
        createdBy: "server/tests/helpers/isolatedGameStore.js",
        storeRoot: root,
        dataDir,
        createdAtMs: Date.now(),
        pid: process.pid,
      }, null, 2));
      t.after(() => {
        try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
      });
      const env = {
        ...process.env,
        EVEJS_TEST_STORE_ISOLATED: "1",
        EVEJS_TEST_STORE_ROOT: root,
        EVEJS_GAMESTORE_DATA_DIR: dataDir,
        EVEJS_GAMESTORE_OWNER_ROLE: "world",
        // A production owner holds a 120 s lease; the verify process must be
        // able to take the store over after the hard kill without waiting that
        // long. 3 s is the documented test floor (persistenceLeasePolicy).
        EVEJS_PERSISTENCE_OWNER_LEASE_MS: "3000",
      };
      delete env.NODE_TEST_CONTEXT;
      delete env.NODE_TEST_WORKER_ID;
      const run = (childStage) => spawnSync(process.execPath, ["--max-old-space-size=768", SELF, childStage], {
        env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 256 * 1024,
      });
      const ack = run("ack");
      process.stdout.write(`P9C-ACK exit=${ack.status} signal=${ack.signal}\n${ack.stdout || ""}`);
      if (ack.stderr) process.stderr.write(ack.stderr);
      assert.equal(ack.error, undefined);
      assert.ok(stoppedByHardKill(ack, "ACK " + OPERATION_ID),
        `the ack stage must be SIGKILLed after acknowledging the binding\n${ack.stdout}\n${ack.stderr}`);
      assert.ok(!/VERIFY-OK/.test(ack.stdout));

      const verify = run("verify");
      process.stdout.write(`P9C-VERIFY exit=${verify.status}\n${verify.stdout || ""}`);
      if (verify.stderr) process.stderr.write(verify.stderr);
      assert.equal(verify.error, undefined);
      assert.equal(verify.status, 0, "a fresh process must find the bound native entity on disk");
      assert.match(verify.stdout, /VERIFY-OK/);
    });
}
