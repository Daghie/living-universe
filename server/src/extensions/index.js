"use strict";

const path = require("path");

const { createExtensionHost } = require(path.join(__dirname, "host"));
const { POINTS } = require(path.join(__dirname, "points"));

// Process-wide. space/runtime.js reaches this the same way it reaches config
// and log: a top-level require. Threading runtimeContext through 56,000 lines
// is not an option.
const host = createExtensionHost();

module.exports = { POINTS, host };
