"use strict";

// Item 23 (owner, 16 Dec; "a": can -> hauler HOLD -> station): a corp op's haulers also collect the
// cans the OWNER's own pilot jettisoned on the op's grid. Engine side (miningNpcOperations): the fleet
// record carries foreignCanOwner(entity) -> characterID (0 = not ours) and foreignCanIsOre(typeID);
// haulers adopt the cans the policy names, claim and tractor them like the op's own cans, and load
// the ORE into their hold as external ore under a durable custody receipt (miningOreCustody).
// Rows: (1) his can's ore appears in the hauler hold, the can is emptied once, then at delivery the
// share is his, exactly once; (2) another player's can is ignored; (3) an NPC / other-corp can is
// ignored; (4) his can on another grid is ignored; (6) a repeated pass / restage never duplicates ore
// (crashes are in miningOreCustodyExternal.test.js); (7) op cans still use the hold path unchanged.
// Row 5 (report) and the squads wiring are in playerCorpOpOwnerJetcans.test.js.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
// Real item types (Cargo Container, ores): absent reference data fails the file, never skips it.
const reference = require("./helpers/referenceData").linkReferenceData();

const repoRoot = path.join(__dirname, "..", "..");
const npcService = require(path.join(repoRoot, "server/src/space/npc"));
const itemStore = require(path.join(repoRoot, "server/src/services/inventory/itemStore"));
const { resolveItemByName, resolveItemByTypeID } = require(path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"));
const {
  _testing: { processOnGridMiningSupport, oreCustody },
} = require(path.join(repoRoot, "server/src/services/mining/miningNpcOperations"));

const VELDSPAR = 1_230;
const SCORDITE = 1_228;
const TRITANIUM = 34; // a mineral, not ore: stays in the can
const NOW = 1_000_000;
const HAULER = 9_201;
const MINER = 9_202;
const SYSTEM = 30_000_142;
const CORP = 98_000_001;
const OWNER = 140_000_501; // the owner: a real pilot of the op's corp
const STRANGER = 140_000_502; // another player (other corp)
const NPC_PILOT = 2_129_000_777; // an LU pilot / member

function buildCan(owner, contents, { x = 1_000, bubbleID = 1, id = 0 } = {}) {
  const container = resolveItemByName("Cargo Container").match;
  const created = itemStore.createSpaceItemForOwner(owner, SYSTEM, container, {
    position: { x, y: 0, z: 0 },
    createdAtMs: NOW,
    expiresAtMs: NOW + 7_200_000,
  });
  assert.equal(created.success, true, JSON.stringify(created));
  const containerID = Number(created.data.itemID);
  for (const [typeID, quantity] of contents) {
    const granted = itemStore.grantItemsToOwnerLocation(owner, containerID, 0, [
      { itemType: resolveItemByTypeID(typeID), quantity },
    ]);
    assert.equal(granted.success, true, JSON.stringify(granted));
  }
  void id;
  return { itemID: containerID, position: { x, y: 0, z: 0 }, bubbleID };
}

function inCan(containerID, typeID) {
  return itemStore.listContainerItems(null, containerID, null)
    .filter((item) => Number(item.typeID) === typeID)
    .reduce((sum, item) => sum + Number(item.stacksize ?? item.quantity ?? 0), 0);
}

function buildScene(entities) {
  const byID = new Map(entities.map((entity) => [entity.itemID, entity]));
  const activations = [];
  return {
    systemID: SYSTEM,
    activations,
    byID,
    getEntityByID: (itemID) => byID.get(Number(itemID)) || null,
    getDynamicEntities: () => [...byID.values()],
    getDynamicEntitiesInBubble: (bubbleID) => [...byID.values()].filter((entity) => entity.bubbleID === bubbleID),
    activateGenericModule(session, moduleItem, effectName, options) {
      activations.push({ haulerID: session.shipID, targetID: options.targetID });
      return { success: true };
    },
    followShipEntity: () => true,
    deactivateGenericModule: () => ({ success: true }),
  };
}

const hooks = {
  buildNpcPseudoSession: (entity) => ({ shipID: entity.itemID }),
  resolveTractorModule: (entity) => ({
    moduleItem: { itemID: entity.itemID * 10 + 1 },
    effectRecord: { name: "tractorBeamCan" },
  }),
};

// What the corp wiring decides (wiring.js foreignCans.ownerOf): a real pilot of the op's corp, owning
// a disposable jetcan. Here the pilot table is the fixture's.
const PILOT_CORP = new Map([[OWNER, CORP], [STRANGER, 98_000_099]]);
function ownerOf(entity) {
  const item = itemStore.findItemById(entity.itemID);
  if (!item) return 0;
  const ownerID = Number(item.ownerID) || 0;
  return PILOT_CORP.get(ownerID) === CORP ? ownerID : 0;
}

function buildFleetRecord(overrides = {}) {
  const record = {
    fleetID: 5_151,
    operatorKind: "player_corp_op",
    operatorID: `${CORP}-1`,
    cargoCorporationID: CORP,
    onGridSupport: true,
    minerEntityIDs: [MINER],
    haulerEntityIDs: [HAULER],
    originAnchor: { stationID: 60_003_760, position: { x: 5e9, y: 0, z: 0 } },
    jetcanRecordsByID: {},
    activeJetcanIDByMinerID: {},
    jetcansCollected: 0,
    jetcanVolumeTransferredM3: 0,
    foreignCanOwner: ownerOf,
    foreignCanIsOre: (typeID) => typeID === VELDSPAR || typeID === SCORDITE,
    foreignCansByID: {},
    foreignCansIgnoredIDs: {},
    foreignCansCollected: 0,
    nextForeignCanScanAtMs: 0,
    ...overrides,
  };
  return { record };
}

let restore = [];
test("reference data for item types is linked", () => {
  assert.equal(reference.available, true, reference.reason || "no reference data");
});
test.beforeEach(() => {
  oreCustody.resetLedger();
  const originalController = npcService.getControllerByEntityID;
  npcService.getControllerByEntityID = (entityID) => ([HAULER, MINER].includes(Number(entityID)) ? { entityID } : null);
  restore = [() => { npcService.getControllerByEntityID = originalController; }];
});
test.afterEach(() => { for (const undo of restore) undo(); });

function ship(itemID) {
  return { itemID, position: { x: 0, y: 0, z: 0 }, nativeCargoItems: [], bubbleID: 1, transient: true };
}

// Enough ticks for adopt -> claim -> approach -> in range -> settle -> pickup.
function run(scene, record, ticks = 6) {
  for (let tick = 0; tick < ticks; tick += 1) {
    processOnGridMiningSupport(scene, record, NOW + tick * 6_000, hooks);
  }
}

const holdOf = (hauler) => oreCustody.getOreUnitsByTypeID(hauler);
const receipts = () => oreCustody.listExternalReceipts();

test("(1) his can's ore rides in the hauler hold, then reaches the op as HIS share at delivery, exactly once", () => {
  const can = buildCan(OWNER, [[VELDSPAR, 1_200], [SCORDITE, 340]]);
  const hauler = ship(HAULER);
  const scene = buildScene([hauler, ship(MINER), can]);
  const { record } = buildFleetRecord();
  assert.equal(inCan(can.itemID, VELDSPAR) + inCan(can.itemID, SCORDITE), 1_540);

  run(scene, record);

  assert.deepEqual(holdOf(hauler), { [VELDSPAR]: 1_200, [SCORDITE]: 340 }, "the ore is in the hauler's hold");
  assert.equal(inCan(can.itemID, VELDSPAR) + inCan(can.itemID, SCORDITE), 0, "the can is emptied");
  assert.equal(receipts().length, 1);
  assert.equal(receipts()[0].state, "held");
  assert.equal(receipts()[0].characterID, OWNER);
  assert.equal(receipts()[0].opID, `${CORP}-1`);
  const afterPickup = oreCustody.getLedgerSnapshot();
  assert.equal(afterPickup.externalUnits, 1_540);
  assert.equal(afterPickup.outstandingUnits, 1_540);
  assert.equal(afterPickup.minedUnits, 0);
  assert.ok(scene.activations.some((entry) => entry.haulerID === HAULER && entry.targetID === can.itemID), "tractored");
  run(scene, record, 4);
  assert.equal(receipts().length, 1, "no second pickup of an emptied can");
  assert.deepEqual(holdOf(hauler), { [VELDSPAR]: 1_200, [SCORDITE]: 340 });

  // The delivery that empties the hold carries his share, and closes the receipt with it.
  let delivery = null;
  oreCustody.setStockCredit((d) => { delivery = JSON.parse(JSON.stringify(d)); return { success: true }; });
  const manifest = oreCustody.sealHold(hauler, { nowMs: NOW, fleetID: 5_151, sourceKind: "managed_recall" });
  assert.equal(oreCustody.recordDelivery(manifest, { nowMs: NOW, fleetID: 5_151 }).success, true);
  assert.equal(delivery.externalShares.length, 1);
  assert.equal(delivery.externalShares[0].characterID, OWNER);
  const byType = Object.fromEntries(delivery.externalShares[0].lines.map((line) => [line.typeID, line.units]));
  assert.deepEqual(byType, { [VELDSPAR]: 1_200, [SCORDITE]: 340 }, "exact quantities");
  assert.equal(receipts().length, 1, "R4: stays open until the op's credit is durable");
  assert.equal(receipts()[0].state, "delivered");
  assert.equal(oreCustody.closeExternalReceipt(delivery.externalShares[0].key), true);
  assert.equal(receipts().length, 0, "closed once credited");
  const settled = oreCustody.getLedgerSnapshot();
  assert.equal(settled.outstandingUnits, 0);
  assert.equal(settled.deliveredUnits, 1_540);
});

test("(1b) only ore leaves the can; a mineral he jettisoned stays his", () => {
  const can = buildCan(OWNER, [[VELDSPAR, 500], [TRITANIUM, 90]]);
  const hauler = ship(HAULER);
  const scene = buildScene([hauler, ship(MINER), can]);
  const { record } = buildFleetRecord();

  run(scene, record);

  assert.deepEqual(holdOf(hauler), { [VELDSPAR]: 500 });
  assert.equal(inCan(can.itemID, TRITANIUM), 90, "not ore: untouched");
  run(scene, record, 4);
  assert.equal(receipts().length, 1, "the can is not taken a second time");
});

test("(1c) a hold with room for part of the can takes that part; the rest waits for room, nothing is lost", () => {
  const can = buildCan(OWNER, [[VELDSPAR, 1_200]]);
  const hauler = ship(HAULER);
  // 649,000 veldspar at 0.1 m3 = 64,900 m3 of the 65,000 m3 fallback hold: room for 1,000 units.
  hauler.nativeCargoItems = [{ itemID: 0, typeID: VELDSPAR, quantity: 649_000, volume: 0.1 }];
  const scene = buildScene([hauler, ship(MINER), can]);
  const { record } = buildFleetRecord();

  run(scene, record, 3);

  assert.equal(receipts().reduce((sum, r) => sum + r.lines.reduce((s, l) => s + l.units, 0), 0), 1_000);
  assert.equal(inCan(can.itemID, VELDSPAR), 200, "the rest stays in the can: 1,000 + 200 == 1,200");
});

test("(2) another player's can on the same belt is ignored", () => {
  const can = buildCan(STRANGER, [[VELDSPAR, 700]]);
  const hauler = ship(HAULER);
  const scene = buildScene([hauler, ship(MINER), can]);
  const { record } = buildFleetRecord();

  run(scene, record);

  assert.deepEqual(holdOf(hauler), {});
  assert.equal(receipts().length, 0);
  assert.equal(inCan(can.itemID, VELDSPAR), 700, "untouched");
  assert.equal(scene.activations.length, 0, "no beam out for it");
});

test("(3) an NPC pilot's can and a corp-owned can are ignored", () => {
  const npcCan = buildCan(NPC_PILOT, [[VELDSPAR, 300]], { x: 900 });
  const corpCan = buildCan(CORP, [[VELDSPAR, 400]], { x: 1_100 });
  const hauler = ship(HAULER);
  const scene = buildScene([hauler, ship(MINER), npcCan, corpCan]);
  const { record } = buildFleetRecord();

  run(scene, record);

  assert.deepEqual(holdOf(hauler), {});
  assert.equal(inCan(npcCan.itemID, VELDSPAR), 300);
  assert.equal(inCan(corpCan.itemID, VELDSPAR), 400);
  assert.equal(scene.activations.length, 0);
});

test("(4) his can on another grid is ignored", () => {
  const farBubble = buildCan(OWNER, [[VELDSPAR, 800]], { bubbleID: 2 });
  const farAway = buildCan(OWNER, [[VELDSPAR, 900]], { x: 900_000_000, bubbleID: 1 });
  const hauler = ship(HAULER);
  const scene = buildScene([hauler, ship(MINER), farBubble, farAway]);
  const { record } = buildFleetRecord();

  run(scene, record);

  assert.deepEqual(holdOf(hauler), {});
  assert.equal(inCan(farBubble.itemID, VELDSPAR), 800);
  assert.equal(inCan(farAway.itemID, VELDSPAR), 900);
});

test("(6) a restaged fleet (fresh record) never re-reads a can that was already emptied", () => {
  const can = buildCan(OWNER, [[VELDSPAR, 600]]);
  const hauler = ship(HAULER);
  const scene = buildScene([hauler, ship(MINER), can]);
  run(scene, buildFleetRecord().record);
  assert.equal(receipts().length, 1);

  run(scene, buildFleetRecord({ fleetID: 5_152 }).record);

  assert.equal(receipts().length, 1, "an emptied can holds nothing to take twice");
  assert.deepEqual(holdOf(hauler), { [VELDSPAR]: 600 });
});

test("(6b) an issued (paid-mining) hauler never loads a member's can: its hold has its own settlement", () => {
  const can = buildCan(OWNER, [[VELDSPAR, 250]]);
  const hauler = ship(HAULER);
  Object.defineProperty(hauler, "corpIssuedMiningHull", { value: { opID: `${CORP}-1`, characterID: 1, itemID: 2 } });
  const scene = buildScene([hauler, ship(MINER), can]);
  const { record } = buildFleetRecord();

  run(scene, record);

  assert.deepEqual(holdOf(hauler), {});
  assert.equal(inCan(can.itemID, VELDSPAR), 250);
  assert.equal(receipts().length, 0);
});

test("(7) guard: the op's own cans still go through the hold and none is adopted as foreign", () => {
  const ownCan = buildCan(CORP, [[VELDSPAR, 100]], { x: 800 });
  const hauler = ship(HAULER);
  const scene = buildScene([hauler, ship(MINER), ownCan]);
  const { record } = buildFleetRecord({
    jetcanRecordsByID: {
      [String(ownCan.itemID)]: {
        containerID: ownCan.itemID, minerEntityID: MINER, createdAtMs: NOW - 60_000, sealedAtMs: NOW - 30_000,
        tractorStartedAtMs: 0, pickupRangeReachedAtMs: 0, collectedAtMs: 0,
      },
    },
  });

  run(scene, record, 6);

  assert.equal(receipts().length, 0, "never a member's can");
  assert.deepEqual(record.foreignCansByID, {});
  assert.equal(record.jetcansCollected, 1, "collected by the existing hold path");
  assert.equal(inCan(ownCan.itemID, VELDSPAR), 0);
  assert.equal(oreCustody.getLedgerSnapshot().externalUnits, 0);
});
