"use strict";

const TRADE_ERRORS = Object.freeze({
  FLASHPOINT_CACHE_UNAVAILABLE: "This schematic cache is no longer available.",
  FLASHPOINT_CACHE_SHIP_UNAVAILABLE: "You cannot use the schematic cache while cloaked or warping.",
  FLASHPOINT_CACHE_OUT_OF_RANGE: "Approach the schematic cache within 2,500 m.",
  FLASHPOINT_CACHE_RECIPE_INVALID: "That exchange is not offered by this cache.",
  FLASHPOINT_CACHE_DIAGRAM_REQUIRED: "Carry a Dreadnought Systems Diagram in your ship's cargo hold.",
  FLASHPOINT_CACHE_TRADE_PENDING: "Your previous exchange is still being settled. Try again shortly.",
});

function tradeError(code) {
  return TRADE_ERRORS[code] || "The exchange could not be completed. Reopen the schematic cache and try again.";
}

module.exports = { tradeError };
