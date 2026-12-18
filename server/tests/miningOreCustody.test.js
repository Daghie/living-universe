"use strict";

// Units mined = units delivered + units written off + units still somewhere.
//
// This is the invariant the mining chain could not state before: ore entered an
// NPC hold keyed by type ID and left it as a bare m3 number, so nothing could be
// checked against the belt. The custody module is plain arithmetic over plain
// objects, so none of this needs a world, a scene or the space runtime.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  createOreCustodyService,
  ORE_ORIGIN,
} = require(path.join(repoRoot, "server/src/services/mining/miningOreCustody"));

const VELDSPAR = 1_230;
const SCORDITE = 1_228;

// Two ore types with volumes that differ, so a hold's smallest-unit arithmetic
// has something to choose between.
const TYPE_RECORDS = {
  [VELDSPAR]: { typeID: VELDSPAR, name: "Veldspar", volume: 0.1, groupID: 462, categoryID: 25 },
  [SCORDITE]: { typeID: SCORDITE, name: "Scordite", volume: 0.15, groupID: 462, categoryID: 25 },
};

// A stand-in for the durable half: the same surface miningCustodyStore
// presents, backed by a plain object, so a "restart" is a second service built
// over the same rows.
function buildFakeStore() {
  const state = { ledger: null, holdingsByEntityID: {}, deliveriesByManifestID: {}, nextManifestSerial: 1 };
  return {
    state,
    saveLedger: (snapshot) => { state.ledger = snapshot; },
    saveHolding: (entityID, holdings) => {
      state.holdingsByEntityID[String(entityID)] = JSON.parse(JSON.stringify(holdings));
    },
    removeHolding: (entityID) => { delete state.holdingsByEntityID[String(entityID)]; },
    saveDelivery: (delivery) => {
      state.deliveriesByManifestID[delivery.manifestID] = delivery;
      state.nextManifestSerial = Number(delivery.serial || 0) + 1;
    },
    removeDelivery: (manifestID) => { delete state.deliveriesByManifestID[manifestID]; },
    clear: () => {
      state.ledger = null;
      state.holdingsByEntityID = {};
      state.deliveriesByManifestID = {};
    },
    load: () => (
      state.ledger === null && Object.keys(state.holdingsByEntityID).length <= 0
        ? null
        : {
          ledger: state.ledger || {},
          holdingsByEntityID: state.holdingsByEntityID,
          deliveries: Object.values(state.deliveriesByManifestID),
          nextManifestSerial: state.nextManifestSerial,
        }
    ),
  };
}

