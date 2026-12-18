"use strict";

// The Manufacturer population production seeds from, and the station view it seeds
// against. Require this AFTER `helpers/testEnv`, because it requires product modules.
//
// Production hands `workforce.seed` the Living Universe actors, not the catalog: a
// fresh population plan places ten Manufacturers per faction at the station the
// territory plan chose, and the Living Economy plans production against the faction
// industry view, which lists every pirate headquarters as a facility. The legacy
// no-actor seed only knows catalog stations that carry a production profile, and a
// pirate corporation's own stations are refineries and storage the catalog does not
// give one. So a test that means "the nine factions are staffed" has to use this.
const path = require("node:path");

const root = path.join(__dirname, "../../src/space/npc/ambientTraffic");

function buildNineFactionManufacturers(population = 1000, nowMs = 1_700_000_000_000) {
  const universe = require(path.join(root, "livingUniverseRuntime")).createLivingUniverseRuntime();
  const plan = universe.plan.buildPopulationPlan(population, nowMs);
  const bridge = require(path.join(root, "manufacturerIndustryIdentityBridge"));
  const actors = Object.values(plan.actors).filter(actor => bridge.isManufacturerActor(actor));
  const ledger = require(path.join(root, "livingCorporationStock")).createCorporationStockLedger();
  ledger.factionAccess.configure(plan);
  const supply = require(path.join(root, "livingFactionEconomy")).createFactionEconomy({
    ledger,
    catalog: require(path.join(root, "livingEconomyCatalog")),
    getStockRow: () => ({ quantity: 0, price: 1 }),
    adjustStock: () => { throw new Error("public market"); },
    commitFactionSource: () => {},
  });
  return { plan, actors, stations: supply.stations() };
}

module.exports = { buildNineFactionManufacturers };
