"use strict";

// The Living Universe module contract.
//
// Four runtimes each hand-rolled the same six concerns -- gate, tick throttle,
// config clamps, metrics, status and disabled-cleanup -- and adding a top-level
// module meant copy-pasting another try/catch into stock space/runtime.js. A
// module registers a descriptor here and writes only its behaviour.
//
// Shaped after ./flightFamilies/index.js, which is the registry that already
// works in this tree, and for the same reason: everything checkable is checked
// at registration, where the throw reaches whoever wrote the descriptor. A
// descriptor fault discovered inside the tick is swallowed by space/runtime.js
// into a single log.warn and repeats every 100 ms.
//
// TWO DESIGN RULES ARE PAID FOR BY A REVERTED EXPERIMENT. Read
// docs/SEAM-PILOT.md before loosening either.
//
//   1. Every module ticks inside its OWN try/catch. The seam pilot collapsed six
//      independently-guarded hooks into one registration block, so one bad
//      require silently killed all six while the server booted normally. That
//      trade is why the pilot was reverted. Failure isolation per module is not
//      an optimisation here, it is the thing that was lost last time.
//   2. This host is Living Universe's own wiring, not an extension point inside
//      stock code. It claims authoring cost -- a new module is a descriptor
//      rather than six copied concerns -- and does not claim merge cost, which
//      is the claim the pilot measured and disproved.

const path = require("path");

const REQUIRED_FIELDS = Object.freeze(["id", "gateKey", "tick"]);

// The phases of one pass, in the order the host runs them. Each is a complete
// loop over every enabled module before the next begins, which is what lets one
// module open a resource the others use and close it after they are done --
// livingUniverse's state initialize/persist bracket being the case this exists
// for. Ordering inside a phase is the `order` field; the phases themselves are
// not negotiable, because a `finalize` that ran before another module's `tick`
// would be a `tick`.
const PHASES = Object.freeze(["prepare", "tick", "finalize"]);

// L15 (b29 perf): a prepare that throws an error with this code is not failing,
// it is still building -- livingUniverse spreading its start-up over passes. The
// pass treats it exactly like a failed prepare (no tick, no finalize, consumers
// wait for the producer and get their interval back), but it is counted on its
// own and logged nowhere: a new world can take a hundred such passes.
const NOT_READY_CODE = "LIVING_MODULE_NOT_READY";

function fail(message) {
  throw new Error(`Living module registration failed: ${message}`);
}

// A pass slot is a named value one module computes and a later one reads.
//
// Before this existed, livingUniverseRuntime.runPass held the whole Living
// Universe as one function precisely because its parts pass values along:
// the economy tick decides `eventProductionPaused`, which gates both the
// conflict pass and the population pass, and the roaming pass produces a
// `changed` flag the conflict pass needs in the SAME tick. Splitting those into
// modules without somewhere for the values to go would have meant either
// reaching into another module's internals or reading them off shared mutable
// runtime state -- which is the coupling in a worse costume, because then
// nothing declares it.
//
// So a descriptor declares what it produces and what it consumes, and the host
// checks at REGISTRATION that every consumed slot has a producer that runs
// earlier. That check is the whole point: the ordering constraints inside
// runPass used to live in prose comments and in the sequence of statements. Now
// a module that reads a slot nobody produces, or that is ordered before its
// producer, fails at require time with both ids named.
function validateSlotNames(id, field, value) {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) fail(`"${id}" ${field} must be an array of slot names`);
  const seen = new Set();
  for (const name of value) {
    if (typeof name !== "string" || name === "") {
      fail(`"${id}" ${field} holds a slot name that is not a non-empty string`);
    }
    if (seen.has(name)) fail(`"${id}" ${field} names slot "${name}" twice`);
    seen.add(name);
  }
  return Object.freeze([...value]);
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

// One clamp reader for the whole mod. The bug this exists to make impossible:
// livingConflictMaxActiveEncounters was read by two modules with two different
// defaults, so the cap was 2 or 4 depending on which asked first. A clamp
// is declared once, on one descriptor, and every reader gets that declaration.
function validateClamp(id, name, spec) {
  if (!spec || typeof spec !== "object") {
    fail(`"${id}" clamp "${name}" is not an object`);
  }
  if (typeof spec.key !== "string" || spec.key === "") {
    fail(`"${id}" clamp "${name}" needs a config key`);
  }
  if (spec.fallback === undefined) {
    fail(`"${id}" clamp "${name}" needs a fallback, which is the shipped default`);
  }
  if (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max) {
    fail(`"${id}" clamp "${name}" has min ${spec.min} above max ${spec.max}`);
  }
}

// The clamp semantics, as a pure function of a spec and any config-shaped
// object. The host's own readClamp() is a thin wrapper over this, and so is
// every runtime read -- one implementation, so a module reading a clamp against
// an injected config cannot resolve it differently from the host reading the
// same clamp against the process config. That divergence is the bug in a second
// costume: two readers of one key, agreeing only by coincidence.
function applyClamp(spec, config) {
  const raw = (config || {})[spec.key];
  if (typeof spec.fallback === "boolean") {
    return typeof raw === "boolean" ? raw : spec.fallback;
  }
  let value = toFiniteNumber(raw, spec.fallback);
  if (spec.integer === true) value = Math.trunc(value);
  if (spec.min !== undefined) value = Math.max(spec.min, value);
  if (spec.max !== undefined) value = Math.min(spec.max, value);
  return value;
}

// A reader bound to a declared clamp block, for a module that holds its own
// config rather than taking a tick context. Validates the block the way
// register() does, so a bad declaration throws at require time rather than at
// the first read.
function createClampReader(id, clamps) {
  for (const [name, spec] of Object.entries(clamps || {})) {
    validateClamp(id, name, spec);
  }
  return function readDeclaredClamp(name, config) {
    const spec = (clamps || {})[name];
    if (!spec) fail(`"${id}" has no clamp "${name}"`);
    return applyClamp(spec, config);
  };
}

function buildMetrics() {
  return {
    passes: 0,
    throttledPasses: 0,
    awaitingProducerPasses: 0,
    notReadyPasses: 0,
    deferredPasses: 0,
    maxDeferralMs: 0,
    disabledPasses: 0,
    errors: 0,
    lastErrorMessage: null,
    lastTickAtMs: 0,
    lastDurationMs: 0,
    totalDurationMs: 0,
  };
}

