"use strict";

// The corporation tables as LU 1.0.2 (stock 261130.2) saved them: today's generator without stock 261223.2's pending
// medal awards. Loads the schema modules a second time, so the ones the test already holds stay as they are.
const assert = require("node:assert/strict");
const path = require("node:path");
const SCHEMA = path.join(__dirname, "../../src/gameStore/shared-schema");

module.exports = function corporationSqlBeforeMedalAwards() {
  const loaded = () => Object.keys(require.cache).filter(file => file.startsWith(SCHEMA));
  const before = new Map(loaded().map(file => [file, require.cache[file]]));
  for (const file of before.keys()) delete require.cache[file];
  try {
    const schema = require(path.join(SCHEMA, "corporationRuntimeSchema"));
    assert.equal(schema.pendingMedalAwardChildren.splice(0).length, 1, "the medal award child was there to leave out");
    return schema.corporationRuntimeSchema();
  } finally {
    for (const file of loaded()) delete require.cache[file];
    for (const [file, module] of before) require.cache[file] = module;
  }
};
