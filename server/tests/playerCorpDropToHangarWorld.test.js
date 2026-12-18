"use strict";

require("./helpers/testEnv")();

// playerCorpHome.dropToHangar against the real item store on the test's
// isolated store: eve.js's invBrokerItemCustody.mergeStacks does the Stack
// All, and the drop record goes through the strict playerCorporations repo
// into its own declared table (playerCorpHangarDrops). The fake-store cases
// are in playerCorpDropToHangar.test.js; this one proves the real pieces
// agree with them.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const src = path.join(__dirname, "..", "src");

const CORP = 98000001;
const OTHER_CORP = 98000002;
const PLAYER = 90000001;
const STATION = 60003760;
// Offices are plain locations to the item store.
const OFFICE = 77000901;
const OTHER_OFFICE = 77000902;
const DIV1 = 115;
const DIV2 = 116;
const PLAYER_HANGAR = 4;
const TRITANIUM = 34;
const PYERITE = 35;

function build({ claims = () => new Set() } = {}) {
  const engine = require(path.join(src, "modApi"));
  const itemStore = require(path.join(src, "services/inventory/itemStore"));
  const invBrokerItemCustody = require(path.join(src, "services/inventory/invBrokerItemCustody"));
  const { createCorpHome } = require(path.join(src, "_secondary/playerCorporations/playerCorpHome"));
  const { createTableRepo } = require(path.join(src, "_secondary/playerCorporations/adapters/tableRepo"));
  const { HANGAR_DROPS_TABLE } = require(path.join(src, "_secondary/playerCorporations/wiring"));
  const warnings = [];
  const fanned = [];
  // The server's own store: createTableRepo opens the strict
  // service:playerCorporations repository on it, as wiring.js does.
  const repo = createTableRepo(engine.gameStore, { table: HANGAR_DROPS_TABLE });
  const home = createCorpHome({
    getCorporationRecord: (id) => ({ [CORP]: { corporationID: CORP, stationID: STATION }, [OTHER_CORP]: { corporationID: OTHER_CORP, stationID: STATION } })[id] || null,
    getStationByID: (id) => (id === STATION ? { stationID: STATION, solarSystemID: 30000142, stationName: "Home" } : null),
    getCorporationOffices: (id) => (id === CORP ? [{ officeID: OFFICE, stationID: STATION }] : id === OTHER_CORP ? [{ officeID: OTHER_OFFICE, stationID: STATION }] : []),
    itemStore,
    fanOfficeChanges: (changes, { corporationID }) => fanned.push({ corporationID, changes }),
    repo,
    table: HANGAR_DROPS_TABLE,
    claimedItemIDs: claims,
    mergeStacks: (command) => invBrokerItemCustody.mergeStacks(command),
    log: { warn: (text) => warnings.push(text), info: () => {} },
  });
  const grant = (ownerID, locationID, flagID, typeID, quantity, receiptKey) => {
    const granted = itemStore.grantItemsToOwnerLocationIdempotent(ownerID, locationID, flagID, [{ itemType: typeID, quantity }], { receiptKey });
    assert.equal(granted.success, true, `grant ${receiptKey}: ${granted.errorMsg}`);
    // A real grant may top up a stack already there; the rows it touched hold it.
    return [...new Set((granted.data.changes || []).map((change) => Number(change && change.item && change.item.itemID)).filter(Boolean))];
  };
  // A row the corporation holds in its office: a player's stack moved in
  // (a move keeps its own row, as a player dragging it in does).
  const seedCorpRow = (typeID, quantity, receiptKey, ownerID = CORP, officeID = OFFICE, flagID = DIV1) => {
    const [itemID] = grant(PLAYER, STATION, PLAYER_HANGAR, typeID, quantity, receiptKey);
    const moved = itemStore.transferItemToOwnerLocation(itemID, ownerID, officeID, flagID, null);
    assert.equal(moved.success, true, moved.errorMsg);
    return itemID;
  };
  const rows = (ownerID, locationID, flagID) => (itemStore.listContainerItems(ownerID, locationID, flagID) || [])
    .map((row) => [Number(row.itemID), Number(row.typeID), Number(row.quantity)])
    .sort((a, b) => a[0] - b[0]);
  return { engine, itemStore, home, repo, HANGAR_DROPS_TABLE, grant, seedCorpRow, rows, warnings, fanned };
}

