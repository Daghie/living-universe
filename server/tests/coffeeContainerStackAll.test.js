"use strict";

// "Stack All" in a jetcan. The client asks for flag 4 (hangar) but a general
// container stores its rows at flag 0, so the strict flag read found nothing to
// stack. In a general container flag 0 and hangar are one compartment: Stack All
// for flag 0 or 4 must read both and merge them, and only them.
// Fix and test contributed by Coffee (Coffee Edition, 7 Nov 2026).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const InvBrokerService = require(path.join(repoRoot, "server/src/services/inventory/invBrokerService"));
const invBrokerItemCustody = require(path.join(repoRoot, "server/src/services/inventory/invBrokerItemCustody"));

const PILOT_ID = 90000611;
const STATION_ID = 60003760;
const CONTAINER_ID = 990000001;
const HANGAR = 4;
const OTHER_FLAG = 5;
const TRITANIUM = 34;

let nextItemID = 1000;
function row(locationID, flagID, extra = {}) {
  return {
    itemID: nextItemID++,
    typeID: TRITANIUM,
    ownerID: PILOT_ID,
    locationID,
    flagID,
    singleton: 0,
    quantity: 10,
    stacksize: 10,
    ...extra,
  };
}

// Runs Handle_StackAll against fixed rows. The container read is replaced by the
// strict flag read the real listing does (null flag = every flag), and the merge
// is recorded instead of performed, so the test sees exactly which rows
// Stack All chose to fold.
function runStackAll({ kind, inventoryID, rows, requestedFlag }) {
  const merges = [];
  const realMergeStacks = invBrokerItemCustody.mergeStacks;
  invBrokerItemCustody.mergeStacks = ({ sourceItem }) => {
    // Only the source is recorded: the destination row is looked up in the real
    // item store, which does not know these fixture rows. Stack All sorts by
    // itemID and keeps the lowest row of each compartment as the destination, so
    // the sources, in order, say which rows were folded.
    merges.push(sourceItem.itemID);
    return { success: true, data: { changes: [] } };
  };
  try {
    const broker = new InvBrokerService();
    const boundContext = { kind, inventoryID };
    broker._getBoundContext = () => boundContext;
    broker._traceInventory = () => {};
    broker._ensureSecureContainerGeneralAccess = () => {};
    broker._getCustomsOfficeTransferAccessError = () => null;
    broker._resolveContainerItems = (session, flag) => rows
      .filter((item) => flag === null || flag === undefined || item.flagID === flag)
      .map((item) => ({ ...item }));
    broker._emitInventoryMoveChanges = () => {};
    broker._refreshBallparkShipPresentation = () => {};
    broker._refreshBallparkInventoryPresentation = () => {};
    const session = {
      characterID: PILOT_ID, charid: PILOT_ID, stationid: STATION_ID, stationID: STATION_ID,
    };
    broker.Handle_StackAll([requestedFlag], session, {});
  } finally {
    invBrokerItemCustody.mergeStacks = realMergeStacks;
  }
  return merges;
}

test("a jetcan holding rows at flag 0 stacks them when the client asks for hangar flag 4", () => {
  const rows = [row(CONTAINER_ID, 0), row(CONTAINER_ID, 0), row(CONTAINER_ID, 0)];
  const merges = runStackAll({
    kind: "container", inventoryID: CONTAINER_ID, rows, requestedFlag: HANGAR,
  });
  // The lowest itemID is the destination; the other two fold into it.
  assert.deepEqual(merges, [rows[1].itemID, rows[2].itemID]);
});

test("a container's flag 0 and flag 4 rows are one compartment, other flags are left alone", () => {
  const flag0 = row(CONTAINER_ID, 0);
  const flag4 = row(CONTAINER_ID, HANGAR);
  const otherA = row(CONTAINER_ID, OTHER_FLAG);
  const otherB = row(CONTAINER_ID, OTHER_FLAG);
  const merges = runStackAll({
    kind: "container", inventoryID: CONTAINER_ID, rows: [flag0, flag4, otherA, otherB], requestedFlag: HANGAR,
  });
  assert.deepEqual(merges, [flag4.itemID]);
});

// Stock 261223.2: an explicit flag 0 stays limited to flag 0. The client asks for flag 4 (rows above).
test("asking for flag 0 in a container stacks its flag 0 rows only", () => {
  const rows = [row(CONTAINER_ID, 0), row(CONTAINER_ID, 0), row(CONTAINER_ID, HANGAR), row(CONTAINER_ID, HANGAR)];
  const merges = runStackAll({
    kind: "container", inventoryID: CONTAINER_ID, rows, requestedFlag: 0,
  });
  assert.deepEqual(merges, [rows[1].itemID]);
});

test("blueprint copies in a container are still never merged", () => {
  const rows = [
    row(CONTAINER_ID, 0, { singleton: 2, quantity: -2, stacksize: 1 }),
    row(CONTAINER_ID, 0, { singleton: 2, quantity: -2, stacksize: 1 }),
    row(CONTAINER_ID, 0),
    row(CONTAINER_ID, HANGAR),
  ];
  const merges = runStackAll({
    kind: "container", inventoryID: CONTAINER_ID, rows, requestedFlag: HANGAR,
  });
  assert.deepEqual(merges, [rows[3].itemID]);
});

test("a station hangar is unchanged: flag 4 rows merge, flag 0 rows are not read", () => {
  const stationRows = [
    row(STATION_ID, HANGAR), row(STATION_ID, HANGAR), row(STATION_ID, 0), row(STATION_ID, 0),
  ];
  const merges = runStackAll({
    kind: "stationHangar", inventoryID: STATION_ID, rows: stationRows, requestedFlag: HANGAR,
  });
  assert.deepEqual(merges, [stationRows[1].itemID]);
});
