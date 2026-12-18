"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const store = require("../src/services/corporation/allianceImageStore");

// IDs are per-test so one case cannot see another's files.
let nextAllianceID = 99900001;
function freshAllianceID() {
  nextAllianceID += 1;
  return nextAllianceID;
}

test("an alliance with no logo gets one generated at every size", () => {
  const allianceID = freshAllianceID();
  assert.equal(store.findAllianceLogoPath(allianceID), null);

  const result = store.ensureGeneratedAllianceLogo(allianceID);
  assert.equal(result.success, true);
  assert.equal(result.data.generated, true);

  for (const size of store.ALLIANCE_IMAGE_SIZES) {
    const filePath = store.findAllianceLogoPath(allianceID, size);
    assert.ok(filePath, `no logo written for size ${size}`);
    assert.ok(fs.statSync(filePath).size > 0);
  }
});

test("a second call is a no-op rather than a rewrite", () => {
  const allianceID = freshAllianceID();
  store.ensureGeneratedAllianceLogo(allianceID);
  const filePath = store.findAllianceLogoPath(allianceID, 256);
  const before = fs.readFileSync(filePath);

  const again = store.ensureGeneratedAllianceLogo(allianceID);
  assert.equal(again.success, true);
  assert.equal(again.data.generated, false);
  assert.ok(fs.readFileSync(filePath).equals(before));
});

test("an operator's imported logo is never overwritten by a generated one", () => {
  const allianceID = freshAllianceID();
  const imported = Buffer.from("operator supplied bytes");
  store.storeAllianceLogo(allianceID, imported);

  const result = store.ensureGeneratedAllianceLogo(allianceID);
  assert.equal(result.data.generated, false);
  assert.ok(
    fs.readFileSync(store.findAllianceLogoPath(allianceID, 256)).equals(imported),
  );
});

test("a bad alliance ID is refused rather than writing a stray file", () => {
  for (const allianceID of [0, -1, null, undefined, "not-an-id"]) {
    const result = store.ensureGeneratedAllianceLogo(allianceID);
    assert.equal(result.success, false);
    assert.equal(result.errorMsg, "INVALID_ALLIANCE_LOGO_PAYLOAD");
  }
});
