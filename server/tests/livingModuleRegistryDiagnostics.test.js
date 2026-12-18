"use strict";

// What livingModules/index.js says when the file it registered is not a descriptor.
//
// The contract — drop a `.js` in that directory and it registers — is the right
// one and is not what this tests. What it tests is the diagnosis. Two clamp-spec
// files were briefly put beside the descriptors on 2026-08-29 and the server
// refused to construct its module host with:
//
//   Living module registration failed: "?" is missing required field "id"
//       at validate (livingModuleHost.js:142)
//       at registerLivingModules (livingModules/index.js:23)
//
// The `"?"` is the host's placeholder for a descriptor with no `id`. The
// filename — the only fact the reader needs — was never mentioned, and the stack
// pointed at the loop rather than at the file the loop was on.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const LIVING_MODULES_DIR = path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingModules",
);
const registerLivingModules = require(LIVING_MODULES_DIR);
const { createLivingModuleHost } = require("../src/space/npc/ambientTraffic/livingModuleHost");

test("production descriptors register against the real host without duplicate gates or missing slots", () => {
  const host = createLivingModuleHost({ config: {}, log: {} });
  assert.strictEqual(registerLivingModules(host), host);
  assert.strictEqual(host.validateSlotGraph(), true);
});

// A host that refuses everything the way livingModuleHost's validate() does, so
// this test does not depend on which field the real host happens to check first.
function refusingHost(message) {
  return {
    register() {
      throw new Error(`Living module registration failed: ${message}`);
    },
  };
}

test("a registration failure names the file it was on", () => {
  const descriptorFiles = fs.readdirSync(LIVING_MODULES_DIR)
    .filter((name) => name.endsWith(".js") && name !== "index.js");
  assert.ok(
    descriptorFiles.length > 0,
    "livingModules/ has no descriptors, so this test proves nothing",
  );

  assert.throws(
    () => registerLivingModules(refusingHost('"?" is missing required field "id"')),
    (error) => {
      // The filename is the point. It is the first descriptor in filename order,
      // because that is the one the loop reaches first.
      const expected = descriptorFiles.sort()[0];
      assert.ok(
        error.message.includes(`"${expected}"`),
        `message does not name the file: ${error.message}`,
      );
      // The original reason survives, once rather than twice.
      assert.ok(
        error.message.includes('is missing required field "id"'),
        `message dropped the underlying reason: ${error.message}`,
      );
      assert.strictEqual(
        error.message.match(/Living module registration failed/g).length,
        1,
        `the prefix is doubled up: ${error.message}`,
      );
      // And it answers the reader's next question, which is where the file goes.
      assert.ok(
        error.message.includes("descriptors only"),
        `message does not say where a non-descriptor belongs: ${error.message}`,
      );
      assert.ok(
        error.message.includes("livingModuleClamps.js"),
        `message does not point at the precedent: ${error.message}`,
      );
      return true;
    },
  );
});

test("the underlying error is kept as the cause", () => {
  // So a stack trace still reaches the host's own validate(), which is where the
  // rule that was broken actually lives.
  assert.throws(
    () => registerLivingModules(refusingHost("descriptor is not an object")),
    (error) => {
      assert.ok(error.cause instanceof Error, "no cause attached");
      assert.match(error.cause.message, /descriptor is not an object/);
      return true;
    },
  );
});

test("a correct tree never reaches the failure path", () => {
  // The real descriptors against a host that accepts them: no throw, and every
  // file in the directory registered exactly once.
  const registered = [];
  // validateSlotGraph is a no-op here on purpose: this test is about the
  // discovery loop reaching every file, and the graph itself is checked against
  // the real host in livingModuleHost.test.js.
  const host = {
    register(descriptor) { registered.push(descriptor); },
    validateSlotGraph() { return true; },
  };

  assert.strictEqual(registerLivingModules(host), host);

  const descriptorFiles = fs.readdirSync(LIVING_MODULES_DIR)
    .filter((name) => name.endsWith(".js") && name !== "index.js");
  assert.strictEqual(registered.length, descriptorFiles.length);
  for (const descriptor of registered) {
    assert.strictEqual(typeof descriptor.id, "string");
  }
});
