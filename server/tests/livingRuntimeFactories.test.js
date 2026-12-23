"use strict";

// The two big Living Universe runtimes, built as instances rather than borrowed as singletons.
//
// Both files held their world in module-scope `let` bindings -- 21 in the economy runtime, 26 in
// the universe one -- so the only way to test either was to reach through `_testing`, mutate the
// one instance the process had, and put it back afterwards. Two tests could not describe two
// different economies, and a test that forgot to put it back broke the next file to run.
//
// So the property under test here is the one the conversion bought: **two instances do not see
// each other**. Everything else in this file exists to keep that true -- the seams that make an
// instance worth building, the singleton production still gets, and the two ways the export
// surface can silently drift away from the factory behind it.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const world = require("./helpers/livingWorld");

const ambient = path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic");
const economyPath = path.join(ambient, "livingEconomyRuntime.js");
const universePath = path.join(ambient, "livingUniverseRuntime.js");
const economy = require(economyPath);
const universe = require(universePath);

test("two economies do not see each other's state", () => {
  const first = economy.createLivingEconomyRuntime();
  const second = economy.createLivingEconomyRuntime();
  assert.notEqual(first, second);

  first._testing.setRuntimeStateForTest({ createdAtMs: 0 });

  assert.ok(first._testing.getRuntimeState(), "the runtime we installed state into should have it");
  assert.equal(
    second._testing.getRuntimeState(),
    null,
    "the other instance must still be empty -- if this fails the state is process-wide again",
  );
});

test("two universes do not see each other's state", () => {
  const first = universe.createLivingUniverseRuntime();
  const second = universe.createLivingUniverseRuntime();
  assert.notEqual(first, second);

  // Through the shared fixture helper, aimed at an instance rather than the singleton -- the
  // capability the conversion added, exercised the way a real test would use it.
  world.installUniverse({ runtime: first, actors: [world.actor("probe-1")] });

  assert.ok(first.inspect.getActorByID("probe-1"), "the world we built should hold its own pilot");
  assert.equal(
    second.inspect.getActorByID("probe-1"),
    null,
    "the other universe must not have it -- if this fails the state is process-wide again",
  );
  assert.equal(
    universe.getDefaultLivingUniverseRuntime().inspect.getActorByID("probe-1"),
    null,
    "and neither must the singleton production runs on",
  );
});

test("an economy takes the config it is handed, not the process's", () => {
  // A clamp reader is the cheapest observable config read.
  const seven = economy.createLivingEconomyRuntime({ config: { livingEconomyMaxRepricesPerPulse: 7 } });
  const three = economy.createLivingEconomyRuntime({ config: { livingEconomyMaxRepricesPerPulse: 3 } });

  assert.equal(seven._testing.clampReaders.maxRepricesPerPulse(), 7);
  assert.equal(three._testing.clampReaders.maxRepricesPerPulse(), 3);
});

test("an injected collaborator is the one that gets called", () => {
  // The stand-in throws rather than returning a value: a seam that is quietly ignored fails this
  // by *not* throwing, which is the failure worth catching.
  const boom = new Error("the injected bridge was reached");
  const runtime = economy.createLivingEconomyRuntime({
    config: { xEveEnabled: true },
    xEveEventBridge: {
      getStatus() {
        throw boom;
      },
    },
  });
  assert.throws(() => runtime.isEventProductionPaused(), /the injected bridge was reached/);

  const paused = economy.createLivingEconomyRuntime({
    xEveEventBridge: { getStatus: () => ({ productionPaused: true }) },
  });
  assert.equal(paused.isEventProductionPaused(), true, "a paused bridge must pause event production");
});

