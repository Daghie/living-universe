"use strict";
// One gas site change must not enumerate the dungeon table. The table is copy-on-write, so reading
// every row copied every saved site (about 4 s per gas change on a 6,000-site world).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const catalog = require("../src/_secondary/gasSiteCatalog");
const { applyTransitions } = require("../src/_secondary/gasSiteTransitions");

const clone = value => structuredClone(value);
const gas = (id, state = "active", siteKey = `sceneanomalysite:1:${id}`) => ({ instanceID: id,
  solarSystemID: 1, siteFamily: "gas", siteKind: "anomaly", templateID: "t", siteKey, lifecycleState: state,
  runtimeFlags: { universeSeeded: true, universePersistent: true }, metadata: { siteID: id }, spawnState: {},
  position: { x: 1, y: 2, z: 3 },
  timers: { createdAtMs: 100, expiresAtMs: 200, completedAtMs: state === "completed" ? 200 : null } });
const now = 200 + catalog.DAY_MS;
const noEnumeration = rows => new Proxy(rows, { ownKeys() { throw new Error("the whole site table was read"); } });
const deps = used => ({ clone, siteKeyInUse: key => used.has(key),
  build: (id, definition) => ({ ...gas(id), ...definition, instanceID: id }) });

test("expiry and replacement never enumerate the site table", () => {
  const table = { instancesByID: noEnumeration({ 1: gas(1), 2: gas(2, "completed") }), nextInstanceSequence: 3 };
  const result = applyTransitions(table, [{ instanceID: 1, expire: true },
    { instanceID: 2, nextDefinition: { ...gas(9), siteKey: "sceneanomalysite:1:9" } }], now, deps(new Set()));
  assert.equal(result.expiredCount, 1);
  assert.equal(result.rotatedCount, 1);
});

test("a key already in use is refused; one freed or taken earlier in the same batch is honoured", () => {
  const key = n => `sceneanomalysite:1:${n}`;
  const rows = () => noEnumeration({ 1: gas(1, "completed"), 2: gas(2, "completed") });
  const next = n => ({ ...gas(n), siteKey: key(n) });
  const used = new Set([key(1), key(2), key(5)]);

  const blocked = applyTransitions({ instancesByID: rows(), nextInstanceSequence: 3 },
    [{ instanceID: 1, nextDefinition: next(5) }], now, deps(used));
  assert.equal(blocked.failedCount, 1);

  const freed = applyTransitions({ instancesByID: rows(), nextInstanceSequence: 3 },
    [{ instanceID: 1, nextDefinition: next(8) }, { instanceID: 2, nextDefinition: next(1) }], now, deps(used));
  assert.equal(freed.rotatedCount, 2, "the first site's old key is free for the second");

  const twice = applyTransitions({ instancesByID: rows(), nextInstanceSequence: 3 },
    [{ instanceID: 1, nextDefinition: next(8) }, { instanceID: 2, nextDefinition: next(8) }], now, deps(used));
  assert.equal(twice.rotatedCount, 1);
  assert.equal(twice.failedCount, 1);
});
