"use strict";

// The Living Universe population: the flights themselves, their hostility
// postures, and the pilot presence the rest of the server sees.
//
// IT USED TO BE THE EVERYTHING DESCRIPTOR. Its tick was one line --
// `getRuntime().runPass(spaceRuntime, nowMs)` -- and behind that line the
// economy, the roaming kernel and the conflict engine were three statements in a
// 76-line function, none of them with a gate, a throttle, error isolation or a
// status of its own. They are ./livingEconomy.js, ./livingRoaming.js and
// ./livingConflict.js now, and this is the population descriptor the module host
// was designed for.
//
// IT ALSO OWNS THE STATE LIFECYCLE, WHICH IS WHY IT HAS ALL THREE PHASES.
// Every other Living Universe module reads the population state, so somebody has
// to open it before them and persist it after them. That is `prepare` and
// `finalize`, and the host runs every module's prepare before any tick and every
// finalize after every tick -- so the state is persisted even when a module that
// ticked in between threw. State opened and never persisted would be a worse
// outcome than the error that caused it.

const path = require("path");

// Beside the runtimes, not in here: this directory is descriptors only, because
// index.js registers every .js it finds.
const clamps = require(path.join(__dirname, "../livingModuleClamps")).livingUniverse;
const tickProfiler = require(path.join(__dirname, "../../../tickProfiler"));

// Lazy: livingUniverseRuntime is 8,000 lines with 43 requires behind it, and the
// host is constructed at boot whether or not this module is gated on.
let runtime = null;
function getRuntime() {
  if (runtime === null) {
    runtime = require(path.join(__dirname, "../livingUniverseRuntime"));
  }
  return runtime;
}

// A stage that records its own cost per call (last and largest) on the runtime's
// scheduler metrics, so a run names the expensive stage without the tick profiler.
function timed(id, run) {
  return {
    id,
    run(context) {
      const startedAt = performance.now();
      try {
        return run(context);
      } finally {
        getRuntime().pass.noteStageMs(id, performance.now() - startedAt);
      }
    },
  };
}

