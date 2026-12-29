"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData").linkWorldData();
const { createLivingBootStart } = require("../src/space/npc/ambientTraffic/livingBootStart");

// b29 perf gate A: the Living Universe start-up runs before the game listener opens
// (space/npc/ambientTraffic/livingBootStart.js, called from network/tcp/index.js), slice by slice as a sliced
// pass runs it, so no start-up unit lands in a tick. Whatever happens, the listener opens.

const NOT_READY = "LIVING_MODULE_NOT_READY";
function building(next = "stock") {
  const error = new Error(`LIVING_UNIVERSE_GENESIS_BUILDING: next ${next}`);
  error.code = NOT_READY;
  return error;
}
function harness(slices, extra = {}) {
  const calls = { slices: 0, yields: 0, waits: [], info: [], warn: [] };
  let clock = 0;
  const bootStart = createLivingBootStart({
    skipReason: () => null,
    getRuntime: () => ({
      startUpSlice() {
        const step = slices[Math.min(calls.slices, slices.length - 1)];
        calls.slices += 1;
        clock += 10;
        if (step instanceof Error) throw step;
        return step;
      },
    }),
    notReadyCode: NOT_READY,
    clock: () => clock,
    yieldTurn: async () => { calls.yields += 1; },
    wait: async (ms) => { calls.waits.push(ms); },
    settleCap: () => new Promise(() => {}),
    log: { info: (line) => calls.info.push(line), warn: (line) => calls.warn.push(line) },
    ...extra,
  });
  return { bootStart, calls };
}

test("drives the start-up slice by slice, a turn of the event loop between slices, until it is up", async () => {
  const { bootStart, calls } = harness([building(), building(), building("persist"), true]);
  const outcome = await bootStart.beforeListen();
  assert.deepEqual(outcome, { ran: true, done: true, slices: 4, persistenceSettled: true });
  assert.equal(calls.yields, 3, "one turn after every not-ready slice, none after the last");
  assert.deepEqual(calls.waits, []);
  assert.deepEqual(calls.warn, []);
  assert.equal(calls.info.length, 1);
  assert.match(calls.info[0], /AI pilots started before logins opened: 40 ms in 4 slice\(s\), largest 10 ms; boot saves settled in 0 ms\.$/);
});

test("a pending start-up is retried a second later, as the next pass would, and the count resets on progress", async () => {
  const pending = new Error("LIVING_UNIVERSE_STARTUP_POPULATION_PENDING");
  const { bootStart, calls } = harness([building(), pending, pending, building(), pending, pending, pending, true]);
  const outcome = await bootStart.beforeListen();
  assert.equal(outcome.done, true);
  assert.deepEqual(calls.waits, [1000, 1000, 1000, 1000, 1000]);
  assert.match(calls.info.at(-1), /5 retried; boot saves settled in 0 ms\.$/);
  assert.deepEqual(calls.warn, []);
});

test("an error that keeps failing falls back to the passes after three retries in a row; it never rejects", async () => {
  const { bootStart, calls } = harness([building(), new Error("PILOT_GENESIS_GRANT_COLLISION")]);
  const outcome = await bootStart.beforeListen();
  assert.equal(outcome.ran, true);
  assert.equal(outcome.done, false);
  assert.equal(outcome.error, "PILOT_GENESIS_GRANT_COLLISION");
  assert.equal(calls.slices, 5, "the first try and three retries after the building slice");
  assert.deepEqual(calls.waits, [1000, 1000, 1000]);
  assert.equal(calls.warn.length, 1);
  assert.match(calls.warn[0], /^\[LivingUniverse\] Start-up before logins stopped \(PILOT_GENESIS_GRANT_COLLISION\) after .*; logins open now and the first passes finish it\.$/);
});

test("a not-ready error that is not the slice boundary is not taken for one", async () => {
  const other = new Error("LIVING_ECONOMY_NOT_LOADED");
  other.code = NOT_READY;
  const { bootStart, calls } = harness([other]);
  const outcome = await bootStart.beforeListen();
  assert.equal(outcome.done, false);
  assert.equal(calls.yields, 0);
  assert.equal(calls.waits.length, 3);
});

