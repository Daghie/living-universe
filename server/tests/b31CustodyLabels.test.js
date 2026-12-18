"use strict";

// b31 save-fence P3a (labels only, no behaviour change). At 10k the owner log
// showed stock.custody waits of 5001 ms and 5000 ms (gave up, then x5 in one
// tick) without saying which custody operation paid them. Each public custody
// operation now names itself in the fence's caller: stock.custody:<module>.<op>.
// The outermost operation wins (a deployment op that goes through faction
// custody is labelled by the deployment op); a caller's own options still win
// over the label; plain stock.custody stays the fallback.
//
//   R3.1 a planetary haul's fence is labelled stock.custody:planetary.haul

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorporationStockLedger } = require("../src/space/npc/ambientTraffic/livingCorporationStock");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const catalog = require("../src/_secondary/planetaryOperators/catalog").defaultCatalog();

// A tree-shaped in-memory table: enough of the repository for the ledger.
function fakeRepo() {
  let root = {};
  const callers = [];
  const fenceOptions = [];
  const scopes = new Set();
  const parts = p => String(p || "/").split("/").filter(Boolean);
  const clone = v => v === undefined ? v : structuredClone(v);
  return {
    callers,
    fenceOptions,
    ensureTable() {},
    // go1q 76: the row-key write scope the faction transaction opens (gameStore beginWriteScope).
    beginWriteScope() {
      const scope = { keys: new Set(), end() { scopes.delete(scope); } };
      scopes.add(scope);
      return scope;
    },
    read(_table, p) {
      let node = root;
      for (const key of parts(p)) {
        if (!node || typeof node !== "object" || !(key in node)) return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
        node = node[key];
      }
      return { success: true, data: clone(node) };
    },
    write(_table, p, value) {
      const keys = parts(p);
      if (keys.length >= 2) for (const scope of scopes) scope.keys.add(keys[0] + "\u001f" + keys[1]);
      if (keys.length === 0) { root = clone(value); return { success: true }; }
      let node = root;
      for (const key of keys.slice(0, -1)) node = (node[key] && typeof node[key] === "object") ? node[key] : (node[key] = {});
      node[keys.at(-1)] = clone(value);
      return { success: true };
    },
    remove(_table, p) {
      const keys = parts(p);
      let node = root;
      for (const key of keys.slice(0, -1)) { node = node && node[key]; if (!node) return { success: true }; }
      if (node) delete node[keys.at(-1)];
      return { success: true };
    },
    flushTableSync(_table, options = {}) {
      callers.push(options.caller);
      fenceOptions.push(options);
      return { success: true };
    },
  };
}

test("R3.1 a planetary haul's custody fence names planetary.haul, not plain stock.custody", () => {
  const repo = fakeRepo();
  const ledger = createCorporationStockLedger({ repo, authorizeFactionBase: () => true });
  const pool = ledger.factionResources;
  const employer = EMPLOYERS[0];
  const WATER = catalog.byName("Water"), HOUR = 3600000;
  const { laneID } = pool.planetary.upsertLane({ factionID: employer.factionID, planetID: 4101, lane: 0,
    planetTypeID: 11, systemID: 3001, berthStationID: 77, typeID: WATER.typeID,
    operatorKey: `allocation:${employer.factionID}:shuttle:0`, staffed: true, capUnits: 1000 }, 0);
  pool.planetary.accrue(laneID, HOUR, { unitsPerHour: 6000, p0Cost: WATER.p0Cost, capUnits: 1000,
    maxWindowMs: 30 * 24 * HOUR, staffed: true });
  repo.callers.length = 0;
  const hauled = pool.haulPlanetary({ corporationID: employer.corporationID, planetID: 4101, stationID: 77,
    destinationStationID: 20, items: [{ typeID: WATER.typeID, quantity: 40 }], token: "r31-haul", nowMs: HOUR });
  assert.equal(hauled.success, true, JSON.stringify(hauled));
  assert.ok(repo.callers.length >= 1, "the haul fenced its custody change");
  assert.deepEqual([...new Set(repo.callers)], ["stock.custody:planetary.haul"]);
  // R17: one faction.* and one deployment.* label, so a wrapper that skipped a property shows.
  repo.callers.length = 0;
  pool.writeExoticSource("r17-exotic", { factionID: employer.factionID, typeID: WATER.typeID });
  assert.deepEqual([...new Set(repo.callers)], ["stock.custody:faction.writeExoticSource"]);
  repo.callers.length = 0;
  const credited = ledger.deployments.credit({ corporationID: 42, stationID: 10, token: "r17-delivery",
    items: [{ typeID: 1, quantity: 1 }] });
  assert.equal(credited.success, true, JSON.stringify(credited));
  assert.deepEqual([...new Set(repo.callers)], ["stock.custody:deployment.credit"]);
  // A caller's own options still win over the label.
  repo.callers.length = 0;
  ledger.fenceStock({ syncWaitMs: 250, caller: "stock.freight" });
  assert.deepEqual(repo.callers, ["stock.freight"]);
  // No operation around the fence: the plain label stays the fallback.
  repo.callers.length = 0;
  ledger.fenceStock();
  assert.deepEqual(repo.callers, ["stock.custody"]);
});

// FINAL-76 F2 (6 Dec): the stageFences fallback branch (no queue API: EVEJS_DURABLE_FENCE_QUEUE=0, or an older
// repository) hands the whole run a bounded context (syncWaitMs 250, caller stock.freight). A row-scoped faction
// transaction names its own rows and passed its own options, dropping that context: the fallback then waited the
// 5 s default on the game thread. The scope's options must carry the context under it.
test("FINAL-76 F2 a row-scoped fence keeps stageFences' fallback context (bounded wait, stock.freight)", () => {
  const repo = fakeRepo();
  const ledger = createCorporationStockLedger({ repo, authorizeFactionBase: () => true });
  const employer = EMPLOYERS[0];
  repo.fenceOptions.length = 0;
  const staged = ledger.stageFences(() => ledger.factionResources.writeExoticSource("f2-exotic", {
    factionID: employer.factionID, typeID: catalog.byName("Water").typeID }));
  assert.equal(staged.staged.success, true, JSON.stringify(staged.staged));
  const scoped = repo.fenceOptions.find(options => options.onlyKeys instanceof Set && options.onlyKeys.size > 0);
  assert.ok(scoped, "the transaction took the row-scoped fence");
  assert.equal(scoped.caller, "stock.freight", "the fallback caller survives the row scope");
  assert.equal(scoped.syncWaitMs, 250, "the fallback's bounded wait survives the row scope (not the 5 s default)");
});
