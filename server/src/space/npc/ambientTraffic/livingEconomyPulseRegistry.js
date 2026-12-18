"use strict";

const { isPending: isPersistencePending } = require("../../../_secondary/persistencePending");

// The economy pulse, as a registry of stages instead of a 187-line function.
//
// WHAT THIS REPLACES. livingEconomyRuntime.runPulse was one function holding 23
// stages as string literals, in an order that was load-bearing and documented in
// prose comments rather than anywhere a reader or a test could see it. Adding a
// stage -- and "proper manufacturing" is at least one, probably several -- meant
// editing that function. Each stage's interface had also been invented
// separately, so one concept had three names: `adjustStock`/`adjustStocks` in two
// stages and `submitAdjustments` in a third, for the same seam.
//
// Shaped after ./livingModules/index.js and ../governance/npcCatalogRegistry.js,
// which are the two registries that already work in this tree. The header of the
// second one is the argument for this file: "There were two hardcoded lists of
// them and they were not the same list."
//
// THREE RULES, AND EACH IS PAID FOR BY A DEFECT THAT WAS LIVE IN runPulse.
//
//   1. THE PORT IS FROZEN AND VALIDATED AT REGISTRATION. Each stage received a
//      bespoke dependency bag, and because a bag cannot promise its members
//      exist, the callees defended themselves: there were 83
//      `typeof x === "function"` guards across the cluster. A stage declares the
//      port keys it needs, the registry checks them once when the stage is
//      registered, and a missing member is an error where the author can see it
//      rather than a silent no-op inside a 100 ms tick. This is the pattern
//      livingEconomyRuntime's own NULL_WORLD_PORT already used, applied to the
//      other bags for the first time.
//
//   2. THE PORT CARRIES THE RUNTIME'S OWN FUNCTIONS, SO A STAGE FILE IMPORTS
//      NOTHING FROM THE RUNTIME. That is not tidiness, it is the only way to do
//      this without undoing work: the stage bodies call module-private functions
//      of livingEconomyRuntime, and moving stages into files by EXPORTING those
//      functions would have re-widened the interface that
//      2026-09-01-half-of-both-runtime-interfaces-has-no-consumer had just
//      narrowed by 61 symbols. A port is a runtime value, not an export.
//
//   3. ORDER IS DATA AND THE DEPENDENCIES ARE CHECKED. A stage declares what it
//      produces and consumes; the registry refuses a stage that reads a value no
//      earlier stage produces. `stockMap` is read by fourteen stages and
//      `planningShard` by four, and before this the only thing keeping them in
//      order was the sequence of statements.

const fs = require("fs");
const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

function fail(message) {
  throw new Error(`Pulse stage registration failed: ${message}`);
}

function requireStringArray(id, field, value) {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) fail(`"${id}" ${field} must be an array of names`);
  const seen = new Set();
  for (const name of value) {
    if (typeof name !== "string" || name === "") {
      fail(`"${id}" ${field} holds a name that is not a non-empty string`);
    }
    if (seen.has(name)) fail(`"${id}" ${field} names "${name}" twice`);
    seen.add(name);
  }
  return Object.freeze([...value]);
}

