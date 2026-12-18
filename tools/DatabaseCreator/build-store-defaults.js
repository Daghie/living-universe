"use strict";

function buildStoreDefaults(policy = require("./setupInputs/overrides/storeDefaults.json")) {
  return {
    newEdenStore: { meta: { version: 2, description: "Empty local New Eden Store defaults", seedProfile: "empty-local" },
      config: structuredClone(policy.newEdenStoreConfig),
      stores: { 4: { storeID: 4, name: "New Eden Store", categories: [], products: [], offers: [] } },
      publicOffers: {}, fastCheckout: { offers: [], tokensByID: {} } },
    shipSkinStoreAuthority: { version: 1, source: { authority: "Empty local SKINR store default" },
      policy: structuredClone(policy.skinStorePolicy), designCount: 0, catalogueOrder: [], designsByHex: {} },
  };
}

module.exports = { buildStoreDefaults };
