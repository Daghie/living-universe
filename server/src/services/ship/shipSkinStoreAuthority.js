"use strict";

const { cloneValue } = require("../../common/clone");
const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
function authority() {
  const { TABLE, readStaticTable } = require("../_shared/referenceData");
  return readStaticTable(TABLE.SHIP_SKIN_STORE_AUTHORITY);
}
function getShipSkinStoreRevision() { return authority().source?.catalogueRevision || authority().source?.donorSha256 || null; }
function getShipSkinStoreSellerID() {
  const { resolveFixtureIdentity, FIXTURE_ROLE } = require("../_shared/fixtureIdentities");
  return resolveFixtureIdentity(FIXTURE_ROLE.GM).characterID;
}
function getShipSkinStoreDesign(hex) {
  const row = authority().designsByHex?.[hex];
  return row ? { ...cloneValue(row), version: 1, characterID: getShipSkinStoreSellerID() } : null;
}
// Save only the immutable preview, never stock, capture metadata or seed terms.
function savedShipSkinStoreDesign(row, characterID) {
  assert.ok(typeof row?.name === "string" && typeof row.lineName === "string"
    && Number.isSafeInteger(row.tier) && row.tier > 0
    && Number.isSafeInteger(characterID) && characterID > 0
    && Number.isSafeInteger(row.layout?.ship_type?.sequential)
    && Array.isArray(row.layout.slots) && row.layout.slots.length
    && Number.isFinite(row.firstSequencedMs), "Incomplete saved SKINR catalogue layout");
  return { version: 1, characterID, name: row.name, lineName: row.lineName,
    layout: cloneValue(row.layout), tier: row.tier, firstSequencedMs: row.firstSequencedMs };
}
// Marketplace ship-type filters need only an ID, not cloned designs or a
// seller-identity lookup for every catalogue listing.
function getShipSkinStoreShipTypes(hexes) {
  const designs = authority().designsByHex || {}, result = new Map();
  for (const hex of hexes) {
    const design = designs[hex];
    if (design) result.set(hex, Number(design.layout?.ship_type?.sequential));
  }
  return result;
}
function listShipSkinStoreSeedSpecs() {
  const table = authority();
  return (table.catalogueOrder || []).map((hex, index) => ({ hex, index, ...cloneValue(table.designsByHex[hex].seed) }));
}
function getShipSkinStoreRenewBeforeMs() { return Number(authority().policy?.renewBeforeSeconds || 86400) * 1000; }
function getShipSkinStoreListingID(hex) { return createHash("sha256").update(`skinr:catalogue:v1:${hex}`).digest("hex").slice(0, 32); }
module.exports = { getShipSkinStoreRevision, getShipSkinStoreSellerID, getShipSkinStoreDesign, savedShipSkinStoreDesign, getShipSkinStoreShipTypes, listShipSkinStoreSeedSpecs, getShipSkinStoreListingID, getShipSkinStoreRenewBeforeMs };
