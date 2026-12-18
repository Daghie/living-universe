"use strict";
require("./helpers/testEnv")();

// A hired mining crew's delivered ore reaches its employer: granted once per
// sealed manifest at the hire station, into the corporation's Deliveries hangar
// for an employer in a player corp, or the employer's own hangar otherwise.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createStateStore } = require("../src/services/industrialHirelings/industrialHirelingState");
const {
  DESTINATION,
  STATUS,
  createOreHandoverService,
} = require("../src/services/industrialHirelings/industrialHirelingOreHandover");
const {
  createOreCustodyService,
  ORE_ORIGIN,
} = require(path.join(__dirname, "../src/services/mining/miningOreCustody"));

const NOW = 1_700_000_000_000;
const EMPLOYER = 90000001;
const PLAYER_CORP = 98000001;
const NPC_CORP = 1000044;
const STATION = 60003760;
const OTHER_STATION = 60008494;
const VELDSPAR = 1230;
const SCORDITE = 1228;
const HANGAR = 4;
const CORP_DELIVERIES = 62;
const copy = (value) => value === undefined ? undefined : structuredClone(value);

function fakeRepo() {
  const root = {};
  return {
    root,
    read: (_table, p) => ({ success: true,
      data: copy(p.split("/").filter(Boolean).reduce((v, key) => v && v[key], root)) }),
    write: (_table, p, value) => {
      const keys = p.split("/").filter(Boolean);
      let row = root;
      for (const key of keys.slice(0, -1)) row = row[key] ||= {};
      row[keys.at(-1)] = copy(value);
      return { success: true };
    },
    remove: (_table, p) => {
      const keys = p.split("/").filter(Boolean);
      const row = keys.slice(0, -1).reduce((v, key) => v && v[key], root);
      if (row) delete row[keys.at(-1)];
      return { success: true };
    },
  };
}

// The item store's idempotent grant: one receipt per key, bound to the owner,
// location and flag it was first granted to, replayed on repeat.
function fakeItemStore() {
  let nextItemID = 1_000;
  const items = new Map();
  const receipts = new Map();
  const grants = [];
  let failNext = null;
  const stuckKeys = new Set();
  return {
    items,
    stuckKeys,
    grants,
    failNextGrant(errorMsg) { failNext = errorMsg; },
    grantItemsToOwnerLocationIdempotent(ownerID, locationID, flagID, entries, options) {
      const key = options.receiptKey;
      if (stuckKeys.has(key)) return { success: false, errorMsg: "GAMESTORE_BUSY" };
      if (receipts.has(key)) {
        const receipt = receipts.get(key);
        if (receipt.ownerID !== ownerID || receipt.locationID !== locationID || receipt.flagID !== flagID) {
          return { success: false, ambiguous: true, errorMsg: "IDEMPOTENCY_RECEIPT_MISMATCH" };
        }
        return { success: true, duplicate: true,
          data: { items: receipt.ids.map((id) => copy(items.get(id))), changes: [] } };
      }
      if (failNext) {
        const errorMsg = failNext;
        failNext = null;
        return { success: false, errorMsg };
      }
      const ids = [];
      for (const entry of entries) {
        nextItemID += 1;
        items.set(nextItemID, { itemID: nextItemID, ownerID, locationID, flagID,
          typeID: entry.itemType, stacksize: entry.quantity });
        ids.push(nextItemID);
      }
      grants.push({ key, ownerID, locationID, flagID, entries: copy(entries) });
      receipts.set(key, { ownerID, locationID, flagID, ids });
      const granted = ids.map((id) => copy(items.get(id)));
      return { success: true, data: { items: granted, changes: granted.map((item) => ({ item })) } };
    },
  };
}

function harness(options = {}) {
  const repo = options.repo || fakeRepo();
  const stateStore = createStateStore({ repo });
  const itemStore = options.itemStore || fakeItemStore();
  const affiliation = { corporationID: PLAYER_CORP, allianceID: 0, ...(options.affiliation || {}) };
  const warnings = [];
  const synced = [];
  const service = createOreHandoverService({
    stateStore,
    itemStore,
    worldData: {
      getStationByID: (id) => [STATION, OTHER_STATION].includes(id) ? { stationID: id } : null,
      getStructureByID: () => null,
    },
    resolveAffiliation: () => affiliation,
    isNpcCorporation: (id) => id < 98000000,
    findSession: options.findSession || (() => null),
    syncItemForSession: (session, item) => synced.push({ session, item }),
    logger: { info() {}, warn: (line) => warnings.push(line) },
  });
  return { repo, stateStore, itemStore, affiliation, service, warnings, synced };
}

const HIRE = {
  contractID: "crew-1",
  ownerCharacterID: EMPLOYER,
  ownerCorporationID: PLAYER_CORP,
  homeStationID: STATION,
  crewName: "Ore Sisters",
};

