"use strict";

function installObservatoryFlashpoints() {
  require("./flashpointHooks").install(require("./flashpointRuntime"));
}

module.exports = { installObservatoryFlashpoints };
