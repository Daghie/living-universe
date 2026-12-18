"use strict";

// F1 (update fast path): a files-only dry-run is plan-only (read-only trial, no data rehearsal).
// Red rows: (a) a pending world step still rehearses; (c) a queued outbox still refuses the dry run;
// (n) no stored identity still rehearses; (f1) files-only + identity does NOT migrate a copy.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const F = require("./helpers/luUpdateP5Fakes");
const { WORLD, abs, snapshot, makeInstall, makePackage, fakeDeps, nextNow } = F;
const repoRoot = path.join(__dirname, "..", "..");
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const worldUpgrade = require(path.join(repoRoot, "tools", "lu-update", "worldUpgrade.js"));

const STEP_OK = `module.exports = { level: 1, description: "verify supported world", check() { return true; }, apply() {} };\n`;

function dry(root, pkg) { return update.updateInstall(root, pkg, { yes: true, dryRun: true, deps: fakeDeps(), now: nextNow() }); }
async function countMigrates(run) {
  const real = worldUpgrade.migrate;
  let calls = 0;
  worldUpgrade.migrate = (...args) => { calls += 1; return real(...args); };
  try { const result = await run(); return { calls, result }; } finally { worldUpgrade.migrate = real; }
}
function withIdentity(root) {
  const lease = require(path.join(repoRoot, "tools", "lu-update", "storeFence.js")).acquireStoreFence(abs(root, WORLD));
  try { worldUpgrade.ensureIdentity(abs(root, WORLD), lease); } finally { lease.release(); }
}

test("(f1) files-only dry-run with a stored identity rehearses nothing and changes nothing", async t => {
  const root = makeInstall(t), pkg = makePackage(t);
  withIdentity(root);
  const start = snapshot(root);
  const { calls, result } = await countMigrates(() => dry(root, pkg));
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(calls, 0);
  assert.deepEqual(snapshot(root), start);
});

test("(n) files-only dry-run WITHOUT a stored identity still rehearses on a copy", async t => {
  const root = makeInstall(t), pkg = makePackage(t);
  const db = new DatabaseSync(abs(root, WORLD));
  db.exec("DROP TABLE IF EXISTS _lu_world_identity");
  db.close();
  const { calls, result } = await countMigrates(() => dry(root, pkg));
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.ok(calls >= 1);
});

test("(a) a pending world step is still rehearsed in the dry-run", async t => {
  const root = makeInstall(t), pkg = makePackage(t, { worldDataLevel: 1, steps: { "0001-ok.js": STEP_OK } });
  withIdentity(root);
  const { calls, result } = await countMigrates(() => dry(root, pkg));
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.ok(calls >= 1);
});

test("(c) a queued persistence outbox still refuses the dry-run, changing nothing", async t => {
  const root = makeInstall(t), pkg = makePackage(t);
  withIdentity(root);
  const db = new DatabaseSync(abs(root, WORLD));
  db.exec("CREATE TABLE _persistence_outbox (state TEXT); INSERT INTO _persistence_outbox VALUES ('pending')");
  db.close();
  const start = snapshot(root);
  const result = await dry(root, pkg);
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "LU_CONTINUITY_OUTBOX_NOT_EMPTY");
  assert.deepEqual(snapshot(root), start);
});
