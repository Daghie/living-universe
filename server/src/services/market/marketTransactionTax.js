"use strict";

// The base sales tax, in percent, before the seller's Accounting skill, the war-zone discount and the
// station modifier. Tranquility serves the client flag `market-transaction-tax` = 7.5 (24.02 recording
// and all 49 earlier recordings back to build 3628513); the client's own fallback, marketutil/const.py
// MKT_TRANSACTION_TAX_DEFAULT, is 8.0 and applies only when no value is served.
//
// This is a leaf module on purpose: marketRules.js charges the tax from it, and the offline client-flag
// loopback (_secondary/express/server.js) serves the same number so the client's sales-tax preview
// matches what the server takes. Nothing else may carry the figure.
const MARKET_TRANSACTION_TAX_DEFAULT_PERCENT = 7.5;
const MARKET_TRANSACTION_TAX_FLAG_KEY = "market-transaction-tax";

module.exports = {
  MARKET_TRANSACTION_TAX_DEFAULT_PERCENT,
  MARKET_TRANSACTION_TAX_FLAG_KEY,
};
