"use strict";

// Shared quote arithmetic for setup generation and the insurance runtime.
const { toNumber } = require("../../common/numbers");

const BASE_INSURANCE_FRACTION = 0.4;
const DEFAULT_INSURANCE_FRACTION = BASE_INSURANCE_FRACTION;
const INSURANCE_FRACTION_INCREMENT = 0.5;
const PACKAGE_ORDER = Object.freeze([
  Object.freeze({ name: "Basic", fraction: 0.5 }),
  Object.freeze({ name: "Standard", fraction: 0.6 }),
  Object.freeze({ name: "Bronze", fraction: 0.7 }),
  Object.freeze({ name: "Silver", fraction: 0.8 }),
  Object.freeze({ name: "Gold", fraction: 0.9 }),
  Object.freeze({ name: "Platinum", fraction: 1.0 }),
]);


function iskToCents(value) {
  return Math.round(toNumber(value, 0) * 100);
}

function centsToIsk(value) {
  return Math.round(toNumber(value, 0)) / 100;
}

function roundFraction(value) {
  return Math.round(toNumber(value, 0) * 10) / 10;
}

function computePremiumCents(fullInsurancePriceCents, fraction) {
  const fullPriceCents = Math.max(0, Math.round(toNumber(fullInsurancePriceCents, 0)));
  const normalizedFraction = roundFraction(fraction);
  const increment =
    (normalizedFraction - BASE_INSURANCE_FRACTION) * INSURANCE_FRACTION_INCREMENT;
  return Math.max(0, Math.round(fullPriceCents * increment));
}

function computePayoutCents(fullInsurancePriceCents, fraction) {
  const fullPriceCents = Math.max(0, Math.round(toNumber(fullInsurancePriceCents, 0)));
  return Math.max(0, Math.round(fullPriceCents * roundFraction(fraction)));
}


module.exports = { BASE_INSURANCE_FRACTION, DEFAULT_INSURANCE_FRACTION, INSURANCE_FRACTION_INCREMENT,
  PACKAGE_ORDER, iskToCents, centsToIsk, roundFraction, computePremiumCents, computePayoutCents };
