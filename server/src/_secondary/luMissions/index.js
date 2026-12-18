"use strict";

// LU missions (b26): the framework instance the service built, for the LU Monitor and tests.
// Null while the switch is off.

let sharedFramework = null;

function setShared(framework) {
  sharedFramework = framework || null;
  return sharedFramework;
}

function shared() {
  return sharedFramework;
}

module.exports = { setShared, shared, ...require("./framework") };
