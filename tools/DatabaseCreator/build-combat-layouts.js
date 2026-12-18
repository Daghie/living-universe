"use strict";

const native = require("./build-anomaly-layouts");
const selector = require("../ClientDungeonCompiler/build-combat-anomaly-target-manifest");
const spec = Object.freeze({ family: "combat_anomaly", packID: "evejs.combat-anomalies",
  schema: "evejs.generated-pack-combat-anomalies.v1", selector });

const compileCombatLayouts = options => native.compileAnomalyLayouts(options, spec);
const buildCombatLayouts = options => native.buildAnomalyLayouts(options, spec);

module.exports = { buildCombatLayouts, compileCombatLayouts };
