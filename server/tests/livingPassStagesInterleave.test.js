"use strict";
// L5 (b29 perf), Reviewer 2 pre-read point 3: with the pass spread over ticks, the
// rest of the server runs between two stages of one pass. The stages hand each
// other no hulls or flight lists -- each one re-reads the state and the scenes --
// so a hull destroyed in that gap must simply not be there for the later stages.
// And the livingState slot a consumer reads later in the pass is the state as it
// is now, not the one the pass opened with.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");

test("a hull destroyed between the flight stage and the later stages is not touched by them", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("wing", { phase: "gate_dwell", currentSystemID: P.B, currentNodeIndex: 1 });
  f.install();
  const hulls = P.placePhysical(f, flight, { phase: "gate_dwell", position: P.GATES[P.GATE_B_TO_C].position,
    nextTransitionAtMs: P.NOW + 60_000 });
  f.runtime.machines.rebuildFlightSchedule(P.NOW, "l5-interleave");
  const pass = f.runtime.pass;
  pass.runCapsuleersStage(f.space, P.NOW);
  while (pass.runFlightSlice(f.space, P.NOW, false, Infinity) === true) { /* one-shot */ }

  // The gap between two ticks: a player kills the lead hull.
  const dead = hulls[0];
  dead.destroyed = true;
  f.entities.delete(dead.itemID);
  const marks = { warps: f.warps.length, broadcasts: f.broadcasts.length, removed: f.removed.length,
    ingresses: f.ingresses.length, jumpIns: f.jumpIns.length };

  assert.doesNotThrow(() => {
    pass.runHostility(f.space, P.NOW);
    pass.runDroneEngagement(f.space, P.NOW);
    pass.runPilotPresence();
  });
  const touched = [
    ...f.warps.slice(marks.warps).map((warp) => warp.entityID),
    ...f.broadcasts.slice(marks.broadcasts).flat(),
    ...f.ingresses.slice(marks.ingresses).map((ingress) => ingress.entityID),
    ...f.jumpIns.slice(marks.jumpIns).flatMap((jumpIn) => jumpIn.entityIDs),
  ];
  assert.ok(!touched.includes(dead.itemID), `the dead hull was not ordered about (${touched.join(",")})`);

  // And the next pass runs over the gap's result as it would over any other.
  assert.doesNotThrow(() => {
    pass.open(P.NOW + 1_000);
    pass.runCapsuleersStage(f.space, P.NOW + 1_000);
    while (pass.runFlightSlice(f.space, P.NOW + 1_000, false, Infinity) === true) { /* one-shot */ }
  });
});

test("on resume the livingState slot is handed the state as it is now", (t) => {
  const runtimeModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime"));
  const descriptor = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingModules/livingUniverse.js"));
  const opened = { label: "opened" };
  const replaced = { label: "replaced by a reset between two slices" };
  let current = opened;
  t.mock.method(runtimeModule.pass, "currentState", () => current);
  t.mock.method(runtimeModule.pass, "resume", () => {});
  const values = new Map([["livingState", opened]]);
  const pass = { get: (key) => values.get(key), set: (key, value) => values.set(key, value), has: (key) => values.has(key) };

  descriptor.sliceStart({ pass });
  assert.equal(values.get("livingState"), opened, "unchanged state: the slot is left alone");
  current = replaced;
  descriptor.sliceStart({ pass });
  assert.equal(values.get("livingState"), replaced);
  current = null;
  descriptor.sliceStart({ pass });
  assert.equal(values.get("livingState"), replaced, "no state at all: the slot keeps the last one");
});

const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");
const silentLog = { warn() {}, info() {}, error() {}, debug() {} };

