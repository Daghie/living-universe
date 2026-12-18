"use strict";

const assert = require("assert/strict");
const path = require("path");

const { createExtensionHost } = require(path.join(__dirname, "../src/extensions/host"));
const { POINTS } = require(path.join(__dirname, "../src/extensions/points"));

const silent = { warn() {}, debug() {}, err() {} };
const results = [];
function check(name, fn) {
  try { fn(); results.push(`  PASS  ${name}`); }
  catch (error) { results.push(`  FAIL  ${name}: ${error.message}`); process.exitCode = 1; }
}

check("notify with no listeners is a no-op", () => {
  const host = createExtensionHost({ log: silent });
  assert.equal(host.notify(POINTS.SPACE_SCENE_OBSERVED, {}, {}), undefined);
});

check("notify delivers all three arguments", () => {
  const host = createExtensionHost({ log: silent });
  const seen = [];
  host.onNotify(POINTS.SPACE_SCENE_OBSERVED, (a, b, c) => seen.push([a, b, c]));
  host.notify(POINTS.SPACE_SCENE_OBSERVED, 1, 2, 3);
  assert.deepEqual(seen, [[1, 2, 3]]);
});

check("every listener runs even when an earlier one throws", () => {
  const host = createExtensionHost({ log: silent });
  const seen = [];
  host.onNotify(POINTS.SPACE_SCENE_OBSERVED, () => { throw new Error("boom"); });
  host.onNotify(POINTS.SPACE_SCENE_OBSERVED, () => seen.push("second"));
  host.notify(POINTS.SPACE_SCENE_OBSERVED, null, null, null);
  assert.deepEqual(seen, ["second"]);
});

check("an undeclared point is rejected at registration", () => {
  const host = createExtensionHost({ log: silent });
  assert.throws(() => host.onNotify("space.not.a.real.point", () => {}), /unknown extension point/);
});

check("an undeclared point is rejected at notify", () => {
  const host = createExtensionHost({ log: silent });
  assert.throws(() => host.notify("space.not.a.real.point", 1, 2, 3), /unknown extension point/);
});

check("a non-function listener is rejected", () => {
  const host = createExtensionHost({ log: silent });
  assert.throws(() => host.onNotify(POINTS.SPACE_SCENE_OBSERVED, "nope"), /must be a function/);
});

check("resolve returns the fallback when unregistered", () => {
  const host = createExtensionHost({ log: silent });
  assert.equal(host.resolve(POINTS.SPACE_ENTITY_DESTROYED, "stock", 1, 2, 3), "stock");
});

check("resolve returns the provider result when registered", () => {
  const host = createExtensionHost({ log: silent });
  host.setResolver(POINTS.SPACE_ENTITY_DESTROYED, (a) => `mod:${a}`);
  assert.equal(host.resolve(POINTS.SPACE_ENTITY_DESTROYED, "stock", "x"), "mod:x");
});

check("resolve falls back to stock when the provider throws", () => {
  const host = createExtensionHost({ log: silent });
  host.setResolver(POINTS.SPACE_ENTITY_DESTROYED, () => { throw new Error("boom"); });
  assert.equal(host.resolve(POINTS.SPACE_ENTITY_DESTROYED, "stock", 1), "stock");
});

check("a second resolver for one point is rejected", () => {
  const host = createExtensionHost({ log: silent });
  host.setResolver(POINTS.SPACE_ENTITY_DESTROYED, () => 1);
  assert.throws(() => host.setResolver(POINTS.SPACE_ENTITY_DESTROYED, () => 2), /already has a resolver/);
});

check("POINTS is frozen", () => {
  assert.equal(Object.isFrozen(POINTS), true);
});

check("the singleton exposes the same POINTS", () => {
  const singleton = require(path.join(__dirname, "../src/extensions"));
  assert.equal(singleton.POINTS, POINTS);
  assert.equal(typeof singleton.host.notify, "function");
});

check("runtimeContext carries the extension host", () => {
  const { createRuntimeContext } = require(path.join(__dirname, "../src/runtimeContext"));
  const { host } = require(path.join(__dirname, "../src/extensions"));
  const ctx = createRuntimeContext({ serviceManager: { count: 0 }, extensions: host });
  assert.equal(ctx.extensions, host);
  assert.equal(Object.isFrozen(ctx), true);
});

check("runtimeContext defaults extensions to the singleton host", () => {
  const { createRuntimeContext } = require(path.join(__dirname, "../src/runtimeContext"));
  const { host } = require(path.join(__dirname, "../src/extensions"));
  const ctx = createRuntimeContext({ serviceManager: { count: 0 } });
  assert.equal(ctx.extensions, host);
});

console.log(results.join("\n"));
console.log(process.exitCode ? "\nverifyExtensionHost FAILED" : "\nverifyExtensionHost: all checks passed");
