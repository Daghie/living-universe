"use strict";
// 94 (owner play 7 Dec 16:24:55 ): '[DATABASE] sync fence on playerCorpMembers blocked the game thread 1679 ms ...'
// had NO caller= tag, so the log named neither the table's only two fence helpers nor the path that asked.
// Every route to repo.flushTableSync("playerCorpMembers") now names its caller: the member store passes
// { caller } into gameStore.flushTableSync -> persistenceWorker.waitDirect -> warnSlowWait's 'caller=<name>'.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const store = require("../src/gameStore");
const worker = require("../src/gameStore/persistenceWorker");
const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");

// The real store, the real fence path; only the worker wait is held (its answer is what the driven wait
// would give): the assertions are the caller strings the slow-fence WARN prints.
test("the member store's fences reach the worker wait with a caller tag", async t => {
  const seen = [];
  const original = worker.waitDirect;
  const wait = t.mock.method(worker, "waitDirect", (seq, timeoutMs, caller) => {
    seen.push(caller);
    return original(seq, timeoutMs, caller);
  });
  t.after(async () => {
    wait.mock.restore();
    await store.waitForTableFlush("playerCorpMembers").catch(() => {});
  });
  store.ensureTable("playerCorpMembers");
  assert.equal(store.flushTableSync("playerCorpMembers").success, true, "warm: no earlier dirty rows");
  const memberStore = createPlayerCorpMemberStore({ repo: store });

  store.write("playerCorpMembers", "/ops/98000001", { corporationID: 98000001, ops: {} });
  assert.equal(memberStore.flushWallets("corp.ops.payout")?.success === true, true);
  store.write("playerCorpMembers", "/ops/98000002", { corporationID: 98000002, ops: {} });
  assert.equal(memberStore.flushTrainingRows("corp.members.trainingCutover")?.success === true, true);
  store.write("playerCorpMembers", "/ops/98000003", { corporationID: 98000003, ops: {} });
  assert.equal(memberStore.flushWallets()?.success === true, true);
  store.write("playerCorpMembers", "/ops/98000004", { corporationID: 98000004, ops: {} });
  assert.equal(memberStore.flushTrainingRows()?.success === true, true);
  await delay(20);

  // A later fence first reconciles the batch an earlier write left in flight, so a tag can appear
  // twice in a row; the ordered set is what matters, and no wait may be untagged.
  const tags = seen.filter((tag, index) => tag !== seen[index - 1]);
  assert.deepEqual(tags, [
    "corp.ops.payout",
    "corp.members.trainingCutover",
    "corp.members.wallets",
    "corp.members.trainingCutover",
  ]);
  assert.ok(seen.every(tag => typeof tag === "string" && tag.startsWith("corp.")), `untagged wait: ${seen.map(String).join(",")}`);
});

// Source-level pins: the store's only two sync fences stay tagged (a new route to the table must add its own
// row here), and each money/training call site names its own path instead of the default.
test("every member-store flushTableSync site carries a caller tag (pinned 2)", () => {
  const file = path.join(__dirname, "../src/_secondary/playerCorporations/playerCorpMemberStore.js");
  const text = fs.readFileSync(file, "utf8");
  let sites = 0;
  for (const match of text.matchAll(/repo\.flushTableSync\(([^;]*?)\)/g)) {
    sites += 1;
    assert.match(match[1], /\bcaller\b/, `untagged flushTableSync(${match[1]})`);
  }
  assert.equal(sites, 2, "pinned: only the training-cutover and wallet fences reach playerCorpMembers");
});

test("every flushWallets caller names its path; the training cutover names itself", () => {
  const dir = path.join(__dirname, "../src/_secondary/playerCorporations");
  const read = name => fs.readFileSync(path.join(dir, name), "utf8");
  const opsCalls = [...read("playerCorpOps.js").matchAll(/\.flushWallets\(([^)]*)\)/g)].map(m => m[1]);
  assert.deepEqual(opsCalls, ['"corp.ops.payout"'], "the ops payout/capture/loss fence names itself");
  const wiringCalls = [...read("wiring.js").matchAll(/\.flushWallets\(([^)]*)\)/g)].map(m => m[1]);
  assert.deepEqual(wiringCalls, ['"corp.pi.charge"', '"corp.recruit.accept"'], "PI charge and recruitment acceptance name themselves");
  const serviceCalls = [...read("playerCorpMemberService.js").matchAll(/\.flushTrainingRows\(([^)]*)\)/g)].map(m => m[1]);
  assert.deepEqual(serviceCalls, ['"corp.members.trainingCutover"', '"corp.members.trainingCutover"'], "commit and rollback both name the cutover");
});
