"use strict";

const { isPending } = require("../../../../_secondary/persistencePending");
// Wrecks from settled fights get salvaged into the corporation's stock.
//
// The batched stock adjustment is a promise of the port: this stage declares `adjustStocks` and the registry checks it
// when the stage registers. `livingEconomySalvage` and `livingEconomyIndustry` take it through ONE shared helper,
// `adjustStocksOf` (_secondary/economyFailureIsolation.js): the batch member when the bag has it, else the single-row
// `adjustStock` one row at a time (hand-built bags in unit tests and verify scripts), else a loud TypeError. The three
// per-row `typeof adjustStocks` copies that used to sit in those modules are gone.

// b31 save-fence P2a: the delivery checkpoint is bounded (shared tick budget, label economy.salvage-delivery).
// The whole-economy rewrite is asked ONCE per job: after the first write a pending fence is re-asked as a
// fence only (R18 P2-A), so a held worker does not re-stage the economy every pass. A pending answer throws
// pending-typed (failItem skips it). deliveryFencedAtMs is set only on fence success; it is an optimisation,
// a restart just fences once more.
const FIRST_WRITE_DONE = new WeakSet();
const DELIVERY_CALLER = "economy.salvage-delivery";
function salvageCheckpoint(port, atMs, job) {
  if (job && job.deliveryFencedAtMs) return true;
  const first = !job || !FIRST_WRITE_DONE.has(job);
  const options = { durable: true, boundedWait: true, caller: DELIVERY_CALLER,
    ...(first ? { force: true, fullRewrite: true } : {}) };
  try { port.checkpointOrThrow(atMs, options, "SALVAGE_CHECKPOINT_FAILED"); }
  catch (error) {
    if (first && job && isPending(error)) FIRST_WRITE_DONE.add(job);
    throw error;
  }
  if (job) { FIRST_WRITE_DONE.add(job); job.deliveryFencedAtMs = atMs; }
  return true;
}

module.exports = {
  id: "salvageRecovery",
  order: 100,
  requires: [
    "salvageRecovery", "runtimeState", "worldPort", "catalog",
    "addEvent", "adjustStocks", "persistState", "checkpointOrThrow", "createFactionSupply",
  ],
  consumes: ["stockMap"],

  run({ port, pass, nowMs, workBudget }) {
    const supply = port.createFactionSupply();
    return port.salvageRecovery.process(
      port.runtimeState,
      pass.get("stockMap"),
      {
        ...port.worldPort.salvageRecoveryAdapters,
        reportFailure: port.reportFailure,
        getStation: port.catalog.getStation,
        getGood: port.catalog.getGood,
        addEvent: port.addEvent,
        checkpoint: (atMs, job) => salvageCheckpoint(port, atMs, job),
        adjustStock: (details) => supply.adjustStock({ ...details, workBudget }),
        adjustStocks: (details) => port.adjustStocks(details, workBudget),
        workBudget,
      },
      nowMs,
    );
  },
};