test("a runtime that cannot be built, or a start-up that returns unfinished, falls back without throwing", async () => {
  const broken = harness([true], { getRuntime: () => { throw new Error("MODULE_NOT_FOUND"); } });
  assert.deepEqual(await broken.bootStart.beforeListen(), { ran: true, done: false, slices: 0, error: "MODULE_NOT_FOUND" });
  const unfinished = harness([false]);
  const outcome = await unfinished.bootStart.beforeListen();
  assert.equal(outcome.done, false);
  assert.equal(outcome.error, "start-up returned without finishing");
});

test("a start-up that is still building at the wall-time cap falls back and the listener opens (R7)", async () => {
  const { bootStart, calls } = harness([building()], { maxMs: 100 });
  const outcome = await bootStart.beforeListen();
  assert.equal(outcome.done, false);
  assert.equal(outcome.error, "not up after 100 ms");
  assert.equal(calls.slices, 10, "slices until the cap, not MAXIMUM_SLICES");
  assert.match(calls.warn[0], /Start-up before logins stopped \(not up after 100 ms\) after 100 ms in 10 slice\(s\)/);
});

test("the boot saves are awaited; cap and failure allow listening but never claim durable readiness", async () => {
  let resolveSaves;
  const order = [];
  const awaited = harness([true], { settleSaves: () => new Promise((resolve) => { order.push("settling"); resolveSaves = resolve; }) });
  const pending = awaited.bootStart.beforeListen().then((outcome) => { order.push("listen"); return outcome; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["settling"], "the listener waits for the saves");
  resolveSaves();
  assert.equal((await pending).done, true);
  assert.deepEqual(order, ["settling", "listen"]);
  assert.match(awaited.calls.info[0], /; boot saves settled in 0 ms\.$/);

  const capped = harness([true], { settleSaves: () => new Promise(() => {}), settleCap: async () => {} });
  assert.equal((await capped.bootStart.beforeListen()).done, false);
  assert.match(capped.calls.info[0], /; boot saves still writing after 0 ms\.$/);

  const failing = harness([true], { settleSaves: () => { throw new Error("NO_STORE"); } });
  assert.equal((await failing.bootStart.beforeListen()).done, false);
  assert.match(failing.calls.info[0], /; boot saves not awaited \(NO_STORE\)\.$/);
  const refused = harness([true], { settleSaves: async () => [{ success: false }] });
  const outcome = await refused.bootStart.beforeListen();
  assert.equal(outcome.done, false);
  assert.equal(outcome.persistenceSettled, false);
  const pendingFlush = harness([true], { settleSaves: async () => ({ success: true, pendingDirty: true }) });
  assert.equal((await pendingFlush.bootStart.beforeListen()).persistenceSettled, false);
});

// Issue 16: the boot warm's WIRING, not the warm itself. The perf row calls
// warmNpcSpawnCatalogs() directly, so it stayed green while the boot hook threw
// MODULE_NOT_FOUND and the warm never ran in a real boot (RV-perf16 finding 1).
// These rows drive the real forProcess(): the modules it requires are faked at
// their resolved paths, and the warm is faked at the path the product resolves,
// so a wrong relative path fails here exactly as it failed at boot.
const bootCapture = { info: [], warn: [], order: [] };
function withFakeModules(fakes) {
  const saved = [];
  for (const [id, exports] of Object.entries(fakes)) {
    const resolved = require.resolve(id);
    saved.push([resolved, require.cache[resolved]]);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  }
  return () => {
    for (const [resolved, previous] of saved) {
      if (previous) require.cache[resolved] = previous;
      else delete require.cache[resolved];
    }
  };
}
function installBootFakes(warmNpcSpawnCatalogs) {
  const order = bootCapture.order;
  const runtime = {
    startUpSlice() {
      order.push("up");
      return true;
    },
  };
  return withFakeModules({
    "../src/config": {},
    "../src/config/subsystemGates": { isEnabled: () => true },
    "../src/space/runtime/runtimeModuleBoundary": { OWNS_WORLD_SIMULATION: true },
    "../src/space/npc/ambientTraffic/livingUniverseRuntime": {
      getDefaultLivingUniverseRuntime: () => runtime,
    },
    "../src/space/npc/npcSpawnCatalogWarm": { warmNpcSpawnCatalogs },
    "../src/gameStore": {
      waitForTableFlush: async () => {
        order.push("settle");
      },
    },
    "../src/utils/logger": {
      info: (line) => bootCapture.info.push(line),
      warn: (line) => bootCapture.warn.push(line),
    },
  });
}
function clearBootCapture() {
  bootCapture.info.length = 0;
  bootCapture.warn.length = 0;
  bootCapture.order.length = 0;
}

test("the boot warm is called through forProcess() after the population is up and before logins open (Issue 16)", async () => {
  const savedSwitch = process.env.EVEJS_LIVING_UNIVERSE_BOOT_START;
  delete process.env.EVEJS_LIVING_UNIVERSE_BOOT_START;
  clearBootCapture();
  const restore = installBootFakes(() => {
    bootCapture.order.push("warm");
    return { totalMs: 1 };
  });
  try {
    const outcome = await require("../src/space/npc/ambientTraffic/livingBootStart").forProcess().beforeListen();
    assert.deepEqual(outcome, { ran: true, done: true, slices: 1, persistenceSettled: true });
    assert.equal(bootCapture.order[0], "up", bootCapture.order.join(","));
    assert.equal(bootCapture.order[1], "warm", `the warm runs after the population is up: ${bootCapture.order.join(",")}`);
    assert.ok(bootCapture.order.length >= 3 && bootCapture.order.slice(2).every((step) => step === "settle"),
      `the warm runs before the boot saves settle, and so before the listener opens: ${bootCapture.order.join(",")}`);
    assert.deepEqual(bootCapture.warn, [], "the product hook ran the warm without a warn");
    assert.equal(bootCapture.info.length, 1);
    assert.match(bootCapture.info[0], /AI pilots started before logins opened: \d+ ms in 1 slice\(s\)/);
  } finally {
    restore();
    if (savedSwitch === undefined) delete process.env.EVEJS_LIVING_UNIVERSE_BOOT_START;
    else process.env.EVEJS_LIVING_UNIVERSE_BOOT_START = savedSwitch;
  }
});

test("a throwing boot warm is logged once and logins still open, through forProcess() (Issue 16)", async () => {
  const savedSwitch = process.env.EVEJS_LIVING_UNIVERSE_BOOT_START;
  delete process.env.EVEJS_LIVING_UNIVERSE_BOOT_START;
  clearBootCapture();
  const restore = installBootFakes(() => {
    bootCapture.order.push("warm");
    throw new Error("NO_CATALOG");
  });
  try {
    const outcome = await require("../src/space/npc/ambientTraffic/livingBootStart").forProcess().beforeListen();
    assert.equal(outcome.done, true, "a failed warm never stops logins");
    const warmWarnings = bootCapture.warn.filter((line) => /NPC spawn catalog warm failed/.test(line));
    assert.equal(warmWarnings.length, 1, bootCapture.warn.join("\n"));
    assert.match(warmWarnings[0], /NO_CATALOG/);
    assert.equal(bootCapture.info.length, 1, "logins still open");
    assert.match(bootCapture.info[0], /AI pilots started before logins opened/);
  } finally {
    restore();
    if (savedSwitch === undefined) delete process.env.EVEJS_LIVING_UNIVERSE_BOOT_START;
    else process.env.EVEJS_LIVING_UNIVERSE_BOOT_START = savedSwitch;
  }
});

test("every module livingBootStart requires resolves from its own directory (Issue 16: the warm path)", () => {
  const sourcePath = path.join(__dirname, "../src/space/npc/ambientTraffic/livingBootStart.js");
  const source = fs.readFileSync(sourcePath, "utf8");
  const sourceDir = path.dirname(sourcePath);
  const specs = [...source.matchAll(/require\(path\.join\(__dirname, "([^"]+)"\)\)/g)].map((match) => match[1]);
  assert.ok(specs.length >= 8, `requires found: ${specs.join(", ")}`);
  const warmSpec = specs.find((spec) => path.basename(spec) === "npcSpawnCatalogWarm");
  assert.ok(warmSpec, `livingBootStart still requires the warm module: ${specs.join(", ")}`);
  assert.equal(require.resolve(path.join(sourceDir, warmSpec)),
    path.join(__dirname, "../src/space/npc/npcSpawnCatalogWarm.js"),
    "the warm require points at space/npc/npcSpawnCatalogWarm.js, not a same-named file in ambientTraffic/");
  for (const spec of specs) {
    assert.doesNotThrow(() => require.resolve(path.join(sourceDir, spec)),
      `require(path.join(__dirname, ${JSON.stringify(spec)})) resolves (a boot must not throw MODULE_NOT_FOUND)`);
  }
});

test("skipped (Living Universe off, not the simulation owner, the env switch): the runtime is never touched", async () => {
  for (const reason of ["off", "not the simulation owner", "EVEJS_LIVING_UNIVERSE_BOOT_START=0"]) {
    const { bootStart, calls } = harness([true], { skipReason: () => reason });
    assert.deepEqual(await bootStart.beforeListen(), { ran: false, reason });
    assert.equal(calls.slices, 0);
  }
  const throwing = harness([true], { skipReason: () => { throw new Error("config"); } });
  assert.deepEqual(await throwing.bootStart.beforeListen(), { ran: false, reason: "gate check failed: config" });
});

test("the module's own beforeListen resolves when the env switch is off", async () => {
  const saved = process.env.EVEJS_LIVING_UNIVERSE_BOOT_START;
  process.env.EVEJS_LIVING_UNIVERSE_BOOT_START = "0";
  try {
    const outcome = await require("../src/space/npc/ambientTraffic/livingBootStart").beforeListen();
    assert.deepEqual(outcome, { ran: false, reason: "EVEJS_LIVING_UNIVERSE_BOOT_START=0" });
  } finally {
    if (saved === undefined) delete process.env.EVEJS_LIVING_UNIVERSE_BOOT_START;
    else process.env.EVEJS_LIVING_UNIVERSE_BOOT_START = saved;
  }
});

test("the game listener opens only after the boot start (the anchored line in network/tcp/index.js)", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/network/tcp/index.js"), "utf8");
  assert.match(source, /livingBootStart"\)\)\.beforeListen\(\)\r?\n\s*\.then\(outcome => \{\s*bootOutcome = outcome;\s*server\.listen\(config\.serverPort, config\.gameServerBindHost\);\s*\}\)\.catch\(onStartupError\);/);
  assert.equal((source.match(/server\.listen\(/g) || []).length, 1, "the only listen call");
  const listener = source.slice(source.indexOf("const onListening ="));
  assert.ok(listener.indexOf("publishAfterBind(") < listener.indexOf("spaceRuntime.startTicking()"), "receipt publication runs after bind and before ticking");
  assert.match(listener, /listenerBound: server.listening/);
});

// A start that is only slow (27 Dec 2026): the outcome says so and carries the wait the update check needs.
test("only the time cap and saves still writing are 'slow'; an error, an unfinished or refused start-up is not", async () => {
  const capped = harness([building()], { maxMs: 100 });
  const late = await capped.bootStart.beforeListen();
  assert.equal(late.slow, true);
  assert.equal(typeof late.whenUp, "function");
  const writing = harness([true], { settleSaves: () => new Promise(() => {}), settleCap: async () => {} });
  const saving = await writing.bootStart.beforeListen();
  assert.deepEqual([saving.done, saving.slow, typeof saving.whenUp], [false, true, "function"]);
  for (const [name, built] of [
    ["kept failing", harness([new Error("PILOT_GENESIS_GRANT_COLLISION")])],
    ["unfinished", harness([false])],
    ["no runtime", harness([true], { getRuntime: () => { throw new Error("MODULE_NOT_FOUND"); } })],
    ["save refused", harness([true], { settleSaves: async () => [{ success: false }] })],
    ["save failed", harness([true], { settleSaves: () => { throw new Error("NO_STORE"); } })],
    ["up", harness([true])],
  ]) {
    const outcome = await built.bootStart.beforeListen();
    assert.deepEqual([outcome.slow, outcome.whenUp], [undefined, undefined], name);
  }
});

function waiting(states, { saves = ["saved"], blocked = () => [], ...extra } = {}) {
  const calls = { states: 0, saves: 0, idles: [] };
  const built = harness([true], {
    getRuntime: () => ({ getBootStartState: () => states[Math.min(calls.states++, states.length - 1)] }),
    durableSaves: async () => {
      const step = saves[Math.min(calls.saves++, saves.length - 1)];
      if (step === "saved") return [{ success: true }, { success: true }];
      if (step === "busy") return [{ success: true }, { success: false, errorMsg: "FLUSH_ERROR", busy: true, timedOut: true }];
      if (step === "held") return [{ success: false, errorMsg: "TABLE_FLUSH_HELD" }, { success: true }];
      if (step === "retried") return [{ success: false, errorMsg: "FLUSH_ERROR", busy: true }, { success: true }];
      return [{ success: false, errorMsg: step }, { success: true }];
    },
    blockedSaves: blocked,
    idle: async (ms) => { calls.idles.push(ms); if (calls.idles.length > 50) throw new Error("waits without end"); },
    ...extra,
  });
  return { whenUp: built.bootStart.whenUp, calls };
}
const notUp = { up: false, failedInRow: 0, error: null };
const up = { up: true, failedInRow: 0, error: null };

test("whenUp waits a second at a time until the passes have finished the start-up and its saves are durable", async () => {
  const slow = waiting([notUp, notUp, up], { saves: ["busy", "held", "saved"] });
  assert.deepEqual(await slow.whenUp(), { ran: true, done: true, persistenceSettled: true });
  assert.equal(slow.calls.saves, 3, "a save still writing is asked again");
  assert.deepEqual(slow.calls.idles, [1000, 1000, 1000, 1000, 1000]);
});

test("whenUp says what it is waiting for: the start, a save still being written, a save refused for now", async () => {
  const told = [];
  const slow = waiting([notUp, up], { saves: ["busy", "held", "retried", "saved"] });
  assert.equal((await slow.whenUp(undefined, (reason) => told.push(reason))).done, true);
  assert.deepEqual(told, ["start", "writing", "writing", "refused"]);
});

test("whenUp: more than three failed passes in a row is a start error, as before logins; three are not", async () => {
  const retried = waiting([{ up: false, failedInRow: 3, error: "LIVING_UNIVERSE_STARTUP_RETURNS_PENDING" }, up]);
  assert.equal((await retried.whenUp()).done, true);
  const broken = waiting([{ up: false, failedInRow: 4, error: "PILOT_GENESIS_GRANT_COLLISION" }]);
  assert.deepEqual(await broken.whenUp(), { ran: true, done: false, error: "PILOT_GENESIS_GRANT_COLLISION" });
});

test("whenUp: a refused save is a fault, up or not; a stopped game ends the wait without an answer", async () => {
  const held = waiting([notUp], { blocked: () => ["npcRuntimeState"] });
  assert.deepEqual(await held.whenUp(), { ran: true, done: false, error: "the save of npcRuntimeState was refused" });
  const failed = waiting([up], { saves: ["FLUSH_ERROR"] });
  assert.deepEqual(await failed.whenUp(), { ran: true, done: false, persistenceSettled: false, error: "boot save flush refused (FLUSH_ERROR)" });
  const stopped = waiting([notUp]);
  assert.equal(await stopped.whenUp(() => stopped.calls.idles.length >= 2), null);
  assert.equal(stopped.calls.idles.length, 2);
});

test("whenUp through forProcess(): the real runtime state, the real store's durable fence on both boot tables and its refused list", async () => {
  const asked = [];
  let refused = ["someOtherTable"];
  const restore = withFakeModules({
    "../src/space/npc/ambientTraffic/livingUniverseRuntime": { getDefaultLivingUniverseRuntime: () => ({ getBootStartState: () => up }) },
    "../src/gameStore": { flushTableDurable: async (table) => { asked.push(table); return { success: true }; }, getBlockedTables: () => refused },
    "../src/utils/logger": { info() {}, warn() {} },
  });
  try {
    const product = require("../src/space/npc/ambientTraffic/livingBootStart").forProcess();
    assert.deepEqual(await product.whenUp(), { ran: true, done: true, persistenceSettled: true });
    assert.deepEqual(asked.sort(), ["livingCorporationStock", "npcRuntimeState"]);
    refused = ["livingCorporationStock"];
    assert.match((await product.whenUp()).error, /the save of livingCorporationStock was refused/);
  } finally { restore(); }
});

test("whenUp and the update check use what the real store offers: a durable fence that answers under later writes, and the refused list", async () => {
  const database = require("../src/gameStore");
  const repository = require("../src/modApi").tableRepository.createTableRepository("in-space", { strict: true });
  assert.deepEqual(database.getBlockedTables(), []);
  assert.equal(repository.write("npcRuntimeState", "/slowStartProbe", { at: 1 }).success, true);
  const writing = setInterval(() => repository.write("npcRuntimeState", "/slowStartProbe", { at: Date.now() }), 5);
  try {
    const saved = await repository.flushTableDurable("npcRuntimeState");
    assert.equal(saved.success, true, JSON.stringify(saved));
    const { whenUp } = require("../src/space/npc/ambientTraffic/livingBootStart").forProcess();
    const restore = withFakeModules({ "../src/space/npc/ambientTraffic/livingUniverseRuntime": { getDefaultLivingUniverseRuntime: () => ({ getBootStartState: () => up }) } });
    try { assert.deepEqual(await whenUp(), { ran: true, done: true, persistenceSettled: true }); } finally { restore(); }
  } finally { clearInterval(writing); }
});

// The real start-up, through tests/fixtures/livingGenesisSlicedRun.js (one process per world).
const skip = reference.available ? false : reference.reason;
const fixture = path.join(__dirname, "fixtures/livingGenesisSlicedRun.js");
function freshEnv(extra = {}) {
  const env = { ...process.env, EVEJS_TEST_STORE_KEEP: "1", EVEJS_TEST_STORE_ISOLATED: "0", ...extra };
  delete env.EVEJS_TEST_STORE_ROOT;
  delete env.EVEJS_GAMESTORE_DATA_DIR;
  return env;
}
const stores = [];
function run(env) {
  const result = spawnSync(process.execPath, ["--max-old-space-size=1536", fixture],
    { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const receipt = JSON.parse(result.stdout.trim().split("\n").findLast((text) => text.startsWith("{")));
  if (receipt.storeRoot) stores.push(receipt.storeRoot);
  return receipt;
}
test.after(() => {
  for (const storeRoot of stores) fs.rmSync(storeRoot, { recursive: true, force: true });
});

test("before the listener: the world is up before the first pass, the same world as the one-shot start-up, and the slices still collect garbage", { skip, timeout: 600_000 }, () => {
  const oneShot = run(freshEnv({ EVEJS_TEST_GENESIS_SLICE_MS: "0" }));
  assert.equal(oneShot.created, true);
  const gated = run(freshEnv({ EVEJS_TEST_GENESIS_SLICE_MS: "1", EVEJS_TEST_GENESIS_DRIVER: "boot-start",
    EVEJS_TEST_GENESIS_GC_PROBE: "1" }));
  // RED on a runtime without startUpSlice: the boot start falls back and the passes build the world.
  assert.equal(gated.bootStart.result.done, true, JSON.stringify(gated.bootStart));
  assert.ok(gated.bootStart.result.slices >= 5, `spread over slices (${gated.bootStart.result.slices})`);
  assert.equal(gated.notReadyPasses, 0, "the first pass found the world already up");
  assert.ok(gated.bootStart.lines.some((line) => /AI pilots started before logins opened: \d+ ms in \d+ slice\(s\)/.test(line)),
    gated.bootStart.lines.join("\n"));
  assert.match(String(gated.spreadLine), /Start-up took \d+ passes; largest slice \d+ ms/);
  assert.equal(gated.created, true);
  assert.equal(gated.actors, oneShot.actors);
  assert.equal(gated.flights, oneShot.flights);
  assert.equal(gated.digest, oneShot.digest, "the saved world is byte-for-byte the one-shot world");
  // F1 (R7 MUST): logins open only after completeStartup returned with its fences. The done line that lets
  // the listener open comes after completeStartup's last lines, and nothing of the start-up is logged after it.
  const { order } = gated.bootStart;
  assert.ok(order.actors >= 0 && order.genesis > order.actors && order.done > order.genesis, JSON.stringify(order));
  assert.equal(order.done, order.lines - 1, "the done line is the start-up's last line");
  // MUST 1 (coordinator): the L15 garbage check runs between the slices, as in a sliced pass.
  assert.ok(gated.gcCalls.length >= 1, "at least one start-up collection between slices");
  assert.ok(gated.gcCalls.every((label) => /^genesis-slice-\d+$/.test(label)), gated.gcCalls.join());

  // A restart of that world through the boot start: up before the first pass again, and a re-planned (not
  // recovered) start-up names the gate condition it failed (exact-gate step 1; log only).
  const restart = run({ ...process.env, EVEJS_TEST_STORE_KEEP: "1", EVEJS_TEST_STORE_ISOLATED: "1",
    EVEJS_TEST_STORE_ROOT: gated.storeRoot, EVEJS_GAMESTORE_DATA_DIR: gated.dataDir,
    EVEJS_TEST_GENESIS_SLICE_MS: "1", EVEJS_TEST_GENESIS_DRIVER: "boot-start" });
  assert.equal(restart.bootStart.result.done, true, JSON.stringify(restart.bootStart));
  assert.equal(restart.notReadyPasses, 0);
  assert.equal(restart.created, false, "the saved world was used");
  assert.equal(restart.actors, gated.actors);
  assert.equal(restart.recovered, true);
  // ('Recovered N persistent actors' is logged for both paths; 'population reconciled' only when re-planned.)
  if (!restart.reconciled) assert.equal(restart.replanLine, null, "recovered as is: nothing to explain");
  else assert.match(String(restart.replanLine), /re-planned, not recovered as is: (?!no gate condition failed)\S/);
});

test("the runtime counts failed start-up passes in a row, not slices or waits, and says when it is up (whenUp reads this)", { skip, timeout: 600_000 }, () => {
  const probe = run(freshEnv({ EVEJS_TEST_GENESIS_SLICE_MS: "1", EVEJS_TEST_GENESIS_DRIVER: "start-state", EVEJS_TEST_GENESIS_MINING_FAILS: "5" }));
  assert.deepEqual(probe.failed.map((state) => state.failedInRow), [1, 2, 3, 4, 5], JSON.stringify(probe.failed));
  assert.ok(probe.failed.every((state) => state.up === false && /LIVING_UNIVERSE_STARTUP_MINING_PENDING/.test(state.error)), JSON.stringify(probe.failed));
  assert.ok(probe.built > 0, "slices were run");
  assert.equal(probe.otherMaximum, 0, "a slice boundary or a wait for the save worker is no failure");
  assert.deepEqual(probe.end, { up: true, failedInRow: 0, error: null });
});
