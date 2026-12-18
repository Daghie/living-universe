"use strict";
process.env.EVEJS_TEST_STORE_KEEP = "1";
const isolation = require("./testEnv")({ livingEconomy: true });
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const [stage, receiptFile] = process.argv.slice(2);
const saved = stage === "issue" ? null : JSON.parse(fs.readFileSync(receiptFile));
if (saved) fs.copyFileSync(path.join(saved.storeRoot, "gamestore.sqlite"),
  path.join(isolation.storeRoot, "gamestore.sqlite"), fs.constants.COPYFILE_EXCL);
assert.equal(require("./referenceData").linkWorldData().available, true);
const root = "../../src/space/npc/ambientTraffic/", T = 1700000000000;
const stateStore = require(root + "livingEconomyState");
const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
const items = [{ typeID: 621, quantity: 1 }, { typeID: 34, quantity: 5 }];
const actors = Object.fromEntries(["old", "young"].map(actorID => [actorID, {
  actorID, corporationID: 42, shipTypeID: 621, homeStationID: 60000880,
  doctrineID: "fit", skillTier: "entry", stockGeneration: 1, stockDrawn: false,
  awaitingStockShipTypeID: 621,
}]));
const state = saved ? stateStore.readState() : stateStore.buildDefaultState();
if (!saved) {
  for (const [n, actorID] of ["old", "young"].entries()) {
    const demandID = `LER-${String(n + 1).padStart(8, "0")}`;
    state.replacementDemands[demandID] = { demandID, actorID, encounterID: `loss-${actorID}`,
      corporationID: 42, shipTypeID: 621, stationID: 60000880, replacementKind: "destroyed",
      requirements: items, fulfilledQuantities: {}, status: "pending", createdAtMs: T + n + 1,
      requiredStockGeneration: 1 };
  }
  state.nextReplacementDemandNumber = 3;
}
const [old, young] = Object.values(state.replacementDemands);
const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
economy._testing.setRuntimeStateForTest(state, T);
economy._testing.setFreightAdaptersForTest({ getActorByID: id => actors[id] });
const supply = require(root + "livingDeploymentSupply").createDeploymentSupply({ getLedger: () => ledger,
  resolveFit: () => ({ items }), getSkillTier: () => "entry", markActorDirty() {},
  replacementRequests: economy.getReplacementHandoutRequests, getActor: id => actors[id],
  // Deliberately no issue callback: the first process stops after committed
  // custody, before the economy or actor can save that the old pilot boarded.
});
const settlement = require(root + "livingDeploymentSettlement");
if (stage === "issue") {
  Object.assign(young, { status: "fulfilled", fulfilledAtMs: T + 10,
    fulfilledQuantities: { 621: 1, 34: 5 } });
  assert.equal(settlement.creditDemand(ledger, young, T + 10), true);
  // The old archive kept the complete quantities while dropping the fit bill.
  delete young.requirements;
  delete young.adjustmentNamespaceVersion;
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  assert.equal(supply.draw(actors.young, 621, { nowMs: T + 20 }), "refused");
  assert.equal(supply.draw(actors.old, 621, { nowMs: T + 20 }), "drawn");
} else if (stage === "reopen") {
  economy._testing.reconcileReplacementHandouts({ actors }, T + 30);
  assert.equal(old.status, "cancelled", "issued ledger custody settles the stale actor's request");
  assert.equal(young.status, "pending");
  assert.equal(young.stockCreditRevision, 1);
  economy._testing.reconcileReplacementHandouts({ actors }, T + 31);
  assert.equal(young.stockCreditRevision, 1);
  assert.equal(Object.keys(state.replacementDemands).length, 2);
} else if (stage === "restock") {
  assert.equal(old.pilotIssuedToken, "old:1:fit");
  assert.equal(young.stockCreditRevision, 1, "the restock revision survived a cold SQLite restart");
  Object.assign(young, { status: "fulfilled", fulfilledQuantities: { 621: 1, 34: 5 } });
  assert.equal(settlement.creditDemand(ledger, young, T + 40), true);
  // Simulate a crash after ledger credit but before the demand stamp was saved.
  young.stockCreditedAtMs = 0;
  assert.equal(settlement.creditDemand(ledger, young, T + 41), true);
  assert.equal(ledger.deployments.get(42).bases[60000880][621], 1);
  assert.equal(supply.draw(actors.young, 621, { nowMs: T + 50 }), "drawn");
} else {
  assert.equal(stage, "replay");
  assert.equal(settlement.creditDemand(ledger, young, T + 60), false);
  assert.equal(supply.draw(actors.old, 621, { nowMs: T + 60 }), "drawn");
  assert.equal(supply.draw(actors.young, 621, { nowMs: T + 60 }), "drawn");
  assert.equal(ledger.deployments.get(42).hulls[621].issued, 2);
  assert.equal(ledger.deployments.get(42).bases[60000880][621], 0);
  const ids = economy.registerReplacementLoss({ encounterID: "loss-young", nowMs: T + 60, victims: [actors.young] });
  assert.deepEqual(ids, [young.demandID], "replaying the loss does not create another request");
  assert.equal(Object.keys(state.replacementDemands).length, 2);
}
if (stage !== "issue") assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
assert.equal(require("../../src/gameStore").flushAllSync().success, true);
fs.writeFileSync(receiptFile, JSON.stringify({ storeRoot: isolation.storeRoot }));
require("../../src/gameStore").shutdown("replacement-handout-" + stage);
console.log("REPLACEMENT_HANDOUT_" + stage.toUpperCase() + "_OK");
