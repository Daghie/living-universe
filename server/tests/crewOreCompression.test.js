"use strict";
require("./helpers/testEnv")();
const referenceData = require("./helpers/referenceData").linkReferenceData();
// Compressor type lists come from the client type lists: copy the small read-only table
// into scratch before its first read (as miningCrystalForOre.test.js).
if (referenceData.available) {
  const fs = require("fs"), path = require("path");
  fs.cpSync(path.join(__dirname, "../../_local/gameStore/data/clientTypeLists"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "clientTypeLists"), { recursive: true });
}

// Ore compression for hired mining crews (services/mining/crewOreCompression): a crew miner's full hold is compressed before its jettison
// when a fleet compressor is in range; out of range it jettisons raw ore or
// holds and flies to the compressor, by option. The decision logic runs from
// literals; the compressor data (effect, type list, range, compressed type) and
// the custody ledger run against the reference data, when the tree has it.

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  HOLD_TIMEOUT_MS,
  createCrewOreCompression,
  normalizeOreCompressionOptions,
} = require("../src/services/mining/crewOreCompression");

const VELDSPAR = 1230;
const COMPRESSED_VELDSPAR = 62516;
const ICE = 16262;

function harness({ distance = 10_000, rangeMeters = 83_000, holdFullAfter = true } = {}) {
  const miner = { itemID: 11, ore: [{ typeID: VELDSPAR, quantity: 50_000 }, { typeID: ICE, quantity: 10 }] };
  const orca = { itemID: 22, modules: [{ typeID: 62625, online: true }] };
  const entities = new Map([[11, miner], [22, orca]]);
  const converted = [];
  const deps = {
    getEntityByID: (_scene, id) => entities.get(Number(id)) || null,
    fleetHullIDs: () => [11, 22],
    listFittedModules: (entity) => entity.modules || [],
    isModuleOnline: (moduleItem) => moduleItem.online === true,
    isCompressionModuleType: (typeID) => typeID === 62625,
    getTypeListID: () => 334,
    getRangeMeters: () => rangeMeters,
    getCompressedTypeID: (typeID) => (typeID === VELDSPAR ? COMPRESSED_VELDSPAR : typeID === ICE ? 99999 : 0),
    // The asteroid list takes Veldspar, not ice.
    matchesTypeList: (item, listID) => listID === 334 && item.typeID === VELDSPAR,
    getDistance: () => distance,
    listOre: (entity) => [...entity.ore],
    convertOre: (entity, item, toTypeID, quantity) => {
      converted.push({ from: item.typeID, to: toTypeID, quantity });
      entity.ore = entity.ore.filter((entry) => entry !== item).concat([{ typeID: toTypeID, quantity }]);
      return quantity;
    },
    isHoldFull: () => holdFullAfter,
  };
  return { miner, orca, converted, service: createCrewOreCompression(deps) };
}

const fleet = (options) => ({ fleetID: 1, oreCompression: normalizeOreCompressionOptions({ enabled: true, ...options }) });

test("oreCompression options: off unless enabled, defaults afterCompress + jettison", () => {
  assert.equal(normalizeOreCompressionOptions(undefined), null);
  assert.equal(normalizeOreCompressionOptions({ enabled: false }), null);
  assert.deepEqual({ ...normalizeOreCompressionOptions({ enabled: true, outOfRange: "nonsense" }) },
    { enabled: true, rangeMeters: null, outOfRange: "jettison", jettison: "afterCompress", haulerDeliverAfterMs: 1_800_000 });
});

test("in range: compresses what the compressor's list takes, then jettisons (afterCompress)", () => {
  const { miner, converted, service } = harness();
  const verdict = service.beforeJettison(null, fleet({}), miner, 1000);
  assert.equal(verdict.jettison, true);
  assert.deepEqual(converted, [{ from: VELDSPAR, to: COMPRESSED_VELDSPAR, quantity: 50_000 }]);
  assert.deepEqual(verdict.compressed, { stacks: 1, units: 50_000, compressorID: 22 });
  assert.ok(miner.ore.some((item) => item.typeID === ICE), "ice is not on an asteroid compressor's list");
});

test("whenFull: compressed hold keeps mining until full again", () => {
  const { miner, service } = harness({ holdFullAfter: false });
  assert.equal(service.beforeJettison(null, fleet({ jettison: "whenFull" }), miner, 1000).jettison, false);
});

