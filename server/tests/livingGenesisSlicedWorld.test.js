"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");
const reference = require("./helpers/referenceData").linkWorldData();

// L15 (b29 perf): a new world's start-up is spread over passes
// (livingUniverseGenesisSliceMs) instead of freezing one tick for the whole
// build. It must build the SAME world as the one-shot start-up, and a kill -9
// in the middle must leave a store the next boot finishes into that same world.

const skip = reference.available ? false : reference.reason;
const fixture = path.join(__dirname, "fixtures/livingGenesisSlicedRun.js");

function freshEnv(extra = {}) {
  // The parent never opens the child's store; each fresh run gets its own.
  const env = { ...process.env, EVEJS_TEST_STORE_KEEP: "1", EVEJS_TEST_STORE_ISOLATED: "0", ...extra };
  delete env.EVEJS_TEST_STORE_ROOT;
  delete env.EVEJS_GAMESTORE_DATA_DIR;
  return env;
}

function run(env, { expectKill = false } = {}) {
  const result = spawnSync(process.execPath, ["--max-old-space-size=1536", fixture],
    { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
  if (expectKill) {
    const killUnits = env.EVEJS_TEST_GENESIS_KILL_AT.split(",");
    assert.ok(killUnits.some(unit => stoppedByHardKill(result, `INTERRUPT mid-genesis [${unit}]`)),
      `expected the mid-genesis hard stop (status=${result.status}, signal=${result.signal}):\n${result.stdout}\n${result.stderr}`);
    return null;
  }
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const line = result.stdout.trim().split("\n").findLast((text) => text.startsWith("{"));
  return JSON.parse(line);
}

const stores = [];
function remember(receipt) {
  if (receipt && receipt.storeRoot) stores.push(receipt.storeRoot);
  return receipt;
}
test.after(() => {
  for (const storeRoot of stores) fs.rmSync(storeRoot, { recursive: true, force: true });
});

let oneShot = null;
function oneShotReceipt() {
  if (!oneShot) oneShot = remember(run(freshEnv({ EVEJS_TEST_GENESIS_SLICE_MS: "0" })));
  return oneShot;
}

test("a sliced start-up (clock moving between passes) builds the same world as the one-shot start-up", { skip, timeout: 600_000 }, () => {
  const reference = oneShotReceipt();
  assert.equal(reference.notReadyPasses, 0, "one-shot: built in the first pass");
  assert.equal(reference.created, true);
  // A fresh durable store makes the one-shot reference wait for the save worker: once for the population
  // fence (a queued first save, see livingFreshWorldFirstSave.test.js) and once for the
  // final persist. A fast enough save skips either. Only these two waits, each at most once and in this
  // order: any other reason (a NOT_READY spread included) or a further pass is red.
  const waits = reference.startupWaits;
  const allowedWaits = ["LIVING_UNIVERSE_STARTUP_POPULATION_PENDING", "LIVING_UNIVERSE_STARTUP_SAVE_PENDING"];
  assert.deepEqual(waits, allowedWaits.filter((name) => waits.includes(name)),
    `one-shot start-up waits: ${JSON.stringify(waits)}; ${reference.spreadLine}`);
  assert.ok(reference.actors >= 1000, `one-shot actors ${reference.actors}`);

  const sliced = remember(run(freshEnv({ EVEJS_TEST_GENESIS_SLICE_MS: "1" })));
  // RED on the old start-up: it ignores the budget and builds in pass 1.
  assert.ok(sliced.notReadyPasses >= 5, `sliced start-up spread over passes (${sliced.notReadyPasses} not-ready)`);
  assert.match(String(sliced.spreadLine), /Start-up took \d+ passes; largest slice \d+ ms/);
  assert.equal(sliced.created, true);
  assert.equal(sliced.actors, reference.actors);
  assert.equal(sliced.flights, reference.flights);
  assert.equal(sliced.digest, reference.digest, "the saved world is byte-for-byte the one-shot world");
  // Between two passes a player command did not drain the start-up (the run went
  // on for more passes after it) and the status names the start-up.
  assert.deepEqual(sliced.whileBuilding.battle, { success: false, errorMsg: "LIVING_UNIVERSE_STARTING_UP" });
  assert.equal(sliced.whileBuilding.depart, null);
  assert.match(sliced.whileBuilding.status, /^Living universe is starting up: pass 1 of about \d+, next /);
  assert.equal(sliced.whileBuilding.progress.building, true);
});

test("kill -9 mid-genesis: the next boot finishes into the same world", { skip, timeout: 600_000 }, () => {
  const reference = oneShotReceipt();
  // The killed child cannot report its store, so it is created here and handed
  // in already attested, the way the restart fixtures pass a store on.
  const { storeRoot, dataDir } = makeStore();
  stores.push(storeRoot);
  const env = { ...process.env, EVEJS_TEST_STORE_KEEP: "1", EVEJS_TEST_STORE_ISOLATED: "1",
    EVEJS_TEST_STORE_ROOT: storeRoot, EVEJS_GAMESTORE_DATA_DIR: dataDir };
  // Killed after the idempotent pre-fence writes (empire employers, the whole
  // plan) and before the population fence: nothing of the population is saved.
  run({ ...env, EVEJS_TEST_GENESIS_SLICE_MS: "1", EVEJS_TEST_GENESIS_KILL_AT: [
    "plan.coverage-audit", "native-returns", "mining-fit-metadata", "retirement-index", "roaming",
    "pilot-identities", "mining-routes", "mining-flush", "population"].join(",") }, { expectKill: true });
  const resumed = run({ ...env, EVEJS_TEST_GENESIS_SLICE_MS: "1" });
  assert.equal(resumed.actors, reference.actors);
  assert.equal(resumed.flights, reference.flights);
  assert.equal(resumed.digest, reference.digest, "the world after the kill is the one-shot world");
});

test("the plan's steps pause after every pack and between the passes, and end in the one-call plan", { skip, timeout: 300_000 }, () => {
  const crypto = require("node:crypto");
  const T = 1_700_000_000_000;
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] } });
  const options = { loreFleetRevision: 1, scoutRevision: 1 };
  const whole = api.plan.buildPopulationPlan(1000, T, options);
  const steps = api.plan.buildPopulationPlan.steps(1000, T, options);
  const labels = new Map();
  let next;
  for (next = steps.next(); !next.done; next = steps.next()) labels.set(next.value, (labels.get(next.value) || 0) + 1);
  const flights = Object.keys(whole.flights).length;
  // One pause per pack or formation minted by the faction plan (the scouts and
  // wing logistics are added after it), then one before each pass.
  assert.ok(labels.get("mint") > 100 && labels.get("mint") <= flights, `mint pauses ${labels.get("mint")} of ${flights} flights`);
  for (const pass of ["tiers", "ladder", "skills-roaming", "territories", "allocation-check", "logistics-scouts", "coverage-audit"]) {
    assert.equal(labels.get(pass), 1, pass);
  }
  const digest = (state) => crypto.createHash("sha256").update(JSON.stringify(state)).digest("hex");
  assert.equal(digest(next.value), digest(whole));
});

