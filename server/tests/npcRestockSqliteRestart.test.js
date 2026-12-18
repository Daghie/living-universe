"use strict";
require("./helpers/testEnv")();
// b22 R2 T4: the restock row (cursor row + one row per line) survives a REAL process restart through the real
// direct-persistence store (SQLite), and no line is restocked twice inside its 48-h window across the restart.
// Same child-process pattern as exoticDatacoreSalePileSqlite.
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path"), { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

test("T4 SQLite restart keeps the NPC restock row; the same window restocks nothing twice, the next window does", () => {
  const source = path.resolve(__dirname, "../src");
  function run(body) {
    const script = `(async () => {
      const assert = require("node:assert/strict"), path = require("node:path");
      const source = ${JSON.stringify(source)};
      const root = path.join(source, "space/npc/ambientTraffic");
      const stateStore = require(path.join(root, "livingEconomyState"));
      const stage = require(path.join(root, "livingEconomyPulseStages/25-npcRestock"));
      const rules = require(path.join(source, "_secondary/factionMarkets/npcRestock"));
      const { marketDaemonClient } = require(path.join(source, "services/market/marketDaemonClient"));
      const HOUR = 3600000, T0 = 1000 * HOUR;
      const rows = [{ station_id: 1, type_id: 36, region_id: 7, quantity: 0, initial_quantity: 10, price: 100 }];
      const adjusts = [], removedKeys = [];
      marketDaemonClient.call = async (method, request) => {
        if (method === "ListSeedStocks") return rows.filter(r => r.station_id > request.after_station_id ||
          (r.station_id === request.after_station_id && r.type_id > request.after_type_id)).slice(0, request.limit);
        if (method === "GetOrders") return { sells: [], buys: [] };
        if (method === "AdjustSeedStocks") { adjusts.push(...request.adjustments); return request.adjustments.map(a => ({ applied: true })); }
        throw new Error(method);
      };
      const cfg = rules.readConfig({});
      let loaded = stateStore.readState();
      const state = loaded || stateStore.buildDefaultState();
      const port = { runtimeState: state, npcRestockEnabled: () => true, npcRestockConfig: () => cfg,
        isEconomyStockKey: () => false, referencePrice: () => 100, shopListPrice: () => 0, phantomCeilingOf: () => 0,
        markNpcRestockDirty: () => {}, markNpcRestockLine: () => {}, markNpcRestockLineRemoved: (key) => removedKeys.push(key) };
      const pulse = (at) => stage.run({ port, pass: new Map(), nowMs: at, workBudget: null, livingState: {} });
      const save = () => { stateStore.writeState(state, { force: true, fullRewrite: true }); stateStore.flushDurably(); };
      ${body}
      process.exit(0);
    })().catch(e => { console.error(e); process.exit(1); });`;
    const result = spawnSync(process.execPath, ["-e", script], {
      env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
    });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  }
  run(`
    await pulse(T0);
    assert.equal(adjusts.length, 1);
    assert.equal(state.npcRestockLines["1:36"].atMs, T0);
    save();
  `);
  run(`
    assert.equal(state.npcRestockLines["1:36"].atMs, T0, "the restock lines survived a real process restart");
    state.npcRestock.cursor = null;
    await pulse(T0 + 3 * HOUR);
    assert.equal(adjusts.length, 0, "same 48-h window after the restart: no second restock");
    state.npcRestock.cursor = null;
    await pulse(T0 + 49 * HOUR);
    assert.equal(adjusts.length, 1, "the next window restocks again");
  `);
  // (4) a prune is saved as a delete: a reload does not resurrect the pruned line.
  run(`
    assert.equal(state.npcRestockLines["1:36"].atMs, T0, "still stored before the prune");
    rows[0].quantity = 10;   // full: nothing to restock, the pulse only prunes
    state.npcRestock.cursor = null;
    await pulse(T0 + 49 * HOUR);
    assert.deepEqual(removedKeys, ["1:36"], "the entry is 48 h old and pruned");
    assert.equal(state.npcRestockLines["1:36"], undefined);
    state.updatedAtMs += 1000;
    // the delta path (named removals only), as the runtime batch builds it
    stateStore.writeState(state, { force: true, fullRewrite: false, telemetryDirty: false, clocksDirty: false, mineralPolicyDirty: false, removedNpcRestockLinesIDs: removedKeys, npcRestockDirty: true });
    stateStore.flushDurably();
  `);
  run(`
    assert.equal(state.npcRestockLines["1:36"], undefined, "a reload after a prune does not resurrect the pruned line");
    assert.equal(Object.keys(state.npcRestockLines).length, 0);
  `);
});
