"use strict";

// Audits what the standing demands are short of. The three stages after this one
// all read its result, which is why the prose comment in the old runPulse said so
// and why those three sit immediately below it.

module.exports = {
  id: "demandCoverage",
  order: 170,
  requires: ["demandCoverage", "planStockInputs", "runtimeState", "getStockRow", "industry", "workforce", "catalog", "getCorporationStockLedger", "adjustStock", "adjustStocks", "commitFactionSource", "listReplacementRequirements", "getStockInputPlan", "createFactionSupply"],
  consumes: ["stockMap"],

  async run({ port, pass, nowMs, workBudget }) {
    const { industry } = port;
    const lendableStock = require("../livingLendableStock");
    // #271 The planner must judge producers by the stations the building path builds at,
    // #253 own-pilots permit included; a view assembled here from port members lost it.
    const supply = port.createFactionSupply({ protectHandouts: true });
    // Ore docks are input sources, never new producers. The worker index still
    // chooses the HQ factory; remote refinery earmarks must remain visible here.
    const stations = require("../../../../_secondary/pirateFactoryMaterials").materialStations(
      port.getCorporationStockLedger(), port.catalog, supply.stations());
    // Producers are chosen only where a worker is stationed, from the same
    // rows choosePilot will filter.
    const workerIndex = port.workforce.createWorkerIndex(port.runtimeState);
    const activeJobs = industry.listActiveJobs(port.runtimeState);
    const previous = port.getStockInputPlan();
    const requests = [...port.listReplacementRequirements(), ...(previous?.rows || [])];
    const protection = require("../../../../_secondary/factoryBatchProtection").createFactoryBatchProtection({
      employerOf: require("../factionProductionOwners").getEmployer,
    });
    const openRequests = protection.addToRequests(lendableStock.createOpenRequestIndex(requests),
      protection.pending(previous?.factoryBatches, activeJobs), requests);
    const audited = await port.demandCoverage.audit(port.runtimeState, pass.get("stockMap"), {
      reportFailure: port.reportFailure,
      getStockRow: supply.getStockRow,
      stations,
      factionScoped: true,
      workerIndex,
      getRecipe: industry.getRecipe,
      activeJobs,
      workBudget,
      // Replacement inputs may only draw on stock freight can haul for a factory:
      // each other station's stock above the quarter reserve floor, the rule stock
      // production uses (livingLendableStock, request class "factory").
      keepTarget: (station, typeID) => lendableStock.keepTarget(station, typeID, undefined, lendableStock.REQUEST_CLASS.FACTORY),
      // And what each source's own open requests hold back, which freight never lends
      // either (the last pulse's stock rows stand in for this pulse's, planned below).
      openRequests,
      // Mobilization-scaled: coverage must pre-plan inputs for as many lines as
      // industry may actually run, or the surge starves at the planner.
      maxParallelHullLines: industry.getMaxParallelHullLines(),
    }, nowMs);
    // Then the ordinary case: the products each worker station would make next if
    // its inputs were there ask for them, ranked below what the audit just planned.
    await port.planStockInputs({
      stockMap: pass.get("stockMap"), getStockRow: supply.getStockRow, stations, workerIndex, workBudget,
    }, nowMs);
    return audited;
  },
};