function createLivingModuleHost(options = {}) {
  const logOption = options.log;
  const configOption = options.config;
  // Injected by space/runtime.js so the tick profile keeps its per-module
  // breakdown. Defaults to calling straight through, which is what a test wants.
  const section = typeof options.section === "function"
    ? options.section
    : (name, run) => run();
  // L5: the slice budget in ms (a number, or a function of the config). Absent or
  // 0 runs every pass in one tickAll(), which is what every host built without
  // one -- every test host -- keeps doing. See "ONE PASS, AS A WORK LIST" below.
  const sliceBudgetOption = options.sliceBudgetMs;
  // The clock slices are measured on. Injectable so a test can give items a cost.
  const workClock = typeof options.workClock === "function"
    ? options.workClock
    : () => performance.now();
  // The space tick's cadence, for the deadline below. Stock runs it every 100 ms.
  const spaceTickMs = Math.max(1, toFiniteNumber(options.spaceTickMs, 100));
  // The pass whose items are not all run yet; null between passes.
  let inFlightPass = null;
  let startupObservation = null;
  // The space runtime the last tickAll() was given, so the stop path can finish
  // a pass in flight without being handed one.
  let lastRuntime = null;
  // Completed passes, for the span percentiles and passes-per-minute (bounded).
  const RECENT_PASSES = 120;
  const recentSpansMs = [];
  const recentPassEndsMs = [];
  // The last total work of a pass with the same admitted modules, for the
  // deadline estimate. Keyed by the admitted ids, so a quick pass of other
  // modules (an economy-only tick, ambient traffic alone) cannot pass for the
  // Living Universe's. A handful of combinations exist; bounded anyway.
  const lastWorkBySignature = new Map();
  const MAXIMUM_SIGNATURES = 64;
  const slicingMetrics = {
    passes: 0,
    slicedPasses: 0,
    slices: 0,
    lastPassSlices: 0,
    maxPassSlices: 0,
    lastSliceMs: 0,
    maxSliceMs: 0,
    lastPassWorkMs: 0,
    lastPassSpanMs: 0,
    maxPassSpanMs: 0,
    // Slices given more than the configured budget to finish a pass on time.
    stretchedSlices: 0,
  };

  let config = null;
  let log = null;

  function getConfig() {
    if (config === null) {
      config = configOption || require(path.join(__dirname, "../../../config"));
    }
    return config;
  }

  function getLog() {
    if (log === null) {
      log = logOption || require(path.join(__dirname, "../../../utils/logger"));
    }
    return log;
  }

  // Every module gets the Living Universe clock's time, not the caller's: real
  // time plus the warp offset (./livingSimClock.js). Only the default host has a
  // clock; a host built without one hands modules the time it was given. The
  // offset is a number held in memory, so this is O(1) per pass.
  const clock = options.clock || null;
  function toSimTime(realNowMs) {
    const now = toFiniteNumber(realNowMs, Date.now());
    return clock ? now + clock.getOffsetMs() : now;
  }

  const registry = new Map();
  // The admission plan (who waits for whom) is a function of the registry alone,
  // and the registry changes only in register() and reset(), so it is built once
  // on the first pass after a change instead of on each of the ~10 passes a second.
  let admissionPlan = null;

  function validate(descriptor) {
    if (!descriptor || typeof descriptor !== "object") fail("descriptor is not an object");
    for (const field of REQUIRED_FIELDS) {
      if (descriptor[field] === undefined || descriptor[field] === null) {
        fail(`"${descriptor.id || "?"}" is missing required field "${field}"`);
      }
    }
    if (typeof descriptor.tick !== "function") {
      fail(`"${descriptor.id}" tick must be a function`);
    }
    for (const phase of PHASES) {
      if (phase === "tick") continue;
      if (descriptor[phase] !== undefined && typeof descriptor[phase] !== "function") {
        fail(`"${descriptor.id}" ${phase} must be a function when present`);
      }
    }
    if (descriptor.cleanupDisabled !== undefined
      && typeof descriptor.cleanupDisabled !== "function") {
      fail(`"${descriptor.id}" cleanupDisabled must be a function when present`);
    }
    if (descriptor.status !== undefined && typeof descriptor.status !== "function") {
      fail(`"${descriptor.id}" status must be a function when present`);
    }
    for (const hook of ["sliceStart", "sliceEnd"]) {
      if (descriptor[hook] !== undefined && typeof descriptor[hook] !== "function") {
        fail(`"${descriptor.id}" ${hook} must be a function when present`);
      }
    }
    if (descriptor.stages !== undefined) {
      if (!Array.isArray(descriptor.stages) || descriptor.stages.length === 0) {
        fail(`"${descriptor.id}" stages must be a non-empty array when present`);
      }
      const stageIds = new Set();
      for (const stage of descriptor.stages) {
        if (!stage || typeof stage.id !== "string" || stage.id === "" || typeof stage.run !== "function") {
          fail(`"${descriptor.id}" stages need a non-empty string id and a run function`);
        }
        if (stageIds.has(stage.id)) fail(`"${descriptor.id}" names stage "${stage.id}" twice`);
        stageIds.add(stage.id);
      }
    }
    if (descriptor.tickIntervalMs !== undefined
      && !(Number.isFinite(descriptor.tickIntervalMs) && descriptor.tickIntervalMs >= 0)) {
      fail(`"${descriptor.id}" tickIntervalMs must be a non-negative number`);
    }
    if (descriptor.clamps !== undefined) {
      if (typeof descriptor.clamps !== "object") {
        fail(`"${descriptor.id}" clamps must be an object`);
      }
      for (const [name, spec] of Object.entries(descriptor.clamps)) {
        validateClamp(descriptor.id, name, spec);
      }
    }
    if (registry.has(descriptor.id)) fail(`"${descriptor.id}" is already registered`);
    // Two descriptors sharing a gate key means one config switch silently drives
    // two modules -- always a mistake, and invisible once it is running. The one
    // exception is declared, not silent: a companion that is part of one module
    // (pirateMiningSlices = the rest of a cut pirateMining pass) names it in
    // `gateOf` and runs under that module's switch. Only the pair named may share.
    if (descriptor.gateOf !== undefined && (typeof descriptor.gateOf !== "string" || descriptor.gateOf === "")) {
      fail(`"${descriptor.id}" gateOf must be a module id`);
    }
    for (const entry of registry.values()) {
      if (entry.descriptor.gateKey === descriptor.gateKey
        && descriptor.gateOf !== entry.descriptor.id && entry.descriptor.gateOf !== descriptor.id) {
        fail(`"${descriptor.id}" and "${entry.descriptor.id}" share gate key `
          + `"${descriptor.gateKey}"`);
      }
    }
  }

  function register(descriptor) {
    validate(descriptor);
    const produces = validateSlotNames(descriptor.id, "produces", descriptor.produces);
    const consumes = validateSlotNames(descriptor.id, "consumes", descriptor.consumes);
    // Two producers for one slot is never a design, it is two modules
    // overwriting each other in `order` sequence -- the same defect class as the
    // two clamp readers this host was built for, and just as invisible running.
    for (const entry of registry.values()) {
      for (const name of entry.descriptor.produces) {
        if (produces.includes(name)) {
          fail(`"${descriptor.id}" and "${entry.descriptor.id}" both produce pass slot "${name}"`);
        }
      }
    }
    const frozen = Object.freeze({
      tickIntervalMs: 0,
      clamps: Object.freeze({}),
      order: registry.size,
      ...descriptor,
      produces,
      consumes,
    });
    admissionPlan = null;
    registry.set(frozen.id, {
      descriptor: frozen,
      metrics: buildMetrics(),
      lastTickAtMs: 0,
      previousLastTickAtMs: 0,
      deferredDueAtMs: null,
      disabledCleanupComplete: false,
    });
    return frozen;
  }

  function requireEntry(id) {
    const entry = registry.get(String(id || ""));
    if (!entry) fail(`"${id}" is not registered`);
    return entry;
  }

  // The single clamp read. Applies the declared fallback, min and max, so the
  // same key cannot resolve to two numbers in two modules.
  function readClamp(id, name) {
    const entry = requireEntry(id);
    const spec = entry.descriptor.clamps[name];
    if (!spec) fail(`"${id}" has no clamp "${name}"`);
    return applyClamp(spec, getConfig());
  }

  function buildClampReader(id) {
    const reader = (name) => readClamp(id, name);
    reader.all = () => {
      const entry = requireEntry(id);
      const resolved = {};
      for (const name of Object.keys(entry.descriptor.clamps)) {
        resolved[name] = readClamp(id, name);
      }
      return resolved;
    };
    return reader;
  }

  function isEnabled(descriptor) {
    return getConfig()[descriptor.gateKey] === true;
  }

  // sliceInfo (inside a pass only): whether the pass is spread over ticks, the
  // work this pass has spent so far, and what is left of the current slice.
  // Outside a pass (status, cleanup) a module sees an unsliced pass of no age.
  function buildContext(entry, runtime, nowMs, passStore = null, sliceInfo = null) {
    const store = passStore || createPassStore();
    return {
      runtime,
      nowMs,
      clamp: buildClampReader(entry.descriptor.id),
      metrics: entry.metrics,
      config: getConfig(),
      log: getLog(),
      host: api,
      pass: store.viewFor(entry.descriptor),
      sliced: Boolean(sliceInfo && sliceInfo.sliced),
      spread: Boolean(sliceInfo && sliceInfo.spread),
      passWorkMs: sliceInfo ? sliceInfo.passWorkMs : () => 0,
      sliceElapsedMs: sliceInfo ? sliceInfo.sliceElapsedMs : () => 0,
      sliceRemainingMs: sliceInfo ? sliceInfo.sliceRemainingMs : () => Infinity,
    };
  }

  function listEntries() {
    return [...registry.values()].sort(
      (left, right) => left.descriptor.order - right.descriptor.order,
    );
  }

  // WHERE A SLOT IS WRITTEN AND WHERE IT IS READ. Two rules, chosen so the check
  // below is decidable from the descriptors alone rather than from reading the
  // bodies:
  //
  //   1. A module writes its slots in `prepare` if it has one, otherwise in
  //      `tick`. livingUniverse has a prepare -- it opens the population state --
  //      so `livingState` is available to every tick regardless of order.
  //   2. A module reads its slots at its own `tick` position. A `prepare` may not
  //      consume another module's slot, because the prepare phase exists to open
  //      resources and nothing has ticked yet; `finalize` runs after every tick,
  //      so anything readable at tick is still readable there.
  //
  // A module may consume a slot it produces itself only when it produces in
  // `prepare`, which is the initialize-then-use-then-persist shape and not a
  // cycle.
  function producePhaseIndex(descriptor) {
    return descriptor.prepare ? PHASES.indexOf("prepare") : PHASES.indexOf("tick");
  }

  // Called once after every descriptor is registered -- see
  // ./livingModules/index.js. Not on each register(), because a module may
  // legitimately be registered before the one that produces its slot; the graph
  // is only a fact once the directory has been walked. Still require time, never
  // tick time, which is the rule the whole file is built on.
  function validateSlotGraph() {
    const producerOf = new Map();
    for (const entry of registry.values()) {
      for (const name of entry.descriptor.produces) {
        producerOf.set(name, entry.descriptor);
      }
    }
    for (const entry of listEntries()) {
      const consumer = entry.descriptor;
      for (const name of consumer.consumes) {
        const producer = producerOf.get(name);
        if (!producer) {
          fail(`"${consumer.id}" consumes pass slot "${name}", which no module produces`);
        }
        if (producer.id === consumer.id) {
          if (!consumer.prepare) {
            fail(`"${consumer.id}" both produces and consumes pass slot "${name}" in its tick`);
          }
          continue;
        }
        const producerPhase = producePhaseIndex(producer);
        const consumerPhase = PHASES.indexOf("tick");
        const runsEarlier = producerPhase < consumerPhase
          || (producerPhase === consumerPhase && producer.order < consumer.order);
        if (!runsEarlier) {
          fail(`"${consumer.id}" (order ${consumer.order}) consumes pass slot "${name}" but its `
            + `producer "${producer.id}" (order ${producer.order}) does not run earlier`);
        }
      }
    }
    return true;
  }

  // One pass's slot values. Built per tickAll() and thrown away after, so a value
  // can never leak from one tick into the next -- a stale `eventProductionPaused`
  // is exactly the kind of bug that would present as an intermittent stall.
  //
  // get/set are checked against the reading module's own declaration rather than
  // being a free-for-all object, because an undeclared read is invisible to
  // validateSlotGraph() and so reintroduces the undeclared ordering constraint
  // this is all here to remove.
  function createPassStore() {
    const values = new Map();
    return {
      viewFor(descriptor) {
        return {
          set(name, value) {
            if (!descriptor.produces.includes(name)) {
              fail(`"${descriptor.id}" set pass slot "${name}", which it does not declare in produces`);
            }
            values.set(name, value);
            return value;
          },
          // A slot is absent when its producer was gated off, throttled, or threw.
          // A consumer MUST handle that -- see the safe-branch comments on the
          // descriptors -- which is why there is a has() and get() does not invent
          // a default. A default invented here would be one more undeclared
          // decision in a file whose whole subject is undeclared decisions.
          has(name) {
            if (!descriptor.consumes.includes(name) && !descriptor.produces.includes(name)) {
              fail(`"${descriptor.id}" read pass slot "${name}", which it does not declare`);
            }
            return values.has(name);
          },
          get(name) {
            if (!descriptor.consumes.includes(name) && !descriptor.produces.includes(name)) {
              fail(`"${descriptor.id}" read pass slot "${name}", which it does not declare`);
            }
            return values.get(name);
          },
        };
      },
    };
  }

  // The modules whose `prepare` produces a slot this module consumes, when this
  // module is THROTTLED. Such a module is admitted only in a pass where all of
  // them are admitted (see admit()). Empty for everything else:
  //
  //   - unthrottled modules spend no interval by running without the slot, so
  //     they stay admitted every pass, exactly as before;
  //   - slots produced in a `tick` (eventProductionPaused) are not gated on,
  //     because their consumers declare what absence means and livingUniverse
  //     deliberately tolerates it.
  //
  // Why: every module keeps its own throttle clock and spends it at admission.
  // livingState exists only in passes where livingUniverse (1000 ms) is
  // admitted, so a 2 s / 10 s / 15 s consumer was usually admitted in a pass
  // with no state, returned at its "no state" guard and waited a whole interval
  // again -- measured at 14-26% of its designed cadence with gaps of minutes.
  //
  // Built once per registry change (see admissionPlan), not per pass.
  function producersGating(entry) {
    const { descriptor } = entry;
    if (!(descriptor.tickIntervalMs > 0) || descriptor.consumes.length === 0) return [];
    const ids = [];
    for (const other of registry.values()) {
      if (other === entry || !other.descriptor.prepare) continue;
      if (other.descriptor.produces.some((name) => descriptor.consumes.includes(name))) {
        ids.push(other.descriptor.id);
      }
    }
    return ids;
  }

  // The entries in order, split into those admitted on their own (first sweep)
  // and those that wait for a producer's prepare (second sweep), with each waiting
  // module's producer ids and the shortest producer interval.
  function getAdmissionPlan() {
    if (admissionPlan) return admissionPlan;
    const gating = new Map();
    const firstSweep = [];
    const secondSweep = [];
    for (const entry of listEntries()) {
      const producerIds = producersGating(entry);
      if (producerIds.length > 0) {
        gating.set(entry.descriptor.id, {
          producerIds,
          producerIntervalMs: Math.min(...producerIds.map(
            (producerId) => registry.get(producerId).descriptor.tickIntervalMs,
          )),
        });
        secondSweep.push(entry);
      } else {
        firstSweep.push(entry);
      }
    }
    admissionPlan = { gating, sweep: [...firstSweep, ...secondSweep] };
    return admissionPlan;
  }

  // Spends the throttle: the one place a module's clock moves forward. The old
  // value is kept for a pass whose producer's prepare then throws.
  function commitAdmission(entry, now) {
    // A module that was deferred has now waited out its deferral.
    if (entry.deferredDueAtMs !== null) {
      entry.metrics.maxDeferralMs = Math.max(entry.metrics.maxDeferralMs, now - entry.deferredDueAtMs);
      entry.deferredDueAtMs = null;
    }
    entry.previousLastTickAtMs = entry.lastTickAtMs;
    entry.lastTickAtMs = now;
  }

  // How long a module's next run has been due at `now`.
  function overdueMs(entry, now) {
    return Math.max(0, now - entry.lastTickAtMs - entry.descriptor.tickIntervalMs);
  }

  // Whether a module takes part in this pass at all: gate, disabled-cleanup,
  // throttle, then (for a throttled consumer of a prepare-produced slot) its
  // producer. This is the sequence all four runtimes hand-rolled identically.
  //
  // Decided ONCE per pass and applied to all three phases. Re-deciding per phase
  // would let a module's `prepare` run and its `finalize` not, on a gate flipped
  // or a throttle boundary crossed mid-pass -- which for livingUniverse means
  // opening the population state and never persisting it.
  function admit(entry, runtime, nowMs, producersAdmitted = null, commit = true) {
    const { descriptor } = entry;
    const now = toFiniteNumber(nowMs, Date.now());

    if (!isEnabled(descriptor)) {
      entry.metrics.disabledPasses += 1;
      if (!entry.disabledCleanupComplete) {
        entry.disabledCleanupComplete = true;
        if (descriptor.cleanupDisabled) {
          descriptor.cleanupDisabled(buildContext(entry, runtime, now));
        }
      }
      return "disabled";
    }
    entry.disabledCleanupComplete = false;

    if (descriptor.tickIntervalMs > 0 && now - entry.lastTickAtMs < descriptor.tickIntervalMs) {
      entry.metrics.throttledPasses += 1;
      return "throttled";
    }
    // Checked AFTER the throttle and BEFORE the clock is advanced: waiting for
    // the producer must not spend the interval, so the module runs in the next
    // pass the producer is admitted in (<= the producer's interval later).
    if (producersAdmitted && !producersAdmitted()) {
      entry.metrics.awaitingProducerPasses += 1;
      return "awaiting-producer";
    }
    if (commit) commitAdmission(entry, now);
    return "admitted";
  }

  // ONE PASS, AS A WORK LIST, AND WHY IT CAN BE SPREAD OVER TICKS (L5, b29).
  //
  // A pass is the list this host has always run in one go: every admitted
  // module's prepare, then every tick in `order`, then every finalize. With no
  // slice budget (the default for a host built without one, every test host, and
  // the sim warp) the whole list runs inside one tickAll(), exactly as before.
  //
  // With a slice budget the list is worked through over consecutive ticks: each
  // tickAll() runs items until the budget is spent (always at least one), and the
  // next one carries on where it stopped. The Living Universe pass used to hold
  // one space tick for 80-130 ms at 5k; spread, each tick carries one slice of it.
  //
  // THE ORDER IS UNCHANGED, AND THAT IS THE CONTRACT. Items run in exactly the
  // sequence the one-shot pass runs them, every item of a pass sees the pass's own
  // nowMs and slot values, and NO NEW PASS IS ADMITTED WHILE ONE IS IN FLIGHT --
  // so the next pass's economy can never run before this pass's flights or this
  // pass's persist. tests/livingModuleHostSlicedPass.test.js holds a sliced host
  // to the one-shot host's call sequence, item for item.
  //
  // WHY THE PASS'S nowMs AND NOT THE TICK'S. LU code keys per-pass work on the
  // pass time ("same nowMs = same pass"): _secondary/empireMiningRendezvous.js
  // resets its per-pass search budget when nowMs changes, livingStationCollection's
  // escort census is memoised per nowMs. A fresh time per item would reset those
  // per slice and multiply their work. Scene-facing timing (engagement, defence
  // stays) reads the scene's own clock (sceneTime) already. The staleness is
  // bounded by the deadline-aware slices below: a pass ends inside its second.
  //
  // A descriptor may split its tick into `stages` (an array of { id, run }). One
  // stage is one item. A stage that returns true has more to do: in a sliced pass
  // it is called again in the next tick, in a one-shot pass again at once. A
  // stage that throws costs what a throwing tick costs: the module's remaining
  // stages are skipped and its finalize still runs.
  //
  // `sliceStart` / `sliceEnd` (optional) bracket every slice boundary inside a
  // pass for a module whose prepare has run and whose finalize has not: a
  // resource that is "open for this pass" can be suspended while the rest of the
  // server runs between two ticks. A one-shot pass has no such boundary and never
  // calls them.
  const MAXIMUM_STAGE_REPEATS = 10_000;

  function resolveSliceBudgetMs() {
    const raw = typeof sliceBudgetOption === "function"
      ? sliceBudgetOption(getConfig())
      : sliceBudgetOption;
    const value = toFiniteNumber(raw, 0);
    return value > 0 ? value : 0;
  }

  // DEADLINE-AWARE SLICES. A pass may not overlap the next, so a pass that is
  // still running when its modules fall due again delays every per-pass budget
  // behind it (hulls placed, saves, flights). The deadline is the shortest
  // interval among the pass's admitted modules (livingUniverse: 1 s). Each slice
  // gets at least the configured budget, and more when the work this pass still
  // needs -- estimated from the last pass's total work -- would not otherwise fit
  // in the ticks left before the deadline: at most SLICE_STRETCH x the budget, the
  // ceiling once the deadline has passed. Reviewer 2 pre-read point 1.
  const SLICE_STRETCH = 3;
  function sliceBudgetFor(pass, baseMs) {
    if (!(baseMs > 0)) return 0;
    if (!(pass.deadlineMs > 0)) return baseMs;
    const ceilingMs = baseMs * SLICE_STRETCH;
    const leftMs = pass.deadlineMs - (workClock() - pass.startedAtWorkMs);
    if (leftMs <= spaceTickMs) return ceilingMs;
    const remainingMs = Math.max(0, (lastWorkBySignature.get(pass.signature) || 0) - pass.workMs);
    const ticksLeft = Math.max(1, Math.floor(leftMs / spaceTickMs) - 1);
    return Math.min(ceilingMs, Math.max(baseMs, remainingMs / ticksLeft));
  }

  // The admission half of a pass: the same sweeps, cap and outcomes as always.
  function admitPass(runtime, realNowMs) {
    const nowMs = toSimTime(realNowMs);
    const outcomes = {};
    const passStore = createPassStore();
    const admitted = [];
    const admittedIds = new Set();
    // Modules that wait for a producer's prepare are decided in a second sweep,
    // once every producer's own verdict is known -- a producer can be ordered
    // after its consumer (livingProtection 31, livingUniverse 40). A producer
    // that is itself waiting on another is not supported: it would not be in
    // the set yet.
    const { gating, sweep } = getAdmissionPlan();
    const now = toFiniteNumber(nowMs, Date.now());
    // The gated modules that are due this pass and have their producer; the cap
    // below picks who of them runs.
    const eligible = [];
    for (const entry of sweep) {
      const { id } = entry.descriptor;
      const producerIds = gating.get(id)?.producerIds;
      try {
        const verdict = admit(entry, runtime, nowMs, producerIds
          ? () => producerIds.every((producerId) => admittedIds.has(producerId))
          : null, !producerIds);
        if (verdict === "admitted") {
          if (producerIds) {
            eligible.push(entry);
          } else {
            admitted.push(entry);
            admittedIds.add(id);
          }
        } else {
          outcomes[id] = verdict;
        }
      } catch (error) {
        entry.metrics.errors += 1;
        entry.metrics.lastErrorMessage = error && error.message ? error.message : String(error);
        outcomes[id] = "error";
        getLog().warn(`[LivingModuleHost] ${id} gate failed: ${entry.metrics.lastErrorMessage}`);
      }
    }
    // AT MOST ONE SLOWER GATED CONSUMER PER PASS. They can only run in their
    // producer's passes, so left alone they pile onto the same pass (hunts 2 s,
    // protection 10 s and pirateMining 15 s all due together) and make one heavy
    // pass. The most overdue goes first; the others keep their throttle clock and
    // run in the next producer pass, so the cost is one producer interval per
    // module ahead of them. A consumer no slower than its producer (gasHarvesting,
    // 1000 ms) is exempt: it runs in every producer pass either way, and holding
    // it back would only make it miss passes.
    const capped = [];
    for (const entry of eligible) {
      const producerInterval = gating.get(entry.descriptor.id).producerIntervalMs;
      if (producerInterval <= 0 || entry.descriptor.tickIntervalMs <= producerInterval) {
        commitAdmission(entry, now);
        admitted.push(entry);
        admittedIds.add(entry.descriptor.id);
      } else {
        capped.push(entry);
      }
    }
    capped.sort((left, right) => overdueMs(right, now) - overdueMs(left, now)
      || left.descriptor.order - right.descriptor.order);
    capped.forEach((entry, index) => {
      const { id } = entry.descriptor;
      if (index === 0) {
        commitAdmission(entry, now);
        admitted.push(entry);
        admittedIds.add(id);
        return;
      }
      entry.metrics.deferredPasses += 1;
      // Deferral is measured from when the module became due (a never-run module: from its
      // first deferral), so a boot-time clock of 0 does not read as hours of delay.
      if (entry.deferredDueAtMs === null) {
        entry.deferredDueAtMs = entry.lastTickAtMs > 0
          ? entry.lastTickAtMs + entry.descriptor.tickIntervalMs : now;
      }
      entry.metrics.maxDeferralMs = Math.max(entry.metrics.maxDeferralMs, now - entry.deferredDueAtMs);
      outcomes[id] = "deferred";
    });
    // Back to `order` (stable): the second sweep admitted late, not ran late.
    admitted.sort((left, right) => left.descriptor.order - right.descriptor.order);
    // Phase by phase, module by module. The list is this way round -- not one
    // module through all its phases -- because that IS the prepare/finalize
    // contract: every prepare lands before any tick.
    const items = [];
    for (const phase of PHASES) {
      for (const entry of admitted) {
        if (phase === "tick" && Array.isArray(entry.descriptor.stages)) {
          entry.descriptor.stages.forEach((stage, index) => {
            items.push({ entry, phase, stage, first: index === 0,
              last: index === entry.descriptor.stages.length - 1 });
          });
          continue;
        }
        // A missing prepare/finalize is not an item; a missing tick cannot be (validate()).
        if (typeof entry.descriptor[phase] !== "function") continue;
        items.push({ entry, phase, stage: null, first: true, last: true });
      }
    }
    // The shortest interval among the admitted modules: when the next pass is due.
    const intervals = admitted.map((entry) => entry.descriptor.tickIntervalMs).filter((ms) => ms > 0);
    return {
      nowMs,
      deadlineMs: intervals.length > 0 ? Math.min(...intervals) : 0,
      signature: admitted.map((entry) => entry.descriptor.id).join(","),
      outcomes,
      passStore,
      admitted,
      gating,
      items,
      cursor: 0,
      repeats: 0,
      failedPhase: new Map(),
      startupObservation: startupObservation && {
        target: startupObservation,
        errors: new Map(admitted.map(entry => [entry.descriptor.id, entry.metrics.errors])),
      },
      // Per module: started (prepare ran clean) and closed (finalize ran), for the
      // slice hooks; and the tick time summed over its stages.
      opened: new Set(),
      closed: new Set(),
      tickMs: new Map(),
      workMs: 0,
      slices: 0,
      startedAtWorkMs: workClock(),
      done: false,
    };
  }

  // The module ids a slice boundary concerns: prepared clean, not yet finalized.
  function openModules(pass) {
    return pass.admitted.filter((entry) => pass.opened.has(entry.descriptor.id)
      && !pass.closed.has(entry.descriptor.id));
  }

  function callSliceHook(pass, hook, runtime) {
    for (const entry of openModules(pass)) {
      const handler = entry.descriptor[hook];
      if (typeof handler !== "function") continue;
      try {
        handler(buildContext(entry, runtime, pass.nowMs, pass.passStore));
      } catch (error) {
        entry.metrics.errors += 1;
        entry.metrics.lastErrorMessage = error && error.message ? error.message : String(error);
        getLog().warn(`[LivingModuleHost] ${entry.descriptor.id} ${hook} failed: `
          + entry.metrics.lastErrorMessage);
      }
    }
  }

  // Runs one item. Returns true when a stage asked to be called again.
  function runItem(pass, item, runtime, sliceInfo) {
    const { entry, phase, stage } = item;
    const { id } = entry.descriptor;
    const { failedPhase, gating, outcomes } = pass;
    // Only a failed prepare withdraws the module from the rest of the pass.
    // A failed tick keeps its finalize -- see the comment on runOnePhase.
    if (failedPhase.get(id) === "prepare") return false;
    if (phase === "tick" && failedPhase.has(id)) return false;
    // The producer was admitted but its prepare threw, so the slot is absent
    // and the consumer would only spend its interval on a pass without state.
    // Give the interval back; it runs in the next pass the producer opens.
    if (phase === "tick" && item.first && gating.has(id)
      && gating.get(id).producerIds.some((producerId) => failedPhase.get(producerId) === "prepare")) {
      entry.lastTickAtMs = entry.previousLastTickAtMs;
      entry.metrics.awaitingProducerPasses += 1;
      outcomes[id] = "awaiting-producer";
      // Marked as a failed TICK on purpose, not a failed prepare: the tick is skipped but a
      // finalize, if the consumer has one, still runs -- the same shape as a tick that threw,
      // so a resource the consumer opened in its own prepare is still closed. No shipped
      // consumer has a prepare or a finalize; the choice matters only for a future one.
      failedPhase.set(id, "tick");
      return false;
    }
    if (phase === "finalize") pass.closed.add(id);
    if (!stage) {
      const ok = runOnePhase(entry, phase, runtime, pass, outcomes, sliceInfo);
      if (!ok) failedPhase.set(id, phase);
      else if (phase === "prepare") pass.opened.add(id);
      return false;
    }
    const startedAt = Date.now();
    let more = false;
    try {
      section(id, () => {
        more = stage.run(buildContext(entry, runtime, pass.nowMs, pass.passStore, sliceInfo)) === true;
      });
    } catch (error) {
      pass.tickMs.delete(id);
      entry.metrics.errors += 1;
      entry.metrics.lastErrorMessage = error && error.message ? error.message : String(error);
      outcomes[id] = "error";
      getLog().warn(`[LivingModuleHost] ${id} tick stage ${stage.id} failed: `
        + entry.metrics.lastErrorMessage);
      failedPhase.set(id, "tick");
      return false;
    }
    pass.tickMs.set(id, (pass.tickMs.get(id) || 0) + (Date.now() - startedAt));
    if (more) return true;
    if (item.last) {
      entry.metrics.passes += 1;
      // pass.nowMs is clock time (admitPass); a missing one falls back to the clock's now, never raw wall time.
      entry.metrics.lastTickAtMs = toFiniteNumber(pass.nowMs, toSimTime());
      entry.metrics.lastDurationMs = pass.tickMs.get(id) || 0;
      entry.metrics.totalDurationMs += entry.metrics.lastDurationMs;
      outcomes[id] = "ticked";
      pass.tickMs.delete(id);
    }
    return false;
  }

  // Works through a pass's items: all of them with no budget, otherwise until
  // the budget is spent. A slice always runs at least one item, so a pass
  // always finishes.
  function workPass(pass, runtime, baseBudgetMs, sliceStartedAtMs) {
    const budgetMs = sliceBudgetFor(pass, baseBudgetMs);
    if (budgetMs > baseBudgetMs) slicingMetrics.stretchedSlices += 1;
    const sliced = budgetMs > 0;
    const resumed = pass.cursor > 0 || pass.repeats > 0;
    if (resumed) callSliceHook(pass, "sliceStart", runtime);
    const sliceInfo = {
      sliced,
      // The pass has been or is being spread over ticks -- true too when the rest
      // of a spread pass is finished one-shot (stop, sim warp, key set to 0), so
      // its finalize still measures work, not the wall since open. Reviewer 2 S1.
      spread: sliced || pass.slices > 0,
      passWorkMs: () => pass.workMs + (workClock() - sliceStartedAtMs),
      sliceElapsedMs: () => workClock() - sliceStartedAtMs,
      sliceRemainingMs: () => (sliced
        ? Math.max(0, budgetMs - (workClock() - sliceStartedAtMs))
        : Infinity),
    };
    while (pass.cursor < pass.items.length) {
      const item = pass.items[pass.cursor];
      let more = false;
      try {
        more = runItem(pass, item, runtime, sliceInfo);
      } catch (error) {
        // runItem guards every module call; this is the host's own fault.
        pass.startupObservation?.errors.delete(item.entry.descriptor.id);
        getLog().warn(`[LivingModuleHost] pass item failed: ${error && error.message}`);
        more = false;
      }
      if (more) {
        pass.repeats += 1;
        if (pass.repeats >= MAXIMUM_STAGE_REPEATS) {
          pass.startupObservation?.errors.delete(item.entry.descriptor.id);
          getLog().warn(`[LivingModuleHost] ${item.entry.descriptor.id} stage `
            + `${item.stage && item.stage.id} asked for more ${pass.repeats} times in one pass; moving on`);
          more = false;
        } else if (sliced && workClock() - sliceStartedAtMs >= budgetMs) {
          break;
        } else {
          // Budget left in this slice (a stretched deadline slice especially):
          // call the stage again now rather than waste the rest of the tick.
          // Reviewer 2 L5 F2.
          continue;
        }
      }
      pass.cursor += 1;
      if (sliced && workClock() - sliceStartedAtMs >= budgetMs) break;
    }
    const sliceMs = Math.max(0, workClock() - sliceStartedAtMs);
    pass.workMs += sliceMs;
    pass.slices += 1;
    slicingMetrics.slices += 1;
    slicingMetrics.lastSliceMs = sliceMs;
    slicingMetrics.maxSliceMs = Math.max(slicingMetrics.maxSliceMs, sliceMs);
    if (pass.cursor >= pass.items.length) {
      pass.done = true;
      for (const entry of pass.admitted) {
        const id = entry.descriptor.id;
        if (pass.outcomes[id] === undefined) pass.outcomes[id] = "ticked";
        const observed = pass.startupObservation;
        if (observed) {
          const clean = pass.outcomes[id] === "ticked" && !pass.failedPhase.has(id) &&
            observed.errors.get(id) === entry.metrics.errors;
          observed.target.set(id, clean ? entry.metrics.errors : null);
        }
      }
      const spanMs = Math.max(0, workClock() - pass.startedAtWorkMs);
      if (!lastWorkBySignature.has(pass.signature) && lastWorkBySignature.size >= MAXIMUM_SIGNATURES) {
        lastWorkBySignature.delete(lastWorkBySignature.keys().next().value);
      }
      lastWorkBySignature.set(pass.signature, pass.workMs);
      // The pass figures below describe passes with a cadence (a module with an
      // interval); the every-tick passes of interval-0 modules alone would bury them.
      if (!(pass.deadlineMs > 0)) return;
      slicingMetrics.passes += 1;
      if (pass.slices > 1) slicingMetrics.slicedPasses += 1;
      slicingMetrics.lastPassSlices = pass.slices;
      slicingMetrics.maxPassSlices = Math.max(slicingMetrics.maxPassSlices, pass.slices);
      slicingMetrics.lastPassWorkMs = pass.workMs;
      slicingMetrics.lastPassSpanMs = spanMs;
      slicingMetrics.maxPassSpanMs = Math.max(slicingMetrics.maxPassSpanMs, spanMs);
      recentSpansMs.push(spanMs);
      recentPassEndsMs.push(workClock());
      if (recentSpansMs.length > RECENT_PASSES) recentSpansMs.shift();
      if (recentPassEndsMs.length > RECENT_PASSES) recentPassEndsMs.shift();
      return;
    }
    callSliceHook(pass, "sliceEnd", runtime);
  }

  function passOutcomes(pass) {
    if (pass.done) return pass.outcomes;
    const view = { ...pass.outcomes };
    for (const entry of pass.admitted) {
      if (view[entry.descriptor.id] === undefined) view[entry.descriptor.id] = "running";
    }
    return view;
  }

  // Every module in its own try/catch, in every phase -- see design rule 1 at the
  // top of this file. One module throwing must never stop the others ticking.
  //
  // WHICH PHASES A FAILURE COSTS, AND THE ASYMMETRY IS THE POINT.
  //
  //   prepare threw -- the module loses its tick AND its finalize. Its resource
  //     was never opened, so there is nothing to close, and running the rest of a
  //     module whose setup failed is how a half-open resource gets used.
  //   tick threw -- the module STILL gets its finalize. Its resource IS open. For
  //     livingUniverse that is the population state, and state opened and never
  //     persisted is a worse outcome than the error that caused it.
  //
  // Neither stops any other module, which is the whole trade. The slots the failed
  // module would have produced are simply absent, and every consumer declares what
  // it does then.
  //
  // tickOptions.oneShot: run the pass (and finish one in flight) inside this call
  // whatever the slice budget says -- the sim warp steps the clock per call.
  function tickAll(runtime, realNowMs = Date.now(), tickOptions = {}) {
    lastRuntime = runtime;
    const budgetMs = tickOptions && tickOptions.oneShot === true ? 0 : resolveSliceBudgetMs();
    if (inFlightPass) {
      const pass = inFlightPass;
      workPass(pass, runtime, budgetMs, workClock());
      if (pass.done) inFlightPass = null;
      // A sliced tick that carried a pass starts nothing new: the next pass is
      // admitted on the next tick, which keeps one pass at a time.
      if (!pass.done || budgetMs > 0) return passOutcomes(pass);
    }
    const sliceStartedAtMs = workClock();
    const pass = admitPass(runtime, realNowMs);
    // Nothing admitted (most ticks): nothing to run and nothing to count.
    if (pass.items.length === 0) return pass.outcomes;
    workPass(pass, runtime, budgetMs, sliceStartedAtMs);
    if (!pass.done) inFlightPass = pass;
    return passOutcomes(pass);
  }

  function runOnePhase(entry, phase, runtime, pass, outcomes, sliceInfo) {
    const { descriptor } = entry;
    const now = toFiniteNumber(pass.nowMs, toSimTime());
    const handler = descriptor[phase];
    const startedAt = Date.now();
    // The tick keeps the bare module id as its profile section, because that key
    // is what runtimePerformanceTelemetry already reports per module and a rename
    // would silently empty that row. The bracketing phases get their own suffixed
    // sections, so a slow initialize or persist is visible rather than folded in.
    const sectionName = phase === "tick" ? descriptor.id : `${descriptor.id}:${phase}`;
    try {
      section(sectionName, () => handler(
        buildContext(entry, runtime, now, pass.passStore, sliceInfo),
      ));
    } catch (error) {
      if (phase === "prepare" && error && error.code === NOT_READY_CODE) {
        entry.metrics.notReadyPasses += 1;
        outcomes[descriptor.id] = "building";
        return false;
      }
      entry.metrics.errors += 1;
      entry.metrics.lastErrorMessage = error && error.message ? error.message : String(error);
      outcomes[descriptor.id] = "error";
      getLog().warn(`[LivingModuleHost] ${descriptor.id} ${phase} failed: `
        + entry.metrics.lastErrorMessage);
      return false;
    }
    if (phase !== "tick") return true;
    entry.metrics.passes += 1;
    entry.metrics.lastTickAtMs = now;
    entry.metrics.lastDurationMs = Date.now() - startedAt;
    entry.metrics.totalDurationMs += entry.metrics.lastDurationMs;
    outcomes[descriptor.id] = "ticked";
    return true;
  }

  // options.details === false (LU JOB M, 20 Nov 2026): skip every module's own status() projection.
  // Four of them (livingUniverse, livingEconomy, livingRoaming, livingConflict) each walk the whole
  // census, uncached; the Monitor's module list reads only the host's own fields, and asking for the
  // details cost 4 walks per /universe read (8 per 10 s at 10k, ~0.5 s of the game thread).
  function getStatus(realNowMs = Date.now(), options = {}) {
    const now = toSimTime(realNowMs);
    const details = !(options && options.details === false);
    const modules = listEntries().map((entry) => {
      const { descriptor } = entry;
      const base = {
        id: descriptor.id,
        enabled: isEnabled(descriptor),
        gateKey: descriptor.gateKey,
        tickIntervalMs: descriptor.tickIntervalMs,
        order: descriptor.order,
        // On the status projection because "which module was supposed to produce
        // the value this one is missing" is the first question a stalled pass
        // raises, and the answer was previously only in the source.
        produces: [...descriptor.produces],
        consumes: [...descriptor.consumes],
        phases: PHASES.filter((phase) => typeof descriptor[phase] === "function"),
        lastTickAtMs: entry.metrics.lastTickAtMs,
        sinceLastTickMs: entry.metrics.lastTickAtMs > 0
          ? Math.max(0, now - entry.metrics.lastTickAtMs)
          : null,
        clamps: buildClampReader(descriptor.id).all(),
        metrics: { ...entry.metrics },
      };
      if (!descriptor.status || !details) return base;
      // A module's own status must never take the host's status down with it.
      try {
        return { ...base, detail: descriptor.status(buildContext(entry, null, now)) };
      } catch (error) {
        return { ...base, detail: null, detailError: error && error.message };
      }
    });
    return {
      moduleCount: modules.length,
      enabledCount: modules.filter((module) => module.enabled).length,
      modules,
      slicing: {
        budgetMs: resolveSliceBudgetMs(),
        passInFlight: inFlightPass !== null,
        ...slicingMetrics,
        recentPassSpanP50Ms: percentile(recentSpansMs, 0.5),
        recentPassSpanP95Ms: percentile(recentSpansMs, 0.95),
        // Passes completed in the last minute of the work clock.
        passesLastMinute: recentPassEndsMs.filter((endMs) => workClock() - endMs <= 60_000).length,
      },
    };
  }

  function listModules() {
    return listEntries().map((entry) => entry.descriptor);
  }

  function reset() {
    admissionPlan = null;
    inFlightPass = null;
    startupObservation = null;
    lastWorkBySignature.clear();
    registry.clear();
  }

  // Runs the rest of a pass in flight now, one-shot, and starts nothing new: the
  // server stop calls this after the ticks have stopped, so a stop between two
  // stages still runs that pass's remaining stages and its finalize (the
  // population persist) before the economy drains and the store flushes.
  // Reviewer 2 pre-read point 4.
  function finishPassInFlight(runtime = lastRuntime) {
    if (!inFlightPass) return null;
    const pass = inFlightPass;
    workPass(pass, runtime, 0, workClock());
    inFlightPass = null;
    return passOutcomes(pass);
  }

  function percentile(values, fraction) {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((left, right) => left - right);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))];
  }

  // True while a sliced pass has items left. A caller that must see a finished
  // pass (shutdown, a test) can finish it with tickAll(runtime, now, { oneShot: true }).
  function isPassInFlight() {
    return inFlightPass !== null;
  }

  // A listening socket or an admitted tick says nothing about successful
  // preparation and finalization. Observe full passes only while confirming an update.
  function observeStartupCompletion() {
    const outcomes = new Map();
    startupObservation = outcomes;
    return {
      read() {
        return listEntries().filter(entry => isEnabled(entry.descriptor)).map(entry => ({
          id: entry.descriptor.id,
          complete: startupObservation === outcomes && outcomes.get(entry.descriptor.id) === entry.metrics.errors,
        }));
      },
      stop() {
        if (startupObservation === outcomes) startupObservation = null;
      },
    };
  }

  const api = {
    register,
    validateSlotGraph,
    tickAll,
    toSimTime,
    getClock: () => clock,
    getStatus,
    listModules,
    readClamp,
    reset,
    isPassInFlight,
    finishPassInFlight,
    observeStartupCompletion,
    getSliceBudgetMs: resolveSliceBudgetMs,
  };
  return api;
}