// Reviewer 2 L5 S5: the REAL livingUniverse descriptor through a slicing host,
// with the runtime's pieces recorded: its stages run in the old one-call order,
// every boundary inside the pass suspends and resumes the pass's checkpoint
// budget, and the close is told the pass was spread.
test("the real livingUniverse descriptor through a slicing host keeps its order and brackets every slice", (t) => {
  const runtimeModule = require(path.join(AMBIENT, "livingUniverseRuntime"));
  const hunterIntel = require(path.join(AMBIENT, "livingHunterIntel"));
  const descriptor = require(path.join(AMBIENT, "livingModules/livingUniverse.js"));
  const { createLivingModuleHost } = require(path.join(AMBIENT, "livingModuleHost"));
  let clock = 0;
  const trace = [];
  const state = { label: "state" };
  const record = (name, result) => () => { trace.push(name); clock += 3; return result ? result() : undefined; };
  const passApi = runtimeModule.pass;
  let flightCalls = 0;
  let closeArgs = null;
  t.mock.method(passApi, "open", record("open", () => ({ livingState: state, passStartedAtMs: 0 })));
  t.mock.method(passApi, "runCapsuleersStage", record("capsuleers"));
  t.mock.method(passApi, "runFlightSlice", record("flights", () => { flightCalls += 1; return flightCalls < 3; }));
  t.mock.method(passApi, "runHostility", record("hostility"));
  t.mock.method(passApi, "runDroneEngagement", record("droneEngagement"));
  t.mock.method(passApi, "runPilotPresence", record("pilotPresence"));
  t.mock.method(passApi, "noteStageMs", () => {});
  t.mock.method(passApi, "suspend", () => trace.push("suspend"));
  t.mock.method(passApi, "resume", () => trace.push("resume"));
  t.mock.method(passApi, "currentState", () => state);
  t.mock.method(passApi, "close", (...args) => { trace.push("close"); closeArgs = args; });
  t.mock.method(runtimeModule.expeditions, "tickLowsec", record("expeditions.lowsec"));
  t.mock.method(runtimeModule.expeditions, "launchIdleSafely", record("expeditions.idleLaunch"));
  t.mock.method(runtimeModule.expeditions, "tickIce", record("expeditions.ice"));
  t.mock.method(hunterIntel, "tick", record("hunterIntel"));

  const host = createLivingModuleHost({
    config: { livingUniverseEnabled: true }, log: silentLog, workClock: () => clock, sliceBudgetMs: 4,
  });
  host.register(descriptor);
  host.tickAll({}, 1_000);
  for (let now = 1_100; host.isPassInFlight(); now += 100) host.tickAll({}, now);

  const work = trace.filter((name) => name !== "suspend" && name !== "resume");
  assert.deepEqual(work, ["open", "capsuleers", "flights", "flights", "flights", "hostility", "droneEngagement",
    "pilotPresence", "expeditions.lowsec", "expeditions.idleLaunch", "expeditions.ice", "hunterIntel", "close"]);
  const hooks = trace.filter((name) => name === "suspend" || name === "resume");
  assert.ok(hooks.length >= 2 && hooks.length % 2 === 0, hooks.join(","));
  hooks.forEach((name, index) => assert.equal(name, index % 2 === 0 ? "suspend" : "resume"));
  assert.ok(trace.indexOf("suspend") > trace.indexOf("open"), "the first suspend comes after the pass opened");
  assert.ok(trace.lastIndexOf("resume") < trace.indexOf("close"), "and the last resume before it closes");
  assert.ok(closeArgs[2] && Number.isFinite(closeArgs[2].passWorkMs), "close is told the pass was spread");
});

// Reviewer 2 L5 F1: the stop finishes a pass in flight from the economy's own
// shutdown (an LU file), which the game runtime lifecycle already calls after
// ticking stopped and before the store flush -- no stock edit.
test("the economy's shutdown finishes a Living Universe pass in flight first", async (t) => {
  const hostModule = require(path.join(AMBIENT, "livingModuleHost"));
  const calls = [];
  t.mock.method(hostModule, "finishDefaultPassInFlight", () => { calls.push("finish"); return null; });
  const economy = require(path.join(AMBIENT, "livingEconomyRuntime")).createLivingEconomyRuntime({ log: silentLog });
  await economy.shutdown();
  await economy.shutdown();
  assert.deepEqual(calls, ["finish"], "once, however often the stop is asked");
});
