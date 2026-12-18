"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const { openLedger } = require(path.join(__dirname, "ledger"));
const { createSettlement } = require(path.join(__dirname, "settlement"));
const { startDaemon } = require(path.join(__dirname, "daemon"));
const { simulate } = require(path.join(__dirname, "simulate"));
const sample = require(path.join(__dirname, "fixtures/tq-sample.json"));

async function proveSettlement() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "eve-station-trading-"));
  let market, ledger, cases = 0, calls = 0;
  const started = performance.now();
  try {
    market = await startDaemon(directory, sample.hubs);
    const stages = ["placement-prepared", "placement-daemon", "placement-recorded", "trade-prepared", "trade-daemon", "trade-recorded", "cancel-prepared", "cancel-daemon", "cancel-recorded"];
    for (const bid of [false, true]) for (const crash of stages) {
      const id = `${bid}:${crash}`, filename = path.join(directory, `world-${cases}.sqlite`);
      ledger = openLedger(filename);
      const [home, away] = sample.hubs, item = sample.items.find(t => t.item === sample.recipe.item);
      ledger.income("capital1", "1", 1000000, 1000000); ledger.income("capital2", "2", 1000000, 1000000);
      ledger.grant("stock", bid ? "2" : "1", home.station, item.item, 20);
      let fail = true;
      let service = createSettlement({ ledger, market, checkpoint: stage => { if (stage === crash && fail) { fail = false; throw new Error("injected process interruption"); } } });
      const restart = async () => {
        ledger.audit(); ledger.close(); ledger = null;
        calls += market.calls; await market.stop(); market = null;
        market = await startDaemon(directory, sample.hubs);
        ledger = openLedger(filename); service = createSettlement({ ledger, market }); await service.recover();
      };
      const order = { id, owner: "1", station: home.station, item: item.item, typeID: item.typeID, price: 100, quantity: 20, bid };
      const route = { accessible: true, slot: "hauler", capacity: 10 };
      const fill = { id: `fill:${id}`, orderID: id, taker: "2", quantity: 6, destination: away.station, route };
      if (crash.startsWith("placement")) { await assert.rejects(service.place(order), /interruption/); await restart(); }
      else await service.place(order);
      await service.place(order);
      const book = await market.book(home.regionID, item.typeID);
      const remoteID = ledger.read(`order:${id}`).remoteID;
      assert.ok((bid ? book.buys : book.sells).some(o => o.order_id === remoteID));
      for (const scope of ["station", "system", "region"]) {
        const rows = await market.summary(scope, scope === "station" ? home.station : scope === "system" ? home.systemID : home.regionID);
        assert.ok(rows.some(r => r.type_id === item.typeID && (bid ? r.total_bid_quantity : r.total_ask_quantity) >= 20));
      }
      if (crash.startsWith("trade")) { await assert.rejects(service.trade(fill), /interruption/); await restart(); }
      else await service.trade(fill);
      await service.trade(fill);
      if (crash.startsWith("cancel")) { await assert.rejects(service.cancel(id), /interruption/); await restart(); }
      else await service.cancel(id);
      await service.cancel(id);
      const buyer = bid ? "1" : "2", seller = bid ? "2" : "1";
      assert.equal(ledger.cash(buyer), 999400); assert.equal(ledger.cash(seller), 1000600);
      assert.equal(ledger.stock(buyer, away.station, item.item), 0);
      service.dispatch({ id: "cargo", buyer, from: home.station, to: away.station, item: item.item, quantity: 6, arrive: 2, route });
      ledger.close(); ledger = openLedger(filename); service = createSettlement({ ledger, market });
      service.arrive("cargo", 2); service.arrive("cargo", 3);
      assert.equal(ledger.stock(buyer, away.station, item.item), 6); ledger.audit();
      ledger.close(); ledger = null; cases++;
    }
    // Source/owner matrix at the daemon/settlement boundary. Player wallet and
    // client notification adapters are outside this disposable proof.
    for (const source of ["player", "living_economy"]) for (const bid of [false, true]) {
      ledger = openLedger();
      const item = sample.items[0], station = sample.hubs[0].station;
      ledger.income("c1", "1", 10000, 10000); ledger.income("c2", "2", 10000, 10000);
      ledger.grant("g", bid ? "2" : "1", station, item.item, 10);
      const service = createSettlement({ ledger, market }), id = `matrix:${source}:${bid}`;
      await service.place({ id, owner: "1", station, item: item.item, typeID: item.typeID, price: 100, quantity: 10, bid, source });
      await service.trade({ id: `fill:${id}`, orderID: id, taker: "2", quantity: 10, destination: station, route: { accessible: true, slot: id, capacity: 10 } });
      assert.equal(ledger.stock(bid ? "1" : "2", station, item.item), 10); ledger.audit(); ledger.close(); ledger = null; cases++;
    }
    return { cases, daemonRestarts: 18, calls: calls + market.calls, runtimeMs: performance.now() - started,
      coverage: "Actual Rust daemon, disposable SQLite treasury/custody adapter, all nine interruption boundaries on bids and asks, both order sources; no game client or real player-wallet adapter" };
  } finally {
    if (ledger) ledger.close();
    if (market) await market.stop();
    const resolved = path.resolve(directory);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("eve-station-trading-")) throw new Error("Refusing cleanup outside the owned temporary directory");
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

async function run() {
  const output = process.argv[2] || path.join(__dirname, "../../_local/station-trading/report.json");
  const settlement = await proveSettlement();
  console.log(`Settlement: ${settlement.cases} cases, ${settlement.daemonRestarts} daemon restarts`);
  const simulations = [];
  for (const mode of ["consumption", "tq-div10"]) for (const scenario of ["ordinary", "war-loss", "lost-convoy", "blocked-route", "input-monopoly", "price-manipulation", "cash-exhaustion", "downtime"]) {
    const result = await simulate({ mode, scenario }); simulations.push(result);
    assert.ok(result.metrics.maxChangesPerDay <= 16, "review must respect its mutation budget");
    if (scenario === "lost-convoy") assert.ok(result.metrics.losses > 0, "the convoy-loss scenario must actually lose cargo");
    if (mode === "consumption") {
      assert.ok(Object.values(result.initialStockTurnedOver).every(Boolean), "run beyond opening stock turnover");
      if (scenario === "ordinary") {
        assert.equal(result.metrics.unmetAmmo, 0, "ordinary supply must cover consumption");
        assert.ok(result.metrics.waitingBids > 0 && result.metrics.waitingBidFills > 0, "funded waiting bids must trade");
      }
      if (["war-loss", "blocked-route", "input-monopoly", "price-manipulation"].includes(scenario)) {
        assert.ok(result.metrics.unmetAmmo > 0, "the disruption must create an observable shortage");
        assert.equal(result.metrics.last30Unmet, 0, "supply must recover after the disruption ends");
      }
      if (scenario === "cash-exhaustion") assert.ok(result.metrics.last30Unmet > 0, "an unfunded factory must not manufacture missing inputs");
    }
    console.log(`${mode} / ${scenario}: ${result.metrics.trades} trades; ${result.metrics.unmetAmmo} unmet ammunition; ${Math.round(result.runtimeMs)} ms`);
  }
  const report = { generatedAt: new Date().toISOString(), snapshot: sample.provenance, settlement, simulations };
  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(`Report: ${path.resolve(output)}`);
}
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { proveSettlement };