function makeStore() {
  const storeRoot = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "evejs-test-store-"));
  const dataDir = path.join(storeRoot, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(storeRoot, ".evejs-test-store-attestation.json"), JSON.stringify({
    schemaVersion: 1, kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js",
    storeRoot, dataDir, createdAtMs: Date.now(), pid: process.pid,
  }, null, 2));
  return { storeRoot, dataDir };
}

// R4 N1 (M6 timeline): when a slice ends inside the plan's mint loop, the mint time it spent is still marked (the
// timeline's resume() skips whatever is unmarked). Before, a start-up spread over many slices lost almost all of it.
test("a sliced start-up's genesis timing keeps the mint time of every slice (resume skips only the gaps)", { skip, timeout: 600_000 }, () => {
  const receipt = remember(run(freshEnv({ EVEJS_TEST_GENESIS_SLICE_MS: "1", EVEJS_TEST_GENESIS_TIMELINE_GAPS: "1" })));
  assert.ok(receipt.timelineGaps.resumes >= 5, `start-up spread over passes (${receipt.timelineGaps.resumes} resumes)`);
  assert.ok(receipt.timelineGaps.markedMs > 50, `the timeline marked work: ${JSON.stringify(receipt.timelineGaps)}`);
  assert.ok(receipt.timelineGaps.droppedMs <= 0.1 * receipt.timelineGaps.markedMs,
    `resume skipped ${receipt.timelineGaps.droppedMs} ms against ${receipt.timelineGaps.markedMs} ms marked: ${receipt.genesisLine}`);
  assert.match(String(receipt.genesisLine), /plan\.mint \d+ms x\d+/, "the mint phase ran in several slices and says so");
});

// L15 heap (R4 FIX-FIRST): a sliced start-up collects its garbage as it goes instead of at V8's own limit (4,098 MB heap
// and RSS +917 MiB over the one-call start-up in the TO's real 5k boots). The probe fakes a heap that grows 300 MB a reading.
test("a sliced start-up collects garbage once the heap has grown 512 MB, never in a one-call start-up", { skip, timeout: 600_000 }, () => {
  const sliced = remember(run(freshEnv({ EVEJS_TEST_GENESIS_SLICE_MS: "1", EVEJS_TEST_GENESIS_GC_PROBE: "1" })));
  assert.ok(sliced.notReadyPasses >= 5, `spread over passes (${sliced.notReadyPasses})`);
  assert.ok(sliced.gcCalls.length >= 1, "at least one collection while spread over passes");
  assert.ok(sliced.gcCalls.length <= Math.ceil(sliced.notReadyPasses / 2), `not every pass: ${sliced.gcCalls.length} for ${sliced.notReadyPasses} passes`);
  assert.ok(sliced.gcCalls.every(label => /^genesis-slice-\d+$/.test(label)), sliced.gcCalls.join());
  assert.equal(new Set(sliced.gcCalls).size, sliced.gcCalls.length, "one collection per label");
  const oneShot = remember(run(freshEnv({ EVEJS_TEST_GENESIS_SLICE_MS: "0", EVEJS_TEST_GENESIS_GC_PROBE: "1" })));
  assert.deepEqual(oneShot.gcCalls, [], "no collection when the start-up is not spread");
  assert.equal(sliced.digest, oneShot.digest, "the saved world is unchanged");
});

test("a sliced start-up skips its garbage collection while a player is in space, and says so once", { skip, timeout: 600_000 }, () => {
  const receipt = remember(run(freshEnv({ EVEJS_TEST_GENESIS_SLICE_MS: "1", EVEJS_TEST_GENESIS_GC_PROBE: "1", EVEJS_TEST_GENESIS_PLAYER: "1" })));
  assert.ok(receipt.notReadyPasses >= 5, `spread over passes (${receipt.notReadyPasses})`);
  assert.deepEqual(receipt.gcCalls, [], "no collection with a player in space");
  assert.equal(receipt.gcSkipLines.length, 1, "one line, not one per slice");
});
