"use strict";

// b33 "freelance jobs v1" (plan cut 1): the shortage-delivery, station-supply and courier missions
// already behave like freelance jobs for the factions, so the player sees them named so. No new
// mechanics: only the title changes. Pure data checks over the shells; no world.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const shells = require("../src/_secondary/luMissions/shells");
const supply = require("../src/_secondary/luMissions/supplyCategories");
const stationCourier = require("../src/_secondary/luMissions/stationCourier");

const PREFIX = "LU - Freelance job: ";

test("freelanceTitle adds the label once, under the LU prefix", () => {
  assert.equal(shells.FREELANCE_LABEL, "Freelance job: ");
  assert.equal(shells.freelanceTitle("Station Supply Shortage"), "Freelance job: Station Supply Shortage");
  assert.equal(shells.freelanceTitle("Freelance job: X"), "Freelance job: X", "never twice");
  assert.equal(shells.luTitle(shells.freelanceTitle("X")), "LU - Freelance job: X");
});

test("every shortage-delivery, station-supply, station-courier and freight shell is a 'Freelance job'", () => {
  const all = [shells.SHORTAGE_DELIVERY_SHELL, shells.FREIGHT_COURIER_SHELL, ...supply.CATEGORY_SHELLS, ...stationCourier.THEME_SHELLS];
  assert.equal(all.length, 22, "2 + 10 supply categories + 10 courier themes");
  for (const shell of all) {
    assert.ok(shell.localizedName.text.startsWith(PREFIX), `${shell.missionID}: ${shell.localizedName.text}`);
  }
});

test("sibling: a plain trade shell (mining claims use buildTradeShell) is not labelled freelance", () => {
  const shell = shells.buildTradeShell({ missionID: 910300001, title: "Mining Claim", lines: {} });
  assert.equal(shell.localizedName.text, "LU - Mining Claim");
});
