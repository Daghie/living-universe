"use strict";

// One-time starter-shop price correction (owner, 28 Oct 2026). A world whose shop was made before
// price revision 2 gets the list's prices once, at boot: every shop row at the two stations whose
// price differs is re-priced (quantity change 0), and a shop type it lacks (the datacores and
// decryptors) is created at the list quantity and price. Quantities and bought items are never
// touched. A receipt on the policy record makes it run once; a world made now is recorded at the
// current price revision when it is created (it carries no shop mark), so it never runs.
//
// Only a world that gets the shop at all (starterVendor.isEligible and the seed cleanup allowed it).
// A world with no mark (made before the shop) or marked for the v2 shop (revision 1) gets nothing.
// A daemon error leaves no receipt: start-up goes on and the next boot tries again with the same
// adjustment IDs, so a chunk that already landed is not applied twice.

const vendor = require("./starterVendor");

// Well under the daemon's 512-adjustment (AdjustSeedStocks) limit.
const CHUNK = 256;
// Prices are ISK cents; a smaller difference is the same price.
const SAME_PRICE_ISK = 0.005;

function isDue(policy) {
  return vendor.isEligible(policy) && vendor.vendorAllowed(policy) &&
    !(Number(policy.starterVendorPriceRevision) >= vendor.PRICE_REVISION);
}

function chunks(list, size) {
  const parts = [];
  for (let i = 0; i < list.length; i += size) parts.push(list.slice(i, i + size));
  return parts;
}

// call(method, params): the market daemon. persist(nowMs): saves the economy state durably, true
// when saved. makeAdjustmentID(...parts). Per call, onRow(row) keeps the caller's stock cache in step.
function createStarterPriceCorrection({ call, persist, log, makeAdjustmentID }) {
  let pending = null;
  return async function ensurePriceCorrection({ state, enabled, stations, nowMs, onRow = () => {} }) {
    const policy = state && state.localPricingPolicy;
    if (!enabled || !isDue(policy)) return null;
    if (pending) return pending;
    pending = (async () => {
      const plan = vendor.planStarterVendor({ stations });
      const key = (stationID, typeID) => `${Number(stationID)}:${Number(typeID)}`;
      try {
        const current = new Map();
        for (const part of chunks(plan, CHUNK)) {
          const rows = await call("GetSeedStocks", {
            keys: part.map((spec) => ({ station_id: spec.station.stationID, type_id: spec.good.typeID })),
          });
          for (const row of Array.isArray(rows) ? rows : []) current.set(key(row.station_id, row.type_id), row);
        }
        const id = (kind, spec) => makeAdjustmentID("living-economy", "starter-price-correction",
          `p${vendor.PRICE_REVISION}`, kind, spec.station.stationID, spec.good.typeID);
        const adjustments = [];
        let unchanged = 0;
        for (const spec of plan) {
          const row = current.get(key(spec.station.stationID, spec.good.typeID));
          if (!row) {
            adjustments.push({ station_id: spec.station.stationID, type_id: spec.good.typeID,
              delta_quantity: null, new_quantity: spec.initialQuantity, new_price: spec.priceISK,
              reason: `starter shop price revision ${vendor.PRICE_REVISION}: new shop type`,
              adjustment_id: id("create", spec), allow_create: true, create_only: true });
          } else if (Math.abs(Number(row.price) - spec.priceISK) >= SAME_PRICE_ISK) {
            adjustments.push({ station_id: spec.station.stationID, type_id: spec.good.typeID,
              delta_quantity: 0, new_quantity: null, new_price: spec.priceISK,
              reason: `starter shop price revision ${vendor.PRICE_REVISION}: price only`,
              adjustment_id: id("price", spec), allow_create: false });
          } else {
            unchanged += 1;
          }
        }
        let repriced = 0;
        let created = 0;
        for (const part of chunks(adjustments, CHUNK)) {
          const responses = await call("AdjustSeedStocks", { adjustments: part });
          if (!Array.isArray(responses) || responses.length !== part.length) {
            throw Error("starter price correction: invalid AdjustSeedStocks response count");
          }
          responses.forEach((response, index) => {
            onRow(response);
            if (part[index].create_only) { if (response && response.applied === true) created += 1; else unchanged += 1; }
            else repriced += 1;
          });
        }
        const receipt = { revision: vendor.PRICE_REVISION, atMs: nowMs, repriced, created, unchanged };
        policy.starterVendorPriceRevision = vendor.PRICE_REVISION;
        policy.starterVendorPriceCorrection = receipt;
        let saved = false;
        try { saved = persist(nowMs) === true; } catch (error) { saved = false; }
        if (!saved) {
          // The prices are already right; an unsaved receipt only means the next boot checks again
          // and finds nothing to change.
          log.warn("[LivingEconomy] Starter shop price correction applied but its receipt was not saved; the next boot re-checks.");
        }
        log.info(`[LivingEconomy] Starter shop prices corrected to revision ${vendor.PRICE_REVISION}: ` +
          `${repriced} repriced, ${created} created, ${unchanged} unchanged.`);
        return receipt;
      } catch (error) {
        log.warn("[LivingEconomy] Starter shop price correction failed; prices unchanged where not yet applied, " +
          "retried next boot: " + String(error && error.message || error));
        return null;
      }
    })();
    return pending;
  };
}

module.exports = { CHUNK, isDue, createStarterPriceCorrection };