test("real store: grants and moves into a division stack into the lowest itemID through the broker merge", { skip }, () => {
  const w = build();
  const first = w.seedCorpRow(TRITANIUM, 100, "world-drop:seed-1");
  const second = w.seedCorpRow(TRITANIUM, 10, "world-drop:seed-2");
  assert.ok(first < second);
  // A member's stack, moved in by the drop, keeps its own row until the Stack All.
  const [carried] = w.grant(PLAYER, STATION, PLAYER_HANGAR, TRITANIUM, 50, "world-drop:carried");
  const pyerite = w.seedCorpRow(PYERITE, 7, "world-drop:other-division", CORP, OFFICE, DIV2);
  const pyerite2 = w.seedCorpRow(PYERITE, 8, "world-drop:other-division-2", CORP, OFFICE, DIV2);
  assert.equal(w.rows(CORP, OFFICE, DIV1).length, 2);

  const moved = w.home.dropToHangar({
    corporationID: CORP, officeID: OFFICE, flagID: DIV1, key: "world-drop:move",
    items: [{ itemID: carried, quantity: 50, receiptKey: "playerCorp:world-drop:move" }],
  });
  assert.equal(moved.success, true, moved.errorMsg);
  const dropped = w.home.dropToHangar({
    corporationID: CORP, division: 1, key: "world-drop:grant", items: [{ typeID: TRITANIUM, quantity: 25 }],
  });
  assert.equal(dropped.success, true, dropped.errorMsg);

  const after = w.rows(CORP, OFFICE, DIV1);
  assert.deepEqual(after, [[first, TRITANIUM, 185]], "one stack, the lowest itemID, holding everything");
  assert.deepEqual(moved.data.itemIDs, [first], "the moved goods now sit in the surviving stack");
  assert.deepEqual(dropped.data.itemIDs, [first], "a first grant names the row its goods went into");
  assert.deepEqual(w.rows(CORP, OFFICE, DIV2), [[pyerite, PYERITE, 7], [pyerite2, PYERITE, 8]], "another division is not stacked");
  assert.deepEqual(w.warnings, []);
  assert.ok(w.fanned.some((entry) => entry.changes.some((change) => change && change.removed === true)), "the merges are announced");

  // The records are in the declared table, under the corp's row.
  const record = w.repo.read(w.HANGAR_DROPS_TABLE, `/hangarDrops/${CORP}:world-drop%3Amove`);
  assert.equal(record.success, true);
  assert.deepEqual(record.data.itemIDs, [first]);
  assert.equal(record.data.officeID, OFFICE);

  // A retry of the move whose row merged away answers from the record.
  const again = w.home.dropToHangar({
    corporationID: CORP, officeID: OFFICE, flagID: DIV1, key: "world-drop:move",
    items: [{ itemID: carried, quantity: 50, receiptKey: "playerCorp:world-drop:move" }],
  });
  assert.equal(again.success, true);
  assert.equal(again.data.duplicate, true);
  assert.deepEqual(again.data.itemIDs, [first]);
  assert.deepEqual(w.rows(CORP, OFFICE, DIV1), [[first, TRITANIUM, 185]]);
});

test("real store: a player's own row, another corp's office and a claimed stack are never merged", { skip }, () => {
  const claimed = new Set();
  const w = build({ claims: () => claimed });
  const corpRow = w.seedCorpRow(PYERITE, 10, "world-drop:p-corp");
  const held = w.seedCorpRow(PYERITE, 20, "world-drop:p-held");
  const extra = w.seedCorpRow(PYERITE, 1, "world-drop:p-extra");
  const [playerRow] = w.grant(PLAYER, OFFICE, DIV1, PYERITE, 30, "world-drop:p-player");
  const otherCorpRow = w.seedCorpRow(PYERITE, 40, "world-drop:p-other", OTHER_CORP, OTHER_OFFICE, DIV1);
  const otherCorpRow2 = w.seedCorpRow(PYERITE, 2, "world-drop:p-other-2", OTHER_CORP, OTHER_OFFICE, DIV1);
  claimed.add(held);

  const dropped = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "world-drop:p-drop", items: [{ typeID: PYERITE, quantity: 5 }] });
  assert.equal(dropped.success, true, dropped.errorMsg);
  const corpRows = w.rows(CORP, OFFICE, DIV1).filter((row) => row[1] === PYERITE);
  assert.equal(corpRows.some((row) => row[0] === held && row[2] === 20), true, "the claimed stack is left as it was");
  assert.equal(corpRows.reduce((sum, row) => sum + row[2], 0), 36);
  assert.deepEqual(corpRows.map((row) => row[0]), [corpRow, held], "the unclaimed rows stacked into the lowest itemID");
  assert.equal(extra > corpRow, true);
  assert.deepEqual(w.rows(PLAYER, OFFICE, DIV1), [[playerRow, PYERITE, 30]], "the player's own row stays the player's");
  assert.deepEqual(w.rows(OTHER_CORP, OTHER_OFFICE, DIV1), [[otherCorpRow, PYERITE, 40], [otherCorpRow2, PYERITE, 2]], "the other corp's office is untouched");
});

test("the drop table is declared for service:playerCorporations and stores one row per drop", { skip }, () => {
  const { HANGAR_DROPS_TABLE } = require(path.join(src, "_secondary/playerCorporations/wiring"));
  const ownership = require(path.join(src, "gameStore/tableOwnership"));
  assert.equal(HANGAR_DROPS_TABLE, "playerCorpHangarDrops");
  assert.equal(ownership.getTableOwnership(HANGAR_DROPS_TABLE).domain, "service:playerCorporations");
  // One row per drop (/hangarDrops/<corpID>:<key>), so recording a drop writes one small row.
  const sqliteStore = require(path.join(src, "gameStore/sqliteStore"));
  assert.deepEqual(sqliteStore.rowGroupsFor(HANGAR_DROPS_TABLE), ["hangarDrops"]);
  const stored = { hangarDrops: { [`${CORP}:a`]: { atMs: 1 }, [`${CORP}:b`]: { atMs: 2 }, [`${OTHER_CORP}:a`]: { atMs: 3 } } };
  const rows = sqliteStore.explodeToRows(HANGAR_DROPS_TABLE, stored);
  assert.deepEqual(Object.keys(rows).sort(), ["hangarDrops", `hangarDrops\u001f${CORP}:a`, `hangarDrops\u001f${CORP}:b`, `hangarDrops\u001f${OTHER_CORP}:a`].sort());
  assert.deepEqual(sqliteStore.assembleFromRows(HANGAR_DROPS_TABLE, rows), stored);
  // A strict repository of another domain may not write it.
  const engine = require(path.join(src, "modApi"));
  const foreign = engine.tableRepository.createTableRepository("service:contracts", { strict: true });
  assert.throws(() => foreign.write(HANGAR_DROPS_TABLE, "/hangarDrops/1:x", { atMs: 1 }));
});
