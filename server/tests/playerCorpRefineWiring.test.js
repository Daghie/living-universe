"use strict";

require("./helpers/testEnv")();

// lib/wiring's refine-yield estimator (the V-7 refineYield dep) over fake eve.js
// modules, fed skills in the shape the member reader hands back: { typeID: level }.

const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

const { buildReprocessYield } = require("../src/_secondary/playerCorporations/wiring");

const REPROCESSING = 3385;
const EFFICIENCY = 3389;
const VELDSPAR_SKILL = 12180;
const VELD = 1230;

function withGameModules(modules, body) {
  const realLoad = Module._load;
  Module._load = function patched(request, ...rest) {
    if (typeof request === "string") {
      const normal = request.replace(/\\/g, "/");
      for (const [suffix, loaded] of Object.entries(modules)) if (normal.endsWith(suffix)) return loaded;
    }
    return realLoad.call(this, request, ...rest);
  };
  try {
    return body();
  } finally {
    Module._load = realLoad;
  }
}

test("buildReprocessYield: member-shaped skills ({ typeID: level }) raise the estimated yield", () => {
  const modules = {
    "reprocessingConstants": { TYPE_REPROCESSING: REPROCESSING, TYPE_REPROCESSING_EFFICIENCY: EFFICIENCY, TYPE_SCRAPMETAL_PROCESSING: 12196, DEFAULT_STATION_REPROCESSING_EFFICIENCY: 0.5, ATTRIBUTE_REFINING_YIELD_MUTATOR: 379 },
    "reprocessingStaticData": { getReprocessingProfile: () => ({ reprocessingSkillType: VELDSPAR_SKILL }), getAdjustedAveragePrice: () => 1 },
    "reprocessingRuntime": { buildReprocessingQuotesForItems: () => ({}) },
    "liveFittingState": { getTypeAttributeValue: () => 3 },
  };
  withGameModules(modules, () => {
    const estimator = buildReprocessYield();
    const none = estimator.estimateYield({ skills: {}, typeID: VELD });
    const trained = estimator.estimateYield({ skills: { [REPROCESSING]: 5, [EFFICIENCY]: 5, [VELDSPAR_SKILL]: 5 }, typeID: VELD });
    assert.equal(none, 0.5);
    assert.ok(trained > none && trained <= 1, `trained ${trained}`);
  });
});
