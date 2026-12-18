"use strict";

// #359: the first NPC fight must not load the Abyssal runtime.
//
// Every NPC weapon snapshot asks the Abyssal weather policy for location
// modifiers (npcEquipment.getScopedNpcLocationModifierSources ->
// require("../../abyssal").weatherPolicy). That getter is cold by design, and the
// first call builds the whole Abyssal runtime: catalogues, filament definitions,
// encounter tables -- ~570 ms of one NPC think, measured on the first Merlin of
// the b21 logi fight harness (internal-docs MEASURE-sprint-359-20261110).
//
// A real server never pays that in a fight, because boot loads the runtime
// first: registerServices requires every *Service.js under src/services, one of
// which is the abyssalMgr registration shim, and the shim's transport requires
// the runtime at module top. Living Universe starts after that. These rows pin
// the three links of that chain, so a boot-order change or a lazier shim cannot
// move the half-second stall back into the first fight without a red test.
require("./helpers/isolatedGameStore");
const reference = require("./helpers/referenceData").linkReferenceData();
// Loading the shim builds the Abyssal catalogues, which author NPC hulls by item
// name; without the generated reference data (CI) that throws before the check.
const referenceSkip = reference.available ? false : reference.reason;

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SERVER = path.join(__dirname, "..");
const SRC = path.join(SERVER, "src");
const SHIM = path.join(SRC, "services", "activity", "abyssalMgrService.js");
const FACADE = path.join(SRC, "abyssal", "runtime", "abyssalRuntimeFacade.js");
const RUNTIME = path.join(SRC, "abyssal", "runtime", "abyssalManagerRuntime.js");

test("#359 boot: the core service loader discovers the abyssalMgr registration shim", () => {
  const { loadCoreServices } = require("../src/coreServiceLoader");
  const seen = [];
  const quiet = { debug() {}, warn() {}, err() {}, success() {}, spacer() {}, line() {}, criticalAlert() {} };
  // Discovery only: the stub loads nothing, so no service is built here.
  loadCoreServices(path.join(SRC, "services"), { lookup: () => null, register() {} }, {
    loadModule: (fullPath) => { seen.push(path.resolve(fullPath)); return {}; },
    log: quiet,
  });
  assert.ok(seen.includes(SHIM), "registerServices requires services/activity/abyssalMgrService.js at boot");
});

test("#359 boot: game services register before Living Universe's secondary services start", () => {
  const source = fs.readFileSync(path.join(SERVER, "bootstrap.js"), "utf8");
  const register = source.indexOf("registerServices(serviceManager);");
  const secondary = source.indexOf("loadSecondaryServices(secondaryServicesDir");
  assert.ok(register > 0 && secondary > 0, "both boot calls are present");
  assert.ok(register < secondary, "the Abyssal runtime is loaded before any LU NPC can think");
});

test("#359 boot: the shim loads the Abyssal runtime, so the NPC weather lookup loads none of it", { skip: referenceSkip }, () => {
  assert.equal(require.cache[FACADE], undefined, "nothing in this process loaded the runtime before the shim");
  require(SHIM);
  assert.ok(require.cache[FACADE], "requiring the shim loads abyssalRuntimeFacade");
  assert.ok(require.cache[RUNTIME], "requiring the shim loads abyssalManagerRuntime");
  // What the first NPC weapon snapshot does after boot: only the thin policy
  // facade may be new; the runtime and its catalogues are already built.
  const before = new Set(Object.keys(require.cache));
  const weather = require("../src/abyssal").weatherPolicy;
  assert.equal(typeof weather.collectAbyssalLocationModifierSourcesForEntity, "function");
  const loaded = Object.keys(require.cache).filter((key) => !before.has(key)).map((key) => path.relative(SRC, key));
  assert.deepEqual(loaded.filter((rel) => !rel.startsWith(path.join("abyssal", "policy") + path.sep)), [],
    `the NPC path loaded only policy files after boot, got ${JSON.stringify(loaded)}`);
});
