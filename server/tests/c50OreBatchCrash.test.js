"use strict";

// C50b crash and restart rows: each game process is a child on a throw-away store; "crash" ones are
// killed with unsaved mining rows in memory. After every restart: the start completes, no rock is
// below 0 or above its start amount, nothing is paid or granted twice, a second start changes nothing.
// Scenarios: fixtures/c50OreBatchWorker.cjs.

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const { once } = require("node:events");

const WORKER = path.join(__dirname, "fixtures/c50OreBatchWorker.cjs");
const ORIGINAL = 1000000;
const FLIGHT = 9_600_000, SAVED = 9_600_001, PAID = 9_600_005;

function scratch(t) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "c50b-"));
  const data = path.join(root, "data");
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
    kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root,
    dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return { root, data };
}

async function run(t, store, mode, { killed = false, env = {} } = {}) {
  const report = path.join(store.root, `${mode}.json`);
  fs.rmSync(report, { force: true });
  const child = fork(WORKER, [], { execArgv: ["--max-old-space-size=1536"], stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, ...env, C50_MODE: mode, EVEJS_TEST_STORE_ISOLATED: "1",
      EVEJS_TEST_STORE_ROOT: store.root, EVEJS_GAMESTORE_DATA_DIR: store.data } });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const [code, signal] = await once(child, "close");
  const expected = killed ? signal === "SIGKILL" : code === 0;
  assert.ok(expected && fs.existsSync(report), `${mode}: exit ${code} ${signal}\n${output.slice(-4000)}`);
  return JSON.parse(fs.readFileSync(report, "utf8"));
}

// Restart twice and check what every crash row must hold.
async function restart(t, store) {
  const first = await run(t, store, "boot");
  assert.equal(first.reconciled, true, `the start completes: ${first.refusal}`);
  assert.equal(first.priorRead, true);
  for (const value of Object.values(first.after.rocks)) assert.ok(value >= 0 && value <= ORIGINAL, `rock ${value}`);
  assert.ok(!first.after.intents.includes("pending"), first.after.intents.join());
  const second = await run(t, store, "boot");
  assert.equal(second.reconciled, true);
  assert.equal(second.grants, 0, "a second start grants nothing");
  assert.deepEqual(second.before, first.after);
  assert.deepEqual(second.after, first.after, "a second start changes nothing");
  return first;
}

test("row 8: after a save and a new process, rocks and holds on disk equal memory", { skip }, async t => {
  const store = scratch(t);
  const memory = await run(t, store, "flush");
  assert.deepEqual(memory.holds, { 9600000: 3000, 9600001: 3000, 9600002: 3000 });
  const disk = await run(t, store, "read");
  assert.deepEqual(disk.rocks, memory.rocks);
  assert.deepEqual(disk.holds, memory.holds);
});

test("row 10: a disk that refuses writes for six seconds costs no wait and rolls nothing back", { skip }, async t => {
  const store = scratch(t);
  const late = await run(t, store, "late");
  assert.deepEqual(late.calls, []);
  assert.deepEqual(late.cycles, [true, true, true, true]);
  assert.deepEqual(late.heldWhileLate, [3000, 3000]);
  const disk = await run(t, store, "read");
  assert.deepEqual(disk.rocks, late.rocks);
  assert.deepEqual(disk.holds, late.holds);
});

test("K1: the ore ledger on disk, the hold not: the start completes, the saved hull returns", { skip }, async t => {
  const store = scratch(t);
  const crashed = await run(t, store, "k1", { killed: true });
  assert.deepEqual(crashed.memory, [1000, 1000]);
  t.diagnostic(`before the kill: holdings ${JSON.stringify(crashed.holdings)}, in the store ${JSON.stringify(crashed.disk)}`);
  const first = await restart(t, store);
  assert.ok(first.before.holdings[FLIGHT], "the ledger holds the flight's ore");
  assert.equal(first.before.holds[FLIGHT], undefined, "its hold never reached the disk");
  assert.equal(first.before.holds[SAVED], 1000, "a saved hull's hold is saved the exact way");
  assert.deepEqual(first.safeReturns, [true], "SAFE_RETURN_MINING_CARGO_MISMATCH would stop the start");
});

test("K2: only the rock on disk", { skip }, async t => {
  const store = scratch(t);
  await run(t, store, "k2rock", { killed: true });
  const first = await restart(t, store);
  assert.equal(first.before.rocks[0], ORIGINAL - 1000);
  assert.equal(first.before.holds[FLIGHT], undefined);
  assert.equal(first.after.holds[FLIGHT], undefined);
});

test("K2: only the hold on disk", { skip }, async t => {
  const store = scratch(t);
  await run(t, store, "k2hold", { killed: true });
  const first = await restart(t, store);
  assert.equal(first.before.rocks[0], ORIGINAL);
  assert.equal(first.before.holds[FLIGHT], 1000);
  assert.equal(first.after.holds[FLIGHT], undefined, "the old run's hold is discarded");
  assert.equal(first.after.rocks[0], ORIGINAL);
});

