"use strict";

const assert = require("node:assert/strict");
const DEFAULT_POLICY = require("./setupInputs/overrides/skinrEconomy.json");

function whole(value, name, minimum = 0) {
  assert.ok(Number.isSafeInteger(value) && value >= minimum, `Invalid SKINR economy ${name}`);
  return value;
}

function source(policy) {
  whole(policy.version, "policy version", 1);
  return { economyAuthority: "EveJS owner-approved server economy policy",
    economyPolicy: "skinrEconomy.json", economyPolicyVersion: policy.version };
}

function buildSequencingEconomy(maxTier, policy = DEFAULT_POLICY) {
  whole(maxTier, "tier count", 1);
  const input = policy.sequencing;
  const tiers = (values, field) => {
    assert.ok(Array.isArray(values) && values.length >= maxTier,
      `SKINR economy policy has no ${field} for all ${maxTier} client tiers`);
    return values.slice(0, maxTier).map((value, index) => ({ tier: index + 1,
      [field]: whole(value, `${field} at tier ${index + 1}`, 1) }));
  };
  for (const name of ["pricingPercent", "durationPercent"]) {
    const value = input.discounts?.[name];
    assert.ok(Number.isFinite(value) && value >= 0 && value <= 100, `Invalid SKINR economy ${name} discount`);
  }
  const early = structuredClone(input.earlyCompletionPricing);
  let end = -1;
  for (const [index, row] of early.entries()) {
    assert.equal(row.remainingGreaterSeconds, end, "SKINR early-completion intervals have a gap or overlap");
    const next = row.remainingLesserOrEqualSeconds;
    assert.ok(Number.isSafeInteger(next) && (next > end || (next === -1 && index === early.length - 1)),
      "Invalid SKINR early-completion interval");
    whole(row.plex, "early-completion price");
    end = next;
  }
  assert.ok(early.length && end === -1, "SKINR early-completion policy must cover the open-ended final interval");
  return { version: 3, source: source(policy), savedDesignBase: whole(input.savedDesignBase, "saved-design base"),
    discounts: structuredClone(input.discounts), tierPricing: tiers(input.pricesPlexByTier, "plex"),
    tierDurations: tiers(input.durationsSecondsByTier, "seconds"), earlyCompletionPricing: early };
}

function buildSkinrMarketAuthority(authority, maxTier, policy = DEFAULT_POLICY) {
  whole(maxTier, "tier count", 1);
  const input = policy.market;
  assert.ok(authority.corporationsByID.has(input.evermarkIssuerCorporationID), "Missing SKINR issuer corporation in the matching SDE");
  assert.ok(typeof input.buyerFeesVersion === "string" && input.buyerFeesVersion.trim(), "Missing SKINR fee quote version");
  assert.ok(Number.isFinite(input.minimumTaxPercent) && Number.isFinite(input.baseTaxPercent)
    && input.minimumTaxPercent >= 0 && input.baseTaxPercent >= input.minimumTaxPercent
    && input.baseTaxPercent <= 100, "Invalid SKINR market tax range");
  for (const [name, range] of Object.entries({ price: input.price, quantity: input.quantity })) {
    const min = name === "price" ? range.minimumWholeAmount : range.minimum;
    const max = name === "price" ? range.maximumWholeAmount : range.maximum;
    whole(min, `${name} minimum`, 1);
    whole(max, `${name} maximum`, min);
  }
  assert.ok(Array.isArray(input.listingDurationsSeconds) && input.listingDurationsSeconds.length, "Missing SKINR listing durations");
  assert.equal(new Set(input.listingDurationsSeconds).size, input.listingDurationsSeconds.length, "Repeated SKINR listing duration");
  const feePerDay = whole(input.brokerFeeIskPerDay, "broker fee");
  const listingDurations = input.listingDurationsSeconds.map(seconds => {
    whole(seconds, "listing duration", 1);
    return { seconds, brokerFeeIsk: whole(feePerDay * seconds / 86400, "listing broker fee") };
  });
  const fees = input.buyerFees;
  for (const key of ["defaultEvermarks", "firstTierBrandedEvermarks", "brandedIncrementPerTier"]) whole(fees[key], key);
  const buyerFeesByTier = Array.from({ length: maxTier }, (_, index) => ({ tier: index + 1,
    defaultEvermarks: fees.defaultEvermarks,
    brandedEvermarks: whole(fees.firstTierBrandedEvermarks + index * fees.brandedIncrementPerTier, "branded buyer fee") }));
  return { version: 1, buyerFeesVersion: input.buyerFeesVersion, source: source(policy),
    evermarkIssuerCorporationID: input.evermarkIssuerCorporationID,
    baseTaxPercent: input.baseTaxPercent, minimumTaxPercent: input.minimumTaxPercent,
    listingDurations, price: structuredClone(input.price), quantity: structuredClone(input.quantity), buyerFeesByTier };
}

module.exports = { buildSequencingEconomy, buildSkinrMarketAuthority };
