"use strict";

// Owner answers 17 Nov 2026 (missions Q4 and "passed features ship ON"): the shipped defaults of the
// LU missions switches. A config without the key gets the schema default at boot.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const schema = require("../src/config/schema/xeve");

const defaultOf = (key) => {
  const row = schema.find((entry) => entry.key === key);
  assert.ok(row, `${key} is declared`);
  return row.defaultValue;
};

test("the three Caldari Navy sample agents ship ON (owner Q4)", () => {
  assert.equal(defaultOf("luMissionSampleEnabled"), true);
});

// b30 flips (R14 RULING-flip-table-b29-proofnight-20261121, owner rule "ON when seen working"): schema default, the
// subsystem gate's default where one exists, and the shipped config/xeve.json all say ON. Pirate haulers, low-sec
// common markets, cross-faction trade, build-to-order and deep ores stay OFF.
test("b30: the features seen working in the b29 proof run ship ON; the held ones stay OFF", () => {
  const gates = require("../src/config/subsystemGates");
  const json = JSON.parse(require("node:fs").readFileSync(require("node:path").join(__dirname, "../../config/xeve.json"), "utf8"));
  // The file is grouped by section; a key it does not carry gets the schema default at boot.
  const shipped = (key) => Object.values(json).find((section) => section && typeof section === "object" && key in section)?.[key];
  for (const key of ["livingEconomyPirateProcurementEnabled", "luMonitorMarketHistoryEnabled",
    "livingEconomyFactionSurplusSalesEnabled", "livingEconomyMarketEscortedRoutesEnabled", "miningMissionsEnabled",
    "luMissionsCombatEnabled", "luMissionsCombatGlobalEnabled", "luMissionsMiningEnabled", "luMissionsStationCourierEnabled",
    "livingEconomyMarketImportsEnabled"]) {
    assert.equal(defaultOf(key), true, `${key} ships ON`);
    assert.notEqual(shipped(key), false, `config/xeve.json does not turn ${key} off`);
  }
  for (const id of ["livingEconomy.pirateProcurement", "livingEconomy.factionSurplusSales", "livingEconomy.marketEscortedRoutes"]) {
    assert.equal(gates.GATES[id].defaultValue, true, `${id} gate ships ON`);
  }
  for (const key of ["livingEconomyMarketPirateHaulersEnabled", "livingEconomyCrossFactionTradeEnabled",
    "livingEconomyBuildToOrderEnabled"]) {
    assert.equal(defaultOf(key), false, `${key} stays OFF`);
  }
});

test("the missions framework and supply missions ship ON (owner: passed features ship on)", () => {
  assert.equal(defaultOf("luMissionsFrameworkEnabled"), true);
  assert.equal(defaultOf("luMissionsShortageDeliveryEnabled"), true);
});
