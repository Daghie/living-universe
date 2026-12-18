"use strict";

const { createAnomalyBinding } = require("./generatedAnomalyBinding");
const binding = createAnomalyBinding({ label: "drone", family: "drone_anomaly", packID: "evejs.drone-anomalies",
  namespace: "generatedPackDroneAnomalies", schema: "evejs.generated-pack-drone-anomalies.v1",
  bindingField: "nativeDroneBinding", authoringField: "droneAuthoring",
  capability: "dungeon.generated-drone-anomaly-bindings.v1", errorCode: "CONTENT_PACK_GENERATED_DRONE_UNAVAILABLE" });

module.exports = { CAPABILITY: binding.CAPABILITY, POLICY_VERSION: binding.POLICY_VERSION,
  projectDroneAuthoring: binding.projectAuthoring, validateDroneBinding: binding.validateBinding,
  resolveDroneBinding: binding.resolveBinding };
