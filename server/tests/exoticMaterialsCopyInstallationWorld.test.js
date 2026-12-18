"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();

test("faction copying quotes the native station base cost, cost index, tax and SCC surcharge for one 10-run copy", {
  skip: world.available ? false : world.reason,
}, () => {
  const runtime = require("../src/services/industry/industryRuntimeState");
  const data = require("../src/services/industry/industryStaticData");
  const parity = require("../src/services/industry/industryParityHelpers");
  const constants = require("../src/services/industry/industryConstants");
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const blueprintTypeID = itemTypeIDByName("Hammerhead I Blueprint");
  const facilities = data.listNpcFacilityProfilesForRegion(10000002)
    .map(row => data.getFacilityPayloadByID(row.facilityID)).filter(row => row?.activities?.[constants.INDUSTRY_ACTIVITY.COPYING]);
  assert.ok(facilities.length >= 2, "two actual copying stations are required");
  const rows = [];
  for (const facility of facilities.slice(0, 2)) {
    const request = { blueprintTypeID, stationID: facility.facilityID, copyRuns: 10 };
    const quote = runtime.quoteCopyInstallationCost(request), activityID = constants.INDUSTRY_ACTIVITY.COPYING;
    const baseCost = Math.round(parity.resolveIndustryJobBaseCost({ blueprintTypeID, activities: {} },
      constants.INDUSTRY_ACTIVITY.MANUFACTURING, constants.COST_PERCENTAGE) * 10);
    assert.equal(quote.runs, 1); assert.equal(quote.licensedRuns, 10);
    assert.equal(quote.baseCost, baseCost);
    assert.equal(quote.cost, Math.round(baseCost * parity.resolveFacilityCostModifier(facility, activityID, blueprintTypeID)));
    assert.equal(quote.tax, Math.round(baseCost * facility.tax));
    assert.equal(quote.sccSurcharge, Math.round(baseCost * constants.SCC_SURCHARGE_RATE * facility.sccTaxModifier));
    assert.equal(quote.totalCost, quote.cost + quote.tax + quote.sccSurcharge);
    assert.ok(quote.totalCost > 0, "native installation is a real ISK charge");
    const single = runtime.quoteCopyInstallationCost({ ...request, copyRuns: 1 });
    assert.ok(single.totalCost < quote.totalCost, "ten licensed runs cost more than one");
    rows.push(quote);
  }
  assert.throws(() => runtime.quoteCopyInstallationCost({ blueprintTypeID, stationID: 0, copyRuns: 10 }),
    /COPY_INSTALLATION_FACILITY_UNAVAILABLE/);
  assert.throws(() => runtime.quoteCopyInstallationCost({ blueprintTypeID, stationID: facilities[0].facilityID, copyRuns: 0 }),
    /COPY_INSTALLATION_RUNS_INVALID/);
  console.log("NATIVE_COPY_QUOTES=" + JSON.stringify(rows));
});

test("existing faction copying at pirate factories pays native NPC copying prices without adding player laboratory access", {
  skip: world.available ? false : world.reason,
}, () => {
  const runtime = require("../src/services/industry/industryRuntimeState");
  const data = require("../src/services/industry/industryStaticData");
  const constants = require("../src/services/industry/industryConstants");
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const { getStationByID } = require("../src/space/worldData");
  const { resolveSystemCostIndex } = require("../src/services/industry/industrySystemCostIndex");
  const blueprintTypeID = itemTypeIDByName("Hammerhead I Blueprint");
  const rows = [];
  // Guristas has native manufacturing but no laboratory; Sansha HQ has no native
  // industry profile at all. Both are already authorized LU faction factories.
  for (const stationID of [60012568, 60014326]) {
    const before = data.getFacilityPayloadByID(stationID);
    assert.ok(!before?.activities?.[constants.INDUSTRY_ACTIVITY.COPYING]);
    const quote = runtime.quoteCopyInstallationCost({ blueprintTypeID, stationID, copyRuns: 10 });
    const index = resolveSystemCostIndex(getStationByID(stationID).solarSystemID, constants.INDUSTRY_ACTIVITY.COPYING);
    assert.equal(quote.baseCost, 4722);
    assert.equal(quote.systemCostIndex, index);
    assert.equal(quote.cost, Math.round(quote.baseCost * index));
    // Stock 261115.2: every NPC station facility charges TQ's 0.0025 facility tax; a
    // station without an industry profile is priced at the default rate.
    const taxRate = before ? constants.NPC_STATION_TAX_RATE : constants.DEFAULT_TAX_RATE;
    assert.equal(quote.tax, Math.round(quote.baseCost * taxRate));
    assert.equal(quote.sccSurcharge, Math.round(quote.baseCost * constants.SCC_SURCHARGE_RATE));
    assert.equal(quote.totalCost, quote.cost + quote.tax + quote.sccSurcharge);
    assert.equal(quote.nativeLaboratory, false);
    assert.ok(quote.totalCost > 0);
    assert.deepEqual(data.getFacilityPayloadByID(stationID), before, "a cost quote grants no player laboratory service");
    rows.push(quote);
  }
  console.log("FACTION_FACTORY_COPY_QUOTES=" + JSON.stringify(rows));
});
