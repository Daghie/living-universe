"use strict";

const { createAnomalyBinding } = require("./generatedAnomalyBinding");
const binding = createAnomalyBinding({ label: "combat", family: "combat_anomaly", packID: "evejs.combat-anomalies",
  namespace: "generatedPackCombatAnomalies", schema: "evejs.generated-pack-combat-anomalies.v1",
  bindingField: "nativeCombatBinding", authoringField: "combatAuthoring",
  capability: "dungeon.generated-combat-anomaly-bindings.v1", errorCode: "CONTENT_PACK_GENERATED_COMBAT_UNAVAILABLE" });

module.exports = { CAPABILITY: binding.CAPABILITY, POLICY_VERSION: binding.POLICY_VERSION,
  projectCombatAuthoring: binding.projectAuthoring, validateCombatBinding: binding.validateBinding,
  resolveCombatBinding: binding.resolveBinding };
