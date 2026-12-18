"use strict";

// Port 261130.2 P9f crash row (design ruling D0): a remote-repair assistance
// consequence acknowledged through recordCommittedRemoteAssistance() must be
// durable before the repair owner drops its receipt. The installed build
// (34390aca8) took { flush } and, when set, called
// crimewatchRuntimeState.flushQueuedCharacterState() before answering; stock
// 261130.2 removed both the option and the call, so the acknowledged timers
// lived only in the game-store cache. A hard kill right after the call loses
// them and a restarted process rehydrates the character with no timers.
//
// The worker calls the product path with the retiring-caller form
// ({ flush: true }), prints ACK and SIGKILLs itself on the next line - before
// any debounce, worker slot or shutdown flush can run. A second, fresh process
// reads the durable row (readDurable) exactly as a restart would. RED on the
// wave3 base ca5ac9ecd (option ignored, timers only cached); GREEN on the P9f
// head, where the installed flush option and call are restored.
//
// This file doubles as its own worker: `node portP9fWrapperCrash.test.js ack`
// and `... verify` are the child stages, so the row adds no second file.

require("./helpers/testEnv")();

const path = require("node:path");
const stage = process.argv[2];

const CHARACTER_ID = 980000770101;
const SYSTEM_ID = 30000142;

if (stage === "ack") {
  const crimewatch = require("../src/services/security/crimewatchState");
  const now = Date.now();
  const consequence = {
    weaponTimerExpiresAtMs: now + 60_000,
    pvpTimerExpiresAtMs: now + 60_000,
    npcTimerExpiresAtMs: now + 60_000,
    penalty: "criminal",
    penaltyExpiresAtMs: now + 240_000,
    deliveredAtMs: now - 1_000,
  };
  // The form a retiring incursion room calls: it cannot drop its receipt
  // unless Crimewatch has reached its durable boundary.
  const result = crimewatch.recordCommittedRemoteAssistance({
    characterID: CHARACTER_ID,
    sourceShipID: 0,
    systemID: SYSTEM_ID,
    consequence,
  }, { flush: true, now });
  if (!result || result.success !== true) {
    console.log("ACK-FAIL " + JSON.stringify(result || null));
    process.exit(2);
  }
  console.log(`ACK character=${CHARACTER_ID} durable=${result.durable === true}`);
  // The acknowledged timers must already be on disk. Kill without unwinding or
  // giving any timer a turn: this is the crash the fence exists for.
  process.kill(process.pid, "SIGKILL");
  process.exit(4); // not reached under a real SIGKILL
} else if (stage === "verify") {
  const crimewatchRuntimeState = require("../src/services/security/crimewatchRuntimeState");
  const state = crimewatchRuntimeState.getCharacterState(CHARACTER_ID, { durable: true });
  const evidence = {
    present: Boolean(state),
    npcTimerExpiresAtMs: Number(state && state.npcTimerExpiresAtMs || 0),
    criminal: Boolean(state && state.nonTheftPenalty && state.nonTheftPenalty.criminal),
  };
  console.log("EVIDENCE " + JSON.stringify(evidence));
  if (!evidence.present || evidence.npcTimerExpiresAtMs <= 0) process.exit(2);
  console.log("VERIFY-OK");
} else {
  // node --test parent mode.
  const test = require("node:test");
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const { spawnSync } = require("node:child_process");
  const Database = require("better-sqlite3");
  const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
  const { stoppedByHardKill } = require("./helpers/hardKill");
  const SELF = path.join(__dirname, "portP9fWrapperCrash.test.js");
  const DB = path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite");

  test("an acknowledged crimewatch assistance consequence survives SIGKILL (flush option restored)", () => {
    const env = { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const run = (childStage) => spawnSync(process.execPath, ["--max-old-space-size=768", SELF, childStage], {
      env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 256 * 1024,
    });

    const ack = run("ack");
    process.stdout.write(`P9F-ACK exit=${ack.status} signal=${ack.signal}\n${ack.stdout || ""}`);
    if (ack.stderr) process.stderr.write(ack.stderr);
    assert.equal(ack.error, undefined);
    assert.ok(stoppedByHardKill(ack, `ACK character=${CHARACTER_ID}`),
      `the ack stage must be SIGKILLed after acknowledging the consequence\n${ack.stdout}\n${ack.stderr}`);
    assert.ok(!/VERIFY-OK/.test(ack.stdout));

    assert.ok(DB && fs.existsSync(DB), `the isolated store exists at ${DB}`);
    const db = new Database(DB);
    try {
      assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    } finally {
      db.close();
    }

    const verify = run("verify");
    process.stdout.write(`P9F-VERIFY exit=${verify.status}\n${verify.stdout || ""}`);
    if (verify.stderr) process.stderr.write(verify.stderr);
    assert.equal(verify.error, undefined);
    assert.equal(verify.status, 0, "a fresh process must find the acknowledged timers on disk");
    assert.match(verify.stdout, /VERIFY-OK/);
  });
}
