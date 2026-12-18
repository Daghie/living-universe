"use strict";

const { PACKAGE_ORDER, BASE_INSURANCE_FRACTION, INSURANCE_FRACTION_INCREMENT,
  computePremiumCents, computePayoutCents, iskToCents } = require("../../server/src/services/insurance/insurancePricing");

function buildInsurancePrices(authority) {
  const byTypeID = {};
  for (const type of authority.types) {
    if (type.categoryID !== 6 || !(type.basePrice > 0)) continue;
    const fullInsurancePriceCents = iskToCents(type.basePrice);
    if (!Number.isSafeInteger(fullInsurancePriceCents) || fullInsurancePriceCents <= 0) {
      throw new Error(`Hull ${type.typeID} has an invalid insurance value`);
    }
    byTypeID[type.typeID] = { typeID: type.typeID, fullInsurancePriceCents,
      levels: Object.fromEntries(PACKAGE_ORDER.map(({ name, fraction }) => [name, { fraction,
        costCents: computePremiumCents(fullInsurancePriceCents, fraction),
        payoutCents: computePayoutCents(fullInsurancePriceCents, fraction) }])) };
  }
  return { _meta: { schemaVersion: 2, source: "EveJS hull-value insurance formula",
    sourceBuild: authority.sdeMeta.buildNumber, hullValueSource: "types.jsonl.basePrice",
    rowCount: Object.keys(byTypeID).length, formulas: { baseInsuranceFraction: BASE_INSURANCE_FRACTION,
      insuranceFractionIncrement: INSURANCE_FRACTION_INCREMENT } }, byTypeID };
}

module.exports = { buildInsurancePrices };
