"use strict";

// A destroyed structure puts each owner's hangar items in an asset-safety wrap.
// The owner kind used to come from an id range alone, so a synthetic pilot (an
// LU Corp member or crew pilot, ids above 2,000,000,000) counted as a
// corporation and its ship in the structure failed the corporation wrap check
// with CORPORATION_SAFETY_DIVISION_UNKNOWN, which stopped the structure being
// destroyed. Such a pilot is now a character with a personal wrap, and the wrap
// notifies nobody: no character row exists to write a notification to.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "..", "src");
const authority = require(path.join(src, "services", "_shared", "syntheticPilotAuthority"));
const corporationState = require(path.join(src, "services", "corporation", "corporationState"));
// The state module destructures the corporation reader when it loads, so feed
// the reader before requiring it: a corporation listing a player and a member.
corporationState.getCharacterIDsInCorporation = (corporationID) =>
  corporationID === 98000100 ? [150000002, 2100000001] : [];
const assetSafety = require(path.join(src, "services", "structure", "structureAssetSafetyState"));

const { getOwnerKindForAssetSafety, collectAssetSafetyNotificationRecipients } =
  assetSafety._testing;

const MEMBER = 2100000001;
const PLAYER = 150000001;
const CORP = 98000100;

function withDirectory(syntheticIDs, body) {
  const synthetic = new Set(syntheticIDs);
  authority.registerPilotDirectory({
    isSyntheticPilot: (id) => synthetic.has(id),
    getPilotRecord: (id) => (synthetic.has(id) ? { characterID: id } : null),
    listPilots: () => [...synthetic].map((characterID) => ({ characterID })),
  });
  try {
    return body();
  } finally {
    authority.unregisterPilotDirectory();
  }
}

test("a synthetic pilot is a character; players and corporations are unchanged", () => {
  withDirectory([MEMBER], () => {
    assert.equal(getOwnerKindForAssetSafety(MEMBER), "char");
    assert.equal(getOwnerKindForAssetSafety(PLAYER), "char");
    assert.equal(getOwnerKindForAssetSafety(CORP), "corp");
    assert.equal(getOwnerKindForAssetSafety(1000009), "corp", "an NPC corporation");
  });
});

test("with no pilot directory (stock) every id keeps its range-based kind", () => {
  authority.unregisterPilotDirectory();
  assert.equal(getOwnerKindForAssetSafety(MEMBER), "corp");
  assert.equal(getOwnerKindForAssetSafety(PLAYER), "char");
});

test("a synthetic pilot's personal wrap notifies nobody; other wraps notify as before", () => {
  withDirectory([MEMBER], () => {
    const recipients = (wrap) => collectAssetSafetyNotificationRecipients(wrap);
    assert.deepEqual(recipients({ ownerID: MEMBER, ownerKind: "char" }), []);
    assert.deepEqual(recipients({ ownerID: PLAYER, ownerKind: "char" }), [PLAYER]);
    assert.deepEqual(recipients(null), []);
  });
});

test("a corporation wrap skips synthetic members and keeps the players", () => {
  withDirectory([MEMBER], () => {
    assert.deepEqual(
      collectAssetSafetyNotificationRecipients({ ownerID: CORP, ownerKind: "corp" }),
      [150000002],
    );
  });
  assert.deepEqual(
    collectAssetSafetyNotificationRecipients({ ownerID: CORP, ownerKind: "corp" }),
    [150000002, MEMBER],
    "with no directory registered the reader is unfiltered, as on stock",
  );
});
