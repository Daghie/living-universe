"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

test("an interrupted real-store transfer and replayed delivery conserve stock", () => {
  const ledgerPath = path.resolve(__dirname, "../src/space/npc/ambientTraffic/livingCorporationStock.js");
  const run = body => {
    const result = spawnSync(process.execPath, ["-e", `
      const ledger = require(${JSON.stringify(ledgerPath)}).createCorporationStockLedger();
      const stock = ledger.deployments;
      const shipment = { corporationID: 42, stationID: 10, token: "supply", items: [{ typeID: 1, quantity: 1 }] };
      const transfer = { ...shipment, token: "haul", destinationStationID: 11 };
      ${body}
      process.exit(0);
    `], { env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  run("stock.credit(shipment); stock.transfer(transfer);");
  run(`stock.credit(shipment); stock.transfer(transfer);
    if (stock.get(42).bases[11]) throw Error("Transfer arrived before delivery");
    stock.settleTransfer({ ...transfer, delivered: true });`);
  const output = run(`stock.settleTransfer({ ...transfer, delivered: true });
    console.log("RESULT=" + JSON.stringify(stock.get(42).bases));`);
  const bases = JSON.parse(output.match(/RESULT=(.+)/)[1]);
  assert.equal(bases[10][1], 0);
  assert.equal(bases[11][1], 1);
});
