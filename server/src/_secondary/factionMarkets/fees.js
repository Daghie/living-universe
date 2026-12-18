"use strict";

// #255 Q10: factions pay a fully skilled trader's fees. The market's player
// formulas (services/market/marketRules.js getMarketContext) take 0.3 broker
// percentage points per Broker Relations level and 11% off sales tax per
// Accounting level. Factions get both at level 5 and no standings discount.
// The numbers mirror marketRules' constants, which it does not export.

const { TRADER_SKILL_LEVEL } = require("./policy");

const BASE_BROKER_RATE = 0.03;
const BROKER_RELATIONS_STEP = 0.003;
const BASE_SALES_TAX_RATE = 0.08;
const ACCOUNTING_STEP = 0.11;

function skilledRates(level = TRADER_SKILL_LEVEL) {
  return {
    broker: BASE_BROKER_RATE - level * BROKER_RELATIONS_STEP,
    tax: BASE_SALES_TAX_RATE * (1 - level * ACCOUNTING_STEP),
  };
}

// A market context from marketRules, rewritten to a fully skilled trader's.
// An NPC station keeps no SCC surcharge; a structure keeps its owner's rate.
function skilledContext(context, level = TRADER_SKILL_LEVEL) {
  const rates = skilledRates(level);
  return {
    ...context,
    brokerCommissionRate: context.isStation && context.structureMarketBrokerFeePercent === undefined
      ? rates.broker : context.brokerCommissionRate,
    limits: { ...(context.limits || {}), acc: rates.tax },
  };
}

module.exports = { skilledRates, skilledContext };
