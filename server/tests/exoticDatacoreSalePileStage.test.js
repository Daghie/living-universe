"use strict";
require("./helpers/testEnv")();
// b22 C3 3b (Test Orch ruling 1, item 3): the real exotic stage builds the "listed" index from state.stationTrades
// (open sell asks, reserved out of `available`) and rebuilds it every run. A pile entry fully in an open ask survives the
// clamp; once the ask is gone and the stock is gone, the next run clamps it.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const stage = require("../src/_secondary/exoticMaterials/exoticStage");

const HOUR = 3_600_000, STATION = 10, CORE = 9001;
const empire = employers.EMPLOYERS.find(e => !e.pirate);
const catalog = exoticCatalog.createExoticCatalog({ resolveName: name => exoticCatalog.DATACORES.includes(name) ? 9000 + exoticCatalog.DATACORES.indexOf(name) : 0 });

function world() {
  const cache = new Map();
  const copy = v => v == null ? v : structuredClone(v);
  const pool = createFactionResources({
    read: id => { if (cache.has(id)) return copy(cache.get(id)); if (id.lastIndexOf("/") > 0) return null;
      const kids = [...cache].filter(([k]) => k.startsWith(`${id}/`)); return kids.length ? Object.fromEntries(kids.map(([k, v]) => [k.slice(id.length + 1), copy(v)])) : null; },
    write: (id, v) => { cache.set(id, copy(v)); return true; }, remove: id => { cache.delete(id); return true; }, flush: () => {},
    authorize: (employer, station) => employer.corporationID === empire.corporationID && station === STATION });
  const authorize = (employer, station) => employer.corporationID === empire.corporationID && station === STATION;
  const ledger = { factionResources: pool, factionAccess: { active: () => true, authorize,
    productionStations: () => [{ factionID: empire.factionID, corporationID: empire.corporationID, stationID: STATION, kind: "headquarters" }] } };
  const usage = { state: "available", revision: 1, has: () => false, assignedHulls: () => 0, assignedFit: () => [], roster: () => 1000 };
  const state = { stationTrades: {}, industryPilots: {}, industryBlueprints: {}, industryJobs: {}, replacementDemands: {} };
  let online = 0;
  const run = () => { for (let i = 0; i < 10; i += 1) { online += 60_000; pool.advanceUsageClock(online); } // the usage clock counts at most a minute per pulse
    stage.run({ ledger, usage, nowMs: 1_000_000 + online, catalog, index: { get: () => null }, goods: [], state, livingState: { flights: {} },
      employers: [empire], reportFailure: (_s, _i, e) => { throw e; } }); };
  return { pool, state, run, row: () => pool.readExoticSource(`${empire.factionID}:datacore`) };
}
const ask = status => ({ kind: "sell", status, corporationID: empire.corporationID, stationID: STATION, typeID: CORE, quantity: 30, remainingQuantity: 30 });

test("stage listed index: a pile fully sitting in an open ask is kept; when the ask is gone and the stock is gone it is clamped (index rebuilt each run)", () => {
  const w = world();
  w.run(); // starts the lane clock
  w.pool.writeExoticSource(`${empire.factionID}:datacore`, { ...w.row(), stationID: STATION, corporationID: empire.corporationID, saleHeld: { [CORE]: 30 } });
  w.state.stationTrades.t1 = ask("open");
  w.run();
  assert.equal(w.row().saleHeld[CORE], 30, "30 units listed, 0 available: still stock");
  w.state.stationTrades.t1.status = "cancelled"; // closed and nothing came back (stock lost)
  w.run();
  assert.equal(w.row().saleHeld[CORE] || 0, 0, "no stock and no open ask: clamped");
});
test("stage listed index: another faction's ask or another station's ask does not hold the pile", () => {
  const w = world();
  w.run();
  w.pool.writeExoticSource(`${empire.factionID}:datacore`, { ...w.row(), stationID: STATION, corporationID: empire.corporationID, saleHeld: { [CORE]: 30 } });
  w.state.stationTrades.t1 = { ...ask("open"), stationID: 99 };
  w.run();
  assert.equal(w.row().saleHeld[CORE] || 0, 0);
});