let defaultHost = null;
let defaultModulesRegistered = false;

// Production wiring. The descriptors live in ./livingModules/, discovered the
// way flightFamilies does it, so a new module is one file and no core edit.
function getDefaultLivingModuleHost(options = {}) {
  if (!defaultHost) {
    // L5: the production host spreads each pass over ticks; 0 in the config
    // (livingUniverseTickSliceMs) is the old one-shot pass. Read per pass, so the
    // key applies without a restart.
    const sliceSpec = require(path.join(__dirname, "./livingModuleClamps")).livingUniverse.tickSliceMs;
    defaultHost = createLivingModuleHost({
      clock: require(path.join(__dirname, "./livingSimClock")).getDefaultLivingSimClock(),
      sliceBudgetMs: (config) => applyClamp(sliceSpec, config),
      ...options,
    });
  }
  if (!defaultModulesRegistered) {
    defaultModulesRegistered = true;
    const registerDefaults = require(path.join(__dirname, "./livingModules"));
    registerDefaults(defaultHost);
  }
  return defaultHost;
}

// The stop path's call (livingEconomyRuntime.shutdown, which the game runtime
// lifecycle calls after ticking stopped and before the store flush): finishes the
// default host's pass in flight on the runtime it was ticking, if a default host
// exists at all -- never builds one at shutdown.
function finishDefaultPassInFlight(runtime) {
  return defaultHost ? defaultHost.finishPassInFlight(runtime === undefined ? undefined : runtime) : null;
}

module.exports = {
  createLivingModuleHost,
  getDefaultLivingModuleHost,
  finishDefaultPassInFlight,
  applyClamp,
  createClampReader,
  NOT_READY_CODE,
};