function delivery(manifestID = "ore-manifest-1", lines = [
  { typeID: VELDSPAR, units: 400 },
  { typeID: SCORDITE, units: 120 },
]) {
  return { manifestID, fleetID: 77, lines, totalVolumeM3: 58, deliveredAtMs: NOW };
}

function oreAt(itemStore, ownerID, flagID) {
  return Object.fromEntries([...itemStore.items.values()]
    .filter((item) => item.ownerID === ownerID && item.locationID === STATION && item.flagID === flagID)
    .map((item) => [item.typeID, item.stacksize]));
}

test("a crew delivery lands in the employer's corp Deliveries at the hire station", () => {
  const h = harness();
  const handed = h.service.handleDelivery({ hireContract: HIRE, delivery: delivery(), nowMs: NOW });
  assert.equal(handed.success, true);
  assert.equal(handed.data.status, STATUS.DELIVERED);
  assert.equal(handed.data.destination, DESTINATION.CORPORATION_DELIVERIES);
  assert.equal(h.itemStore.grants.length, 1);
  assert.equal(h.itemStore.grants[0].ownerID, PLAYER_CORP);
  assert.equal(h.itemStore.grants[0].locationID, STATION);
  assert.equal(h.itemStore.grants[0].flagID, CORP_DELIVERIES);
  assert.deepEqual(oreAt(h.itemStore, PLAYER_CORP, CORP_DELIVERIES), { [VELDSPAR]: 400, [SCORDITE]: 120 });
  assert.deepEqual(oreAt(h.itemStore, EMPLOYER, HANGAR), {}, "nothing goes to the employer's own hangar");
});

test("the same manifest delivered twice creates its ore once", () => {
  const h = harness();
  h.service.handleDelivery({ hireContract: HIRE, delivery: delivery(), nowMs: NOW });
  const again = h.service.handleDelivery({ hireContract: HIRE, delivery: delivery(), nowMs: NOW + 5 });
  assert.equal(again.success, true);
  assert.equal(again.duplicate, true);
  h.service.reconcile({ nowMs: NOW + 10 });
  assert.equal(h.itemStore.grants.length, 1);
});

test("a grant that fails is retried to the same destination until the ore exists", () => {
  const h = harness();
  h.itemStore.failNextGrant("GAMESTORE_BUSY");
  const handed = h.service.handleDelivery({ hireContract: HIRE, delivery: delivery(), nowMs: NOW });
  assert.equal(handed.success, true, "custody still counts the delivery: the ore is owed, not lost");
  assert.equal(h.stateStore.getOreHandover("ore-manifest-1").status, STATUS.GRANTING);
  // The employer leaves the corp before the retry: the ore still goes where
  // the delivery was addressed, so a receipt that did commit is replayed.
  h.affiliation.corporationID = NPC_CORP;
  const pass = h.service.reconcile({ nowMs: NOW + 1 });
  assert.equal(pass.data.inspected, 1);
  assert.equal(pass.data.delivered, 1);
  assert.equal(h.stateStore.getOreHandover("ore-manifest-1").status, STATUS.DELIVERED);
  assert.equal(h.itemStore.grants.length, 1);
  assert.equal(h.itemStore.grants[0].ownerID, PLAYER_CORP);
});

test("rows whose grant keeps failing do not starve a later delivery out of its retries", () => {
  const h = harness();
  const stuck = ["ore-a", "ore-b", "ore-c", "ore-d"];
  for (const id of stuck) h.itemStore.stuckKeys.add(`industrial-hireling-ore:${id}`);
  for (const id of stuck) h.service.handleDelivery({ hireContract: HIRE, delivery: delivery(id), nowMs: NOW });
  // A fifth delivery's first grant fails once, and it sorts after the stuck four.
  h.itemStore.failNextGrant("GAMESTORE_BUSY");
  h.service.handleDelivery({ hireContract: HIRE, delivery: delivery("ore-e"), nowMs: NOW + 1 });
  assert.equal(h.stateStore.getOreHandover("ore-e").status, STATUS.GRANTING);
  // Four rows are retried per pass; the stuck ones are re-stamped each time, so
  // within a few passes the healthy fifth gets its turn.
  for (let i = 1; i <= 3; i += 1) h.service.reconcile({ nowMs: NOW + 1_000 * i });
  assert.equal(h.stateStore.getOreHandover("ore-e").status, STATUS.DELIVERED);
  for (const id of stuck) assert.notEqual(h.stateStore.getOreHandover(id).status, STATUS.DELIVERED);
});