test("out of range: jettison raw by default, or hold and fly to the compressor", () => {
  const raw = harness({ distance: 90_000 });
  const verdict = raw.service.beforeJettison(null, fleet({}), raw.miner, 1000);
  assert.equal(verdict.jettison, true);
  assert.equal(verdict.reason, "out_of_range");
  assert.equal(raw.converted.length, 0);

  const held = harness({ distance: 90_000 });
  const record = fleet({ outOfRange: "hold" });
  const holding = held.service.beforeJettison(null, record, held.miner, 1000);
  assert.equal(holding.jettison, false);
  assert.deepEqual(record.compressionHoldByMinerID["11"], { compressorID: 22, sinceMs: 1000, rangeMeters: 83_000 });
  assert.equal(held.service.heldCompressor(null, record, held.miner).entity.itemID, 22);

  // A forced unload (ship order, belt done) never holds.
  assert.equal(held.service.beforeJettison(null, record, held.miner, 2000, { force: true }).jettison, true);
  assert.equal(record.compressionHoldByMinerID["11"], undefined);
});

test("a held miner gives up after the hold timeout and jettisons raw ore", () => {
  const held = harness({ distance: 90_000 });
  const record = fleet({ outOfRange: "hold" });
  assert.equal(held.service.beforeJettison(null, record, held.miner, 1000).reason, "holding");
  assert.equal(held.service.beforeJettison(null, record, held.miner, 1000 + HOLD_TIMEOUT_MS - 1).reason, "holding");
  const gaveUp = held.service.beforeJettison(null, record, held.miner, 1000 + HOLD_TIMEOUT_MS);
  assert.equal(gaveUp.jettison, true);
  assert.equal(gaveUp.reason, "hold_timeout");
  assert.equal(record.compressionHoldByMinerID["11"], undefined);
  assert.equal(held.converted.length, 0);
});

test("a hold that is not full never starts a trip to the compressor", () => {
  const held = harness({ distance: 90_000 });
  const record = fleet({ outOfRange: "hold" });
  const verdict = held.service.beforeJettison(null, record, held.miner, 1000, { mayHold: false });
  assert.equal(verdict.jettison, true);
  assert.equal(verdict.reason, "out_of_range");
  assert.equal(record.compressionHoldByMinerID && record.compressionHoldByMinerID["11"], undefined);
});

test("rangeMeters overrides the module's own range", () => {
  const { miner, converted, service } = harness({ distance: 50_000 });
  assert.equal(service.beforeJettison(null, fleet({ rangeMeters: 40_000 }), miner, 1000).reason, "out_of_range");
  assert.equal(converted.length, 0);
});

test("reference data: compressor modules, compressed types and the custody ledger", { skip: !referenceData.available && "no reference data in this tree" }, () => {
  const ic = require("../src/space/runtime/industrialCore");
  const { getTypeEffectRecords } = require("../src/services/fitting/liveFittingState");
  const { getCompressedTypeID } = require("../src/services/reprocessing/reprocessingStaticData");
  const { matchesTypeList } = require("../src/services/inventory/typeListAuthority");
  const isCompressor = (typeID) => getTypeEffectRecords(typeID).some((e) => ic.isIndustrialCompressionEffectName(e && e.name));
  const custody = require("../src/services/mining/miningOreCustody").createOreCustodyService({
    itemTypeRegistry: require("../src/services/inventory/itemTypeRegistry"),
    nativeNpcStore: { allocateCargoID: () => ({ success: false }), upsertNativeCargo: () => {}, removeNativeCargo: () => {} },
  });
  const miner = { itemID: 11, nativeCargoItems: [] };
  custody.recordMinedOre(miner, VELDSPAR, 0);
  custody.creditOre(miner, VELDSPAR, 1000);
  const stack = custody.listOreCargo(miner)[0];
  const stackID = stack.itemID;
  const moved = custody.convertOre(miner, stack, getCompressedTypeID(VELDSPAR), 1000);
  // The whole stack changed type in place: the same row, so it keeps its markers.
  assert.equal(custody.listOreCargo(miner)[0].itemID, stackID);
  const ledger = custody.getLedgerSnapshot();
  assert.equal(isCompressor(62625), true, "Large Asteroid Ore Compressor");
  assert.equal(isCompressor(62632), true, "Capital Asteroid Ore Compressor");
  assert.equal(isCompressor(482), false, "a mining laser");
  assert.equal(matchesTypeList({ typeID: VELDSPAR }, ic.resolveCompressionFacilityTypeListID(62625)), true);
  assert.equal(matchesTypeList({ typeID: VELDSPAR }, ic.resolveCompressionFacilityTypeListID(62628)), false);
  assert.equal(getCompressedTypeID(VELDSPAR), COMPRESSED_VELDSPAR);
  assert.equal(moved, 1000);
  assert.deepEqual(custody.listOreCargo(miner).map((i) => [i.typeID, i.quantity]), [[COMPRESSED_VELDSPAR, 1000]]);
  assert.deepEqual(ledger.outstandingUnitsByTypeID, { [COMPRESSED_VELDSPAR]: 1000 }, "outstanding ore follows the compression");
  assert.deepEqual(ledger.minedUnitsByTypeID, { [VELDSPAR]: 1000 }, "mined keeps the rock's type");
  assert.deepEqual(ledger.compressedUnitsByTypeID, { [VELDSPAR]: 1000 });
});

