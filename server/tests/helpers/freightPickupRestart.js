"use strict";
const isolation = require("./testEnv")({ livingEconomy: true });
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const saved = JSON.parse(process.argv[2]);
for (const file of ["gamestore.sqlite", "gamestore.sqlite-wal"]) {
  const source = path.join(saved.storeRoot, file);
  if (fs.existsSync(source)) fs.copyFileSync(source, path.join(isolation.storeRoot, file), fs.constants.COPYFILE_EXCL);
}
assert.equal(require("./referenceData").linkWorldData().available, true);
const root = "../../src/space/npc/ambientTraffic/";
const population = require(root + "livingUniverseState").readState();
const state = require(root + "livingEconomyState").readState({ strict: true });
const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
ledger.factionAccess.configure(population);
const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
  livingEconomyRuntime: economy, corporationStockLedger: ledger, spaceRuntime: { scenes: new Map() },
});
universe._testing.setRuntimeStateForTest(population, saved.now);
economy._testing.setRuntimeStateForTest(state, saved.now);
economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
const native = economy._testing.buildPulsePort().factionLogistics;
const logisticsModule = require(root + "livingFactionLogistics"), create = logisticsModule.createFactionLogistics;
let services;
logisticsModule.createFactionLogistics = input => { services = input; return create(input); };
economy._testing.buildPulsePort();
logisticsModule.createFactionLogistics = create;
assert.ok(native && services);
const access = ledger.factionAccess.planningSnapshot();
const planningAccess = { ...access, materialStations: () => [], stations: () => [] };
const logistics = create({ ...services, catalog: { ...services.catalog, PROCUREMENT_INPUT_GOODS: [] },
  resolveFit: () => null, requirements: () => saved.requests,
  getLedger: () => ({ ...ledger, factionAccess: { ...planningAccess, planningSnapshot: () => planningAccess } }),
});
const working = { ...population, flights: Object.fromEntries(saved.ids.map(id => [id, population.flights[id]])) };
assert.equal(Object.values(working.flights).filter(flight => flight.freightReposition?.status === "enroute").length, 3);
logistics.plan(working, saved.now).then(assigned => {
  assert.equal(assigned, 0);
  assert.equal(Object.values(working.flights).filter(flight => flight.freightReposition?.status === "enroute").length, 3);
  console.log("COLD_PICKUP_RESTART_OK");
}).catch(error => { console.error(error); process.exitCode = 1; });
