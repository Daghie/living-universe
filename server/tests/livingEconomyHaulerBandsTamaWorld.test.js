"use strict";
require("./helpers/testEnv")();

// Owner decision, 21 October 2026 (livingEconomyRoutePlanner.routeSupportsProfile): every real hauler band may fly
// any distance and security band; hull bands size and price the load, native gate/base checks and shipment escort
// custody authorize the trip. isolated verifier verifyLivingEconomy.js used to assert the older rule ("an ordinary
// regional transport must reject Tama work", #344); this is the same row, as a fast test with no world or market
// store, so it keeps being true.

const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("#344 a regional transport may take Tama (frontier, lowsec) work, sized by its own hold; every real band may", { skip }, () => {
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const tamaStock = new Map([
    ["60003760:210", { station_id: 60003760, type_id: 210, quantity: 100_000, price: 14.5 }],
    ["60005203:210", { station_id: 60005203, type_id: 210, quantity: 0, price: 14.5 }],
  ]);
  const flight = profile => ({ routeID: "jita_tama", currentNodeIndex: 0, currentSystemID: 30000142, direction: 1,
    logisticsProfile: profile });
  const regional = economy._testing.findFreightCandidate(flight({ logisticsClass: "regional", capacityM3: 12_000,
    shipmentMultiplier: 3, maximumCargoValueISK: 100_000_000, lowSecurityAccess: false }), tamaStock);
  assert.ok(regional, "an ordinary regional transport may take Tama work");
  assert.equal(regional.riskBand, "lowsec");
  assert.equal(regional.logisticsProfile.logisticsClass, "regional");
  assert.ok(regional.quantity > 0 && regional.cargoVolume <= 12_000, "sized by the regional hold, not the secure one's");
  const secure = economy._testing.findFreightCandidate(flight({ logisticsClass: "secure", capacityM3: 18_000,
    shipmentMultiplier: 4, maximumCargoValueISK: 500_000_000, lowSecurityAccess: true }), tamaStock);
  assert.ok(secure && secure.quantity >= regional.quantity, "the bigger secure hull carries at least as much");
  assert.equal(economy._testing.findFreightCandidate(flight({ logisticsClass: "not-a-band", capacityM3: 12_000,
    shipmentMultiplier: 3, maximumCargoValueISK: 100_000_000 }), tamaStock), null, "an unknown class is still refused");
});
