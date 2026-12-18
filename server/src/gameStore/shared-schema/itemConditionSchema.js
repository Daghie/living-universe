// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const healthFields = [
  ["damage", "damage", "real"], ["charge", "charge", "real"], ["armorDamage", "armor_damage", "real"],
  ["shieldCharge", "shield_charge", "real"], ["incapacitated", "incapacitated", "bool"],
];

function conditionNode(table) {
  return {
    table,
    fields: healthFields,
    children: [{
      property: "heat", kind: "object",
      node: {
        table: `${table}_heat`,
        fields: [
          ["atMs", "recorded_unix_ms", "real"], ["high", "high_rack_heat", "real"],
          ["med", "medium_rack_heat", "real"], ["low", "low_rack_heat", "real"],
        ],
      },
    }],
  };
}

function moduleNode(table) {
  return {
    table,
    fields: [
      ...healthFields, ["online", "online", "bool"], ["skillPoints", "skill_points", "int"],
      ["serviceFuelOnlineAt", "fuel_online_unix_ms", "int"], ["serviceFuelLastCycleAt", "fuel_last_cycle_unix_ms", "int"],
      ["serviceFuelNextCycleAt", "fuel_next_cycle_unix_ms", "int"],
    ],
  };
}

module.exports = { conditionNode, moduleNode };
