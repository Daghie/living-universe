"use strict";

// MUST precede product imports: the runtime reaches gameStore transitively.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  refreshEffectRuntimeAttributesForOverloadChange,
} = require("../src/space/runtime/moduleCycleBoundarySnapshot");

test("an overload transition resolves its character without crashing", () => {
  const moduleID = 42;
  const entity = {
    overloadModuleEffects: new Map([[moduleID, true]]),
  };
  const effectState = {
    moduleID,
    overloadAppliedToAttrs: false,
  };

  // A non-dogma-host entity deliberately stops the refresh immediately after
  // character and active-context resolution. The 0.12.9 port crashed before
  // that point because it imported the character helper from a module that did
  // not export it.
  assert.equal(
    refreshEffectRuntimeAttributesForOverloadChange(
      {},
      entity,
      { itemID: moduleID },
      effectState,
      { characterID: 90_000_001 },
    ),
    false,
  );
});
