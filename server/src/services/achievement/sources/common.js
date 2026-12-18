"use strict";

// Helpers every achievement source shares. They live in the runtime and are read lazily, because the runtime
// loads the sources (a direct require here would be circular).
function runtime() {
  return require("../achievementRuntime");
}

module.exports = {
  get METHOD_IDS() { return runtime().METHOD_IDS; },
  get helpers() { return runtime()._helpers; },
  get state() { return require("../achievementState"); },
};