for (const granted of [false, true]) {
  test(`K3: a player's intent on disk, the AI debit on that rock not (${granted ? "after" : "before"} the grant)`,
    { skip }, async t => {
      const store = scratch(t);
      const crashed = await run(t, store, "k3player", { killed: true, env: { C50_GRANTED: granted ? "1" : "0" } });
      assert.equal(crashed.grants, granted ? 1 : 0);
      const first = await restart(t, store);
      assert.equal(first.before.rocks[0], ORIGINAL, "the AI debit never reached the disk");
      assert.deepEqual(first.before.intents, ["pending"]);
      assert.deepEqual(first.after.intents, ["cancelled"], "the intent is stale and dropped");
      assert.equal(first.grants, 0, "the player is not granted again");
      assert.equal(first.after.rocks[0], ORIGINAL);
    });
}

test("K3: a paid op laser's intent on disk, the AI debit on that rock not: no ore and no second pay", { skip }, async t => {
  const store = scratch(t);
  await run(t, store, "k3paid", { killed: true });
  const first = await restart(t, store);
  assert.equal(first.before.rocks[0], ORIGINAL);
  assert.deepEqual(first.before.intents, ["pending"]);
  assert.deepEqual(first.after.intents, ["cancelled"]);
  assert.equal(first.after.holds[PAID], undefined);
  assert.equal(first.after.rocks[0], ORIGINAL);
});

test("K4: killed inside the wreck transfer of an unsaved hold: the wreck gets the ore once", { skip }, async t => {
  const store = scratch(t);
  await run(t, store, "k4", { killed: true });
  const first = await restart(t, store);
  assert.deepEqual(first.before.wreckItems, [], "the wreck had not reached the disk");
  assert.equal(first.before.holds[FLIGHT], 1000, "the transfer record and the hold are saved together");
  assert.deepEqual(first.after.wreckItems, [1000]);
  assert.equal(first.after.holds[FLIGHT], undefined);
});

// An exact miner whose hold was rewritten with no waiting save: the hold must reach the disk before the
// next intent does, or the intent does not fit the disk and every later start is refused.
const EXACT = 9_600_001;
for (const kind of ["player_corp_op", "industrial_hireling"]) {
  const env = kill => ({ C50_KIND: kind, C50_KILL: String(kill) });

  test(`PRE b (${kind}): a hauler took part of the hold, killed after the next intent: the start completes`,
    { skip }, async t => {
      const store = scratch(t);
      await run(t, store, "pickup", { killed: true, env: env("intent") });
      const first = await run(t, store, "boot");
      const second = await run(t, store, "boot");
      t.diagnostic(`start 1 refusal: ${first.refusal}, start 2 refusal: ${second.refusal}`);
      assert.equal(first.reconciled, true, `the start completes: ${first.refusal}`);
      assert.equal(second.reconciled, true, "and the next one");
      assert.deepEqual(first.before.intents, ["pending"]);
      assert.equal(first.before.holds[EXACT], 600, "the hold was saved before the intent");
      assert.deepEqual(first.after.intents, ["completed"]);
      assert.equal(first.after.rocks[0], ORIGINAL - 2000);
      assert.deepEqual(second.after, first.after, "a second start changes nothing");
    });

  test(`PRE b (${kind}): killed after each waiting save of that cycle`, { skip }, async t => {
    for (const kill of [1, 2, 3, 4, 5]) {
      const store = scratch(t);
      await run(t, store, "pickup", { killed: true, env: env(kill) });
      const first = await restart(t, store);
      assert.equal(first.before.holds[EXACT] >= 600, true, `kill ${kill}: ${first.before.holds[EXACT]}`);
      assert.equal(first.after.rocks[0], ORIGINAL - (kill === 1 ? 1000 : 2000), `kill ${kill}`);
    }
  });

  test(`PRE b (${kind}): a clean stop after the pick-up`, { skip }, async t => {
    const store = scratch(t);
    const stopped = await run(t, store, "pickup", { env: env("stop") });
    assert.equal(stopped.held, 600);
    const first = await restart(t, store);
    assert.equal(first.before.holds[EXACT], 600);
    assert.equal(first.after.rocks[0], ORIGINAL - 1000);
  });
}

test("PRE b (saved AI hull): drone ore in a new hold, killed after the next intent: the start completes",
  { skip }, async t => {
    const store = scratch(t);
    await run(t, store, "pickup", { killed: true, env: { C50_KIND: "saved", C50_KILL: "intent" } });
    const first = await restart(t, store);
    assert.equal(first.before.holds[EXACT], 300, "the drone ore was saved before the intent");
    assert.equal(first.after.rocks[0], ORIGINAL - 1000);
    assert.ok(first.safeReturns.every(result => result === true), JSON.stringify(first.safeReturns));
  });
