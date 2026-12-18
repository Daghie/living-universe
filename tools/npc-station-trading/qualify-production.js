"use strict";
require("../../server/tests/helpers/testEnv")();
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { startDaemon } = require("./daemon");
async function run() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "eve-station-acceptance-"));
  let market;
  try {
    market = await startDaemon(directory, require("./fixtures/tq-sample.json").hubs);
    const call = (method, request) => {
      if (method === "PlaceOrder") return market.place(request);
      if (method === "GetOrder") return market.get(request.order_id);
      if (method === "FillOrder") return market.fill(request);
      if (method === "CancelOrder") return market.cancel(request.order_id);
      if (method === "GetOrders") return market.book(request.region_id, request.type_id);
      throw Error(`Unexpected method ${method}`);
    };
    const report = await require("../../server/scripts/helpers/stationTradingAcceptance").qualify(call);
    fs.mkdirSync(path.join(__dirname, "../../_local/station-trading"), { recursive: true });
    fs.writeFileSync(path.join(__dirname, "../../_local/station-trading/production.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report));
  } finally {
    if (market) await market.stop();
    const resolved = path.resolve(directory);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("eve-station-acceptance-")) throw Error("Unsafe cleanup path");
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
