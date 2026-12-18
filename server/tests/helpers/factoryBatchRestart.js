"use strict";
process.env.EVEJS_TEST_STORE_KEEP = "1";
const isolation = require("./testEnv")({ livingEconomy: true });
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const [stage, receiptFile] = process.argv.slice(2);
const saved = stage === "cold" ? JSON.parse(fs.readFileSync(receiptFile)) : null;
if (saved) fs.copyFileSync(path.join(saved.storeRoot, "gamestore.sqlite"),
  path.join(isolation.storeRoot, "gamestore.sqlite"), fs.constants.COPYFILE_EXCL);
assert.equal(require("./referenceData").linkWorldData().available, true);
const root = "../../src/space/npc/ambientTraffic/";
const plans = require("./factoryBatchPlan"), store = require(root + "livingEconomyState");
const protection = require("../../src/_secondary/factoryBatchProtection").createFactoryBatchProtection({
  employerOf: require(root + "factionProductionOwners").getEmployer,
});
async function main() {
  if (stage === "warm") {
    const f = plans.fixture(), first = await plans.collect(f.state, [f.station]);
    const table = { [f.station.stationID]: Object.fromEntries(first.factoryBatches[0].inputs.map(input => [input.typeID, 100_000_000])) };
    const expected = await plans.collect(f.state, [f.station], table);
    assert.ok(expected.factoryBatches.some(batch => batch.inputs.every(input => input.availableForCandidate >= input.quantity)));
    assert.equal(store.writeState(f.state).success, true);
    assert.equal(require("../../src/gameStore").flushAllSync().success, true);
    fs.writeFileSync(receiptFile, JSON.stringify({ storeRoot: isolation.storeRoot, station: f.station, table,
      expected, protection: [...protection.index(expected.factoryBatches)] }));
  } else {
    assert.equal(stage, "cold");
    const state = store.readState({ strict: true });
    const before = JSON.stringify(state);
    const actual = await plans.collect(state, [saved.station], saved.table);
    assert.deepEqual(actual, saved.expected, "cold native industry selects the same supplied and partial bills");
    assert.deepEqual([...protection.index(actual.factoryBatches)], saved.protection);
    assert.equal(JSON.stringify(state), before, "rebuilding bills changes no saved jobs, stock, clocks or identities");
    assert.equal(state.factoryBatches, undefined, "derived bills add no persisted field");
  }
  require("../../src/gameStore").shutdown("factory-batch-" + stage);
  console.log("FACTORY_BATCH_" + stage.toUpperCase() + "_OK");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