function buildService(serviceOptions = {}) {
  let nextCargoID = 5_000;
  const removedCargoIDs = [];
  const upserts = [];
  const service = createOreCustodyService({
    ...serviceOptions,
    itemTypeRegistry: {
      resolveItemByTypeID: (typeID) => TYPE_RECORDS[Number(typeID)] || null,
    },
    nativeNpcStore: {
      allocateCargoID: () => {
        nextCargoID += 1;
        return { success: true, data: nextCargoID };
      },
      upsertNativeCargo: (record) => {
        upserts.push(record);
        return { success: true };
      },
      removeNativeCargo: (cargoID) => {
        removedCargoIDs.push(cargoID);
        return { success: true };
      },
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  return { service, removedCargoIDs, upserts };
}

function buildEntity(itemID = 9_001) {
  return { itemID, ownerID: 4_242, transient: true, nativeCargoItems: [] };
}

test("mining restart keeps holdings owned by living LU pilots for their safe-return boundary", () => {
  const store = buildFakeStore();
  store.saveLedger({ minedUnitsByTypeID: { [VELDSPAR]: 150 }, deliveredUnitsByTypeID: {},
    writtenOffUnitsByTypeID: {}, outstandingUnitsByTypeID: { [VELDSPAR]: 150 }, deliveryCount: 0 });
  store.saveHolding(9001, { [VELDSPAR]: 125 }); store.saveHolding(9002, { [VELDSPAR]: 25 });
  const service = createOreCustodyService({ store, itemTypeRegistry: { resolveItemByTypeID: id => TYPE_RECORDS[id] },
    nativeNpcStore: { getNativeEntity: id => Number(id) === 9001 ? { livingUniverseActorID: "pilot" } : null },
    logger: { info() {}, warn() {} } });
  const restored = service.restoreFromStore({ nowMs: 30000 });
  assert.equal(restored.writtenOffUnits, 25); assert.equal(restored.writtenOffEntities, 1);
  assert.deepEqual(service.getEntityHoldings(9001), { [VELDSPAR]: 125 });
  assert.equal(service.getLedgerSnapshot().outstandingUnits, 125);
});

function assertLedgerBalances(service) {
  const ledger = service.getLedgerSnapshot();
  assert.equal(
    ledger.minedUnits,
    ledger.deliveredUnits + ledger.writtenOffUnits + ledger.outstandingUnits,
    "mined units must equal delivered + written off + outstanding",
  );
  return ledger;
}

test("ore a receipt-checked path already put in the hold is added to the ledger without touching the hold", () => {
  const { service } = buildService();
  const miner = buildEntity();

  assert.equal(service.recordMinedOre(miner, VELDSPAR, 40), 40);
  assert.equal(service.recordMinedOre(miner, VELDSPAR, 0), 0);
  assert.equal(service.getOreSummary(miner).quantity, 0, "recordMinedOre writes no cargo");
  assert.deepEqual(service.getEntityHoldings(miner.itemID), { [VELDSPAR]: 40 });
  const ledger = service.getLedgerSnapshot();
  assert.equal(ledger.minedUnits, 40);
  assert.equal(ledger.outstandingUnits, 40);
});

test("a mining cycle credits the belt and the hold together", () => {
  const { service } = buildService();
  const miner = buildEntity();

  service.creditOre(miner, VELDSPAR, 100, { origin: ORE_ORIGIN.MINED });
  service.creditOre(miner, VELDSPAR, 50, { origin: ORE_ORIGIN.MINED });
  service.creditOre(miner, SCORDITE, 20, { origin: ORE_ORIGIN.MINED });

  const summary = service.getOreSummary(miner);
  assert.equal(summary.quantity, 170);
  assert.equal(summary.stackCount, 2, "same type stacks rather than duplicating");
  assert.deepEqual(summary.unitsByTypeID, { [VELDSPAR]: 150, [SCORDITE]: 20 });
  assert.equal(Number(summary.usedVolumeM3.toFixed(4)), 18);

  const ledger = assertLedgerBalances(service);
  assert.equal(ledger.minedUnits, 170);
  assert.equal(ledger.outstandingUnits, 170);
  assert.equal(ledger.deliveredUnits, 0);
});

test("units mined equal units delivered once the hold is settled", () => {
  const { service } = buildService();
  const miner = buildEntity();
  service.creditOre(miner, VELDSPAR, 300, { origin: ORE_ORIGIN.MINED });
  service.creditOre(miner, SCORDITE, 40, { origin: ORE_ORIGIN.MINED });

  const manifest = service.sealHold(miner, { nowMs: 1_000, fleetID: 7 });
  assert.equal(manifest.totalUnits, 340);
  assert.deepEqual(
    manifest.lines.map((line) => [line.typeID, line.units]),
    [[SCORDITE, 40], [VELDSPAR, 300]],
    "lines are type-ordered so the same hold always fingerprints the same",
  );
  assert.deepEqual(service.getOreSummary(miner).unitsByTypeID, {}, "the hold is empty after sealing");

  const delivered = service.recordDelivery(manifest, {
    nowMs: 2_000,
    destinationID: 60_003_760,
    trigger: "haul_cycle_timer",
  });
  assert.equal(delivered.success, true);
  assert.equal(delivered.idempotent, false);
  assert.equal(delivered.data.destinationID, 60_003_760);
  assert.equal(delivered.data.trigger, "haul_cycle_timer");

  const ledger = assertLedgerBalances(service);
  assert.equal(ledger.minedUnits, 340);
  assert.equal(ledger.deliveredUnits, 340);
  assert.equal(ledger.outstandingUnits, 0);
  assert.deepEqual(ledger.deliveredUnitsByTypeID, { [VELDSPAR]: 300, [SCORDITE]: 40 });
});

test("ore moving between ships is counted once, not once per ship", () => {
  const { service } = buildService();
  const miner = buildEntity(9_001);
  const hauler = buildEntity(9_002);

  service.creditOre(miner, VELDSPAR, 200, { origin: ORE_ORIGIN.MINED });
  // The jetcan hop: out of the miner, into a container, out again into a hauler.
  // Only the first of the three touches the belt total.
  const stack = service.listOreCargo(miner)[0];
  assert.equal(service.debitOre(miner, stack, 200), 200);
  service.creditOre(hauler, VELDSPAR, 200, { origin: ORE_ORIGIN.TRANSFER });

  let ledger = assertLedgerBalances(service);
  assert.equal(ledger.minedUnits, 200, "the transfer did not credit the belt again");
  assert.equal(ledger.outstandingUnits, 200);

  const manifest = service.sealHold(hauler, { nowMs: 3_000 });
  service.recordDelivery(manifest, { nowMs: 3_100, destinationID: 60_003_760 });

  ledger = assertLedgerBalances(service);
  assert.equal(ledger.minedUnits, 200);
  assert.equal(ledger.deliveredUnits, 200);
  assert.equal(ledger.outstandingUnits, 0);
});

test("replaying a delivery returns the record instead of paying it twice", () => {
  const { service } = buildService();
  const miner = buildEntity();
  service.creditOre(miner, VELDSPAR, 90, { origin: ORE_ORIGIN.MINED });
  const manifest = service.sealHold(miner, { nowMs: 5_000 });

  const first = service.recordDelivery(manifest, { nowMs: 5_100, destinationID: 60_003_760 });
  const second = service.recordDelivery(manifest, { nowMs: 5_200, destinationID: 60_003_760 });

  assert.equal(first.idempotent, false);
  assert.equal(second.idempotent, true);
  assert.equal(second.data.deliveredAtMs, first.data.deliveredAtMs, "the original record is returned");

  const ledger = assertLedgerBalances(service);
  assert.equal(ledger.deliveredUnits, 90);
  assert.equal(ledger.deliveryCount, 1);
});

test("the same manifest delivered somewhere else is a conflict, not an overwrite", () => {
  const { service } = buildService();
  const miner = buildEntity();
  service.creditOre(miner, VELDSPAR, 10, { origin: ORE_ORIGIN.MINED });
  const manifest = service.sealHold(miner, { nowMs: 6_000 });

  service.recordDelivery(manifest, { nowMs: 6_100, destinationID: 60_003_760 });
  const conflicting = service.recordDelivery(manifest, { nowMs: 6_200, destinationID: 60_014_068 });

  assert.equal(conflicting.success, false);
  assert.equal(conflicting.errorMsg, "DELIVERY_CONFLICT");
  assert.equal(assertLedgerBalances(service).deliveredUnits, 10);
});

test("ore that never arrives is written off rather than left outstanding", () => {
  const { service } = buildService();
  const miner = buildEntity();
  service.creditOre(miner, SCORDITE, 75, { origin: ORE_ORIGIN.MINED });
  const manifest = service.sealHold(miner, { nowMs: 7_000 });

  service.writeOffManifest(manifest, "hauler_destroyed");

  const ledger = assertLedgerBalances(service);
  assert.equal(ledger.writtenOffUnits, 75);
  assert.equal(ledger.deliveredUnits, 0);
  assert.equal(ledger.outstandingUnits, 0);
});

test("a ship destroyed with a full hold writes its ore off", () => {
  const { service } = buildService();
  const miner = buildEntity(9_101);
  service.creditOre(miner, VELDSPAR, 400, { origin: ORE_ORIGIN.MINED });
  service.creditOre(miner, SCORDITE, 60, { origin: ORE_ORIGIN.MINED });

  // No sealHold: the ship is gone, and with it the hold this would have read.
  const manifest = service.writeOffEntityHold(9_101, "ship_lost");

  assert.equal(manifest.totalUnits, 460);
  assert.equal(Number(manifest.totalVolumeM3.toFixed(4)), 49);
  const ledger = assertLedgerBalances(service);
  assert.equal(ledger.writtenOffUnits, 460);
  assert.equal(ledger.outstandingUnits, 0, "outstanding still means 'still somewhere'");
});

test("a hold that already reached a destination is not written off twice", () => {
  const { service } = buildService();
  const miner = buildEntity(9_102);
  service.creditOre(miner, VELDSPAR, 120, { origin: ORE_ORIGIN.MINED });
  const manifest = service.sealHold(miner, { nowMs: 9_000 });
  service.recordDelivery(manifest, { nowMs: 9_100, destinationID: 60_003_760 });

  assert.equal(service.writeOffEntityHold(9_102, "ship_lost"), null);

  const ledger = assertLedgerBalances(service);
  assert.equal(ledger.deliveredUnits, 120);
  assert.equal(ledger.writtenOffUnits, 0);
});

test("ore moved out of a hold is the can's problem, not the ship's", () => {
  const { service } = buildService();
  const miner = buildEntity(9_103);
  service.creditOre(miner, VELDSPAR, 200, { origin: ORE_ORIGIN.MINED });
  const stack = service.listOreCargo(miner)[0];
  service.debitOre(miner, stack, 150);

  assert.deepEqual(service.getEntityHoldings(9_103), { [VELDSPAR]: 50 });
  // The miner dies carrying the 50 it kept. The 150 in the can is still out there.
  service.writeOffEntityHold(9_103, "ship_lost");

  let ledger = assertLedgerBalances(service);
  assert.equal(ledger.writtenOffUnits, 50);
  assert.equal(ledger.outstandingUnits, 150);

  // Then the can is shot too, and its manifest comes from the container rows.
  const canManifest = service.buildManifest({
    sourceEntityID: 7_777,
    sourceKind: "npc_jetcan",
    lines: [{ typeID: VELDSPAR, units: 150, unitVolumeM3: 0.1 }],
  });
  service.writeOffManifest(canManifest, "jetcan_destroyed");

  ledger = assertLedgerBalances(service);
  assert.equal(ledger.writtenOffUnits, 200);
  assert.equal(ledger.outstandingUnits, 0);
});

test("a write-off larger than what is outstanding cannot invent a loss", () => {
  const { service } = buildService();
  const miner = buildEntity(9_104);
  service.creditOre(miner, VELDSPAR, 30, { origin: ORE_ORIGIN.MINED });

  // A stale belief about a can that was already emptied: 500 units claimed
  // against 30 outstanding. Writing all 500 off would break the invariant in the
  // same direction the drift this path exists to stop already breaks it.
  const stale = service.buildManifest({
    sourceEntityID: 7_778,
    sourceKind: "npc_jetcan",
    lines: [{ typeID: VELDSPAR, units: 500, unitVolumeM3: 0.1 }],
  });
  const result = service.writeOffManifest(stale, "jetcan_destroyed");

  assert.equal(result.success, true);
  assert.equal(result.writtenOffUnits, 30);
  const ledger = assertLedgerBalances(service);
  assert.equal(ledger.writtenOffUnits, 30);
  assert.equal(ledger.outstandingUnits, 0);
});

test("a partly emptied stack keeps the rest of its units", () => {
  const { service, removedCargoIDs } = buildService();
  const miner = buildEntity();
  service.creditOre(miner, VELDSPAR, 100, { origin: ORE_ORIGIN.MINED });
  const stack = service.listOreCargo(miner)[0];

  assert.equal(service.debitOre(miner, stack, 30), 30);
  assert.deepEqual(service.getOreUnitsByTypeID(miner), { [VELDSPAR]: 70 });
  assert.deepEqual(removedCargoIDs, [], "a stack with units left is not removed from the store");

  assert.equal(service.debitOre(miner, stack, 999), 70, "a debit larger than the stack empties it");
  assert.deepEqual(service.getOreUnitsByTypeID(miner), {});
  assert.equal(removedCargoIDs.length, 1);
});

test("a fitted module's ammunition is not ore", () => {
  const { service } = buildService();
  const miner = buildEntity();
  miner.nativeCargoItems.push({
    itemID: 77, moduleID: 4_010, typeID: VELDSPAR, quantity: 500, volume: 0.1,
  });
  service.creditOre(miner, VELDSPAR, 10, { origin: ORE_ORIGIN.MINED });

  assert.deepEqual(service.getOreUnitsByTypeID(miner), { [VELDSPAR]: 10 });

  const manifest = service.sealHold(miner, { nowMs: 8_000 });
  assert.equal(manifest.totalUnits, 10);
  assert.equal(miner.nativeCargoItems.length, 1, "the charge stays aboard");
  assert.equal(miner.nativeCargoItems[0].moduleID, 4_010);
});

test("a hold with less room left than its smallest unit is operationally full", () => {
  const { service } = buildService();
  const miner = buildEntity();
  // 0.15 m3 units into a 100.1 m3 hold: 667 fit for 100.05 m3, and the 0.05 m3
  // left over is less than one more unit. Exactly full it is not; full for every
  // purpose the fleet tick has, it is.
  service.creditOre(miner, SCORDITE, 667, { origin: ORE_ORIGIN.MINED });

  const state = service.getFullState(miner, 100.1);
  assert.equal(state.exactFull, false);
  assert.equal(state.operationallyFull, true);
  assert.equal(Number(state.freeVolumeM3.toFixed(4)), 0.05);

  assert.equal(service.getFullState(miner, 1_000).operationallyFull, false);
  assert.equal(service.getFullState(buildEntity(), 1_000).operationallyFull, false, "an empty hold is not full");
});

// ── The ore reaches the economy ──────────────────────────────────────
//
// A delivery used to credit deliveredUnitsByTypeID and write a destinationID
// into the record that nothing read, while the living economy bought the same
// ore off the market.

test("a delivery hands its manifest to the economy inside the settlement", () => {
  const credits = [];
  const { service } = buildService({
    stockCredit: (delivery) => {
      credits.push(delivery);
      return { success: true, depositID: `LEM-CUSTODY-${delivery.manifestID}` };
    },
  });
  const miner = buildEntity();
  service.creditOre(miner, VELDSPAR, 250, { origin: ORE_ORIGIN.MINED });
  const manifest = service.sealHold(miner, { nowMs: 10_000 });

  const delivered = service.recordDelivery(manifest, {
    nowMs: 10_100,
    destinationID: 60_003_760,
  });

  assert.equal(delivered.data.stockCredit, "credited");
  assert.equal(credits.length, 1);
  assert.equal(credits[0].destinationID, 60_003_760, "the credit knows where the ore landed");
  assert.deepEqual(
    credits[0].lines.map((line) => [line.typeID, line.units]),
    [[VELDSPAR, 250]],
  );
  assertLedgerBalances(service);
});

test("a replayed delivery does not credit the economy a second time", () => {
  let creditCount = 0;
  const { service } = buildService({ stockCredit: () => { creditCount += 1; return true; } });
  const miner = buildEntity();
  service.creditOre(miner, VELDSPAR, 40, { origin: ORE_ORIGIN.MINED });
  const manifest = service.sealHold(miner, { nowMs: 11_000 });

  service.recordDelivery(manifest, { nowMs: 11_100, destinationID: 60_003_760 });
  service.recordDelivery(manifest, { nowMs: 11_200, destinationID: 60_003_760 });

  assert.equal(creditCount, 1);
  assert.equal(service.getLedgerSnapshot().deliveredUnits, 40);
});

// The ore has already left the ship by the time the credit runs -- sealHold
// emptied it. A delivery abandoned here would leave the ore outstanding forever
// with no hold left to write it off from, which is the exact drift custody
// exists to stop.
test("an economy that refuses or throws does not lose the delivery", () => {
  for (const [label, stockCredit, expected] of [
    ["refuses", () => ({ success: false, errorMsg: "CUSTODY_DESTINATION_NOT_MODELLED" }), "refused"],
    ["throws", () => { throw new Error("market daemon is down"); }, "failed"],
  ]) {
    const { service } = buildService({ stockCredit });
    const miner = buildEntity();
    service.creditOre(miner, VELDSPAR, 60, { origin: ORE_ORIGIN.MINED });
    const manifest = service.sealHold(miner, { nowMs: 12_000 });

    const delivered = service.recordDelivery(manifest, { nowMs: 12_100, destinationID: 1 });

    assert.equal(delivered.success, true, `${label}: the delivery was lost`);
    assert.equal(delivered.data.stockCredit, expected);
    assert.ok(delivered.data.stockCreditError, "why it did not become stock is written down");
    const ledger = assertLedgerBalances(service);
    assert.equal(ledger.deliveredUnits, 60);
    assert.equal(ledger.outstandingUnits, 0, "no ore left stranded with nothing holding it");
  }
});

// ── Surviving a restart ──────────────────────────────────────────────
//
// Custody had a careful write-off path for a lost ship and none for a lost
// process: a restart mid-haul lost the ore, the manifest and the fleet with no
// write-off, and the ledger came back believing nothing had been mined.

test("a restart writes off what was in flight instead of forgetting it", () => {
  const store = buildFakeStore();

  const before = buildService({ store }).service;
  const miner = buildEntity(9_201);
  const hauler = buildEntity(9_202);
  before.creditOre(miner, VELDSPAR, 500, { origin: ORE_ORIGIN.MINED });
  before.creditOre(hauler, SCORDITE, 120, { origin: ORE_ORIGIN.MINED });
  // One load did make it home before the lights went out.
  const landed = before.sealHold(buildEntity(9_203), { nowMs: 20_000 });
  before.creditOre(miner, VELDSPAR, 0, { origin: ORE_ORIGIN.MINED });
  const shipped = before.sealHold(miner, { nowMs: 20_100 });
  before.recordDelivery(shipped, { nowMs: 20_200, destinationID: 60_003_760 });
  assert.equal(landed.totalUnits, 0);

  // The process dies here. Nothing is carried across but the rows.
  const after = buildService({ store }).service;
  const restored = after.restoreFromStore({ nowMs: 30_000 });

  assert.equal(restored.restored, true);
  assert.equal(restored.writtenOffEntities, 1, "the hauler was still holding its ore");
  assert.equal(restored.writtenOffUnits, 120);

  const ledger = assertLedgerBalances(after);
  assert.equal(ledger.minedUnits, 620, "the belt total survived");
  assert.equal(ledger.deliveredUnits, 500);
  assert.equal(ledger.writtenOffUnits, 120);
  assert.equal(ledger.outstandingUnits, 0, "nothing is left claiming to be somewhere");
  assert.deepEqual(after.getEntityHoldings(9_202), {}, "the lost hold is gone, not carried");
});

test("a delivery made before the restart is still recognised after it", () => {
  const store = buildFakeStore();
  const before = buildService({ store }).service;
  const miner = buildEntity(9_301);
  before.creditOre(miner, VELDSPAR, 80, { origin: ORE_ORIGIN.MINED });
  const manifest = before.sealHold(miner, { nowMs: 40_000 });
  before.recordDelivery(manifest, { nowMs: 40_100, destinationID: 60_003_760 });

  const after = buildService({ store }).service;
  after.restoreFromStore({ nowMs: 50_000 });

  const replay = after.recordDelivery(manifest, { nowMs: 50_100, destinationID: 60_003_760 });
  assert.equal(replay.idempotent, true, "the receipt outlived the process that wrote it");
  const ledger = assertLedgerBalances(after);
  assert.equal(ledger.deliveredUnits, 80, "not credited twice across the restart");
});

test("an empty store restores nothing and says so", () => {
  const { service } = buildService({ store: buildFakeStore() });
  assert.deepEqual(service.restoreFromStore(), { restored: false, reason: "EMPTY" });
  assert.equal(buildService().service.restoreFromStore().reason, "NO_STORE");
});
