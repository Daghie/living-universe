"use strict";

// Which worlds use local prices, and that the answer is decided once.
//
// A world created from now on records "on"; a world whose economy state was saved before this
// existed records "off" and stays off; the owner's livingEconomyLocalPricing override wins both
// ways. "New world" is the economy state having no createdAtMs when it is read at boot.

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const policy = require("../src/_secondary/factionMarkets/localPricingPolicy");
const { priceParts } = require("../src/_secondary/factionMarkets/localPricing");
const runtimeModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const stateStore = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const baseConfig = require("../src/config");

const GOOD = Object.freeze({ typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 4.25, targetQuantity: 200000 });
const STATION = Object.freeze({ stationID: 1, systemID: 30000142, regionID: 1, security: 0.9, name: "S", demand: {}, production: {} });
// A catalog that never touches the real world, with one station priced from a known supplier.
function fixtureCatalog() {
  return {
    STATIONS: Object.freeze([STATION]),
    REGIONAL_HUBS: Object.freeze([]),
    CATEGORY: { LOW_MINERAL: "low_mineral", HIGH_MINERAL: "high_mineral" },
    getTargetQuantity: () => 1000,
    getProductionMultiplier: () => 0,
  };
}

function runtimeFor(overrides = {}, extra = {}) {
  return runtimeModule.createLivingEconomyRuntime({
    config: { ...baseConfig, livingEconomyEnabled: true, xEveEnabled: false, ...overrides },
    ...extra,
  });
}

test("mode reading: auto by default, on/off from the owner, anything else is auto", () => {
  assert.equal(policy.modeOf({}), "auto");
  assert.equal(policy.modeOf(null), "auto");
  assert.equal(policy.modeOf({ livingEconomyLocalPricing: "ON" }), "on");
  assert.equal(policy.modeOf({ livingEconomyLocalPricing: " off " }), "off");
  assert.equal(policy.modeOf({ livingEconomyLocalPricing: true }), "on");
  assert.equal(policy.modeOf({ livingEconomyLocalPricing: false }), "off");
  assert.equal(policy.modeOf({ livingEconomyLocalPricing: "maybe" }), "auto");
});

test("auto follows the recorded policy; a state with none is an old world: off", () => {
  assert.equal(policy.isEnabled({}, null), false);
  assert.equal(policy.isEnabled({}, {}), false);
  assert.equal(policy.isEnabled({}, { localPricingPolicy: { enabled: true } }), true);
  assert.equal(policy.isEnabled({}, { localPricingPolicy: { enabled: false } }), false);
});

test("the override wins both ways", () => {
  const on = { localPricingPolicy: { enabled: true } }, off = { localPricingPolicy: { enabled: false } };
  assert.equal(policy.isEnabled({ livingEconomyLocalPricing: "on" }, off), true);
  assert.equal(policy.isEnabled({ livingEconomyLocalPricing: "on" }, null), true);
  assert.equal(policy.isEnabled({ livingEconomyLocalPricing: "off" }, on), false);
});

test("recordPolicy writes once and never replaces", () => {
  const state = {};
  const first = policy.recordPolicy(state, { isNewWorld: true, nowMs: 5 });
  assert.deepEqual(first, { enabled: true, opening: "new-world", recordedAtMs: 5, seedLeftAsInstalled: true });
  policy.recordPolicy(state, { isNewWorld: false, nowMs: 9 });
  assert.equal(state.localPricingPolicy.enabled, true);
  assert.equal(state.localPricingPolicy.recordedAtMs, 5);
  const old = {};
  policy.recordPolicy(old, { isNewWorld: false, nowMs: 7 });
  assert.deepEqual(old.localPricingPolicy, { enabled: false, opening: "existing-world-preserved", recordedAtMs: 7 });
});

test("the schema declares the key as auto/on/off with an environment variable", () => {
  const entry = require("../src/config/schema/xeve").find((row) => row.key === "livingEconomyLocalPricing");
  assert.equal(entry.defaultValue, "auto");
  assert.deepEqual(entry.allowedValues, ["auto", "on", "off"]);
  assert.equal(entry.envVar, "EVEJS_LIVING_ECONOMY_LOCAL_PRICING");
  assert.equal(baseConfig.livingEconomyLocalPricing, "auto");
});

