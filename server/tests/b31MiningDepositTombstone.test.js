"use strict";

// b31 stuck-payout ROOT GUARD: a pruned delivered deposit leaves a tombstone (ID + cycle completion time, 6 h) so an open manifest re-delivered
// after the prune cannot re-create the ID and collide with the surviving custody receipt. Rows are RED on c873208ef (module absent -> need() fails;
// the runtime pins fail on the old prune/creation code).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

let api = null;
try { api = require("../src/_secondary/miningDepositTombstone"); } catch (_error) { /* module missing = RED by the assert below */ }
const need = () => { assert.ok(api && typeof api.pruneDecision === "function", "src/_secondary/miningDepositTombstone.js exists"); return api; };

const HOUR = 3600 * 1000, NOW = 100 * HOUR, RETENTION = 2 * HOUR;
const delivered = (extra = {}) => ({ depositID: "LEM-living_flight_0056:mining:111:000009", status: "delivered", assignedFlightID: "living_flight_0056",
  cycleID: "living_flight_0056:mining:111:000009", corporationID: 10, resourceFamily: "ore", creditRawOre: true, ore: [{ typeID: 17471, quantity: 799998 }],
  oreUnits: 799998, outputs: [{ typeID: 17471, quantity: 799998 }], outputValuations: [{ typeID: 17471, grossValue: 5 }], creditedTypeIDs: [17471],
  grossMarketValue: 5, cycleCompletedAtMs: 500, createdAtMs: 600, deliveredAtMs: NOW - 3 * HOUR, accountingRecordedAtMs: NOW - 3 * HOUR, lastUpdatedAtMs: NOW - 3 * HOUR, ...extra });

test("(a) a delivered deposit older than the retention with a cycle time becomes a tombstone: id, cycle time kept, values zero, shaped like a delivered deposit", () => {
  const decision = need().pruneDecision(delivered(), NOW, RETENTION);
  assert.ok(decision && decision.tombstone, "a tombstone, not a delete");
  const t = decision.tombstone;
  assert.equal(t.tombstone, true);
  assert.equal(t.depositID, delivered().depositID);
  assert.equal(t.cycleCompletedAtMs, 500);
  assert.equal(t.status, "delivered");
  assert.equal(t.grossMarketValue, 0);
  assert.deepEqual([t.ore, t.outputs, t.outputValuations, t.creditedTypeIDs], [[], [], [], []]);
  assert.equal(t.oreUnits, 0);
});

test("(a2) re-delivery of the SAME cycle after the prune creates nothing (no re-mint, no collision); a NEWER cycle under a reused ID may create", () => {
  const tomb = need().pruneDecision(delivered(), NOW, RETENTION).tombstone;
  assert.equal(need().mayCreateDeposit(tomb, { completedAtMs: 500 }), false, "same cycle completion = already delivered");
  assert.equal(need().mayCreateDeposit(tomb, { completedAtMs: 400 }), false, "an older completion is not a new cycle either");
  assert.equal(need().mayCreateDeposit(tomb, { completedAtMs: 501 }), true, "a later cycle under the reused ID may create (the A'' stale/salt path then credits it once)");
  assert.equal(need().mayCreateDeposit(undefined, { completedAtMs: 500 }), true, "no row at all: create as always");
  assert.equal(need().mayCreateDeposit(delivered(), { completedAtMs: 9999 }), false, "a live (non-tombstone) row is never replaced");
});

test("(b) without a cycle time (older rows, custody deposits) the prune deletes as before; inside the retention nothing happens; pending stays", () => {
  assert.equal(need().pruneDecision(delivered({ cycleCompletedAtMs: undefined }), NOW, RETENTION), "delete");
  assert.equal(need().pruneDecision(delivered({ cycleCompletedAtMs: 0 }), NOW, RETENTION), "delete");
  assert.equal(need().pruneDecision(delivered({ deliveredAtMs: NOW - HOUR }), NOW, RETENTION), "keep");
  assert.equal(need().pruneDecision(delivered({ status: "pending" }), NOW, RETENTION), "keep");
  assert.equal(need().pruneDecision(null, NOW, RETENTION), "keep");
});

test("(b2) a tombstone lives 6 hours from the delivery, then goes", () => {
  const tomb = need().pruneDecision(delivered(), NOW, RETENTION).tombstone;
  assert.equal(need().pruneDecision(tomb, NOW, RETENTION), "keep");
  assert.equal(tomb.tombstonedAtMs, NOW, "the life counts from the moment it became a tombstone");
  assert.equal(need().pruneDecision(tomb, tomb.tombstonedAtMs + need().TOMBSTONE_RETENTION_MS + 1, RETENTION), "delete");
  assert.equal(need().pruneDecision(tomb, tomb.tombstonedAtMs + need().TOMBSTONE_RETENTION_MS - 1, RETENTION), "keep");
  // 24 h delivered retention (xEve off) must not shorten it: the delivery is far older than 6 h but the tombstone is new
  assert.equal(need().pruneDecision(tomb, NOW + 1, 24 * HOUR), "keep");
});

test("(pin) the runtime prunes through pruneDecision and creates deposits only when mayCreateDeposit allows it", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingEconomyRuntime.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(src, /depositTombstones\.pruneDecision\(deposit, nowMs, deliveredMiningRetentionMs\)/);
  assert.match(src, /runtimeState\.miningDeposits\[deposit\.depositID\] = decision\.tombstone;\n\s+markEconomyDirty\("miningDeposits", deposit\.depositID\);/);
  assert.match(src, /require\("\.\.\/\.\.\/\.\.\/_secondary\/miningDepositTombstone"\)\.mayCreateDeposit\(runtimeState\.miningDeposits\[depositID\], manifest\)/);
  assert.ok(!/nowMs - deliveredMiningRetentionMs\n\s+\), workBudget\);/.test(src), "the plain delete-after-retention predicate is gone");
});

test("(readers) the per-corp industry projection and the inspector rollup do not count tombstones as deposits", () => {
  const read = file => fs.readFileSync(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", file), "utf8");
  assert.match(read("livingFactionIndustryProjection.js"), /values\(state\.miningDeposits\)\.filter\(row => !\(row && row\.tombstone === true\)\)/);
  assert.match(read("livingEconomyInspector.js"), /if \(!deposit \|\| deposit\.tombstone === true\) continue;/);
});
