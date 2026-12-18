"use strict";

// Achievement event sources, one module per domain. Each module exports
//   METHOD_IDS  the contribution methods it credits (name -> method id, the ids of the 24.02 catalogue)
//   <adapters>  functions the domain code calls with facts it has already verified
// The runtime (../achievementRuntime.js) merges every module in this folder, so adding a source is one new
// file here plus the hook in the domain that owns the event. Shared helpers come from ./common.js.
const fs = require("fs");
const path = require("path");

const METHOD_IDS = {};
const adapters = {};

for (const file of fs.readdirSync(__dirname).sort()) {
  if (!file.endsWith(".js") || file === "index.js" || file === "common.js") continue;
  const source = require(path.join(__dirname, file));
  Object.assign(METHOD_IDS, source.METHOD_IDS || {});
  for (const [name, value] of Object.entries(source)) {
    if (name !== "METHOD_IDS" && typeof value === "function") adapters[name] = value;
  }
}

module.exports = { METHOD_IDS, adapters };
