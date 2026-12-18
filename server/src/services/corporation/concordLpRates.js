"use strict";

const CONCORD_LP_ISSUER = 1000125;

// CONCORD's exchangeRates in build 3698585 npcCorporations.fsdbinary.
// Retain the decoded float32 values for the native floor and ceiling calculations.
const concordLpRates = new Map();
for (let issuerID = 1000002; issuerID <= 1000123; issuerID++) {
  concordLpRates.set(issuerID, Math.fround(0.8));
}
for (const issuerID of [
  1000126, 1000151, 1000152, 1000153, 1000154, 1000156,
  1000165, 1000166, 1000167, 1000168, 1000169, 1000170, 1000171, 1000172,
]) {
  concordLpRates.set(issuerID, Math.fround(0.8));
}
for (const issuerID of [
  1000129, 1000130, 1000139, 1000144, 1000145, 1000146, 1000147, 1000160, 1000163,
]) {
  concordLpRates.set(issuerID, Math.fround(0.4));
}
concordLpRates.set(1000159, 0);

module.exports = { CONCORD_LP_ISSUER, concordLpRates };