test("building an economy does not load the 454 modules behind reprocessing", () => {
  // services/reprocessing was a top-level require until 2026-08-29 and was measured at 454 of
  // the 477 modules this file pulls in. The factory must not have quietly undone that: a seam
  // with a lazy default is only lazy if nobody touches it on the way in.
  const marker = path.join("services", "reprocessing", "index.js");
  const loadedBefore = Object.keys(require.cache).some((key) => key.includes(marker));
  economy.createLivingEconomyRuntime();
  const loadedAfter = Object.keys(require.cache).some((key) => key.includes(marker));
  assert.equal(loadedBefore, false, "nothing in this file should have loaded reprocessing yet");
  assert.equal(loadedAfter, false, "creating a runtime must not load it either");
});

test("the singleton is one instance, and the module's exports are served off it", () => {
  for (const [name, module_, factoryKey, singletonKey] of [
    ["economy", economy, "createLivingEconomyRuntime", "getDefaultLivingEconomyRuntime"],
    ["universe", universe, "createLivingUniverseRuntime", "getDefaultLivingUniverseRuntime"],
  ]) {
    const first = module_[singletonKey]();
    assert.equal(first, module_[singletonKey](), `${name}: the default must be one instance`);
    assert.notEqual(
      first,
      module_[factoryKey](),
      `${name}: the factory must build a new one, not hand back the default`,
    );
  }
  // Production reads these off the module object, never off an instance, so the delegation is
  // the part that has to keep working.
  assert.equal(economy.tick, economy.getDefaultLivingEconomyRuntime().tick);
  assert.equal(universe.runPass, universe.getDefaultLivingUniverseRuntime().runPass);
});

test("delegation carries constants and nested objects as themselves, not as functions", () => {
  // A wrapper function would have turned all three of these into functions, and the failure
  // would have surfaced as `PHASE is not iterable` somewhere far away.
  assert.equal(typeof economy.CATALOG_REVISION, "number");
  assert.equal(typeof universe.OPERATOR_KIND, "string");
  assert.equal(typeof universe.PHASE, "object");
  assert.equal(typeof universe.pass, "object");
  assert.equal(typeof universe.machines, "object");
});

test("every name the factory returns is exported, and every export is a name it returns", () => {
  // The two halves drift in opposite directions and both are silent. A member added to the
  // return object and not to DELEGATED is invisible to every caller; a name left in DELEGATED
  // after the return member goes is an export that reads `undefined`.
  for (const [name, module_, instance] of [
    ["economy", economy, economy.createLivingEconomyRuntime()],
    ["universe", universe, universe.createLivingUniverseRuntime()],
  ]) {
    const exported = new Set(Object.keys(module_));
    exported.delete("createLivingEconomyRuntime");
    exported.delete("getDefaultLivingEconomyRuntime");
    exported.delete("createLivingUniverseRuntime");
    exported.delete("getDefaultLivingUniverseRuntime");

    const returned = new Set(Object.keys(instance));
    for (const key of returned) {
      assert.ok(exported.has(key), `${name}: ${key} is returned by the factory but not exported`);
    }
    for (const key of exported) {
      assert.ok(returned.has(key), `${name}: ${key} is exported but the factory never returns it`);
    }
  }
});

test("nothing reintroduced a module-scope `let` outside the factory", () => {
  // This is the regression that undoes the whole conversion, and it undoes it quietly: one
  // `let cache = null;` at column 0 is shared by every instance again, and no behavioural test
  // notices until two of them disagree. Column 0 is the check, because inside the factory the
  // body is indented.
  for (const [name, file] of [["economy", economyPath], ["universe", universePath]]) {
    const source = fs.readFileSync(file, "utf8");
    const offenders = source
      .split(/\r?\n/)
      .map((line, index) => ({ line, number: index + 1 }))
      .filter(({ line }) => /^let /.test(line))
      // The singleton holder the delegation needs, and the only one allowed.
      .filter(({ line }) => !/^let defaultRuntime = null;$/.test(line));
    assert.deepEqual(
      offenders.map((o) => `${o.number}: ${o.line}`),
      [],
      `${name}: module-scope state is back; it belongs inside the factory`,
    );
  }
});
