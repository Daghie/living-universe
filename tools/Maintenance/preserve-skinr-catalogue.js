"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { savedShipSkinStoreDesign } = require("../../server/src/services/ship/shipSkinStoreAuthority");

function missingDesigns(market, drafts) {
  const wanted = new Set();
  for (const group of [market.licenses, market.listings, market.operations]) {
    for (const row of Object.values(group || {})) if (/^[a-f0-9]{64}$/.test(row.hex || "")
      && !market.importedDesigns?.[row.hex] && !drafts.designs?.[row.hex]) wanted.add(row.hex);
  }
  return wanted;
}

// Read only this world's current catalogue and its force-refresh backups.
function* catalogues(storeRoot) {
  const live = path.join(storeRoot, "data", "shipSkinStoreAuthority", "data.json");
  if (fs.existsSync(live)) yield JSON.parse(fs.readFileSync(live, "utf8"));
  const backups = path.join(storeRoot, "..", "backups");
  if (!fs.existsSync(backups)) return;
  for (const directory of fs.readdirSync(backups, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith("static-data-"))
    .sort((a, b) => b.name.localeCompare(a.name))) {
    const file = path.join(backups, directory.name, "data", "shipSkinStoreAuthority", "data.json");
    if (fs.existsSync(file)) yield JSON.parse(fs.readFileSync(file, "utf8"));
  }
}

function planCatalogueRetention({ market, drafts, sources, resolveSellerID }) {
  const missing = missingDesigns(market, drafts);
  const designs = {};
  if (!missing.size) return designs;
  for (const table of sources) {
    for (const hex of missing) {
      const row = table.designsByHex?.[hex];
      if (!row) continue;
      const listing = Object.values(market.listings || {}).find(value => value.catalogue && value.hex === hex);
      const sellerID = row.characterID || listing?.characterID || resolveSellerID();
      designs[hex] = savedShipSkinStoreDesign(row, sellerID);
      missing.delete(hex);
    }
    if (!missing.size) break;
  }
  if (missing.size) throw new Error(`Cannot preserve ${missing.size} saved SKINR layout(s): ${[...missing].join(", ")}. `
    + "Restore this world's previous shipSkinStoreAuthority/data.json or static-data backup, then rerun CreateDatabase /force. No static tables were replaced.");
  return designs;
}

// Called by offline force refresh while it owns the maintenance lease. This is
// additive and idempotent: no receipts, balances, stock or licences are changed.
function preserveCatalogueDesigns(storeRoot) {
  if (!fs.existsSync(path.join(storeRoot, "gamestore.sqlite"))) return 0;
  const state = require("../../server/src/services/ship/shipSkinState");
  const market = state.read("shipSkinThirdPartyRuntime"), drafts = state.read("shipSkinDraftRuntime");
  const designs = planCatalogueRetention({ market, drafts, sources: catalogues(storeRoot),
    resolveSellerID: () => require("../../server/src/services/ship/shipSkinStoreAuthority").getShipSkinStoreSellerID() });
  const count = Object.keys(designs).length;
  if (count) state.write("shipSkinThirdPartyRuntime", { ...market, importedDesigns: { ...market.importedDesigns, ...designs } });
  return count;
}

module.exports = { missingDesigns, catalogues, planCatalogueRetention, preserveCatalogueDesigns };
