"use strict";

// A miningRuntimeState the size of a played world's busiest systems, for the row-split tests
// (perf-minerows, 1 Nov 2026): rocks of consecutive ids per belt, moon belt slots and a ring of
// off-grid mining receipts, the way the 15.1 world's rows look (rock ~370 bytes, receipt ~1.3 KB).

const BIG = 30004617, SMALL = 30000142, BARE = 30000999, NO_ROCKS = 30001001;
const BELT_BASE = 5_020_629_374_977;

function rock(entityID, beltID, quantity = 400) {
  return { version: 1, revision: 0, entityID, visualTypeID: 45501, beltID, fieldStyleID: null, siteInstanceID: 0,
    yieldTypeID: 45501, yieldKind: "ore", unitVolume: 10, originalQuantity: quantity, remainingQuantity: quantity,
    originalRadius: 500, updatedAtMs: 1_793_264_961_992 };
}

function receipt(n, systemID, beltID) {
  return { version: 1, status: "COMMITTED", transactionID: `living_flight_${n}:mining:1793264952475:000001:virtual:0:${n}`,
    eventID: `living_flight_${n}`, requestFingerprint: "b".repeat(64), systemID, beltID,
    totalRequestedQuantity: 230283, totalAcceptedQuantity: 230283,
    results: [{ entityID: BELT_BASE + 1, requestedQuantity: 66667, acceptedQuantity: 66667, remainingBefore: 66667,
      remainingAfter: 0, revisionBefore: 0, revisionAfter: 1, yieldTypeID: 45501, yieldKind: "ore", reason: "ACCEPTED" }],
    completedAtMs: 1_793_264_952_475 + n };
}

function system(systemID, belts, rocksPerBelt, receipts) {
  const entities = {};
  for (let belt = 0; belt < belts; belt += 1) {
    const beltID = 40_291_748 + belt;
    for (let i = 0; i < rocksPerBelt; i += 1) {
      const id = BELT_BASE + belt * 2048 + i;
      entities[String(id)] = rock(id, beltID);
    }
  }
  const virtualMiningTransactions = {};
  for (let n = 0; n < receipts; n += 1) {
    const r = receipt(n, systemID, 40_291_748);
    virtualMiningTransactions[r.transactionID] = r;
  }
  return {
    moonBelts: { 40291789: { policyRevision: 1, source: "moon-belt", systemID, beltID: 40291789, band: "nullsec",
      generation: 1, phase: "ready", entityIDs: [8001080583578, 8001080583579], depletedAtOnlineMs: null } },
    entities, virtualMiningTransactions,
  };
}

// 1 big system (4 belts x 500 rocks = 2,000 rocks, ~730 KB as one row), a small one, one without
// rocks or receipts (only moon belt slots), one whose rocks map is empty.
function buildSystems() {
  return {
    [BIG]: system(BIG, 4, 500, 24),
    [SMALL]: system(SMALL, 2, 60, 3),
    [BARE]: { moonBelts: { 40000005: { phase: "preparing" } } },
    [NO_ROCKS]: { moonBelts: {}, entities: {}, virtualMiningTransactions: {} },
  };
}

module.exports = { BIG, SMALL, BARE, NO_ROCKS, BELT_BASE, rock, receipt, system, buildSystems };
