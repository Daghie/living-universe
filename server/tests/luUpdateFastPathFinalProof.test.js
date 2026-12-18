"use strict";

// Row W (Opus F5' review): the update-level final world proof. A protected write that lands in the live world after the
// fenced source capture and before the challenge commit must fail the update and be put back byte-equal.
// RED when updateInstall stops proving the final world against its source capture (mutants M5c / B5c).
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const F = require("./helpers/luUpdateP5Fakes");
const { WORLD, abs, snapshot, makeInstall, makePackage, fakeDeps, nextNow } = F;
const update = require("../../tools/lu-update/update.js");

test("W: a stray protected write between source capture and challenge fails the update and ends equal to the start", async t => {
  // FW5 piece A: this row tests the FULL path, so the package genuinely changes the market
  // sources (a full-class update); the fast class has its own rows in luFastUpdate.test.js.
  const root = makeInstall(t), pkg = makePackage(t, { marketSource: true }), deps = fakeDeps();
  const start = snapshot(root);
  let wrote = false;
  const result = await update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(), onStep(step) {
    if (step !== "verify") return;
    const db = new DatabaseSync(abs(root, WORLD));
    try { db.exec("CREATE TABLE stray_protected_write (id INTEGER); INSERT INTO stray_protected_write VALUES (1)"); } finally { db.close(); }
    wrote = true;
  } });
  assert.equal(wrote, true, "the injected write ran");
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "UPDATE_FAILED", JSON.stringify(result.refusals));
  assert.match(JSON.stringify(result.refusals), /LU_WORLD_CONTINUITY_FAILED|protected saved-world data/);
  assert.deepEqual(snapshot(root), start, "world and program byte-equal to the start");
  assert.equal(deps.state.readState(root), null);
});
