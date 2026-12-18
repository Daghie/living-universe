"use strict";

// b31 save-fence P3c caller #1 (R19 order: salvage delivery credit first): the credit opts into the bounded stock fence
// (details.boundedStock) through the faction economy port, and the salvage job records creditedTypeIDs only when no stock
// fence is owed (R18 B4 cross row). Real in-memory faction pool, stub ledger entry points.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionEconomy } = require("../src/space/npc/ambientTraffic/livingFactionEconomy");
const { process: processSalvage } = require("../src/space/npc/ambientTraffic/livingSalvageFleet");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const persistence = require("../src/_secondary/persistencePending");

const EMPLOYER = owners.EMPLOYERS.find(row => !row.pirate);
const STATION = 60003925;

function pool() {
  const cache = new Map();
  return createFactionResources({
    read: id => {
      if (cache.has(id)) return structuredClone(cache.get(id));
      const children = [...cache].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { cache.set(id, structuredClone(value)); return true; },
    remove: id => cache.delete(id), flush: () => {}, authorize: () => true });
}
function economy(ledgerExtra = {}) {
  const resources = pool();
  const ledger = { factionResources: resources, factionAccess: {}, ...ledgerExtra };
  return { port: createFactionEconomy({ ledger, catalog: { STATIONS: [] }, getStockRow: () => ({}), adjustStock: () => ({ success: true }) }), resources };
}
const details = (extra = {}) => ({ station: { stationID: STATION }, corporationID: EMPLOYER.corporationID, good: { typeID: 34, priceAnchor: 5 },
  deltaQuantity: 10, adjustmentID: "salvage-fleet:1:j:34", reason: "test", nowMs: 1000, ...extra });

test("P3c#1: boundedStock routes the credit through ledger.boundedStage('stock.faction') and reports an owed fence", () => {
  const seen = [];
  let owed = true;
  const { port, resources } = economy({ boundedStage: (type, run) => { seen.push(type); return run(); }, stockOwedMark: () => (owed ? { epoch: 1 } : null) });
  const first = port.adjustStock(details({ boundedStock: true }));
  assert.equal(first.success, true);
  assert.deepEqual(seen, ["stock.faction"]);
  assert.equal(first.stockOwed, true, "the fence is still owed");
  assert.equal(resources.available(EMPLOYER.factionID, 34, STATION), 10);
  owed = false;
  const replay = port.adjustStock(details({ boundedStock: true }));
  assert.equal(replay.success, true);
  assert.equal(replay.stockOwed, undefined, "mark clear: no owed flag");
  assert.equal(resources.available(EMPLOYER.factionID, 34, STATION), 10, "the same adjustmentID replays, never credits twice");
});

test("P3c#1: without boundedStock the path is unchanged (boundedStage never called)", () => {
  let called = 0;
  const { port } = economy({ boundedStage: (_t, run) => { called += 1; return run(); }, stockOwedMark: () => ({ epoch: 1 }) });
  const result = port.adjustStock(details({ adjustmentID: "plain:1" }));
  assert.equal(result.success, true);
  assert.equal(called, 0);
  assert.equal(result.stockOwed, undefined);
});

test("P3c#1: a refusal at start (D-1) comes back pending, nothing credited", () => {
  const { port, resources } = economy({ boundedStage: () => { throw persistence.refusedError(); }, stockOwedMark: () => ({ epoch: 1 }) });
  const result = port.adjustStock(details({ boundedStock: true }));
  assert.equal(result.success, false);
  assert.equal(result.pending, true, "retryable, not a failure");
  assert.equal(resources.available(EMPLOYER.factionID, 34, STATION), 0);
});

test("P3c#1 (B4 cross row): creditedTypeIDs is pushed only when no stock fence is owed; the retry replays and then pushes", async () => {
  const state = { createdAtMs: 100, salvageSites: { s: { siteID: "s", status: "recovering", recoveryMs: 1, createdAtMs: 1 } },
    salvageJobs: { j: { jobID: "j", siteID: "s", flightID: "f", status: "delivery_pending", destinationStationID: 3, corporationID: 2,
      createdAtMs: 1, outputs: [{ typeID: 1, quantity: 3 }], creditedTypeIDs: [] } }, metrics: {} };
  let owed = true; const reported = []; const sent = [];
  const d = { fleets: { status: () => "returned", release() {}, returnHome() {} }, getStation: () => ({ stationID: 3 }), getGood: typeID => ({ typeID }),
    checkpoint: async () => true, reportFailure: (...row) => reported.push(row),
    adjustStock: async details => { sent.push(details); return owed ? { success: true, stockOwed: true } : { success: true }; } };
  await processSalvage(state, new Map(), d, 1000);
  assert.deepEqual(state.salvageJobs.j.creditedTypeIDs, [], "the credit is in the cache only: not recorded");
  assert.equal(state.salvageJobs.j.status, "delivery_pending");
  assert.equal(reported.length, 0, "an owed fence is not a failure (no STALLED)");
  assert.equal(sent[0].boundedStock, true, "the delivery opts into the bounded fence");
  owed = false;
  await processSalvage(state, new Map(), d, 2000);
  assert.deepEqual(state.salvageJobs.j.creditedTypeIDs, [1]);
  assert.equal(state.salvageJobs.j.status, "completed");
  assert.equal(sent[0].adjustmentID, sent[1].adjustmentID, "the retry replays the same adjustment id");
});

test("P3c#1: every output type is credited in the same pass while owed (one pending stop after the loop, not one type per pass)", async () => {
  const state = { createdAtMs: 100, salvageSites: { s: { siteID: "s", status: "recovering", recoveryMs: 1, createdAtMs: 1 } },
    salvageJobs: { j: { jobID: "j", siteID: "s", flightID: "f", status: "delivery_pending", destinationStationID: 3, corporationID: 2,
      createdAtMs: 1, outputs: [{ typeID: 1, quantity: 3 }, { typeID: 2, quantity: 4 }], creditedTypeIDs: [] } }, metrics: {} };
  let owed = true; const reported = []; const sent = [];
  const d = { fleets: { status: () => "returned", release() {}, returnHome() {} }, getStation: () => ({ stationID: 3 }), getGood: typeID => ({ typeID }),
    checkpoint: async () => true, reportFailure: (...row) => reported.push(row),
    adjustStock: async details => { sent.push(details.good.typeID); return owed ? { success: true, stockOwed: true } : { success: true }; } };
  await processSalvage(state, new Map(), d, 1000);
  assert.deepEqual(sent, [1, 2], "both types were credited in the first pass");
  assert.deepEqual(state.salvageJobs.j.creditedTypeIDs, [], "none recorded while the fence is owed");
  assert.equal(reported.length, 0);
  owed = false;
  await processSalvage(state, new Map(), d, 2000);
  assert.deepEqual(state.salvageJobs.j.creditedTypeIDs, [1, 2], "one pass records both once the mark is clear");
  assert.equal(state.salvageJobs.j.status, "completed");
});
