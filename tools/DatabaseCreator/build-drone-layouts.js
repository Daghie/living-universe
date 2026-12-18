"use strict";

const native = require("./build-anomaly-layouts");
const selector = require("../ClientDungeonCompiler/build-drone-anomaly-target-manifest");
const spec = Object.freeze({ family: "drone_anomaly", packID: "evejs.drone-anomalies",
  schema: "evejs.generated-pack-drone-anomalies.v1", selector });

const compileDroneLayouts = options => native.compileAnomalyLayouts(options, spec);
const buildDroneLayouts = options => native.buildAnomalyLayouts(options, spec);

module.exports = { buildDroneLayouts, compileDroneLayouts };
