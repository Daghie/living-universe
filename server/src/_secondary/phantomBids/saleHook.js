"use strict";

// Phantom bids: the seam marketProxyService's seed-buy sale loop calls (plan section 0.5).
//
//   const sale = saleHook.beginSale({ buyOrder, characterID, stationID, typeID, price, quantity });
//   if (sale.allowedQuantity <= 0) skip this bid;          // "no buyers today" for phantom bids only
//   ... run the fill saga for sale.allowedQuantity ...
//   sale.finish(unitsSold)  on success,  sale.abort()  when the saga threw.
//
// Non-phantom orders pass through untouched (allowedQuantity = quantity, finish/abort do nothing).
// A phantom order with no running service FAILS CLOSED: nothing can be sold into it, so a stopped
// service can never leave an uncapped tap behind. The ledger holds the ISK before the saga runs and
// settles once, so a retry or a second finish() cannot pay twice.

let active = null;

function setActive(service) {
  active = service || null;
}

function getActive() {
  return active;
}

// P1's interface: order-book rows keep source "seed" and add seed_source "phantom" on phantom bids.
function isPhantomOrder(row) {
  return Boolean(row) && String(row.seed_source || "").toLowerCase() === "phantom";
}

const PHANTOM_PRICE_UPDATING = "PHANTOM_PRICE_UPDATING";
const PHANTOM_PRICE_UPDATING_MESSAGE = "This buyer is updating its price. Try again in a few seconds.";
const NOOP = () => {};
const NOOP_SALE = { finish: NOOP, abort: NOOP, failed: NOOP };

function beginSale({ buyOrder, characterID, stationID, typeID, price, quantity, nowMs: given }) {
  if (!isPhantomOrder(buyOrder)) {
    return { phantom: false, allowedQuantity: quantity, refusal: null, ...NOOP_SALE };
  }
  const service = active;
  if (!service) {
    return { phantom: true, allowedQuantity: 0, refusal: "service_off", ...NOOP_SALE };
  }
  // b23 C2 (3d): a player/faction order for this item is queued and not applied yet, and this bid pays more
  // than that order allows: refuse for now (memory only; the next phantom tick moves the price).
  if (service.scheduler && typeof service.scheduler.followGuard === "function" &&
      service.scheduler.followGuard({ stationID, regionID: buyOrder.region_id, typeID, price })) {
    return { phantom: true, allowedQuantity: 0, refusal: PHANTOM_PRICE_UPDATING, ...NOOP_SALE };
  }
  const nowMs = given !== undefined ? given : (service.now ? service.now() : Date.now());
  const lane = service.universe && service.universe.gradeOf && service.universe.gradeOf(typeID) === "special" ? "rare" : "normal";
  const hold = service.ledger.reserve({ characterID, stationID, typeID, price, quantity, nowMs, lane });
  if (!hold.token) {
    return { phantom: true, allowedQuantity: 0, refusal: hold.refusal, ...NOOP_SALE };
  }
  let closed = false;
  return {
    phantom: true,
    allowedQuantity: hold.allowedQuantity,
    refusal: hold.refusal,
    finish(soldQuantity) {
      if (closed) return;
      closed = true;
      const settled = service.ledger.settle(hold.token, soldQuantity, nowMs);
      if (settled.settled && settled.soldQuantity > 0) {
        service.scheduler.noteSale({ stationID, typeID, quantity: settled.soldQuantity, nowMs, lane: settled.lane,
          stationExhausted: settled.stationExhausted, worldExhausted: settled.worldExhausted });
      }
    },
    abort() {
      if (closed) return;
      closed = true;
      service.ledger.release(hold.token);
    },
    // The fill saga threw. A saga the daemon definitively rejected is compensated (items returned, nobody
    // paid): hand the hold back. Any other interruption is journaled and recovery may still pay it, so it
    // stays counted against the caps (the safe side).
    failed(saga, soldQuantity) {
      if (saga && saga.status === "compensating") this.abort();
      else this.finish(soldQuantity);
    },
  };
}

module.exports = { setActive, getActive, isPhantomOrder, beginSale, PHANTOM_PRICE_UPDATING, PHANTOM_PRICE_UPDATING_MESSAGE };