test("a fresh economy state records ON, survives a restart, and prices locally", () => {
  require("./helpers/removeEconomyWorld")();
  const catalog = fixtureCatalog();
  const first = runtimeFor({}, { catalog });
  first.getEventJournal();
  assert.equal(first._testing.getRuntimeState().localPricingPolicy.enabled, true);
  assert.equal(first._testing.getRuntimeState().localPricingPolicy.opening, "new-world");
  // The pricer's own arithmetic, rounded as the runtime rounds: no supplier here, so no freight.
  const expected = priceParts({ reference: 4.25, jumps: 0, band: "highsec", quantity: 500, target: 1000 }).price;
  assert.equal(first._testing.computePrice(GOOD, STATION, 500), Math.round(expected * 100) / 100);
  // A second runtime on the same store is a restart: the saved policy is read back, not re-decided.
  const second = runtimeFor({}, { catalog });
  second.getEventJournal();
  assert.equal(second._testing.getRuntimeState().localPricingPolicy.enabled, true);
  assert.equal(second._testing.getRuntimeState().localPricingPolicy.recordedAtMs,
    first._testing.getRuntimeState().localPricingPolicy.recordedAtMs);
});

test("a state saved without a policy (a world from before) stays OFF, on every boot", () => {
  require("./helpers/removeEconomyWorld")();
  const old = stateStore.buildDefaultState();
  old.createdAtMs = 123_456;
  old.catalogRevision = 9;
  assert.equal(stateStore.writeState(old, { force: true }).success, true);
  const first = runtimeFor({}, { catalog: fixtureCatalog() });
  first.getEventJournal();
  const state = first._testing.getRuntimeState();
  assert.equal(state.createdAtMs, 123_456, "the world is not re-dated");
  assert.equal(state.localPricingPolicy.enabled, false);
  assert.equal(state.localPricingPolicy.opening, "existing-world-preserved");
  const second = runtimeFor({}, { catalog: fixtureCatalog() });
  second.getEventJournal();
  assert.equal(second._testing.getRuntimeState().localPricingPolicy.enabled, false);
  assert.equal(second._testing.getRuntimeState().localPricingPolicy.recordedAtMs,
    first._testing.getRuntimeState().localPricingPolicy.recordedAtMs);
});

test("an old world saved on an older catalog revision is migrated without turning ON", () => {
  require("./helpers/removeEconomyWorld")();
  const old = stateStore.buildDefaultState();
  old.createdAtMs = 99;
  old.catalogRevision = 1;
  assert.equal(stateStore.writeState(old, { force: true }).success, true);
  const runtime = runtimeFor({}, { catalog: fixtureCatalog() });
  runtime.getEventJournal();
  assert.equal(runtime._testing.getRuntimeState().localPricingPolicy.enabled, false);
});

test("the owner override decides the price rule whatever the world recorded", () => {
  require("./helpers/removeEconomyWorld")();
  const catalog = fixtureCatalog();
  // A world recorded OFF, owner forces ON: local prices (the fixture station has no supplier and
  // no hub, so only the 25% scarcity premium shows and the numbers equal the legacy rule).
  const old = stateStore.buildDefaultState();
  old.createdAtMs = 5;
  old.catalogRevision = 9;
  stateStore.writeState(old, { force: true });
  const forcedOn = runtimeFor({ livingEconomyLocalPricing: "on" }, { catalog });
  forcedOn.getEventJournal();
  assert.equal(forcedOn._testing.getRuntimeState().localPricingPolicy.enabled, false, "the record is the world's, not the override");
  const lowSec = Object.freeze({ ...STATION, security: 0.2 });
  const legacy = forcedOn._testing.computePrice(GOOD, STATION, 500);
  assert.ok(forcedOn._testing.computePrice(GOOD, lowSec, 500) > legacy, "ON adds the low-sec risk share");
  const stillOff = runtimeFor({}, { catalog });
  stillOff.getEventJournal();
  assert.equal(stillOff._testing.computePrice(GOOD, lowSec, 500), stillOff._testing.computePrice(GOOD, STATION, 500));
  // A fresh world, owner forces OFF: ON is recorded, but prices stay legacy.
  require("./helpers/removeEconomyWorld")();
  const forcedOff = runtimeFor({ livingEconomyLocalPricing: "off" }, { catalog });
  forcedOff.getEventJournal();
  assert.equal(forcedOff._testing.getRuntimeState().localPricingPolicy.enabled, true);
  assert.equal(forcedOff._testing.computePrice(GOOD, lowSec, 500), forcedOff._testing.computePrice(GOOD, STATION, 500));
});