function createPulseRegistry(options = {}) {
  // The port keys that exist. Passed in by livingEconomyRuntime, which is the
  // only thing that knows what its own private functions are called. Given at
  // construction rather than at run time so `requires` can be checked when the
  // stage registers -- rule 1 above.
  const portKeys = new Set(options.portKeys || []);
  const stages = new Map();

  function register(descriptor) {
    if (!descriptor || typeof descriptor !== "object") fail("descriptor is not an object");
    const id = descriptor.id;
    if (typeof id !== "string" || id === "") fail("a stage is missing its id");
    if (typeof descriptor.run !== "function") fail(`"${id}" run must be a function`);
    if (!Number.isFinite(descriptor.order)) {
      fail(`"${id}" needs a finite order, which is its place in the pulse`);
    }
    if (stages.has(id)) fail(`"${id}" is already registered`);
    for (const entry of stages.values()) {
      if (entry.order === descriptor.order) {
        // Two stages at one order is an undefined sequence, and the pulse's
        // sequence is load-bearing in at least four documented places.
        fail(`"${id}" and "${entry.id}" share order ${descriptor.order}`);
      }
    }

    const requires = requireStringArray(id, "requires", descriptor.requires);
    for (const key of requires) {
      if (!portKeys.has(key)) {
        fail(`"${id}" requires port member "${key}", which the economy port does not provide`);
      }
    }
    const frozen = Object.freeze({
      ...descriptor,
      requires,
      produces: requireStringArray(id, "produces", descriptor.produces),
      consumes: requireStringArray(id, "consumes", descriptor.consumes),
      optionalConsumes: requireStringArray(id, "optionalConsumes", descriptor.optionalConsumes),
    });
    for (const name of frozen.optionalConsumes) {
      if (!frozen.consumes.includes(name)) fail(`"${id}" optional input "${name}" is not declared in consumes`);
    }
    stages.set(id, frozen);
    return frozen;
  }

  function list() {
    return [...stages.values()].sort((left, right) => left.order - right.order);
  }

  // Rule 3. Run after the whole directory is registered, because a stage may be
  // registered before the one that produces a value it consumes.
  function validate() {
    const producerOf = new Map();
    for (const stage of list()) {
      for (const name of stage.produces) {
        const existing = producerOf.get(name);
        if (existing) fail(`"${stage.id}" and "${existing}" both produce "${name}"`);
        producerOf.set(name, stage.id);
      }
    }
    for (const stage of list()) {
      for (const name of stage.consumes) {
        const producer = producerOf.get(name);
        if (!producer) fail(`"${stage.id}" consumes "${name}", which no stage produces`);
        const producerStage = stages.get(producer);
        if (producerStage.order >= stage.order) {
          fail(`"${stage.id}" (order ${stage.order}) consumes "${name}" but its producer `
            + `"${producer}" (order ${producerStage.order}) does not run earlier`);
        }
      }
    }
    return true;
  }

  // One pulse's produced values. Checked against the reading stage's own
  // declaration, so an undeclared read cannot slip past validate().
  function createPassStore() {
    const values = new Map();
    return {
      discard(names) { for (const name of names) values.delete(name); },
      viewFor(stage) {
        return {
          set(name, value) {
            if (!stage.produces.includes(name)) {
              fail(`"${stage.id}" set "${name}", which it does not declare in produces`);
            }
            values.set(name, value);
            return value;
          },
          has(name) {
            return values.has(name);
          },
          get(name) {
            if (!stage.consumes.includes(name) && !stage.produces.includes(name)) {
              fail(`"${stage.id}" read "${name}", which it does not declare`);
            }
            return values.get(name);
          },
        };
      },
    };
  }

  // The pulse. Sequential and awaited, because the stages mutate shared economy
  // state and their order is the thing this file exists to make explicit --
  // running them concurrently would be a different program.
  //
  // Stages fail independently. Consumers without a produced value are deferred,
  // rather than handed invented stock; unrelated stages still run. The one error
  // that is never isolated is a paused X-Eve production circuit: it ends the
  // pulse, so nothing settles without its journal event.
  //
  // Returns the ids of the stages that failed. A pulse with any failed stage is a
  // failed pulse to the caller, which counts and escalates it. `failedStages` is
  // also on the context, so the last stage can see the failures before it.
  let waitingRun = null;
  async function run(context) {
    const owner = context.port?.runtimeState || context.state || context.port;
    const resume = waitingRun?.owner === owner ? waitingRun : null;
    const passStore = resume?.passStore || createPassStore();
    const { runStage } = context;
    const failedStages = context.failedStages = resume?.failedStages || [];
    const ordered = list();
    for (let index = resume?.index || 0; index < ordered.length; index++) {
      const stage = ordered[index];
      const view = passStore.viewFor(stage);
      // eslint-disable-next-line no-await-in-loop
      try {
        const missing = stage.consumes.filter(name => !stage.optionalConsumes.includes(name) && !view.has(name));
        if (missing.length) throw new Error('STAGE_INPUT_UNAVAILABLE: ' + missing.join(', '));
        await runStage(stage.id, () => stage.run({ ...context, pass: view, stage }));
      } catch (error) {
        if (isPersistencePending(error)) {
          waitingRun = { owner, passStore, index, failedStages };
          throw error;
        }
        passStore.discard(stage.produces);
        if (error && error.xEveProductionPaused === true) throw error;
        failedStages.push(stage.id);
        require("../../../_secondary/economyFailureIsolation").failItem(
          context.port?.runtimeState || context.state || {}, stage.id, "stage", error,
          context.nowMs || simNow(), context.reportFailure);
      }
    }
    waitingRun = null;
    return failedStages;
  }

  return { register, validate, list, run };
}

// Discovered the way ./livingModules/index.js discovers descriptors: drop a file
// in ./livingEconomyPulseStages/ and it registers.
//
// Filenames carry a numeric prefix here, unlike livingModules/, because 23 stages
// read far better in directory order than sorted alphabetically -- but the prefix
// is a reading aid only. `order` is the authority, and the guard test asserts the
// two agree so a renamed file cannot silently move a stage.
function stagesDirectory() {
  return path.join(__dirname, "livingEconomyPulseStages");
}

function listStageFiles() {
  return fs.readdirSync(stagesDirectory())
    .filter((name) => name.endsWith(".js"))
    .sort();
}

function registerPulseStages(registry) {
  for (const name of listStageFiles()) {
    try {
      registry.register(require(path.join(stagesDirectory(), name)));
    } catch (error) {
      const reason = error && error.message
        ? String(error.message).replace(/^Pulse stage registration failed:\s*/, "")
        : String(error);
      // Name the file. The registry's own message is built from the descriptor,
      // so a file that is not a descriptor reports an absent id and the stack
      // points at this loop rather than at the file the loop was on -- the same
      // defect livingModules/index.js carries a comment about.
      throw new Error(
        `Pulse stage registration failed for "${name}": ${reason} — ` +
        "livingEconomyPulseStages/ holds stage descriptors only; a helper belongs " +
        "one directory up, beside livingEconomyPulseRegistry.js.",
        { cause: error },
      );
    }
  }
  registry.validate();
  return registry;
}

module.exports = {
  createPulseRegistry,
  registerPulseStages,
  listStageFiles,
  stagesDirectory,
};
