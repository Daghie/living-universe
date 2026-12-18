"use strict";

// One producer of a runtime context, and one shape.
//
// There used to be two. `runtimeContext.js` froze three fields; the edge worker
// at `edge/gateway/gatewayEdgeProcess.worker.js:93-97` hand-fabricated a
// context-shaped object literal with a **fourth** field the factory did not know
// about (`ownerDiagnostics`), and `evejsWebGateway.js:327` `buildOwnerLoad` read
// that fourth field. So what a consumer could rely on depended on which producer
// had built the thing it was handed, and only a comment said so.
//
// The worker calls the factory now. These cases pin the contract that made that
// possible.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const { createRuntimeContext } = require("../src/runtimeContext");

const serviceManager = Object.freeze({ lookup: () => null });

test("the context is the four fields, and nothing else", () => {
  const context = createRuntimeContext({ serviceManager });
  assert.deepStrictEqual(
    Object.keys(context).sort(),
    ["extensions", "gatewayRuntime", "ownerDiagnostics", "serviceManager"],
  );
});

test("a context with no serviceManager is refused", () => {
  // The manager is the one field with no sensible default: a service handed a
  // context without one fails later, somewhere else.
  assert.throws(() => createRuntimeContext({}), TypeError);
  assert.throws(() => createRuntimeContext({ serviceManager: null }), TypeError);
  assert.throws(() => createRuntimeContext({ serviceManager: "no" }), TypeError);
});

test("the boundary is frozen but the manager is not", () => {
  // Services and bound objects register against the manager throughout runtime,
  // so freezing it would break the thing it is for.
  const context = createRuntimeContext({ serviceManager });
  assert.ok(Object.isFrozen(context));
  assert.strictEqual(context.serviceManager, serviceManager);
});

test("ownerDiagnostics is null on the server path and a function on the edge path", () => {
  assert.strictEqual(
    createRuntimeContext({ serviceManager }).ownerDiagnostics,
    null,
  );

  const read = () => ({ queueDepth: 3 });
  assert.strictEqual(
    createRuntimeContext({ serviceManager, ownerDiagnostics: read }).ownerDiagnostics,
    read,
  );
});

test("a non-function ownerDiagnostics becomes null rather than a value", () => {
  // It is read lazily, at probe time, by calling it. A value here would be
  // called and throw inside /health, which is the least useful place to find out.
  for (const bad of [{ queueDepth: 3 }, "diagnostics", 7, true]) {
    assert.strictEqual(
      createRuntimeContext({ serviceManager, ownerDiagnostics: bad }).ownerDiagnostics,
      null,
      `${JSON.stringify(bad)} should not survive as ownerDiagnostics`,
    );
  }
});

test("the edge worker builds its context through the factory", () => {
  // The regression guard for the actual defect: a second producer. Read as
  // source, because starting the worker means starting a gateway.
  const source = fs.readFileSync(
    path.join(__dirname, "../src/edge/gateway/gatewayEdgeProcess.worker.js"),
    "utf8",
  );
  assert.match(
    source,
    /createRuntimeContext\(\{/,
    "the edge worker no longer calls createRuntimeContext",
  );
  assert.match(
    source,
    /require\([^)]*runtimeContext/,
    "the edge worker does not require the factory",
  );
});

test("every field the gateway reads off a context is one the factory produces", () => {
  // The drift alarm. buildOwnerLoad reading a field no producer sets is exactly
  // how ownerDiagnostics came to exist on one path only.
  const gatewaySource = fs.readFileSync(
    path.join(__dirname, "../src/_secondary/express/evejsWebGateway.js"),
    "utf8",
  );
  const produced = new Set(
    Object.keys(createRuntimeContext({ serviceManager })),
  );
  const read = new Set(
    [...gatewaySource.matchAll(/runtimeContext\s*&&\s*runtimeContext\.(\w+)/g)]
      .map((match) => match[1]),
  );
  assert.ok(read.size > 0, "found no context reads in the gateway to check");
  for (const field of read) {
    assert.ok(
      produced.has(field),
      `evejsWebGateway.js reads runtimeContext.${field}, which ` +
      "createRuntimeContext does not produce",
    );
  }
});
