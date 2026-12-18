"use strict";

// The contract a verify script checks against config: port fidelity and operator
// tuning are different questions and get different assertions.
//
// A verify script asks two things about a setting, and conflating them is what
// made tuning config/xeve.json report a PORT failure -- the classification that
// is supposed to mean the merged code and the suite disagree:
//
//   assertShippedDefault(key, expected)  the number the port owns. Checked against
//                                        the generated schema, because a bad
//                                        re-port is what moves a shipped default.
//   readConfiguredNumber(key)            the number the operator owns. Checked only
//                                        against the min/max the schema declares,
//                                        so tuning a setting stays legal and a
//                                        value that reached the runtime unclamped
//                                        still fails.
//
// Three scripts each carried their own copy of this. It lives here instead.
//
// This directory is invisible to the runner. `tools/xeve-port/run-verify.js`
// reads `server/scripts/` non-recursively and keeps only `/^verify.*\.js$/`, so a
// subdirectory is never selected as a script -- but keep new files here named so
// they would not match that pattern anyway.

const assert = require("assert");
const path = require("path");

// Lazy so a caller can substitute both seams without the real schema or the real
// config ever being required -- which is what lets this be unit tested.
function createConfigContract(options = {}) {
  const schemaOption = options.schema;
  const configOption = options.config;

  let schema = null;
  let config = null;

  function getSchema() {
    if (schema === null) {
      schema = schemaOption
        || require(path.join(__dirname, "../../src/config/schema/xeve"));
    }
    return schema;
  }

  function getConfig() {
    if (config === null) {
      config = configOption || require(path.join(__dirname, "../../src/config"));
    }
    return config;
  }

  function getSchemaEntry(key) {
    const entry = getSchema().find((candidate) => candidate.key === key) || null;
    assert.ok(entry, `${key} must exist in the xeve config schema`);
    return entry;
  }

  function getSchemaDefault(key) {
    return getSchemaEntry(key).defaultValue;
  }

  function assertShippedDefault(key, expected) {
    assert.equal(
      getSchemaEntry(key).defaultValue,
      expected,
      `${key} ships a different default than the port expects`,
    );
  }

  // The live value, checked against the range the schema declares for it. A
  // number outside that range reached the runtime without being clamped, which is
  // a defect wherever the number came from.
  function readConfiguredNumber(key) {
    const entry = getSchemaEntry(key);
    const raw = getConfig()[key];
    const value = Number(raw);
    assert.ok(
      Number.isFinite(value),
      `${key} must be a number, got ${String(raw)}`,
    );
    if (entry.minValue != null) {
      assert.ok(
        value >= entry.minValue,
        `${key} is below its schema minimum ${entry.minValue}, got ${value}`,
      );
    }
    if (entry.maxValue != null) {
      assert.ok(
        value <= entry.maxValue,
        `${key} is above its schema maximum ${entry.maxValue}, got ${value}`,
      );
    }
    return value;
  }

  return {
    getSchemaEntry,
    getSchemaDefault,
    assertShippedDefault,
    readConfiguredNumber,
  };
}

let defaultContract = null;

// Production wiring for a verify script: the real schema and the real config.
function getDefaultConfigContract() {
  if (!defaultContract) {
    defaultContract = createConfigContract();
  }
  return defaultContract;
}

module.exports = {
  createConfigContract,
  getDefaultConfigContract,
};
