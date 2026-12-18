"use strict";

// Port 261130.2 P9a crash row (design ruling D0): the installed build made an
// acknowledged raffle ticket purchase durable before answering. The purchase
// path ends in `_persistRaffleSettlementBoundary`, which the installed
// 34390aca8 ended with `database.flushTableSync("raffles")` (a synchronous
// owner fence). Stock 261130.2 dropped that flush, so the boundary only wrote
// the gameStore cache: a purchase acknowledged to the client can be lost by a
// hard kill, and a restarted process reloads the raffle without the ticket.
//
// The parent runs the ACK stage in a child process with the production world
// store role on an attested scratch store. The child seeds the running raffle
// (no tickets) and flushes the seed, then writes the acknowledged purchase
// state through the same boundary the real purchase calls and SIGKILLs itself
// the instant the call returns - before any timer/debounce slot can flush. A
// second, fresh process reloads the raffles table. On the wave2 base the
// ticket is missing (RED); with the P9a fence restored it is present (GREEN).
//
// This file doubles as its own worker: `node portP9aFenceCrash.test.js ack` and
// `... verify` are the child stages, so the row adds no second fixture file.

require("./helpers/testEnv")();

const path = require("node:path");
const stage = process.argv[2];

const RAFFLE_ID = 980000770001;
const SELLER_ID = 980000770002;
const BUYER_ID = 980000770003;
const TICKET_NUMBER = 3;
const TICKET_COUNT = 10;
const TICKET_PRICE = 1000;

function purchaseState() {
  return {
    raffleId: RAFFLE_ID,
    runningId: RAFFLE_ID,
    ownerId: SELLER_ID,
    raffleStatus: 1, // RAFFLE_STATUS.RUNNING
    ticketCount: TICKET_COUNT,
    ticketPrice: TICKET_PRICE,
    creationTime: 133000000000000000n,
    expirationTime: 133000000000000000n + 864000000000n,
    endDate: 0n,
    soldTickets: [
      { runningId: RAFFLE_ID, raffleId: RAFFLE_ID, ownerId: BUYER_ID, number: TICKET_NUMBER },
    ],
    pendingIsk: TICKET_PRICE,
    purchaseSaga: null,
  };
}

if (stage === "ack") {
  const RaffleRuntime = require("../src/services/raffles/raffleRuntime");
  const database = require("../src/gameStore");
  const runtime = new RaffleRuntime();
  runtime.initialize();
  // The running raffle existed before the purchase and is durable already.
  const seed = purchaseState();
  seed.soldTickets = [];
  seed.pendingIsk = 0;
  runtime._state.saveRaffle(seed);
  const seedFlush = database.flushTableSync("raffles");
  if (!seedFlush || seedFlush.success !== true) {
    throw new Error("seed flush failed: " + (seedFlush && seedFlush.errorMsg));
  }
  console.log("SEED-DURABLE raffle=" + RAFFLE_ID);
  // The acknowledged purchase: the same boundary call the saga makes after the
  // ticket is recorded and the saga cleared.
  runtime._persistRaffleSettlementBoundary(purchaseState());
  console.log("ACK raffle=" + RAFFLE_ID + " ticket=" + TICKET_NUMBER);
  // The acknowledged change must already be on disk. Kill without unwinding or
  // giving any timer a turn: this is the crash the fence exists for.
  process.kill(process.pid, "SIGKILL");
  process.exit(4); // not reached under a real SIGKILL
} else if (stage === "verify") {
  const { loadRafflesMap } = require("../src/services/raffles/raffleRepository");
  const row = loadRafflesMap().get(RAFFLE_ID) || null;
  const ticket = row && (row.soldTickets || []).find(
    (entry) => entry.ownerId === BUYER_ID && entry.number === TICKET_NUMBER,
  );
  const evidence = {
    present: Boolean(row),
    ticket: Boolean(ticket),
    soldTickets: row ? (row.soldTickets || []).length : 0,
  };
  console.log("EVIDENCE " + JSON.stringify(evidence));
  if (!ticket) process.exit(2);
  console.log("VERIFY-OK");
} else {
  // node --test parent mode.
  const test = require("node:test");
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const os = require("node:os");
  const { spawnSync } = require("node:child_process");
  const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
  const { stoppedByHardKill } = require("./helpers/hardKill");
  const SELF = path.join(__dirname, "portP9aFenceCrash.test.js");

  test("an acknowledged raffle ticket purchase survives SIGKILL immediately after the boundary call returns", () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portp9a-crash-"));
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    // The child runs as the production world owner against this attested
    // scratch store, exactly as a real world process owns raffles.
    fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({
      schemaVersion: 1,
      kind: "evejs-test-store",
      createdBy: "server/tests/helpers/isolatedGameStore.js",
      storeRoot: root,
      dataDir,
      createdAtMs: Date.now(),
      pid: process.pid,
    }, null, 2));
    try {
      const env = {
        ...process.env,
        EVEJS_TEST_STORE_ISOLATED: "1",
        EVEJS_TEST_STORE_ROOT: root,
        EVEJS_GAMESTORE_DATA_DIR: dataDir,
        EVEJS_GAMESTORE_OWNER_ROLE: "world",
        // The startup seed manager is not what this row tests; keep the store
        // to the one raffle the row seeds itself.
        EVEJS_HYPERNET_SEED_ENABLED: "false",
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
      process.stdout.write(`P9A-ACK exit=${ack.status} signal=${ack.signal}\n${ack.stdout || ""}`);
      if (ack.stderr) process.stderr.write(ack.stderr);
      assert.equal(ack.error, undefined);
      assert.ok(stoppedByHardKill(ack, "ACK raffle=" + RAFFLE_ID),
        `the ack stage must be SIGKILLed after acknowledging the purchase\n${ack.stdout}\n${ack.stderr}`);
      assert.ok(!/VERIFY-OK/.test(ack.stdout));

      const verify = run("verify");
      process.stdout.write(`P9A-VERIFY exit=${verify.status}\n${verify.stdout || ""}`);
      if (verify.stderr) process.stderr.write(verify.stderr);
      assert.equal(verify.error, undefined);
      assert.equal(verify.status, 0, "a fresh process must find the purchased ticket on disk");
      assert.match(verify.stdout, /VERIFY-OK/);
    } finally {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
    }
  });
}
