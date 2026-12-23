"use strict";

// The X-Eve kernel has no switch (1.0.2), and its event bridge pauses the economy while no kernel
// is running. A test that does not start one gets this stand-in: healthy, and takes every event.
// testEnv installs it unless the file asks for the real kernel with `xEve: true`.

const Module = require("node:module");
const path = require("node:path");

const BRIDGE = path.resolve(__dirname, "../../src/services/xEve/xEveEventBridge.js");
const runtime = {
  registerDurabilityPrerequisite: () => ({ success: true }),
  unregisterDurabilityPrerequisite: () => ({ success: true }),
  maintainPersistence: () => ({ success: true }),
};
const kernel = {
  getDefaultRuntime: () => runtime,
  getSnapshot: () => ({ started: true, scheduler: { runtimeStarted: true, persistenceHealthy: true,
    persistenceError: null, lastDurableHandoffAtMs: 1, metrics: { durabilityHandoffSuccesses: 1 } } }),
  ingestEvent: () => ({ success: true, replayed: false, data: {} }),
  flushDurably: () => ({ success: true }),
  recoverPersistence: () => ({ success: true }),
};

// A test that swaps in another made-up world keeps the previous world's source journal in its scratch
// store. No test without the kernel asked about that, so the journal starts over with the new world.
const STATE = path.resolve(__dirname, "../../src/space/npc/ambientTraffic/livingEconomyState.js");
function restartJournalForSwappedWorld(stateStore) {
  const append = stateStore.appendSourceEvent;
  stateStore.appendSourceEvent = function appendForTest(...args) {
    const result = append.apply(this, args);
    if (!/^LIVING_ECONOMY_SOURCE_(EPOCH|COUNTER)_REGRESSION$/.test(result?.errorMsg || "")) return result;
    const database = require("../../src/gameStore");
    for (const row of ["/meta", "/eventsByID"]) database.remove("livingEconomyEventJournal", row);
    return append.apply(this, args);
  };
}

let installed = false;
module.exports = function installIdleXEveKernel() {
  if (installed) return;
  installed = true;
  const load = Module._load;
  Module._load = function loadWithIdleKernel(request, parent, isMain) {
    const bridge = request.endsWith("xEveEventBridge") && !require.cache[BRIDGE];
    const state = request.endsWith("livingEconomyState") && !require.cache[STATE];
    const exported = load.call(this, request, parent, isMain);
    if (bridge && require.cache[BRIDGE]?.exports === exported) exported._testing.setRuntimeModule(kernel);
    if (state && require.cache[STATE]?.exports === exported) restartJournalForSwappedWorld(exported);
    return exported;
  };
};
