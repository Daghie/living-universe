"use strict";

// Living Universe add-on on stock activeImplantModifiers: after a live
// skillTrainingSpeed change the learning attributes carry, as their old value,
// the value the client held (unscaled value at the previous multiplier).
// Without options.previousMultiplier the stock payloads are left untouched.
const path = require("path");
const {
  getSkillTrainingSpeedMultiplier,
} = require(path.join(__dirname, "../../services/skills/training/skillTrainingSpeed"));

// Stock tuple: [name, charID, charID, attributeID, when, value, oldValue, when]
function withPreviousValues(changes, options) {
  const previous = Number(options && options.previousMultiplier);
  if (!(Number.isFinite(previous) && previous > 0)) {
    return changes;
  }
  const current = getSkillTrainingSpeedMultiplier();
  for (const change of changes) {
    change[6] = (change[5] / current) * previous;
  }
  return changes;
}

module.exports = { withPreviousValues };
