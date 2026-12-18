"use strict";
const root = "../../src/space/npc/ambientTraffic/";
const industry = require(root + "livingEconomyIndustry"), workforce = require(root + "livingEconomyIndustrialWorkforce");
const catalog = require(root + "livingEconomyCatalog"), stateStore = require(root + "livingEconomyState");
const owner = require(root + "factionProductionOwners").EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const NOW = 1_800_000_000_000;

function fixture() {
  const station = { stationID: 62_000_001, systemID: 31_000_001, corporationID: owner.corporationID,
    factionID: owner.factionID, raceID: 1, regionID: 10000002, hubTier: "local", security: 0.9,
    demand: {}, production: { [catalog.CATEGORY.COMBAT_MODULE]: 1 }, seedBaseStock: false, factionResourceAccess: true };
  const state = stateStore.buildDefaultState(); industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Factory worker", career: "manufacturer",
    corporationID: owner.corporationID, factionID: owner.factionID, stationID: station.stationID,
    skills: {}, identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    industryWorkAvailability: { allocated: true, available: true, usable: true, schedulerEligible: true } } };
  return { state, station };
}
function collect(state, stations, table = {}) {
  return industry.collectStockInputNeeds(state, new Map(), (_map, stationID, typeID) =>
    ({ quantity: table[stationID]?.[typeID] || 0, price: 1 }), stations, NOW,
  { workerIndex: workforce.createWorkerIndex(state), maxProductsPerStation: 2 });
}

module.exports = { fixture, collect, owner, NOW };
