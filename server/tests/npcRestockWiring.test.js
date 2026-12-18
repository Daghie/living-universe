"use strict";
require("./helpers/testEnv")();

// b22 R2 wiring: gate/schema/config defaults, the real port, persistence row, Monitor flag and row.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const gates = require("../src/config/subsystemGates");
const schema = require("../src/config/schema/xeve.js");
const rules = require("../src/_secondary/factionMarkets/npcRestock");

const KEYS = ["livingEconomyNpcRestockEnabled", "livingEconomyNpcRestockIntervalHours", "livingEconomyNpcRestockLinesPerPulse",
  "livingEconomyNpcRestockBooksPerPulse", "livingEconomyNpcRestockScanPageRows", "livingEconomyNpcRestockMarkupPercent",
  "livingEconomyNpcRestockPriceWalkPercent"];

test("C1 schema + config/xeve.json agree: switch default true (b35), documented defaults and ranges", () => {
  const json = JSON.parse(fs.readFileSync(path.join(__dirname, "../../config/xeve.json"), "utf8")).livingEconomy;
  const byKey = new Map(schema.map((entry) => [entry.key, entry]));
  for (const key of KEYS) {
    assert.ok(byKey.has(key), `${key} is in the schema`);
    assert.equal(json[key], byKey.get(key).defaultValue, `${key} config default = schema default`);
  }
  assert.equal(json.livingEconomyNpcRestockEnabled, true);
  const d = rules.readConfig(json);
  assert.deepEqual([d.intervalMs / 3_600_000, d.lines, d.books, d.pageRows, d.markup, d.walk], [48, 32, 8, 256, 0.05, 0.1]);
  for (const [name, [key, , min, max]] of Object.entries(rules.KEYS)) {
    assert.equal(byKey.get(key).minValue, min, `${name} min`);
    assert.equal(byKey.get(key).maxValue, max, `${name} max`);
  }
});

test("the gate defaults on (b35) and needs the living economy", () => {
  const base = require("../src/config");
  assert.equal(gates.isEnabled("livingEconomy.npcRestock", { ...base, livingEconomyEnabled: true }), true);
  assert.equal(gates.isEnabled("livingEconomy.npcRestock", { ...base, livingEconomyEnabled: true, livingEconomyNpcRestockEnabled: false }), false);
  assert.equal(gates.isEnabled("livingEconomy.npcRestock", { ...base, livingEconomyEnabled: true, livingEconomyNpcRestockEnabled: true }), true);
  assert.equal(gates.isEnabled("livingEconomy.npcRestock", { ...base, livingEconomyEnabled: false, livingEconomyNpcRestockEnabled: true }), false);
});

test("the real port carries every member the stage needs, and the stage registers last before persist", () => {
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime();
  const stages = economy._testing.getPulseRegistry().list().map((s) => s.id);
  assert.ok(stages.indexOf("npcRestock") > stages.indexOf("marketReprice"));
  assert.equal(stages.indexOf("npcRestock") + 1, stages.indexOf("statePersist"));
  const port = economy._testing.buildPulsePort();
  assert.equal(port.npcRestockEnabled(), false, "default off");
  assert.equal(port.shopListPrice(60003760, 34), 0, "no shop without the policy record");
});

test("isEconomyStockKey answers exactly like the catalog stock key list", () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime();
  const port = economy._testing.buildPulsePort();
  const keys = new Set();
  let checked = 0;
  for (const station of catalog.STATIONS.slice(0, 60)) {
    for (const good of catalog.TRADE_GOODS) {
      const economic = catalog.getTargetQuantity(station, good) > 0 || catalog.getProducerCeiling(station, good) > 0;
      assert.equal(port.isEconomyStockKey(station.stationID, good.typeID), economic);
      if (economic) keys.add(`${station.stationID}:${good.typeID}`);
      checked++;
    }
  }
  assert.ok(checked > 0 && keys.size > 0);
  assert.equal(port.isEconomyStockKey(1, 34), false, "unknown station");
  assert.equal(port.isEconomyStockKey(catalog.STATIONS[0].stationID, 999999999), false, "not a trade good");
});

test("the restock row round-trips the economy state and stays out of the meta row", () => {
  const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const split = require("../src/space/npc/ambientTraffic/livingEconomySplitStorage");
  const state = stateStore.buildDefaultState();
  assert.equal(state.npcRestock, undefined, "OFF world: no row");
  state.npcRestock = rules.newState();
  rules.recordRestock(state.npcRestock, state.npcRestockLines, "1:35", 5_000_000);
  const t = stateStore._testing;
  assert.deepEqual(t.normalizeState(JSON.parse(JSON.stringify(state))).npcRestock, state.npcRestock);
  assert.deepEqual(t.normalizeState(JSON.parse(JSON.stringify(state))).npcRestockLines, state.npcRestockLines);
  assert.equal("npcRestockLines" in t.buildMeta(state), false, "one saved row per line, not the meta row");
  assert.equal("npcRestock" in t.buildMeta(state), false, "its own row, not the meta row");
  assert.ok(split.V2_PATHS.npcRestock);
  // A real write and read through the split store: the row survives, and an unchanged save does not need it.
  stateStore.writeState(state, { force: true, fullRewrite: true, trustedNormalizedState: false });
  const back = stateStore.readState();
  assert.deepEqual(back.npcRestock, state.npcRestock);
  assert.deepEqual(back.npcRestockLines, state.npcRestockLines);
  const off = stateStore.buildDefaultState();
  stateStore.writeState(off, { force: true, fullRewrite: true });
  assert.equal(stateStore.readState().npcRestock === undefined || Object.keys(stateStore.readState().npcRestock || {}).length === 0, true);
});

test("M1 Monitor: /market flags carry npcRestock and the row appears only when on", () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const base = require("../src/config");
  const make = (values) => require("../src/space/npc/ambientTraffic/livingEconomyRuntime")
    .createLivingEconomyRuntime({ config: { ...base, livingEconomyEnabled: true, livingEconomyNpcRestockEnabled: false, ...values } });
  const read = (economy) => {
    const state = stateStore().buildDefaultState();
    state.procurement = { orders: {}, factions: {} }; state.stationTrades = {};
    economy._testing.setRuntimeStateForTest(state, 1_000_000);
    return economy.getMarketSnapshot({ nowMs: 1_000_000 });
  };
  function stateStore() { return require("../src/space/npc/ambientTraffic/livingEconomyState"); }
  void catalog;
  const off = read(make({}));
  assert.equal(off.flags.npcRestock, false);
  assert.equal(off.npcRestock, undefined);
  const on = read(make({ livingEconomyNpcRestockEnabled: true }));
  assert.equal(on.flags.npcRestock, true);
  assert.equal(on.npcRestock.trackedLines, 0);
  assert.deepEqual(Object.keys(on.npcRestock.skipped).sort(), ["band", "noAnchor", "noBook", "shopLock", "trackFull"]);
});
