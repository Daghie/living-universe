"use strict";

// F2-safe (update fast path): precheck #1 and the dry-run only probe the outbox; the full damage audit runs in precheck #2
// (after confirmation, before the first world write).
// Red rows: (p) no full audit before confirmation; (f) outbox filled during confirmation -> refused before the lease,
// nothing changed; (j) damage appearing during confirmation is still refused before the lease/backup.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const F = require("./helpers/luUpdateP5Fakes");
const { WORLD, abs, snapshot, makeInstall, makePackage, fakeDeps, nextNow } = F;
const repoRoot = path.join(__dirname, "..", "..");
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const audit = require(path.join(repoRoot, "tools", "lu-update", "continuityAudit.js"));

function exec(root, sql) { const db = new DatabaseSync(abs(root, WORLD)); try { db.exec(sql); } finally { db.close(); } }
function noLease(deps) { deps.backup.acquireMaintenanceLease = () => assert.fail("an unproven world reached the maintenance fence"); }

test("(p) the dry-run and the pre-confirmation check run no full world audit", async t => {
  const root = makeInstall(t), pkg = makePackage(t);
  const real = audit.captureDatabase;
  let calls = 0;
  audit.captureDatabase = (...args) => { calls += 1; return real(...args); };
  try {
    const result = await update.updateInstall(root, pkg, { yes: true, dryRun: true, deps: fakeDeps(), now: nextNow() });
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
  } finally { audit.captureDatabase = real; }
  assert.equal(calls, 0);
});

test("(f) an outbox filled while the owner confirms is refused before the lease, changing nothing", async t => {
  const root = makeInstall(t), pkg = makePackage(t), deps = fakeDeps();
  noLease(deps);
  let afterConfirm;
  const confirm = () => {
    exec(root, "CREATE TABLE _persistence_outbox (state TEXT); INSERT INTO _persistence_outbox VALUES ('pending')");
    afterConfirm = snapshot(root);
    return true;
  };
  const result = await update.updateInstall(root, pkg, { deps, confirm, now: nextNow() });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "LU_CONTINUITY_OUTBOX_NOT_EMPTY", JSON.stringify(result.refusals));
  assert.deepEqual(snapshot(root), afterConfirm, "nothing was written after the confirmation");
  assert.equal(deps.state.readState(root), null);
});

test("(j) a world damaged while the owner confirms is refused before the lease", async t => {
  // FW5 piece A: this row tests the FULL path's second audit (LU_CONTINUITY_JSON), so the
  // package genuinely changes the market sources; the fast class has its own rows in
  // luFastUpdate.test.js (its design: nothing is written, W1 checks pages, not row JSON).
  const root = makeInstall(t), pkg = makePackage(t, { marketSource: true }), deps = fakeDeps();
  noLease(deps);
  const confirm = () => { exec(root, "CREATE TABLE corporations (key TEXT PRIMARY KEY, json TEXT NOT NULL); INSERT INTO corporations VALUES ('c1','{not json')"); return true; };
  const result = await update.updateInstall(root, pkg, { deps, confirm, now: nextNow() });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "LU_CONTINUITY_JSON", JSON.stringify(result.refusals));
  assert.equal(result.refusals[0].nothingChanged, true);
  assert.equal(deps.state.readState(root), null);
});