test("after a timed-out hold whose raw dump failed, the miner leaves compression alone and retries the dump every 30 s", (t) => {
  const ops = require("../src/services/mining/miningNpcOperations");
  const npcService = require("../src/space/npc");
  const miner = { itemID: 7_101, kind: "ship", typeID: 32880, position: { x: 0, y: 0, z: 0 }, nativeCargoItems: [] };
  t.mock.method(npcService, "getControllerByEntityID", (id) => (id === miner.itemID ? { entityID: id } : null));
  const scene = { systemID: 30000140, getEntityByID: (id) => (id === miner.itemID ? miner : null), staticEntities: [] };
  const fleet = ops._testing.createMiningFleetRecord({
    scene, systemID: 30000140, operatorKind: "industrial_hireling", operatorID: "backoff-test",
    minerEntityIDs: [miner.itemID], oreCompression: { enabled: true, outOfRange: "hold" },
  });
  t.after(() => ops._testing.miningFleetStateByID.delete(fleet.fleetID));
  const now = 1_000_000;
  fleet.compressionBackoffByMinerID = { [miner.itemID]: { untilMs: now + 600_000, nextTryMs: now + 30_000 } };
  // A dump that moves nothing (here an empty hold) keeps the window and sets the next try 30 s on.
  assert.equal(ops._testing.routeMinerCargoToJetcans(scene, fleet, miner, now + 40_000, { force: true }), 0);
  assert.deepEqual(fleet.compressionBackoffByMinerID[miner.itemID], { untilMs: now + 600_000, nextTryMs: now + 70_000 });
  // Past the window the entry is dropped and compression is back.
  ops._testing.routeMinerCargoToJetcans(scene, fleet, miner, now + 600_000, { force: true });
  assert.equal(fleet.compressionBackoffByMinerID[miner.itemID], undefined);
});

// Review 15 Nov (MEDIUM 1): the "next unit of its rock's ore no longer fits" rule is for
// compressing crews only. Any other NPC mining fleet on grid keeps the hold-only check:
// a hold with room for another unit of what it carries is not full, whatever it mines.
test("hold full for its rock: a compressing crew only; other NPC mining fleets keep the hold-only check", { skip: !referenceData.available && "no reference data in this tree" }, () => {
  const ops = require("../src/services/mining/miningNpcOperations");
  const config = require("../src/config");
  const { resolveItemByTypeID } = require("../src/services/inventory/itemTypeRegistry");
  const ARKONOR = 22;
  const rockUnitM3 = Number(resolveItemByTypeID(ARKONOR).volume);
  assert.ok(rockUnitM3 > 9, "an Arkonor unit is larger than the 9 m3 left below");
  const capacityM3 = Number(config.miningNpcMinerCargoCapacityM3) || 35_000;
  const ROCK = 501;
  const scene = {
    systemID: 30000140,
    getEntityByID: () => null,
    _miningRuntimeState: { byEntityID: new Map([[ROCK, { entityID: ROCK, remainingQuantity: 1000, yieldKind: "ore", yieldTypeID: ARKONOR }]]),
      persistedByEntityID: {} },
  };
  // 9 m3 free, the hold's own ore is 1 m3 a unit: not full for what it carries, full for an Arkonor rock.
  const miner = () => ({ itemID: 11, typeID: 0, fittedItems: [],
    nativeCargoItems: [{ itemID: 1, typeID: VELDSPAR, quantity: capacityM3 - 9, volume: 1 }] });
  const record = (extra) => ({ fleetID: 1, assignedAsteroidIDsByMinerID: { 11: ROCK }, ...extra });
  const isFull = ops._testing.isMinerHoldFullForItsRock;
  assert.equal(isFull(scene, record({}), miner()), false, "a non-crew NPC mining fleet: unchanged, not full");
  assert.equal(isFull(scene, record({ oreCompression: normalizeOreCompressionOptions({ enabled: true }) }), miner()), true,
    "a compressing crew: the rock's next unit does not fit, so full");
});

