"use strict";
// go1q 74 F1/R1 (design ROWS 5): escrow conservation is a world-lane row, not a unit-only claim.
// Two real-store processes: the first sweeps a tracked book plus an untracked legacy row and runs
// the expiry recovery; the second restarts cold from the same sqlite store and proves the faction
// wallet + escrow is identical (no dropped, doubled or minted refund).
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

const worker = path.join(__dirname, "fixtures/marketBulkBuysConservationWorker.js");

function run(action) {
  const result = spawnSync(process.execPath, ["--max-old-space-size=1536", worker, action], {
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" },
    encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${action}\n${result.stdout}\n${result.stderr}`);
  const receipt = result.stdout.match(/^RESULT=(.+)$/m);
  assert.ok(receipt, `${action} did not emit its conservation receipt`);
  return JSON.parse(receipt[1]);
}

test("marketBulkBuysConservationWorld: faction cash + escrow is conserved across withdraw, expiry and a restart", { skip }, () => {
  const withdraw = run("withdraw");
  assert.equal(withdraw.before.total, 1_824_196, "fixture: cash + escrow");
  assert.equal(withdraw.afterWithdraw.total, 1_824_196, "withdraw leaves cash + escrow unchanged");
  assert.equal(withdraw.afterWithdraw.escrowISK, withdraw.afterWithdraw.openEscrowISK,
    "the untracked row's clamp leaves no unattributed escrow");
  assert.equal(withdraw.afterExpiry.total, 1_824_196, "expiry leaves cash + escrow unchanged");
  assert.equal(withdraw.afterExpiry.escrowISK, 1_520_000, "only the keeper's escrow remains");
  assert.equal(withdraw.afterExpiry.cashISK, 304_196,
    "withdrawn + expired escrow returned to the wallet exactly once");
  assert.equal(withdraw.orders["9005"].state, "cancelled");

  const restart = run("restart");
  assert.equal(restart.before.total, 1_824_196, "the restart reads the conserved total from the store");
  assert.equal(restart.after.total, 1_824_196, "a restart refunds nothing twice");
  assert.deepEqual(
    { cashISK: restart.after.cashISK, escrowISK: restart.after.escrowISK },
    { cashISK: withdraw.afterExpiry.cashISK, escrowISK: withdraw.afterExpiry.escrowISK },
    "the cold restart lands on the same wallet and escrow",
  );
  assert.equal(restart.orders["9001"].state, "open", "the keeper is still open after the restart");
});
