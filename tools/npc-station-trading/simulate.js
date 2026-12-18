"use strict";

const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { openLedger } = require(path.join(__dirname, "ledger"));
const { createSettlement } = require(path.join(__dirname, "settlement"));
const { createModelMarket } = require(path.join(__dirname, "model-market"));
const { allocateStock, reservePlan, chooseOffer, priceFromReserve } = require(path.join(__dirname, "planner"));
const sample = require(path.join(__dirname, "fixtures/tq-sample.json"));

function referencePrice(item) {
  const type = sample.items.find(t => t.item === item);
  const rows = sample.rows.filter(r => r.typeID === type.typeID && !r.bid).sort((a, b) => a.priceCents - b.priceCents);
  // Median of the cheapest ten percent of actual depth, not the cheapest unit.
  let remaining = Math.max(1, rows.reduce((sum, r) => sum + r.quantity, 0) * 0.05);
  for (const row of rows) { remaining -= row.quantity; if (remaining <= 0) return row.priceCents; }
  throw new Error(`No reference for ${item}`);
}

async function simulate({ mode = "consumption", scenario = "ordinary", days = 180 } = {}) {
  const started = performance.now(), cpu = process.cpuUsage();
  const ledger = openLedger(), market = createModelMarket(), trade = createSettlement({ ledger, market });
  const [miner, factory] = sample.hubs, recipe = sample.recipe;
  const ammoPerDay = 100000, dailyRuns = 2500, coverage = 7;
  const demand = { ...Object.fromEntries(Object.entries(recipe.inputs).map(([item, n]) => [item, n * dailyRuns])), [recipe.item]: ammoPerDay * 2 };
  const prices = Object.fromEntries(sample.items.map(t => [t.item, referencePrice(t.item)]));
  const opening = {}, metrics = { trades: 0, volume: 0, delivered: 0, losses: 0, unmetAmmo: 0, productionRuns: 0,
    incomeCents: 0, feesCents: 0, blockedDeals: 0, noQuote: 0, maxChangesPerDay: 0, subsidyCapPerDayCents: 500000000 };
  const timeline = [];
  const valuations = { ...prices };
  const { valueFromHistory } = require("../../server/src/space/npc/ambientTraffic/livingStationValuation");
  metrics.waitingBids = 0; metrics.waitingBidFills = 0;
  let last30Unmet = 0;
  try {
    for (const hub of sample.hubs) ledger.income(`capital:${hub.owner}`, hub.owner, 5000000000, 5000000000);
    for (const type of sample.items) {
      const rows = sample.rows.filter(r => r.typeID === type.typeID && !r.bid);
      const total = mode === "tq-div10" ? Math.floor(rows.reduce((sum, r) => sum + r.quantity, 0) / 10) : demand[type.item] * coverage;
      opening[type.item] = total;
      const allocation = allocateStock(total, sample.hubs.map(h => ({ station: h.station, weight: rows.filter(r => r.station === h.station).reduce((sum, r) => sum + r.quantity, 0) })));
      for (const row of allocation) {
        const hub = sample.hubs.find(h => h.station === row.station);
        ledger.grant(`opening:${hub.owner}:${type.item}`, hub.owner, hub.station, type.item, row.quantity);
      }
    }
    for (let day = 0; day < days; day++) {
      let changes = 0;
      const war = scenario === "war-loss" && day >= 30 && day < 50;
      const blocked = scenario === "blocked-route" && day >= 30 && day < 50;
      const downtime = scenario === "downtime" && day >= 30 && day < 37;
      for (const cargo of ledger.all("cargo:")) if (cargo.state === "transit" && cargo.arrive <= day && !downtime) {
        const lost = scenario === "lost-convoy" && day >= 40 && metrics.losses === 0;
        trade.arrive(cargo.id, day, lost);
        metrics[lost ? "losses" : "delivered"] += cargo.quantity;
      }
      if (downtime) { ledger.audit(); continue; }
      // One income allowance per processed day. Downtime does not multiply it.
      for (const hub of sample.hubs) {
        const income = scenario === "cash-exhaustion" && day >= 20 ? 0 : metrics.subsidyCapPerDayCents;
        ledger.income(`income:${day}:${hub.owner}`, hub.owner, income, metrics.subsidyCapPerDayCents);
        metrics.incomeCents += income;
      }
      // Mineral extraction is a declared source, not a simulated mining/refining
      // job. Factory input/output quantities use the pinned real blueprint.
      for (const [item, quantity] of Object.entries(recipe.inputs)) {
        if (scenario === "input-monopoly" && item === "Nocxium" && day >= 30 && day < 70) continue;
        ledger.grant(`extraction:${day}:${item}`, miner.owner, miner.station, item, quantity * dailyRuns);
      }
      const runs = Math.min(dailyRuns, ...Object.entries(recipe.inputs).map(([item, n]) => Math.floor(ledger.stock(factory.owner, factory.station, item) / n)));
      if (runs > 0) { ledger.produce(`production:${day}`, factory.owner, factory.station, recipe, runs); metrics.productionRuns += runs; }
      for (const hub of sample.hubs) {
        const wanted = ammoPerDay * (war ? 3 : 1), available = ledger.stock(hub.owner, hub.station, recipe.item);
        const used = Math.min(wanted, available);
        ledger.consume(`use:${day}:${hub.owner}`, hub.owner, hub.station, recipe.item, used);
        metrics.unmetAmmo += wanted - used;
        if (day >= days - 30) last30Unmet += wanted - used;
      }
      for (const type of sample.items) valuations[type.item] = Math.round(valueFromHistory({
        reference: prices[type.item] / 100, previous: valuations[type.item] / 100, nowMs: day * 86400000,
        minimumVolume: demand[type.item], samples: ledger.all("trade:").filter(row => row.item === type.item && row.state === "settled")
          .map(row => ({ price: row.price / 100, quantity: row.quantity, atMs: row.intent.day * 86400000 })),
      }) * 100);
      // A bounded review: two hubs, four items, at most sixteen mutations.
      for (const hub of sample.hubs) for (const type of sample.items) {
        if (changes >= 16) break;
        const unitDemand = type.item === recipe.item ? ammoPerDay : demand[type.item];
        const onHand = ledger.stock(hub.owner, hub.station, type.item);
        const inbound = ledger.all("cargo:").filter(c => c.buyer === hub.owner && c.to === hub.station && c.item === type.item && c.state === "transit").reduce((sum, c) => sum + c.quantity, 0);
        const plan = reservePlan({ onHand, inbound, minimum: unitDemand, desired: unitDemand * 3, saleThreshold: unitDemand * 5 });
        const own = ledger.all("order:").find(o => !o.bid && o.owner === hub.owner && o.item === type.item && o.state === "open");
        const waiting = ledger.all("order:").find(o => o.bid && o.owner === hub.owner && o.item === type.item && o.state === "open");
        if (waiting && (day - waiting.intent.day >= 5 || plan.buy <= 0) && changes < 16) { await trade.cancel(waiting.id); changes++; }
        const bid = ledger.all("order:").find(o => o.bid && o.owner !== hub.owner && o.station === hub.station && o.item === type.item && o.state === "open");
        if (bid && plan.sell > 0 && !blocked && changes < 16) {
          const buyer = sample.hubs.find(h => h.owner === bid.owner);
          const route = { accessible: true, slot: `${buyer.owner}:${type.item}`, capacity: unitDemand * 3, fee: 0 };
          if (!ledger.all("cargo:").some(c => c.state === "transit" && c.route.slot === route.slot)) {
            const quantity = Math.min(plan.sell, bid.remaining, route.capacity);
            const id = `bid-fill:${day}:${hub.owner}:${type.item}`;
            await trade.trade({ id, day, orderID: bid.id, taker: hub.owner, quantity, destination: buyer.station, route });
            trade.dispatch({ id, buyer: buyer.owner, from: hub.station, to: buyer.station, item: type.item, quantity, arrive: day + 2, route });
            metrics.waitingBidFills++; metrics.trades++; metrics.volume += quantity; changes++;
            plan.sell -= quantity;
          }
        }
        if (own && (day - own.intent.day >= 5 || plan.urgent)) { await trade.cancel(own.id); changes++; }
        if (changes < 16 && plan.sell > 0 && !ledger.all("order:").some(o => !o.bid && o.owner === hub.owner && o.item === type.item && o.state === "open")) {
          const asking = priceFromReserve({ reference: valuations[type.item], onHand, desired: unitDemand * 3 });
          const manipulated = scenario === "price-manipulation" && hub === miner && day >= 30 && day < 60;
          await trade.place({ id: `offer:${day}:${hub.owner}:${type.item}`, day, owner: hub.owner, station: hub.station,
            item: type.item, typeID: type.typeID, price: manipulated ? asking * 100 : asking, quantity: plan.sell, bid: false });
          changes++;
        }
        // The extraction hub has no mineral consumption requirement of its own.
        if (hub === miner && type.item !== recipe.item) continue;
        if (plan.buy <= 0 || changes >= 16 || ledger.all("order:").some(o => o.bid && o.owner === hub.owner && o.item === type.item && o.state === "open")) continue;
        if (blocked) { metrics.blockedDeals++; continue; }
        const routeFor = other => ({ accessible: true, slot: `${hub.owner}:${type.item}`, capacity: unitDemand * 3,
          fee: other.station === hub.station ? 0 : 1000, delayCostPerUnit: 0, lossCostPerUnit: 0 });
        if (ledger.all("cargo:").some(c => c.state === "transit" && c.route.slot === `${hub.owner}:${type.item}`)) continue;
        const routes = Object.fromEntries(sample.hubs.map(h => [h.station, routeFor(h)]));
        const selected = chooseOffer({ owner: hub.owner, item: type.item, quantity: plan.buy, budget: ledger.cash(hub.owner),
          ceiling: Math.round(prices[type.item] * 1.5), offers: ledger.all("order:").filter(o => o.state === "open"), routes });
        if (!selected) {
          metrics.noQuote++;
          const supplier = sample.hubs.find(h => h.owner !== hub.owner);
          const price = Math.max(1, Math.round(valuations[type.item]));
          const quantity = Math.min(plan.buy, unitDemand * 3, Math.floor(ledger.cash(hub.owner) / price));
          if (quantity > 0 && changes < 16) {
            await trade.place({ id: `bid:${day}:${hub.owner}:${type.item}`, day, owner: hub.owner,
              station: supplier.station, item: type.item, typeID: type.typeID, price, quantity, bid: true });
            metrics.waitingBids++; changes++;
          }
          continue;
        }
        const { offer, quantity, route } = selected, id = `trade:${day}:${hub.owner}:${type.item}`;
        await trade.trade({ id, day, orderID: offer.id, taker: hub.owner, quantity, destination: hub.station, route });
        if (route.fee) ledger.atomic(() => { ledger.money(hub.owner, -route.fee); ledger.event(`fee:${id}`, "fee", hub.owner, "ISK", route.fee); });
        metrics.feesCents += route.fee;
        trade.dispatch({ id, buyer: hub.owner, from: offer.station, to: hub.station, item: type.item, quantity, arrive: day + 2, route });
        metrics.trades++; metrics.volume += quantity; changes++;
      }
      metrics.maxChangesPerDay = Math.max(metrics.maxChangesPerDay, changes);
      const audit = ledger.audit();
      if (day % 10 === 0 || day === days - 1) timeline.push({ day, cashCents: audit.cash, unmetAmmo: metrics.unmetAmmo,
        daysOfAmmo: sample.hubs.map(h => ledger.stock(h.owner, h.station, recipe.item) / ammoPerDay), trades: metrics.trades });
    }
    const final = ledger.audit();
    const used = Object.fromEntries(ledger.db.prepare("SELECT item,SUM(amount) amount FROM events WHERE kind IN ('consumption','production-input','cargo-loss') GROUP BY item").all().map(r => [r.item, r.amount]));
    return { mode, scenario, days, opening, pricesCents: prices, initialStockTurnedOver: Object.fromEntries(Object.keys(opening).map(item => [item, (used[item] || 0) >= opening[item]])),
      metrics: { ...metrics, last30Unmet, sqliteChanges: ledger.db.prepare("SELECT total_changes() changes").get().changes }, final, timeline, runtimeMs: performance.now() - started, cpuMicros: process.cpuUsage(cpu),
      model: "Two synthetic faction accounts; real TQ order depth and blueprint quantities; declared mineral extraction; model market; two-day transport" };
  } finally { ledger.close(); }
}

module.exports = { simulate, referencePrice };