test("a handover row that cannot be written still grants the ore rather than losing it", () => {
  const repo = fakeRepo();
  const write = repo.write;
  let failWrites = 1;
  repo.write = (...args) => (failWrites-- > 0 ? { success: false, errorMsg: "WRITE_ERROR" } : write(...args));
  const h = harness({ repo });
  const handed = h.service.handleDelivery({ hireContract: HIRE, delivery: delivery(), nowMs: NOW });
  assert.equal(handed.success, true, "custody settles the delivery: the ore must exist");
  assert.equal(h.itemStore.grants.length, 1);
  assert.deepEqual(oreAt(h.itemStore, PLAYER_CORP, CORP_DELIVERIES), { [VELDSPAR]: 400, [SCORDITE]: 120 });
});

test("a stuck row whose re-stamp write also fails does not starve a later delivery", () => {
  const h = harness();
  const stuck = ["ore-a", "ore-b", "ore-c", "ore-d"];
  for (const id of stuck) h.itemStore.stuckKeys.add(`industrial-hireling-ore:${id}`);
  for (const id of stuck) h.service.handleDelivery({ hireContract: HIRE, delivery: delivery(id), nowMs: NOW });
  h.itemStore.failNextGrant("GAMESTORE_BUSY");
  h.service.handleDelivery({ hireContract: HIRE, delivery: delivery("ore-e"), nowMs: NOW + 1 });
  // From here on the stuck rows' failure writes fail too, so updatedAtMs never moves.
  const write = h.repo.write;
  h.repo.write = (table, p, value, ...rest) => (
    stuck.some((id) => p.endsWith(`/${id}`)) ? { success: false, errorMsg: "WRITE_ERROR" } : write(table, p, value, ...rest)
  );
  for (let i = 1; i <= 3; i += 1) h.service.reconcile({ nowMs: NOW + 1_000 * i });
  assert.equal(h.stateStore.getOreHandover("ore-e").status, STATUS.DELIVERED);
});

test("a restart after the grant committed but before the row did replays the receipt", () => {
  const repo = fakeRepo();
  const itemStore = fakeItemStore();
  const first = harness({ repo, itemStore });
  first.service.handleDelivery({ hireContract: HIRE, delivery: delivery(), nowMs: NOW });
  // Wind the row back to the moment before its status write.
  first.stateStore.saveOreHandover({ ...first.stateStore.getOreHandover("ore-manifest-1"), status: STATUS.GRANTING });
  const second = harness({ repo, itemStore });
  second.service.reconcile({ nowMs: NOW + 60_000 });
  assert.equal(second.stateStore.getOreHandover("ore-manifest-1").status, STATUS.DELIVERED);
  assert.equal(itemStore.grants.length, 1);
});

test("an employer in an NPC corporation gets the ore in their own hangar at the hire station", () => {
  const h = harness({ affiliation: { corporationID: NPC_CORP } });
  const handed = h.service.handleDelivery({
    hireContract: { ...HIRE, ownerCorporationID: NPC_CORP }, delivery: delivery(), nowMs: NOW,
  });
  assert.equal(handed.data.status, STATUS.DELIVERED);
  assert.equal(handed.data.destination, DESTINATION.EMPLOYER_HANGAR);
  assert.deepEqual(oreAt(h.itemStore, EMPLOYER, HANGAR), { [VELDSPAR]: 400, [SCORDITE]: 120 });
});

test("an employer who left the hiring corp does not hand it the ore", () => {
  const h = harness({ affiliation: { corporationID: NPC_CORP } });
  h.service.handleDelivery({ hireContract: HIRE, delivery: delivery(), nowMs: NOW });
  assert.deepEqual(oreAt(h.itemStore, PLAYER_CORP, CORP_DELIVERIES), {});
  assert.deepEqual(oreAt(h.itemStore, EMPLOYER, HANGAR), { [VELDSPAR]: 400, [SCORDITE]: 120 });
});

test("a row from the contract version is left alone", () => {
  const h = harness();
  h.stateStore.saveOreHandover({ manifestID: "old-1", status: "contracted", ownerCharacterID: EMPLOYER,
    stationID: STATION, lines: [{ typeID: VELDSPAR, units: 5 }] });
  const pass = h.service.reconcile({ nowMs: NOW });
  assert.equal(pass.data.inspected, 0);
  const again = h.service.handleDelivery({ hireContract: HIRE, delivery: delivery("old-1"), nowMs: NOW });
  assert.equal(again.duplicate, true);
  assert.equal(h.itemStore.grants.length, 0);
});

test("an open row from the contract version retries to the employer's hangar", () => {
  const h = harness();
  h.stateStore.saveOreHandover({ manifestID: "old-2", status: STATUS.GRANTING, ownerCharacterID: EMPLOYER,
    stationID: STATION, lines: [{ typeID: VELDSPAR, units: 5 }] });
  h.service.reconcile({ nowMs: NOW });
  assert.equal(h.itemStore.grants[0].ownerID, EMPLOYER);
  assert.equal(h.itemStore.grants[0].flagID, HANGAR);
});