module.exports = {
  id: "livingUniverse",
  gateKey: "livingUniverseEnabled",
  // After the economy, roaming and conflict, which is the sequence the old
  // runPass ran its statements in. The order used to be control flow; it is data
  // now, and the host checks it against the pass-slot declarations below.
  order: 40,
  tickIntervalMs: 1_000,

  // Declared once, in ../livingModuleClamps.js, and shared with the runtimes that
  // read them so there is exactly one place any of these keys has a default, a
  // floor or a ceiling written down. The host validates the block at registration;
  // the runtimes read the same specs through applyClamp().
  clamps,

  // The state and the pass clock, opened in prepare so every module ordered
  // between prepare and finalize can read them. Consuming a slot it produces
  // itself is legal precisely because it produces in prepare -- the host allows
  // the initialize-then-use-then-persist shape and rejects it inside a single tick.
  produces: ["livingState", "passStartedAtMs"],
  consumes: ["eventProductionPaused"],

  // L15: on a sliced pass (the server's own host) the start-up is spread over
  // passes, livingUniverseGenesisSliceMs at a time; until it is done open() throws
  // the host's not-ready error and this module's tick and finalize wait. A
  // one-shot pass (tests, sim warp, the key at 0) starts up in one call as before.
  prepare({ nowMs, pass, sliced }) {
    const { livingState, passStartedAtMs } = getRuntime().pass.open(nowMs, { sliced });
    pass.set("livingState", livingState);
    pass.set("passStartedAtMs", passStartedAtMs);
  },

  // The whole tick in one call: the stages below, back to back, in their order.
  // The host runs `stages` (so it can spread them over ticks); this is for a
  // caller that holds the descriptor and wants the old one-call shape.
  tick(context) {
    for (const stage of module.exports.stages) {
      while (stage.run(context) === true) { /* a resumable stage, one-shot */ }
    }
  },

  // L5 (b29 perf): the tick as stages, in the order the one-call tick ran them.
  // The host runs one stage per item of the pass and, with
  // livingUniverseTickSliceMs on, spreads the items over the ticks of the second;
  // the order and the pass's nowMs are unchanged (livingModuleHost.js "ONE PASS,
  // AS A WORK LIST"). Each stage's own cost lands in scheduler.metrics.stageMs.
  //
  // `paused`: absent means the economy was gated off, throttled or threw.
  // Treated as paused, which is the same branch a live economy applying
  // backpressure takes: the flights are skipped and the pass is counted as
  // backpressured. The hostility and pilot-presence stages still run, because
  // they only reconcile what already exists and leaving them out would let the
  // world drift for as long as the economy stayed broken.
  stages: [
    timed("capsuleers", ({ runtime: spaceRuntime, nowMs }) => {
      getRuntime().pass.runCapsuleersStage(spaceRuntime, nowMs);
    }),
    timed("flights", ({ runtime: spaceRuntime, nowMs, pass, sliced, sliceRemainingMs }) => {
      const paused = !pass.has("eventProductionPaused") || pass.get("eventProductionPaused") === true;
      return getRuntime().pass.runFlightSlice(spaceRuntime, nowMs, paused,
        sliced ? sliceRemainingMs() : Infinity);
    }),
    timed("hostility", ({ runtime: spaceRuntime, nowMs }) => {
      getRuntime().pass.runHostility(spaceRuntime, nowMs);
    }),
    timed("droneEngagement", ({ runtime: spaceRuntime, nowMs }) => {
      getRuntime().pass.runDroneEngagement(spaceRuntime, nowMs);
    }),
    timed("pilotPresence", () => {
      getRuntime().pass.runPilotPresence();
    }),
    // Existing operations retain custody and return even if new missions are disabled.
    // Three stages for the three calls expeditions.tick() makes, in its order.
    // T2 (b29 perf): resumable like flights -- at most the slice left per call
    // (at least one flight with an operation), the rest in the next tick.
    timed("expeditions.lowsec", ({ nowMs, sliced, sliceRemainingMs }) =>
      tickProfiler.section("livingUniverse.expeditions", () =>
        getRuntime().expeditions.tickLowsec(nowMs, sliced ? sliceRemainingMs() : Infinity))),
    timed("expeditions.idleLaunch", ({ nowMs }) => {
      tickProfiler.section("livingUniverse.expeditions", () => getRuntime().expeditions.launchIdleSafely(nowMs));
    }),
    // T2 A2: resumable like expeditions.lowsec.
    timed("expeditions.ice", ({ nowMs, sliced, sliceRemainingMs }) =>
      tickProfiler.section("livingUniverse.expeditions", () =>
        getRuntime().expeditions.tickIce(nowMs, sliced ? sliceRemainingMs() : Infinity))),
    timed("hunterIntel", ({ runtime: spaceRuntime, nowMs, pass }) => {
      tickProfiler.section("livingUniverse.hunterIntel", () =>
        require(path.join(__dirname, "../livingHunterIntel")).tick({ runtime: spaceRuntime, nowMs, pass }));
    }),
  ],

  // The population state's checkpoint budget is the pass's; between two slices of
  // a spread pass the rest of the server runs and must not be refused by it.
  sliceEnd() {
    getRuntime().pass.suspend();
  },

  // On resume the livingState slot is handed the state as it is NOW: the rest of
  // the server ran since the last slice, and an operator reset in that gap
  // replaces the state object. Consumers later in this pass (hunter intel, pirate
  // hunts) must not act on the one the pass opened with. Reviewer 2 point 3.
  sliceStart({ pass }) {
    getRuntime().pass.resume();
    const current = getRuntime().pass.currentState();
    if (current && typeof current === "object" && pass.get("livingState") !== current) {
      pass.set("livingState", current);
    }
  },

  // `spread`, not `sliced`: a spread pass finished one-shot (stop, sim warp, the
  // key set to 0 mid-pass) still measures its work, not the wall since open.
  finalize({ nowMs, pass, spread, passWorkMs, sliceElapsedMs }) {
    getRuntime().pass.close(nowMs, pass.get("passStartedAtMs"),
      spread ? { passWorkMs: passWorkMs(), tickElapsedMs: sliceElapsedMs() } : null);
  },

  cleanupDisabled({ nowMs }) {
    getRuntime().cleanupDisabled(nowMs);
  },

  // The host's module list is polled with the Monitor's Universe tab and has
  // no cache of its own; pilot work status is the Universe tab's, not this.
  status({ nowMs }) {
    return getRuntime().getStatus(nowMs, { roleWork: false });
  },
};