// Review 15 Nov test gaps (#489 LOW 6).
test("reference data: compressing into an existing compressed stack merges, and the ledger follows", { skip: !referenceData.available && "no reference data in this tree" }, () => {
  const custody = require("../src/services/mining/miningOreCustody").createOreCustodyService({
    itemTypeRegistry: require("../src/services/inventory/itemTypeRegistry"),
    nativeNpcStore: { allocateCargoID: () => ({ success: false }), upsertNativeCargo: () => {}, removeNativeCargo: () => {} },
  });
  const miner = { itemID: 12, nativeCargoItems: [] };
  custody.recordMinedOre(miner, VELDSPAR, 0);
  custody.creditOre(miner, VELDSPAR, 1000);
  custody.convertOre(miner, custody.listOreCargo(miner)[0], COMPRESSED_VELDSPAR, 1000);
  custody.creditOre(miner, VELDSPAR, 400);
  const raw = custody.listOreCargo(miner).find((item) => item.typeID === VELDSPAR);
  const before = custody.getLedgerSnapshot();
  const moved = custody.convertOre(miner, raw, COMPRESSED_VELDSPAR, 400);
  const after = custody.getLedgerSnapshot();
  assert.equal(moved, 400);
  assert.deepEqual(custody.listOreCargo(miner).map((i) => [i.typeID, i.quantity]), [[COMPRESSED_VELDSPAR, 1400]],
    "one compressed stack, no raw left, no unit made or lost");
  const delta = (snapshot, typeID) => Number(snapshot.outstandingUnitsByTypeID[typeID] || 0);
  assert.equal(delta(after, VELDSPAR) - delta(before, VELDSPAR), -400);
  assert.equal(delta(after, COMPRESSED_VELDSPAR) - delta(before, COMPRESSED_VELDSPAR), 400);
  assert.equal(Number(after.compressedUnitsByTypeID[VELDSPAR]) - Number(before.compressedUnitsByTypeID[VELDSPAR] || 0), 400);
  assert.deepEqual(after.minedUnitsByTypeID, before.minedUnitsByTypeID, "a transfer is not mined ore");
});

test("a compression crew's hauler delivers after carrying ore for haulerDeliverAfterMs, not while it tractors a can", () => {
  const ops = require("../src/services/mining/miningNpcOperations");
  const due = ops._testing.isCompressedHaulDue;
  const record = fleet({ haulerDeliverAfterMs: 30 * 60_000 });
  const hauler = { itemID: 31, nativeCargoItems: [{ itemID: 1, typeID: COMPRESSED_VELDSPAR, quantity: 10, volume: 0.15 }] };
  const entry = {};
  assert.equal(due(record, hauler, entry, 1000), false, "the first ore starts the clock");
  assert.equal(entry.cargoSinceMs, 1000);
  assert.equal(due(record, hauler, entry, 1000 + 30 * 60_000 - 1), false);
  entry.tractorCanID = 77;
  assert.equal(due(record, hauler, entry, 1000 + 30 * 60_000), false, "a can on the beam is collected first");
  delete entry.tractorCanID;
  assert.equal(due(record, hauler, entry, 1000 + 30 * 60_000), true, "30 minutes of carrying ore: deliver");
  hauler.nativeCargoItems = [];
  assert.equal(due(record, hauler, entry, 1000 + 40 * 60_000), false, "an empty hold is never due");
  assert.equal(entry.cargoSinceMs, undefined, "and its clock is cleared");
});
