"use strict";

// Starter vendor: a fixed, one-time shop for NEW worlds at Jita IV-4 and New Caldari IV-1 (Poksu),
// the two stations that held the old Tranquility copy. Not refilled; rows stay when sold out.
//
// The list lives in starterVendorList.json (type, name, quantity per station, reference price).
// Its types need not be LU goods: the vendor carries its own verified reference prices and never
// goes through the Phase 1 pricer. It adds no minerals and is not part of planStartStock, so the
// mineral-only station-share cap does not apply to it.
//
// Legacy only (owner, 17 Dec 2026): no new world gets the shop; the market seed is left as installed.
// A world that already carries localPricingPolicy.starterVendorRevision keeps its shop.
//
// Pure: list and policy state in, rows out. No clock, no config, no engine imports.

const LIST = require("./starterVendorList.json");

const REVISION = LIST.revision;
// Price revision (owner, 28 Oct 2026: build-cost prices). A shop made with older prices is corrected
// once at boot by starterVendorPriceCorrection.js; a world made now is recorded at this revision.
const PRICE_REVISION = LIST.priceRevision;

// A blueprint original costs this many times the reference price of the product it makes.
const BLUEPRINT_PRICE_MULTIPLE = 10;
// Never cheaper than this, however cheap the product.
const BLUEPRINT_MIN_PRICE_ISK = 1000;

const round2 = (value) => Math.round(value * 100) / 100;

// 10 x the product's reference price, each rounded to ISK cents, at least the minimum.
function blueprintPrice(productPriceISK) {
  return Math.max(BLUEPRINT_MIN_PRICE_ISK, round2(BLUEPRINT_PRICE_MULTIPLE * round2(productPriceISK)));
}

// An original's price. Its product is usually on the shelf; when not (capitals, structures,
// reaction formulas), the row carries the product's reference price itself. When the product has
// no verified reference, the row carries the blueprint's own static basePrice ("BP-base").
function originalPrice(item, refs) {
  if (item.blueprintBasePriceISK > 0) return Math.max(BLUEPRINT_MIN_PRICE_ISK, round2(item.blueprintBasePriceISK));
  return blueprintPrice(refs.has(item.blueprintOf) ? refs.get(item.blueprintOf) : item.productReferencePriceISK);
}

let priced = null;
function getItems() {
  if (!priced) {
    const refs = new Map(LIST.items.filter((item) => !item.blueprintOf)
      .map((item) => [item.typeID, item.referencePriceISK]));
    priced = Object.freeze(LIST.items.map((item) => {
      const price = item.blueprintOf ? originalPrice(item, refs) : round2(item.referencePriceISK);
      return Object.freeze({ typeID: item.typeID, name: item.name, quantity: item.quantity,
        priceISK: price, isBlueprint: Boolean(item.blueprintOf) });
    }));
  }
  return priced;
}

function getStationIDs() {
  return LIST.stations.map((station) => station.stationID);
}

// Legacy world only: a world made under the old cleanup rule (starterSeedRemovalRevision 1) gets the
// shop only when that cleanup reported "removed". Nothing writes that rule any more; the read stays so
// an existing world boots unchanged.
function vendorAllowed(policy) {
  return !policy || policy.starterSeedRemovalRevision !== 1 ||
    policy.starterSeedRemoval?.status === "removed";
}

// Whether this world's recorded policy says the shop is to be built (fresh world, current revision).
function isEligible(policy) {
  return Boolean(policy && policy.enabled === true && Number(policy.starterVendorRevision) >= REVISION);
}

// Owner, 28 Oct 2026: in a world that has the shop, no LU path changes the price of a shop type at
// the two shop stations; quantities still move (sales, faction deposits). A world has the shop when
// a revision was recorded for it and the seed cleanup did not skip the vendor. Set lookups, so the
// per-pulse callers pay no scan.
let shopKeys = null;
function hasShop(policy) {
  return Boolean(policy && Number(policy.starterVendorRevision) >= 1) && vendorAllowed(policy);
}
function isShopKey(stationID, typeID) {
  if (!shopKeys) {
    shopKeys = { stations: new Set(getStationIDs()), types: new Map(getItems().map((item) => [item.typeID, item])) };
  }
  return shopKeys.stations.has(Number(stationID)) && shopKeys.types.has(Number(typeID));
}
// The listed shop price of a type (undefined when it is not a shop type).
function listPrice(typeID) {
  isShopKey(0, 0);
  return shopKeys.types.get(Number(typeID))?.priceISK;
}

// A seed offer at a shop key keeps a quarter of its initial pile for players.
// Reuses the price-lock index; no item-list scan on the offer path.
function reserveQuantity(stationID, typeID) {
  if (!isShopKey(stationID, typeID)) return 0;
  return Math.ceil(shopKeys.types.get(Number(typeID)).quantity / 4);
}

// b23 C2 (owner choice A): EVERY seed sell offer keeps a quarter of its initial pile for players.
// Shop keys keep their list-based quarter (the b22 numbers); any other seed offer uses its initial
// quantity, which the daemon reports as vol_entered for seed rows. Player and faction offers: none.
function seedReserve(offer) {
  if (!offer || String(offer.source || "") !== "seed") return 0;
  const shop = reserveQuantity(offer.station_id, offer.type_id);
  if (shop) return shop;
  const initial = Number(offer.vol_entered);
  return Number.isSafeInteger(initial) && initial > 0 ? Math.ceil(initial / 4) : 0;
}

// The Monitor counter a reserve skip goes to: shop keys keep theirs.
function reserveKind(stationID, typeID) {
  return isShopKey(stationID, typeID) ? "shopReserve" : "seedReserve";
}

// Stock specs for the economy's start-up creation path. `stations` are catalog station objects.
function planStarterVendor({ stations }) {
  const wanted = new Set(getStationIDs());
  const rows = [];
  for (const station of stations) {
    if (!wanted.has(station.stationID)) continue;
    for (const item of getItems()) {
      rows.push({ station, good: { typeID: item.typeID, name: item.name },
        initialQuantity: item.quantity, priceISK: item.priceISK });
    }
  }
  return rows;
}

module.exports = { LIST, REVISION, PRICE_REVISION, BLUEPRINT_PRICE_MULTIPLE, BLUEPRINT_MIN_PRICE_ISK, blueprintPrice,
  getItems, getStationIDs, vendorAllowed, isEligible, planStarterVendor, hasShop, isShopKey, listPrice, reserveQuantity, seedReserve, reserveKind };