test("a docked employer's client hears about the new items", () => {
  const session = { characterID: EMPLOYER };
  const h = harness({ findSession: (id) => id === EMPLOYER ? session : null });
  h.service.handleDelivery({ hireContract: HIRE, delivery: delivery(), nowMs: NOW });
  assert.equal(h.synced.length, 2);
  assert.ok(h.synced.every((entry) => entry.session === session && entry.item.flagID === CORP_DELIVERIES));
});

test("a contract written before hire stations were recorded uses its delivery station", () => {
  const h = harness();
  const hire = { ...HIRE, homeStationID: 0, destinationStationID: OTHER_STATION };
  h.service.handleDelivery({ hireContract: hire, delivery: delivery(), nowMs: NOW });
  assert.equal(h.itemStore.grants[0].locationID, OTHER_STATION);
});

test("ore with no station to go to is refused, and nothing is created", () => {
  const h = harness();
  const refused = h.service.handleDelivery({
    hireContract: { ...HIRE, homeStationID: 0, destinationStationID: 0 },
    delivery: delivery(), nowMs: NOW,
  });
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "INDUSTRIAL_HIRELING_ORE_NO_HIRE_STATION");
  assert.equal(h.itemStore.grants.length, 0);
  assert.equal(h.warnings.length, 1);
});

// The custody ledger end of it: the sink is the crew's onOreDelivered, called
// inside recordDelivery. A hauler destroyed with ore aboard writes its hold off
// and never reaches the sink, so nothing is created for ore that never arrived.
const TYPE_RECORDS = {
  [VELDSPAR]: { typeID: VELDSPAR, name: "Veldspar", volume: 0.1, groupID: 462, categoryID: 25 },
  [SCORDITE]: { typeID: SCORDITE, name: "Scordite", volume: 0.15, groupID: 462, categoryID: 25 },
};

function custodyWithSink(sink) {
  let nextCargoID = 5_000;
  return createOreCustodyService({
    itemTypeRegistry: { resolveItemByTypeID: (typeID) => TYPE_RECORDS[Number(typeID)] || null },
    nativeNpcStore: {
      allocateCargoID: () => ({ success: true, data: (nextCargoID += 1) }),
      upsertNativeCargo: () => ({ success: true }),
      removeNativeCargo: () => ({ success: true }),
    },
    stockCredit: sink,
    logger: { info() {}, warn() {}, error() {} },
  });
}

test("a hauler destroyed mid-delivery writes its ore off and hands the employer nothing", () => {
  const h = harness();
  const custody = custodyWithSink((record) => h.service.handleDelivery({
    hireContract: HIRE, delivery: record, nowMs: NOW,
  }));
  const hauler = { itemID: 9_001, ownerID: EMPLOYER, transient: false, nativeCargoItems: [] };
  custody.creditOre(hauler, VELDSPAR, 500, { origin: ORE_ORIGIN.MINED });
  custody.writeOffEntityHold(hauler.itemID, "entity_destroyed", { nowMs: NOW });
  const ledger = custody.getLedgerSnapshot();
  assert.equal(ledger.writtenOffUnits, 500);
  assert.equal(ledger.deliveredUnits, 0);
  assert.equal(h.itemStore.grants.length, 0);
  assert.deepEqual(h.stateStore.listOreHandovers(), []);
});

test("a support hauler's sealed hold reaches the corp once, and the ledger calls it credited", () => {
  const h = harness();
  const custody = custodyWithSink((record) => h.service.handleDelivery({
    hireContract: HIRE, delivery: record, nowMs: NOW,
  }));
  const hauler = { itemID: 9_002, ownerID: EMPLOYER, transient: false, nativeCargoItems: [] };
  custody.creditOre(hauler, VELDSPAR, 250, { origin: ORE_ORIGIN.MINED });
  const manifest = custody.sealHold(hauler, { nowMs: NOW, fleetID: 77, sourceKind: "support_hauler" });
  const first = custody.recordDelivery(manifest, { nowMs: NOW, fleetID: 77, destinationID: STATION });
  const replay = custody.recordDelivery(manifest, { nowMs: NOW + 1, fleetID: 77, destinationID: STATION });
  assert.equal(first.data.stockCredit, "credited");
  assert.equal(replay.idempotent, true);
  assert.equal(h.itemStore.grants.length, 1);
  assert.deepEqual(h.itemStore.grants[0].entries, [{ itemType: VELDSPAR, quantity: 250 }]);
  assert.deepEqual(oreAt(h.itemStore, PLAYER_CORP, CORP_DELIVERIES), { [VELDSPAR]: 250 });
});
