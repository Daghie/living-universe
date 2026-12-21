"use strict";

require("./helpers/testEnv")();

// Members never buy ships: a member that needs one places a ship order, the
// corp builds the kit, and the member takes and fits it
// (playerCorporations/playerCorpMemberShips, playerCorporations/ships/kitTaker).

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMemberShips, HULL_SOURCE_ISSUED, HULL_SOURCE_PURCHASED, HULL_SOURCE_CORP } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { createKitTaker } = require("../src/_secondary/playerCorporations/ships/kitTaker");

const CORP = 98000001;
const STATION = 60003760;
const STATION_B_KIT = 60008888;
const CHAR = 2129000110;
const FIT = { fittingID: 7, name: "[Auto Corp] Combat 1" };
const RUNGS = [
  { index: 0, rungID: "combat_1", label: "Combat 1", hullTypeID: 603, hullName: "Merlin", requirements: [], fit: FIT, closed: null,
    modules: [{ typeID: 3001, quantity: 2 }], charges: [{ typeID: 210, moduleTypeIDs: [3001], quantityPerModule: 40 }] },
  { index: 1, rungID: "combat_2", label: "Combat 2", hullTypeID: 621, hullName: "Caracal", requirements: [[3330, 3]],
    fit: { fittingID: 8, name: "[Auto Corp] Combat 2" }, closed: null, modules: [], charges: [] },
];

// By default the member flies the Merlin only (the Caracal needs a skill).
function setup({ member = {}, ready = false, takeKit = null, returnShip = null, hullBusy = null, extra = {}, skillsMet = (requirements) => requirements.length === 0 } = {}) {
  const rows = new Map();
  rows.set(CHAR, {
    characterID: CHAR, corporationID: CORP, careerRole: "combat", state: "active",
    homeStationID: STATION, homeSystemID: 30000142, hangar: [], ...member,
  });
  const posts = [];
  const destroyed = [];
  const published = [];
  const ships = createMemberShips({
    store: {
      getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
      saveMember: (row) => {
        rows.set(row.characterID, JSON.parse(JSON.stringify(row)));
        return { success: true };
      },
    },
    ladders: { getLadder: () => RUNGS, listCareers: () => ["combat"] },
    training: { requirementsMet: (skills, requirements) => skillsMet(requirements), itemRequirements: () => [] },
    wallets: {
      getBalance: () => 0,
      post: (entry) => {
        posts.push(entry);
        return { success: true, data: { balance: entry.amount } };
      },
    },
    home: {
      resolve: () => ({ corporationID: CORP, stationID: STATION, solarSystemID: 30000142, office: { officeID: 264 } }),
      destroyIssuedHull: (ownerID, itemID) => {
        destroyed.push([ownerID, itemID]);
        return { success: true };
      },
      returnHull: () => ({ success: true }),
      moveIssuedHull: () => ({ success: true }),
    },
    projectSkills: (row) => row.skills || {},
    publish: (row) => published.push(row.characterID),
    DeadlineQueue,
    orderStatus: () => (typeof ready === "function" ? ready() : { ready, status: ready ? "ready" : "short", reason: ready ? null : "2 materials are short" }),
    takeKit,
    returnShip,
    ...(hullBusy ? { hullBusy } : {}),
    now: () => 5_000,
    ...extra,
  });
  return { ships, rows, posts, destroyed, published };
}

test("a member with no ship places a starter order, and a refund closes a market purchase left half done", async () => {
  const { ships, rows, posts } = setup({
    member: { pendingPurchase: { key: `pcm-hull:${CHAR}:2`, name: "Merlin", price: 400_000 } },
  });
  const result = await ships.reviewShip(CHAR);
  assert.equal(result.success, true);
  const row = rows.get(CHAR);
  assert.equal(row.pendingPurchase, null);
  assert.deepEqual(posts, [{ characterID: CHAR, key: `pcm-hull:${CHAR}:2:refund`, amount: 400_000,
    reason: "Refund: no Merlin came from the market" }]);
  assert.deepEqual(row.shipOrder, { kind: "starter", rungID: "combat_1", hullTypeID: 603, hullName: "Merlin", placedAtMs: 5_000 });
  // Reviewing again keeps the same order and refunds nothing more.
  await ships.reviewShip(CHAR);
  assert.equal(posts.length, 1);
  assert.equal(rows.get(CHAR).shipOrder.placedAtMs, 5_000);
  const described = ships.describe(rows.get(CHAR));
  assert.equal(described.shipOrder.name, "Merlin");
  assert.equal(described.shipOrder.ready, false);
  assert.equal(described.shipOrder.reason, "2 materials are short");
  assert.equal(described.pendingPurchase, undefined);
});

test("a member away from home keeps its order and takes nothing", async () => {
  let took = 0;
  const { ships, rows } = setup({
    member: { movement: { kind: "relocating", arrivesAtMs: 99_000, toStationID: STATION } },
    ready: true,
    takeKit: async () => {
      took += 1;
      return { success: true, data: {} };
    },
  });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder ?? null, null);
  assert.equal(took, 0);
});

test("once the kit is in stock the member takes and fits it: a real ship it owns becomes its active ship", async () => {
  const taken = [];
  const { ships, rows } = setup({
    member: { lossCount: 1, lastLoss: { typeID: 603 } },
    ready: true,
    takeKit: async (member, order) => {
      taken.push([member.characterID, order.hullTypeID, order.kind]);
      return { success: true, data: { itemID: 1_000_001, typeID: 603, name: "Merlin" } };
    },
  });
  const result = await ships.reviewShip(CHAR);
  assert.equal(result.success, true);
  assert.equal(result.data.taken, true);
  assert.deepEqual(taken, [[CHAR, 603, "replacement"]]);
  const row = rows.get(CHAR);
  assert.equal(row.shipOrder, null);
  assert.equal(row.hangar.length, 1);
  assert.equal(row.hangar[0].source, HULL_SOURCE_ISSUED);
  assert.equal(row.hangar[0].itemID, 1_000_001);
  assert.equal(row.activeHullID, row.hangar[0].hullID);
});

test("a kit that cannot be taken leaves the order open", async () => {
  const { ships, rows } = setup({ ready: true, takeKit: async () => ({ success: false, errorMsg: "PLAYER_CORP_KIT_NOT_TAKEN" }) });
  const result = await ships.reviewShip(CHAR);
  assert.equal(result.success, false);
  assert.equal(rows.get(CHAR).shipOrder.hullTypeID, 603);
  assert.equal(rows.get(CHAR).hangar.length, 0);
});

// Corp economy step 3b (E6a): of equal old real ships the one flown stays as
// the backup, even when another is newer (decided 2026-11-21).
test("an upgrade order replaces the ship; another real ship goes back to the corp, the flown one stays as the backup, a virtual one stays", async () => {
  const returned = [];
  const { ships, rows } = setup({
    member: {
      hangar: [
        { hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001, acquiredAtMs: 1 },
        { hullID: `${CHAR}-2`, typeID: 603, name: "Merlin", source: HULL_SOURCE_PURCHASED },
        { hullID: `${CHAR}-3`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_003, acquiredAtMs: 3 },
      ],
      activeHullID: `${CHAR}-1`,
      nextHullSerial: 4,
    },
    ready: true,
    skillsMet: () => true,
    takeKit: async () => ({ success: true, data: { itemID: 1_000_050, typeID: 621, name: "Caracal" } }),
    returnShip: async (member, hull) => {
      returned.push(hull.itemID);
      return { success: true };
    },
  });
  await ships.reviewShip(CHAR);
  const row = rows.get(CHAR);
  assert.deepEqual(returned, [1_000_003]);
  assert.deepEqual(row.hangar.map((hull) => [hull.typeID, hull.source, hull.itemID || null]),
    [[603, HULL_SOURCE_ISSUED, 1_000_001], [603, HULL_SOURCE_PURCHASED, null], [621, HULL_SOURCE_ISSUED, 1_000_050]]);
  assert.equal(row.hangar.find((hull) => hull.hullID === row.activeHullID).typeID, 621);
  assert.deepEqual(ships.describe(row).hangar.filter((hull) => hull.backup).map((hull) => hull.itemID), [1_000_001]);
});

test("a relocation written while an upgrade's old ship goes back is kept", async () => {
  let rowsRef = null;
  const movement = { kind: "relocating", fromStationID: STATION, fromSystemID: 30000142, toStationID: 60000001, toSystemID: 30000001, startedAtMs: 5_000, arrivesAtMs: 9_000 };
  const { ships, rows } = setup({
    member: {
      // The Merlin it does not fly goes back; the flown one stays as the backup (corp economy step 3b).
      hangar: [
        { hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001, acquiredAtMs: 1 },
        { hullID: `${CHAR}-2`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_002, acquiredAtMs: 2 },
      ],
      activeHullID: `${CHAR}-1`,
      nextHullSerial: 3,
    },
    ready: true,
    skillsMet: () => true,
    takeKit: async () => ({ success: true, data: { itemID: 1_000_050, typeID: 621, name: "Caracal" } }),
    returnShip: async () => {
      // The corp is placed again meanwhile (relocateCorp) and the member sets off.
      rowsRef.set(CHAR, { ...rowsRef.get(CHAR), movement, updatedAtMs: 5_000 });
      return { success: true };
    },
  });
  rowsRef = rows;
  await ships.reviewShip(CHAR);
  const row = rows.get(CHAR);
  assert.deepEqual(row.movement, movement, "the relocation is not undone");
  assert.equal(row.hangar.find((hull) => hull.hullID === row.activeHullID).typeID, 621);
});

test("an upgrade keeps the ship a courier flies: it is not returned and stays the active ship", async () => {
  const returned = [];
  const busy = new Set([`${CHAR}-1`]);
  const { ships, rows } = setup({
    member: {
      hangar: [{ hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001 }],
      activeHullID: `${CHAR}-1`,
      nextHullSerial: 2,
    },
    ready: true,
    skillsMet: () => true,
    takeKit: async () => ({ success: true, data: { itemID: 1_000_050, typeID: 621, name: "Caracal" } }),
    returnShip: async (member, hull) => {
      returned.push(hull.itemID);
      return { success: true };
    },
    hullBusy: (characterID, hullID) => characterID === CHAR && busy.has(hullID),
  });
  await ships.reviewShip(CHAR);
  const row = rows.get(CHAR);
  assert.deepEqual(returned, []);
  assert.deepEqual(row.hangar.map((hull) => hull.typeID), [603, 621]);
  assert.equal(row.activeHullID, `${CHAR}-1`);
});

test("an upgrade waits for the skills", async () => {
  const { ships, rows } = setup({
    member: { hangar: [{ hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1 }], activeHullID: `${CHAR}-1` },
    skillsMet: (requirements) => requirements.length === 0,
  });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder ?? null, null);
  assert.equal(ships.describe(rows.get(CHAR)).nextShip.reason, "NOT_TRAINED");
});

test("losing a real ship removes the item the member owns; the next review orders a replacement", async () => {
  const { ships, rows, destroyed } = setup({
    member: { hangar: [{ hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001 }], activeHullID: `${CHAR}-1` },
  });
  const lost = ships.recordLoss(rows.get(CHAR), { solarSystemID: 30000142 });
  assert.equal(lost.success, true);
  assert.deepEqual(destroyed, [[CHAR, 1_000_001]]);
  assert.equal(rows.get(CHAR).shipOrder, null);
  // Back home: a replacement.
  rows.set(CHAR, { ...rows.get(CHAR), movement: null });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder.kind, "replacement");
});

test("losing a branch's second ship by its item loses that ship and keeps the active one", () => {
  const { ships, rows, destroyed } = setup({
    member: {
      hangar: [
        { hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001 },
        { hullID: `${CHAR}-2`, typeID: 606, name: "Salvager", source: HULL_SOURCE_ISSUED, itemID: 1_000_002, branchID: "salvage" },
      ],
      activeHullID: `${CHAR}-1`,
    },
  });
  const lost = ships.recordLoss(rows.get(CHAR), { solarSystemID: 30000142, hullItemID: 1_000_002 });
  assert.equal(lost.success, true);
  assert.equal(lost.data.hull.itemID, 1_000_002);
  assert.deepEqual(destroyed, [[CHAR, 1_000_002]]);
  const after = rows.get(CHAR);
  assert.equal(after.activeHullID, `${CHAR}-1`);
  assert.deepEqual(after.hangar.map((hull) => hull.itemID), [1_000_001]);
  assert.equal(after.lastLoss.typeID, 606);
});

test("a named hull the member does not have is refused, and nothing is destroyed", () => {
  const { ships, rows, destroyed } = setup({
    member: { hangar: [{ hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001 }], activeHullID: `${CHAR}-1` },
  });
  const lost = ships.recordLoss(rows.get(CHAR), { solarSystemID: 30000142, hullItemID: 1_000_999 });
  assert.equal(lost.success, false);
  assert.equal(lost.errorMsg, "PLAYER_CORP_MEMBER_NO_SHIP");
  assert.deepEqual(destroyed, []);
  assert.equal(rows.get(CHAR).activeHullID, `${CHAR}-1`);
});

test("a kicked member's real ships are listed for return", () => {
  const { ships, rows } = setup({
    member: { hangar: [{ hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001 }], activeHullID: `${CHAR}-1` },
    returnShip: async () => ({ success: true }),
  });
  const result = ships.returnAllIssuedHulls(rows.get(CHAR));
  assert.deepEqual(result.returning.map((hull) => hull.itemID), [1_000_001]);
  assert.deepEqual(result.member.hangar, []);
  assert.equal(result.member.activeHullID, null);
});

// ---- kitTaker against a fake raw ----

// moduleCapacity: how many charges a module holds; raw loads no more.
// cargoCapacity: units the cargo hold takes; raw refuses more with a
// UserError (NotEnoughCargoSpace), not a partial move.
function fakeRaw({ moduleCapacity = Infinity, cargoCapacity = Infinity } = {}) {
  let nextID = 5_000_000;
  const items = new Map();
  const add = (item) => {
    items.set(item.itemID, { singleton: 0, ...item });
    return item.itemID;
  };
  const calls = [];
  const itemStore = {
    listContainerItems: (ownerID, locationID, flagID) => [...items.values()].filter((item) =>
      item.locationID === locationID && (ownerID === null || item.ownerID === ownerID) && (flagID === null || item.flagID === flagID)),
    findItemById: (id) => items.get(id) || null,
    assembleInventoryItem: (id) => {
      const item = items.get(id);
      // raw (itemStore.js:8175): from a stack, the assembled hull is a new item.
      if (item.stacksize > 1) {
        item.stacksize -= 1;
        const assembledID = add({ ...item, itemID: nextID++, stacksize: 1, singleton: 1 });
        return { success: true, data: { assembledItem: { ...items.get(assembledID) } } };
      }
      item.singleton = 1;
      return { success: true, data: { assembledItem: { ...item } } };
    },
    transferItemToOwnerLocation: (id, ownerID, locationID, flagID) => {
      Object.assign(items.get(id), { ownerID, locationID, flagID });
      return { success: true };
    },
  };
  const bound = new Map();
  const invbroker = {
    callMethod(method, args, session, kwargs) {
      calls.push([method, session.currentBoundObjectID, args, kwargs]);
      if (method === "GetInventoryFromId") {
        const oid = `oid:${args[0]}`;
        bound.set(oid, args[0]);
        return { value: { value: [oid] } };
      }
      if (method === "Add") {
        const destination = bound.get(session.currentBoundObjectID);
        const [itemID] = args;
        const item = items.get(itemID);
        if (!item) return null;
        const loadingModule = destination !== 264 && destination !== STATION && ![5, 87, 158].includes(kwargs.flag);
        const qty = loadingModule ? Math.min(kwargs.qty || 1, moduleCapacity) : (kwargs.qty || 1);
        if (destination !== 264 && destination !== STATION && kwargs.flag === 5) {
          const used = [...items.values()].filter((entry) => entry.locationID === destination && entry.flagID === 5)
            .reduce((sum, entry) => sum + (entry.singleton ? 1 : entry.stacksize), 0);
          if (used + qty > cargoCapacity) throw new Error("NotEnoughCargoSpace");
        }
        const owner = destination === 264 ? CORP : session.characterID;
        if (qty < (item.singleton ? 1 : item.stacksize)) {
          item.stacksize -= qty;
          return add({ ...item, itemID: nextID++, stacksize: qty, ownerID: owner, locationID: destination, flagID: kwargs.flag });
        }
        Object.assign(item, { ownerID: owner, locationID: destination, flagID: kwargs.flag });
        return itemID;
      }
      if (method === "StackAll") {
        // raw: stackable rows (singleton 0) of one type, owner and flag merge into the lowest itemID.
        const locationID = bound.get(session.currentBoundObjectID);
        const flag = args[0];
        const groups = new Map();
        for (const item of [...items.values()].sort((a, b) => a.itemID - b.itemID)) {
          if (item.locationID !== locationID || item.flagID !== flag || item.singleton) continue;
          const key = `${item.typeID}:${item.ownerID}`;
          const into = groups.get(key);
          if (!into) { groups.set(key, item); continue; }
          into.stacksize += item.stacksize;
          items.delete(item.itemID);
        }
        return null;
      }
      if (method === "StripFitting") {
        const shipID = bound.get(session.currentBoundObjectID);
        for (const item of items.values()) {
          // raw leaves rigs (flags 92-99) on the ship.
          if (item.locationID === shipID && !(item.flagID >= 92 && item.flagID <= 99)) Object.assign(item, { locationID: STATION, flagID: 4 });
        }
        return true;
      }
      if (method === "FitFitting") {
        const [shipID, , itemsByType, , layout] = args;
        for (const [flag, typeID] of Object.entries(layout.modulesByFlag)) {
          const pick = (itemsByType[typeID] || []).map((id) => items.get(id))
            .find((item) => item && item.locationID === STATION && item.stacksize > 0);
          if (!pick) continue;
          if ([...items.values()].some((item) => item.locationID === shipID && item.flagID === Number(flag))) continue;
          if (pick.stacksize > 1) {
            pick.stacksize -= 1;
            add({ ...pick, itemID: nextID++, stacksize: 1, locationID: shipID, flagID: Number(flag), singleton: 1 });
          } else {
            Object.assign(pick, { locationID: shipID, flagID: Number(flag), singleton: 1 });
          }
        }
        return [];
      }
      return null;
    },
  };
  // raw reads only a marshal dict {type: "dict", entries: [[stationID, [[itemID, stationID]]]]}.
  const repackagingSvc = {
    callMethod(method, args, session, kwargs) {
      calls.push([method, null, args, kwargs]);
      const request = args[0];
      if (!(request && request.type === "dict" && Array.isArray(request.entries))) return null;
      for (const [, pairs] of request.entries) {
        for (const [itemID] of pairs) {
          const item = items.get(itemID);
          if (item) Object.assign(item, { singleton: 0, stacksize: 1 });
        }
      }
      return null;
    },
  };
  return { items, add, calls, itemStore, invbroker, repackagingSvc };
}

function kitTakerFor(raw, overrides = {}) {
  return createKitTaker({
    standIn: {
      rolesFor: () => 1n,
      sessionFor: (characterID) => ({ success: true, data: { session: { characterID, currentBoundObjectID: null } } }),
    },
    services: () => ({ lookup: (name) => ({ invbroker: raw.invbroker, repackagingSvc: raw.repackagingSvc })[name] || null }),
    itemStore: () => raw.itemStore,
    getOffice: () => ({ officeID: 264, stationID: STATION }),
    getRung: () => RUNGS[0],
    getFitting: () => ({ fittingID: 7, fitData: [[3001, 27, 1], [3001, 28, 1], [210, 5, 80]] }),
    assetsFlag: () => 117,
    consumablesFlag: () => 118,
    ...overrides,
  });
}

test("the kit taker takes the hull, modules and charges through invbroker, fits and loads them", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 5 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000 });
  const taker = kitTakerFor(raw);
  const result = await taker.takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data.itemID, 101);
  const hull = raw.items.get(101);
  assert.deepEqual([hull.ownerID, hull.locationID, hull.flagID], [CHAR, STATION, 4]);
  const fitted = [...raw.items.values()].filter((item) => item.locationID === 101 && item.typeID === 3001);
  assert.deepEqual(fitted.map((item) => item.flagID).sort(), [27, 28]);
  // The corp kept the rest of its stacks.
  assert.equal(raw.items.get(102).stacksize, 3);
  assert.equal(raw.items.get(103).stacksize, 920);
  // Charges were loaded onto each launcher's flag, 40 each.
  const loads = raw.calls.filter(([method, oid, args, kw]) => method === "Add" && oid === "oid:101").map(([, , , kw]) => [kw.flag, kw.qty]);
  assert.deepEqual(loads.sort(), [[27, 40], [28, 40]]);
  // Corp economy step 3a: what the ship carries now, for its price.
  assert.deepEqual(result.data.contents.sort((a, b) => a[0] - b[0]), [[210, 80], [3001, 2]]);
});

test("the kit taker refuses before anything moves when a module is missing", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 1 });
  const result = await kitTakerFor(raw).takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603 });
  assert.equal(result.errorMsg, "PLAYER_CORP_KIT_NOT_IN_STOCK");
  assert.equal(raw.calls.filter(([method]) => method === "Add").length, 0);
});

test("a module the CEO keeps in division 5 is never taken; the same module in Assets is", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 119, stacksize: 2 }); // the CEO's
  const taker = kitTakerFor(raw);
  const member = { characterID: CHAR, corporationID: CORP };
  assert.match(taker.kitAvailable(member, { hullTypeID: 603 }), /type 3001 \(2 short\)/);
  const refused = await taker.takeKit(member, { hullTypeID: 603 });
  assert.equal(refused.errorMsg, "PLAYER_CORP_KIT_NOT_IN_STOCK");
  assert.equal(raw.items.get(102).ownerID, CORP, "the CEO's modules stay");
  // The corp built the modules: they land in Assets and the kit completes.
  raw.add({ itemID: 104, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 2 });
  const taken = await taker.takeKit(member, { hullTypeID: 603 });
  assert.equal(taken.success, true, JSON.stringify(taken));
  assert.deepEqual([raw.items.get(102).ownerID, raw.items.get(102).stacksize], [CORP, 2], "still untouched");
});

test("an interrupted take resumes with what the member already owns at the HQ", async () => {
  const raw = fakeRaw();
  // The hull already moved before a restart; the modules did not.
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 2 });
  const result = await kitTakerFor(raw).takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603 });
  assert.equal(result.success, true);
  assert.equal(result.data.itemID, 101);
  const hullMoves = raw.calls.filter(([method, , args]) => method === "Add" && args[0] === 101);
  assert.equal(hullMoves.length, 0);
});

test("a take a restart cut off after the fit is not taken again: no second set of modules from the corp", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 5 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000 });
  const member = { characterID: CHAR, corporationID: CORP };
  const first = await kitTakerFor(raw).takeKit(member, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(first.success, true);
  // Killed before the member row closing the order was saved: the order is taken again.
  const callsBefore = raw.calls.filter(([method]) => method === "Add").length;
  const again = await kitTakerFor(raw).takeKit(member, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(again.success, true, JSON.stringify(again));
  assert.equal(again.data.itemID, 101, "the fitted ship is the kit");
  assert.equal(raw.calls.filter(([method]) => method === "Add").length, callsBefore, "nothing moves");
  assert.equal(raw.items.get(102).stacksize, 3, "the corp keeps its modules");
  assert.equal(raw.items.get(103).stacksize, 920, "and its charges");
});

// LU's restart recovery (finishedTake) with corp economy step 3a: the recovered take carries what a
// whole take does (station, contents, what the member owned), so the kit is priced the same; with no
// pin the take began before kits were bought, and the ship counts as the member's own (never charged).
test("a take a restart cut off after the fit answers the kit's contents and the pinned snapshot, so its price is the same", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 5 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000 });
  const member = { characterID: CHAR, corporationID: CORP };
  const pins = [];
  const order = { hullTypeID: 603, hullName: "Merlin" };
  const first = await kitTakerFor(raw).takeKit(member, order, { pinOwned: (stationID, lines) => { pins.push([stationID, lines]); return true; } });
  assert.equal(first.success, true);
  assert.deepEqual(pins, [[STATION, []]], "nothing owned before");
  const pinned = { ...order, owned: { [STATION]: [] } };
  const again = await kitTakerFor(raw).takeKit(member, pinned, { pinOwned: () => assert.fail("pinned already") });
  assert.equal(again.data.itemID, 101);
  assert.deepEqual([again.data.stationID, again.data.owned], [STATION, []]);
  assert.deepEqual(again.data.contents.sort((a, b) => a[0] - b[0]), first.data.contents.sort((a, b) => a[0] - b[0]));
  // An order whose take began before kits were bought has no pin: everything counts as owned.
  const old = await kitTakerFor(raw).takeKit(member, order);
  assert.deepEqual(old.data.owned.sort((a, b) => a[0] - b[0]), [[210, 80], [603, 1], [3001, 2]]);
});

test("a departed member's ship and what is fitted go back to Assets by owner transfer", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 110, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 27, singleton: 1 });
  const taker = createKitTaker({
    standIn: { rolesFor: () => 1n, sessionFor: () => ({ success: false, errorMsg: "STANDIN_NOT_A_MEMBER" }) },
    services: () => ({ lookup: () => raw.invbroker }),
    itemStore: () => raw.itemStore,
    getOffice: () => ({ officeID: 264, stationID: STATION }),
    getRung: () => RUNGS[0],
    getFitting: () => null,
    assetsFlag: () => 117,
  });
  const result = await taker.returnShip({ characterID: CHAR, corporationID: CORP }, { itemID: 101 });
  assert.equal(result.success, true);
  for (const id of [101, 110]) {
    const item = raw.items.get(id);
    assert.deepEqual([item.ownerID, item.locationID, item.flagID], [CORP, 264, 117]);
  }
});

test("a departed member's ship at a station without a corp office still goes back, to the hub office", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION_B, flagID: 4, singleton: 1, categoryID: 6 });
  const taker = createKitTaker({
    standIn: { rolesFor: () => 1n, sessionFor: () => ({ success: false, errorMsg: "STANDIN_NOT_A_MEMBER" }) },
    services: () => ({ lookup: () => raw.invbroker }),
    itemStore: () => raw.itemStore,
    getHubOffice: () => ({ officeID: 264, stationID: STATION }),
    getOfficeAt: () => null,
    getRung: () => RUNGS[0],
    getFitting: () => null,
    assetsFlag: () => 117,
  });
  const result = await taker.returnShip({ characterID: CHAR, corporationID: CORP }, { itemID: 101 });
  assert.equal(result.success, true, JSON.stringify(result));
  const item = raw.items.get(101);
  assert.deepEqual([item.ownerID, item.locationID, item.flagID], [CORP, 264, 117]);
});

test("charges a module cannot hold ride in the cargo hold; what the hold cannot take goes back to Consumables", async () => {
  const raw = fakeRaw({ moduleCapacity: 30 });
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 2 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000 });
  // The member's own things stay its own.
  raw.add({ itemID: 104, typeID: 900, ownerID: CHAR, locationID: STATION, flagID: 4, stacksize: 7 });
  const result = await kitTakerFor(raw).takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(result.success, true, JSON.stringify(result));
  const loaded = [...raw.items.values()].filter((item) => item.locationID === 101 && item.typeID === 210);
  assert.deepEqual(loaded.map((item) => [item.flagID, item.stacksize]).sort((a, b) => a[0] - b[0]), [[5, 20], [27, 30], [28, 30]]);
  const corpCharges = [...raw.items.values()].filter((item) => item.typeID === 210 && item.ownerID === CORP);
  assert.equal(corpCharges.reduce((sum, item) => sum + item.stacksize, 0), 920);
  assert.ok(corpCharges.every((item) => item.locationID === 264 && item.flagID === 118));
  assert.equal([...raw.items.values()].filter((item) => item.ownerID === CHAR && item.locationID === STATION && item.typeID === 210).length, 0);
  assert.equal(raw.items.get(104).ownerID, CHAR);
});

// Step 11a: with two or more offices a kit is taken at the office where it is.
test("the kit taker takes a kit at the office holding its hull, the hub's on a tie, and asks the session for that station", async () => {
  const raw = fakeRaw();
  const OFFICE_B = { officeID: 364, stationID: STATION_B_KIT };
  raw.add({ itemID: 201, typeID: 603, ownerID: CORP, locationID: 364, flagID: 117, stacksize: 1, categoryID: 6 });
  raw.add({ itemID: 202, typeID: 3001, ownerID: CORP, locationID: 364, flagID: 117, stacksize: 2 });
  const asked = [];
  const taker = kitTakerFor(raw, {
    getHubOffice: () => ({ officeID: 264, stationID: STATION }),
    getOffices: () => [{ officeID: 264, stationID: STATION }, OFFICE_B],
    standIn: { rolesFor: () => 1n, sessionFor: (characterID, options) => { asked.push(options.stationID); return { success: false, errorMsg: "STOP" }; } },
  });
  const member = { characterID: CHAR, corporationID: CORP };
  assert.equal(taker.kitOfficeOf(member, { hullTypeID: 603 }).stationID, STATION_B_KIT, "the hull and the modules are at B");
  const result = await taker.takeKit(member, { hullTypeID: 603 });
  assert.equal(result.errorMsg, "STOP");
  assert.deepEqual(asked, [STATION_B_KIT], "the session is docked at the kit's station");
  // The whole kit at both offices: the hub keeps it.
  raw.add({ itemID: 203, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 1, categoryID: 6 });
  raw.add({ itemID: 204, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 2 });
  assert.equal(taker.kitOfficeOf(member, { hullTypeID: 603 }).stationID, STATION);
  // The hull only at A, the modules at B: no office has it all; the one with the hull and most of the kit wins, never one without the hull.
  raw.items.delete(201);
  raw.items.delete(204);
  raw.items.delete(203);
  raw.add({ itemID: 205, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 1, categoryID: 6 });
  assert.equal(taker.kitOfficeOf(member, { hullTypeID: 603 }).stationID, STATION, "only A has a hull");
  // With one office, or no office list, the hub is used as before.
  const single = kitTakerFor(raw, { getHubOffice: () => ({ officeID: 264, stationID: STATION }), getOffices: () => [{ officeID: 264, stationID: STATION }] });
  assert.equal(single.kitOfficeOf(member, { hullTypeID: 603 }).stationID, STATION);
  const legacy = kitTakerFor(raw);
  assert.equal(legacy.kitOfficeOf(member, { hullTypeID: 603 }).stationID, STATION);
});

test("a refit is made at the office holding most of its modules", () => {
  const raw = fakeRaw();
  raw.add({ itemID: 202, typeID: 3001, ownerID: CORP, locationID: 364, flagID: 117, stacksize: 2 });
  const taker = kitTakerFor(raw, {
    getHubOffice: () => ({ officeID: 264, stationID: STATION }),
    getOffices: () => [{ officeID: 264, stationID: STATION }, { officeID: 364, stationID: STATION_B_KIT }],
  });
  const member = { characterID: CHAR, corporationID: CORP };
  assert.equal(taker.kitOfficeOf(member, { kind: "refit", hullTypeID: 603, hullID: "h" }).stationID, STATION_B_KIT);
  assert.equal(taker.kitOfficeOf(member, { hullTypeID: 603 }).stationID, STATION, "a new ship needs its hull: none anywhere, so the hub");
});

test("a hull from a packaged stack is assembled into a new item and that item is fitted", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 2, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 2 });
  const result = await kitTakerFor(raw).takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(result.success, true, JSON.stringify(result));
  const shipID = result.data.itemID;
  assert.notEqual(shipID, 101);
  assert.equal(raw.items.get(shipID).singleton, 1);
  assert.deepEqual([...raw.items.values()].filter((item) => item.locationID === shipID).map((item) => item.flagID).sort(), [27, 28]);
});

test("an upgrade's old ship is stripped, repackaged with its modules through a marshal dict, and handed to Assets", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 110, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 27, singleton: 1 });
  raw.add({ itemID: 111, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 28, singleton: 1 });
  raw.add({ itemID: 120, typeID: 210, ownerID: CHAR, locationID: 101, flagID: 27, stacksize: 30, categoryID: 8 });
  // The corp's own stacks the returned items fold into.
  raw.add({ itemID: 90, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 4 });
  raw.add({ itemID: 91, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 500, categoryID: 8 });
  // Already in the hangar before: not the ship's, stays the member's.
  raw.add({ itemID: 130, typeID: 900, ownerID: CHAR, locationID: STATION, flagID: 4, stacksize: 5 });
  const result = await kitTakerFor(raw).returnShip({ characterID: CHAR, corporationID: CORP }, { itemID: 101 });
  assert.equal(result.success, true, JSON.stringify(result));
  const repackage = raw.calls.find(([method]) => method === "RepackageItems");
  assert.deepEqual(repackage[2][0].entries[0][1].map(([id]) => id).sort(), [101, 110, 111]);
  const hull = raw.items.get(101);
  assert.deepEqual([hull.ownerID, hull.locationID, hull.flagID, hull.singleton], [CORP, 264, 117, 0]);
  // Modules merged into the corp's Assets stack, charges into its Consumables stack.
  assert.equal(raw.items.get(90).stacksize, 6);
  assert.equal(raw.items.has(110) || raw.items.has(111), false);
  assert.equal(raw.items.get(91).stacksize, 530);
  assert.equal(raw.items.has(120), false);
  assert.equal(raw.items.get(130).ownerID, CHAR);
});

// ---- ladders from names, phase 4: step rank and refit ----

const STEP_RUNGS = [
  { index: 0, rungID: "combat_1", label: "Combat 1", hullTypeID: 603, hullName: "Merlin", requirements: [], closed: null,
    fit: { fittingID: 7, name: "[Auto Corp] Combat 1" }, modules: [{ typeID: 3001, quantity: 2 }], charges: [] },
  { index: 1, rungID: "combat_2", label: "Combat 2", hullTypeID: 603, hullName: "Merlin", requirements: [], closed: null,
    fit: { fittingID: 7, name: "[Auto Corp] Combat 1" }, inheritedFit: true, modules: [{ typeID: 3001, quantity: 2 }], charges: [] },
  { index: 2, rungID: "combat_3", label: "Combat 3", hullTypeID: 603, hullName: "Merlin", requirements: [], closed: null,
    fit: { fittingID: 9, name: "[Auto Corp] Combat 3" }, modules: [{ typeID: 3001, quantity: 1 }, { typeID: 3002, quantity: 1 }], charges: [] },
];

function stepSetup({ hull, takeKit = null, returnShip = null, canUpgrade = undefined, purchases = undefined } = {}) {
  const rows = new Map();
  rows.set(CHAR, {
    characterID: CHAR, corporationID: CORP, careerRole: "combat", state: "active",
    homeStationID: STATION, homeSystemID: 30000142, hangar: [hull], activeHullID: hull.hullID, nextHullSerial: 2,
  });
  const ships = createMemberShips({
    store: {
      getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
      saveMember: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    },
    ladders: { getLadder: () => STEP_RUNGS, listCareers: () => ["combat"], ...(canUpgrade ? { canUpgrade } : {}) },
    training: { requirementsMet: () => true, itemRequirements: () => [] },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: { resolve: () => ({ corporationID: CORP, stationID: STATION, solarSystemID: 30000142, office: { officeID: 264 } }) },
    projectSkills: () => ({}),
    publish: () => {},
    DeadlineQueue,
    orderStatus: () => ({ ready: true, status: "ready" }),
    takeKit,
    returnShip,
    ...(purchases ? { purchases } : {}),
    now: () => 5_000,
  });
  return { ships, rows };
}

test("a higher step on the same hull with the same fit only moves the ship up; with a new fit it is a refit order", async () => {
  const hull = { hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001, rungID: "combat_1" };
  const kits = [];
  const returned = [];
  const { ships, rows } = stepSetup({
    hull,
    takeKit: async (member, order) => {
      kits.push(order);
      return { success: true, data: { itemID: 1_000_001, typeID: 603, name: "Merlin", refit: true } };
    },
    returnShip: async (member, old) => { returned.push(old.itemID); return { success: true }; },
  });
  // Combat 2 keeps Combat 1's fit, Combat 3 has its own: a refit to Combat 3.
  const wanted = ships.wantedOrder(rows.get(CHAR));
  assert.equal(wanted.kind, "refit");
  assert.equal(wanted.rung.rungID, "combat_3");
  const result = await ships.reviewShip(CHAR);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(kits.length, 1);
  assert.deepEqual([kits[0].kind, kits[0].rungID, kits[0].hullID, kits[0].fromRungID],
    ["refit", "combat_3", `${CHAR}-1`, "combat_1"]);
  const row = rows.get(CHAR);
  // The same ship, now standing for Combat 3; nothing new, nothing returned.
  assert.deepEqual(row.hangar.map((entry) => [entry.hullID, entry.rungID]), [[`${CHAR}-1`, "combat_3"]]);
  assert.equal(row.shipOrder, null);
  assert.deepEqual(returned, []);
  assert.equal(ships.wantedOrder(row).reason, "NO_HULL_ABOVE");
});

test("the corp's new-ship gate does not block a refit of a ship the member owns", () => {
  const hull = { hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001, rungID: "combat_1" };
  // No spare Merlin kit in stock: the gate refuses every whole new ship.
  const { ships, rows } = stepSetup({ hull, canUpgrade: () => ({ allowed: false, reason: "CORP_CANNOT_SUPPLY", detail: "no blueprint for Merlin" }) });
  const wanted = ships.wantedOrder(rows.get(CHAR));
  assert.equal(wanted.kind, "refit");
  assert.equal(wanted.rung.rungID, "combat_3");
  // A virtual hull cannot be refitted: Combat 3 would be a new ship, which the
  // gate holds back; Combat 2 keeps the fit, so the ship only moves up to it.
  const virtual = stepSetup({ hull: { ...hull, itemID: undefined, source: "brought" },
    canUpgrade: () => ({ allowed: false, reason: "CORP_CANNOT_SUPPLY", detail: "no blueprint for Merlin" }) });
  const virtualWanted = virtual.ships.wantedOrder(virtual.rows.get(CHAR));
  assert.deepEqual([virtualWanted.kind, virtualWanted.rung.rungID], ["restep", "combat_2"]);
});

test("a ship already fitted for a step whose fit a higher step keeps moves up with no order", async () => {
  const hull = { hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001, rungID: "combat_1" };
  const { ships, rows } = stepSetup({ hull, takeKit: async () => { throw new Error("no kit for a restep"); } });
  // Combat 3 closed (no usable fit): Combat 2, on Combat 1's fit, is the top.
  const saved = STEP_RUNGS[2].closed;
  STEP_RUNGS[2].closed = { reason: "FIT_REFUSED", detail: "test" };
  try {
    await ships.reviewShip(CHAR);
  } finally {
    STEP_RUNGS[2].closed = saved;
  }
  const row = rows.get(CHAR);
  assert.equal(row.hangar[0].rungID, "combat_2");
  assert.equal(row.shipOrder ?? null, null);
});

test("a refit strips the ship, takes only the new modules from the corp, fits them, and hands the rest back", async () => {
  const raw = fakeRaw();
  // The member's Merlin carries two 3001s (the Combat 1 fit).
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 111, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 27, singleton: 1, stacksize: 1 });
  raw.add({ itemID: 112, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 28, singleton: 1, stacksize: 1 });
  // The corp has the Combat 3 fit's new module.
  raw.add({ itemID: 120, typeID: 3002, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 3 });
  const taker = createKitTaker({
    standIn: {
      rolesFor: () => 1n,
      sessionFor: (characterID) => ({ success: true, data: { session: { characterID, currentBoundObjectID: null } } }),
    },
    services: () => ({ lookup: (name) => ({ invbroker: raw.invbroker, repackagingSvc: raw.repackagingSvc })[name] || null }),
    itemStore: () => raw.itemStore,
    getOffice: () => ({ officeID: 264, stationID: STATION }),
    getRung: () => STEP_RUNGS[2],
    getFitting: () => ({ fittingID: 9, fitData: [[3001, 27, 1], [3002, 19, 1]] }),
    assetsFlag: () => 117,
    consumablesFlag: () => 118,
  });
  const member = { characterID: CHAR, corporationID: CORP, hangar: [{ hullID: `${CHAR}-1`, typeID: 603, itemID: 101 }] };
  const result = await taker.takeKit(member, { kind: "refit", hullID: `${CHAR}-1`, hullTypeID: 603, hullName: "Merlin", rungID: "combat_3" });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data.itemID, 101);
  const onShip = [...raw.items.values()].filter((item) => item.locationID === 101).map((item) => [item.typeID, item.flagID]).sort();
  assert.deepEqual(onShip, [[3001, 27], [3002, 19]]);
  // One new module came from the corp; the spare old 3001 went back to Assets, repackaged.
  assert.equal(raw.items.get(120).stacksize, 2);
  const spare = [...raw.items.values()].filter((item) => item.typeID === 3001 && item.locationID === 264);
  assert.equal(spare.length, 1);
  assert.deepEqual([spare[0].ownerID, spare[0].flagID, spare[0].singleton], [CORP, 117, 0]);
  assert.ok(raw.calls.some(([method]) => method === "StripFitting"));
  // Corp economy step 3a: what the ship carried before and carries now (a refit is charged the difference).
  assert.deepEqual(result.data.before, [[3001, 2]]);
  assert.deepEqual(result.data.contents.sort((a, b) => a[0] - b[0]), [[3001, 1], [3002, 1]]);
});

test("a refit keeps a rig the strip leaves on the ship and hands back what an earlier try left loose", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 111, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 27, singleton: 1, stacksize: 1 });
  raw.add({ itemID: 113, typeID: 3003, ownerID: CHAR, locationID: 101, flagID: 92, singleton: 1, stacksize: 1 });
  // Left loose by an earlier failed try: an old module and a second ship the member keeps.
  raw.add({ itemID: 115, typeID: 3004, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, stacksize: 1 });
  raw.add({ itemID: 116, typeID: 604, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 120, typeID: 3002, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 1 });
  const rung = { ...STEP_RUNGS[2], modules: [{ typeID: 3001, quantity: 1 }, { typeID: 3002, quantity: 1 }, { typeID: 3003, quantity: 1 }] };
  const taker = createKitTaker({
    standIn: { rolesFor: () => 1n, sessionFor: (characterID) => ({ success: true, data: { session: { characterID, currentBoundObjectID: null } } }) },
    services: () => ({ lookup: (name) => ({ invbroker: raw.invbroker, repackagingSvc: raw.repackagingSvc })[name] || null }),
    itemStore: () => raw.itemStore,
    getOffice: () => ({ officeID: 264, stationID: STATION }),
    getRung: () => rung,
    getFitting: () => ({ fittingID: 9, fitData: [[3001, 27, 1], [3002, 19, 1], [3003, 92, 1]] }),
    assetsFlag: () => 117,
    consumablesFlag: () => 118,
  });
  const member = { characterID: CHAR, corporationID: CORP, hangar: [{ hullID: `${CHAR}-1`, typeID: 603, itemID: 101 }, { hullID: `${CHAR}-2`, typeID: 604, itemID: 116 }] };
  const result = await taker.takeKit(member, { kind: "refit", hullID: `${CHAR}-1`, hullTypeID: 603, hullName: "Merlin", rungID: "combat_3" });
  assert.equal(result.success, true, JSON.stringify(result));
  const onShip = [...raw.items.values()].filter((item) => item.locationID === 101).map((item) => [item.typeID, item.flagID]).sort();
  assert.deepEqual(onShip, [[3001, 27], [3002, 19], [3003, 92]]);
  assert.equal(raw.items.get(113).locationID, 101);
  // The loose old module went to the corp; the second ship stayed.
  assert.ok([...raw.items.values()].some((item) => item.typeID === 3004 && item.locationID === 264 && item.ownerID === CORP));
  assert.equal(raw.items.get(116).locationID, STATION);
});

test("a refit refuses before anything moves when a new module is not in stock", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 111, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 27, singleton: 1 });
  const taker = createKitTaker({
    standIn: { rolesFor: () => 1n, sessionFor: (characterID) => ({ success: true, data: { session: { characterID, currentBoundObjectID: null } } }) },
    services: () => ({ lookup: (name) => ({ invbroker: raw.invbroker, repackagingSvc: raw.repackagingSvc })[name] || null }),
    itemStore: () => raw.itemStore,
    getOffice: () => ({ officeID: 264, stationID: STATION }),
    getRung: () => STEP_RUNGS[2],
    getFitting: () => ({ fittingID: 9, fitData: [[3001, 27, 1], [3002, 19, 1]] }),
    assetsFlag: () => 117,
  });
  const member = { characterID: CHAR, corporationID: CORP, hangar: [{ hullID: `${CHAR}-1`, typeID: 603, itemID: 101 }] };
  const result = await taker.takeKit(member, { kind: "refit", hullID: `${CHAR}-1`, hullTypeID: 603, rungID: "combat_3" });
  assert.equal(result.errorMsg, "PLAYER_CORP_KIT_NOT_IN_STOCK");
  assert.ok(!raw.calls.some(([method]) => method === "StripFitting"));
});

test("a member trained for a step whose fit won't online with its skills stays put and says why", async () => {
  const hull = { hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001, rungID: "combat_1" };
  const rows = new Map([[CHAR, { characterID: CHAR, corporationID: CORP, careerRole: "combat", state: "active",
    homeStationID: STATION, homeSystemID: 30000142, hangar: [hull], activeHullID: hull.hullID }]]);
  const ships = createMemberShips({
    store: { getMember: (id) => JSON.parse(JSON.stringify(rows.get(id))), saveMember: (row) => { rows.set(row.characterID, row); return { success: true }; } },
    ladders: {
      getLadder: () => STEP_RUNGS,
      listCareers: () => ["combat"],
      fitOnlines: (member, rung) => (rung.rungID === "combat_3" ? { ok: false, reason: "NOT_ENOUGH_CPU", detail: "CPU 130/125 tf" } : { ok: true }),
    },
    training: { requirementsMet: () => true, itemRequirements: () => [] },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: { resolve: () => ({ corporationID: CORP, stationID: STATION, solarSystemID: 30000142, office: { officeID: 264 } }) },
    projectSkills: () => ({}),
    publish: () => {},
    DeadlineQueue,
    now: () => 5_000,
  });
  // Combat 3's fit won't online: the ship moves up to Combat 2 (same fit) and no refit is ordered.
  const wanted = ships.wantedOrder(rows.get(CHAR));
  assert.equal(wanted.kind, "restep");
  assert.equal(wanted.rung.rungID, "combat_2");
  const moved = { ...rows.get(CHAR), hangar: [{ ...hull, rungID: "combat_2" }] };
  const after = ships.wantedOrder(moved);
  assert.equal(after.kind, null);
  assert.equal(after.reason, "FIT_WONT_ONLINE");
  assert.equal(after.next.detail, "CPU 130/125 tf");
});

// The fit's drone bay comes with the kit: the corp's drones go into the
// ship's drone bay (flag 87), and back to the corp with the ship.
const DRONE_RUNG = { ...RUNGS[0], drones: [{ typeID: 2488, quantity: 3 }] };

test("the kit taker loads the fit's drones into the drone bay", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 2 });
  raw.add({ itemID: 104, typeID: 2488, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 5 });
  const taker = kitTakerFor(raw, { getRung: () => DRONE_RUNG });
  const result = await taker.takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(result.success, true, JSON.stringify(result));
  const bay = [...raw.items.values()].filter((item) => item.locationID === 101 && item.flagID === 87);
  assert.deepEqual(bay.map((item) => [item.typeID, item.ownerID, item.stacksize]), [[2488, CHAR, 3]]);
  assert.equal(raw.items.get(104).stacksize, 2);
});

test("the kit taker refuses when the fit's drones are not in stock", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 2 });
  raw.add({ itemID: 104, typeID: 2488, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 2 });
  const result = await kitTakerFor(raw, { getRung: () => DRONE_RUNG }).takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603 });
  assert.equal(result.errorMsg, "PLAYER_CORP_KIT_NOT_IN_STOCK");
  assert.equal(raw.calls.filter(([method]) => method === "Add").length, 0);
});

test("a returned ship's drones go back to the corp with it", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 110, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 27, singleton: 1 });
  raw.add({ itemID: 111, typeID: 2488, ownerID: CHAR, locationID: 101, flagID: 87, stacksize: 3 });
  const result = await kitTakerFor(raw).returnShip({ characterID: CHAR, corporationID: CORP }, { itemID: 101 });
  assert.equal(result.success, true, JSON.stringify(result));
  const drones = [...raw.items.values()].filter((item) => item.typeID === 2488);
  assert.deepEqual(drones.map((item) => [item.ownerID, item.locationID, item.flagID, item.stacksize]), [[CORP, 264, 117, 3]]);
});

// Everything the saved fit carries in cargo comes with the kit (decided
// 2026-11-09): the cargo count of a charge is its loads and reloads (the
// client saves loaded charges into it), the rest rides in the cargo hold.
const CARGO_RUNG = {
  ...RUNGS[0],
  cargo: [{ typeID: 210, quantity: 200 }, { typeID: 28670, quantity: 2 }, { typeID: 3002, quantity: 1 }],
  fighters: [],
};

function stockForCargo(raw) {
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 2 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000, categoryID: 8 });
  raw.add({ itemID: 105, typeID: 28670, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 5, categoryID: 20, groupID: 303 });
  raw.add({ itemID: 106, typeID: 3002, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 1, categoryID: 7 });
}

test("the kit taker loads the modules and puts the rest of the fit's cargo in the cargo hold", async () => {
  const raw = fakeRaw({ moduleCapacity: 40 });
  stockForCargo(raw);
  const result = await kitTakerFor(raw, { getRung: () => CARGO_RUNG }).takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(result.success, true, JSON.stringify(result));
  const onShip = (typeID, flag) => [...raw.items.values()].filter((item) => item.locationID === 101 && item.typeID === typeID && item.flagID === flag)
    .reduce((sum, item) => sum + (item.singleton ? 1 : item.stacksize), 0);
  assert.equal(onShip(210, 27) + onShip(210, 28), 80);
  assert.equal(onShip(210, 5), 120);
  assert.equal(onShip(28670, 5), 2);
  assert.equal(onShip(3002, 5), 1);
  assert.equal(raw.items.get(103).stacksize, 800);
  assert.equal(raw.items.get(105).stacksize, 3);
  assert.deepEqual([...raw.items.values()].filter((item) => item.ownerID === CHAR && item.locationID === STATION).map((item) => item.itemID), [101]);
});

test("cargo the hold cannot take goes back: consumables to Consumables, a module to Assets", async () => {
  const raw = fakeRaw({ moduleCapacity: 40, cargoCapacity: 50 });
  stockForCargo(raw);
  const result = await kitTakerFor(raw, { getRung: () => CARGO_RUNG }).takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(result.success, true, JSON.stringify(result));
  const cargoUnits = [...raw.items.values()].filter((item) => item.locationID === 101 && item.flagID === 5)
    .reduce((sum, item) => sum + (item.singleton ? 1 : item.stacksize), 0);
  assert.equal(cargoUnits, 50);
  assert.deepEqual([...raw.items.values()].filter((item) => item.ownerID === CHAR && item.locationID === STATION).map((item) => item.itemID), [101]);
  const corp = (typeID) => [...raw.items.values()].filter((item) => item.ownerID === CORP && item.typeID === typeID);
  // 1000 - 80 loaded - 50 in cargo (ammo fills the hold first).
  assert.equal(corp(210).reduce((sum, item) => sum + item.stacksize, 0), 870);
  assert.ok(corp(210).every((item) => item.flagID === 118));
  assert.ok(corp(28670).every((item) => item.flagID === 118));
  assert.deepEqual(corp(3002).map((item) => item.flagID), [117]);
});

test("a returned ship's cargo goes back with it: a booster to Consumables", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 110, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 27, singleton: 1 });
  raw.add({ itemID: 112, typeID: 28670, ownerID: CHAR, locationID: 101, flagID: 5, stacksize: 2, categoryID: 20, groupID: 303 });
  raw.add({ itemID: 113, typeID: 210, ownerID: CHAR, locationID: 101, flagID: 5, stacksize: 120, categoryID: 8 });
  const result = await kitTakerFor(raw).returnShip({ characterID: CHAR, corporationID: CORP }, { itemID: 101 });
  assert.equal(result.success, true, JSON.stringify(result));
  for (const id of [112, 113]) {
    const item = raw.items.get(id);
    assert.deepEqual([item.ownerID, item.locationID, item.flagID], [CORP, 264, 118]);
  }
});

test("a charge two gun types fire is taken once and loads both", async () => {
  const raw = fakeRaw({ moduleCapacity: 40 });
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 1 });
  raw.add({ itemID: 107, typeID: 3009, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 1 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000, categoryID: 8 });
  const rung = {
    ...RUNGS[0],
    modules: [{ typeID: 3001, quantity: 1 }, { typeID: 3009, quantity: 1 }],
    charges: [
      { typeID: 210, moduleTypeIDs: [3001], quantityPerModule: 100 },
      { typeID: 210, moduleTypeIDs: [3009], quantityPerModule: 100 },
    ],
    cargo: [{ typeID: 210, quantity: 200 }],
  };
  const taker = kitTakerFor(raw, {
    getRung: () => rung,
    getFitting: () => ({ fittingID: 7, fitData: [[3001, 27, 1], [3009, 28, 1], [210, 5, 200]] }),
  });
  const result = await taker.takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(result.success, true, JSON.stringify(result));
  const onShip = (flag) => [...raw.items.values()].filter((item) => item.locationID === 101 && item.typeID === 210 && item.flagID === flag)
    .reduce((sum, item) => sum + item.stacksize, 0);
  assert.deepEqual([onShip(27), onShip(28), onShip(5)], [40, 40, 120]);
  assert.equal(raw.items.get(103).stacksize, 800);
});

test("a member with no ship explains what it wants: a starter is wanted, not 'nothing left to order'", () => {
  const { ships, rows } = setup({});
  let described = ships.describe(rows.get(CHAR));
  assert.equal(described.nextShip.reason, "WANTED");
  assert.equal(described.nextShip.kind, "starter");
  assert.equal(described.nextShip.name, "Merlin");
  assert.equal(described.nextShip.rungID, "combat_1");
  assert.equal(described.nextShip.fit, "[Auto Corp] Combat 1");
  assert.equal(described.flyingRungID, null);
  assert.deepEqual(described.branches, []);
  // Lost its ship: a replacement.
  described = ships.describe({ ...rows.get(CHAR), lossCount: 1 });
  assert.equal(described.nextShip.kind, "replacement");
  // Away from home nothing is said.
  described = ships.describe({ ...rows.get(CHAR), movement: { kind: "relocating", arrivesAtMs: 99_000, toStationID: STATION } });
  assert.equal(described.nextShip, null);
});

test("flyingRungID follows the hull the member has, not the skills it trained", () => {
  const { ships, rows } = setup({
    member: { hangar: [{ hullID: "h1", typeID: 603, name: "Merlin", source: "starter" }], activeHullID: "h1" },
  });
  const described = ships.describe(rows.get(CHAR));
  assert.equal(described.flyingRungID, "combat_1");
  assert.equal(described.nextShip.reason, "NOT_TRAINED");
  assert.equal(described.nextShip.step, "Combat 2");
  // A Caracal (step 2's hull) is flown at step 2.
  const caracal = ships.describe({ ...rows.get(CHAR), hangar: [{ hullID: "h2", typeID: 621, name: "Caracal", source: "issued" }], activeHullID: "h2" });
  assert.equal(caracal.flyingRungID, "combat_2");
});

test("wayTo says how a step is reached: a new hull, or the same fit on a hull the member has", () => {
  const same = { ...RUNGS[1], fit: FIT, hullTypeID: 603, hullName: "Merlin" };
  const { ships, rows } = setup({
    member: { hangar: [{ hullID: "h1", typeID: 603, name: "Merlin", source: "starter" }], activeHullID: "h1" },
    skillsMet: () => true,
  });
  assert.equal(ships.wayTo(rows.get(CHAR), RUNGS[1]), "upgrade");
  assert.equal(ships.wayTo(rows.get(CHAR), same), "restep");
});

// ---- Hauler pilots own their step's ships (specialized haulers, phase 3) ----

const BADGER = 648, TAYRA = 649, KRYOS = 654, ITERON = 657, GALLENTE_HAULER = 3340;
const H = (step, fid, hullTypeID, hullName, requirements = [], extra = {}) => ({ index: step - 1, step, variantOf: step,
  rungID: `hauler_${step}_f${fid}`, branchID: "hauler", label: `Hauler ${step} ${hullName}`, hullTypeID, hullName, requirements,
  fit: { fittingID: fid, name: `[Auto Corp] Hauler ${step} ${hullName}` }, closed: null, modules: [], charges: [], ...extra });
const HAULER_2 = [H(1, 11, BADGER, "Badger"), H(2, 21, TAYRA, "Tayra"), H(2, 22, KRYOS, "Kryos", [{ typeID: GALLENTE_HAULER, level: 1 }])];
const IND = [{ index: 0, step: 1, rungID: "industrialist_1", label: "Industrial 1", hullTypeID: ITERON, hullName: "Iteron Mark V",
  requirements: [], fit: { fittingID: 1, name: "[Auto Corp] Industrial 1" }, closed: null, modules: [], charges: [] }];

function haulerTraining() {
  const { createSkillTraining } = require("../src/_secondary/playerCorporations/playerCorpTraining");
  const stub = { normalizeSkillRank: () => 1, getPrimaryAttributeID: () => 0, getSecondaryAttributeID: () => 0,
    normalizeCharacterAttributes: () => ({}), getGlobalTrainingSpeedMultiplier: () => 1,
    getSkillPointsForLevel: () => 0, getSkillLevelForPoints: () => 0 };
  return createSkillTraining({ skillTrainingMath: stub, liveFittingState: {} });
}

// kits: what each takeKit hands over, in turn; returnShip records the item IDs
// (and runs onReturn, which may write the row meanwhile). hullSkills: what a
// hull off the main ladders needs to fly.
function haulerSetup({ member = {}, ladder = HAULER_2, skillsMet = () => true, ready = true, canUpgrade = undefined, kits = [],
  onReturn = null, hullSkills = () => [], busy = new Set(), extra = {} } = {}) {
  const rows = new Map();
  rows.set(CHAR, {
    characterID: CHAR, corporationID: CORP, careerRole: "industrialist", subOccupation: "hauler", state: "active",
    homeStationID: STATION, homeSystemID: 30000142, hangar: [], ...member,
  });
  const queue = [...kits];
  const taken = [];
  const returned = [];
  const clock = { nowMs: 5_000 };
  const ships = createMemberShips({
    store: {
      getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
      saveMember: (row) => {
        rows.set(row.characterID, JSON.parse(JSON.stringify(row)));
        return { success: true };
      },
    },
    ladders: {
      getLadder: (role) => (role === "industrialist" ? IND : []),
      listCareers: () => ["industrialist"],
      listBranches: () => [],
      branchesFor: (m) => (m.subOccupation === "hauler" ? ["hauler"] : []),
      getBranchLadder: (id) => (id === "hauler" ? ladder : []),
      branchWord: () => "Hauler",
      ...(canUpgrade ? { canUpgrade } : {}),
    },
    training: { requirementsMet: (skills, requirements) => skillsMet(requirements), itemRequirements: hullSkills,
      summarizeRung: haulerTraining().summarizeRung },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: {
      resolve: () => ({ corporationID: CORP, stationID: STATION, solarSystemID: 30000142, office: { officeID: 264 } }),
      destroyIssuedHull: () => ({ success: true }),
      returnHull: () => ({ success: true }),
      moveIssuedHull: () => ({ success: true }),
    },
    projectSkills: (row) => row.skills || {},
    publish: () => {},
    DeadlineQueue,
    orderStatus: () => ({ ready, status: ready ? "ready" : "short" }),
    takeKit: async (row, order) => {
      taken.push(order);
      const next = queue.shift();
      return next ? { success: true, data: next } : { success: false, errorMsg: "NO_KIT" };
    },
    returnShip: async (row, hull) => {
      returned.push(hull.itemID);
      if (onReturn) onReturn(rows, hull);
      return { success: true };
    },
    hullBusy: (characterID, hullID) => characterID === CHAR && busy.has(hullID),
    ...extra,
    now: () => clock.nowMs,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return { ships, rows, taken, returned, clock };
}

const haulerKit = (itemID, typeID, name) => ({ itemID, typeID, name });
const issuedHull = (serial, typeID, name, itemID, rungID) => ({ hullID: `${CHAR}-${serial}`, typeID, name,
  source: HULL_SOURCE_ISSUED, itemID, ...(rungID ? { branchID: "hauler", rungID } : {}), acquiredAtMs: serial });

test("a Hauler 2 pilot with Tayra and Kryos fits gets two orders in turn", async () => {
  const { ships, rows, taken } = haulerSetup({ kits: [haulerKit(901, TAYRA, "Tayra"), haulerKit(902, KRYOS, "Kryos")] });
  await ships.reviewShip(CHAR);
  assert.deepEqual([taken[0].rungID, taken[0].kind, taken[0].branchID], ["hauler_2_f21", "starter", "hauler"]);
  await ships.reviewShip(CHAR);
  assert.deepEqual([taken[1].rungID, taken[1].kind], ["hauler_2_f22", "second"]);
  const result = await ships.reviewShip(CHAR);
  assert.equal(taken.length, 2);
  assert.equal(result.data.order, null);
  const row = rows.get(CHAR);
  assert.deepEqual(row.hangar.map((hull) => [hull.typeID, hull.branchID]), [[TAYRA, "hauler"], [KRYOS, "hauler"]]);
  assert.equal(row.activeHullID, row.hangar.find((hull) => hull.typeID === TAYRA).hullID);
});

test("a Kryos variant waits on Gallente Hauler while the Tayra is issued", async () => {
  const { ships, rows, taken } = haulerSetup({
    skillsMet: (requirements) => requirements.length === 0,
    kits: [haulerKit(901, TAYRA, "Tayra")],
  });
  await ships.reviewShip(CHAR);
  assert.equal(taken[0].rungID, "hauler_2_f21");
  await ships.reviewShip(CHAR);
  assert.equal(taken.length, 1);
  assert.equal(rows.get(CHAR).shipOrder ?? null, null);
  const described = ships.describe(rows.get(CHAR));
  assert.equal(described.nextShip.reason, "NOT_TRAINED");
  assert.equal(described.nextShip.rungID, "hauler_2_f22");
  assert.equal(described.branches[0].variants, true);
  const kryos = described.branches[0].ships.find((ship) => ship.hullName === "Kryos");
  assert.deepEqual([kryos.owned, kryos.reason], [false, "NOT_TRAINED"]);
});

test("the Hauler 1 ship goes back only after both Hauler 2 ships are taken", async () => {
  const { ships, rows, returned } = haulerSetup({
    member: { hangar: [issuedHull(1, BADGER, "Badger", 900, "hauler_1_f11")], activeHullID: `${CHAR}-1`, nextHullSerial: 2 },
    kits: [haulerKit(901, TAYRA, "Tayra"), haulerKit(902, KRYOS, "Kryos")],
  });
  await ships.reviewShip(CHAR);
  assert.deepEqual(returned, []);
  assert.ok(rows.get(CHAR).hangar.some((hull) => hull.itemID === 900));
  await ships.reviewShip(CHAR);
  assert.deepEqual(returned, [900]);
  const row = rows.get(CHAR);
  assert.deepEqual(row.hangar.map((hull) => hull.typeID), [TAYRA, KRYOS]);
  assert.equal(row.hangar.find((hull) => hull.hullID === row.activeHullID).branchID, "hauler");
});

test("a superseded hull a courier flies is not returned, nor switched away from, until the haul ends", async () => {
  const busy = new Set([`${CHAR}-1`]);
  const { ships, rows, returned } = haulerSetup({
    member: { hangar: [issuedHull(1, BADGER, "Badger", 900, "hauler_1_f11")], activeHullID: `${CHAR}-1`, nextHullSerial: 2 },
    kits: [haulerKit(901, TAYRA, "Tayra"), haulerKit(902, KRYOS, "Kryos")],
    busy,
  });
  await ships.reviewShip(CHAR);
  await ships.reviewShip(CHAR);
  await ships.reviewShip(CHAR);
  assert.deepEqual(returned, []);
  assert.ok(rows.get(CHAR).hangar.some((hull) => hull.itemID === 900));
  assert.equal(rows.get(CHAR).activeHullID, `${CHAR}-1`);
  // The courier finishes: the Badger goes back at the next review.
  busy.clear();
  await ships.reviewShip(CHAR);
  assert.deepEqual(returned, [900]);
  assert.deepEqual(rows.get(CHAR).hangar.map((hull) => hull.typeID), [TAYRA, KRYOS]);
});

test("a gated variant is skipped and holds the step open", async () => {
  const { ships, rows, taken, returned } = haulerSetup({
    member: { hangar: [issuedHull(1, BADGER, "Badger", 900, "hauler_1_f11")], activeHullID: `${CHAR}-1`, nextHullSerial: 2 },
    canUpgrade: (m, rung) => (rung.hullTypeID === KRYOS
      ? { allowed: false, reason: "CORP_CANNOT_SUPPLY", detail: "no blueprint" } : { allowed: true }),
    kits: [haulerKit(901, TAYRA, "Tayra")],
  });
  await ships.reviewShip(CHAR);
  await ships.reviewShip(CHAR);
  assert.deepEqual(taken.map((order) => order.rungID), ["hauler_2_f21"]);
  assert.deepEqual(returned, []);
  assert.ok(rows.get(CHAR).hangar.some((hull) => hull.itemID === 900));
  const kryos = ships.describe(rows.get(CHAR)).branches[0].ships.find((ship) => ship.rungID === "hauler_2_f22");
  assert.equal(kryos.reason, "CORP_CANNOT_SUPPLY");
});

test("an inherited step needs no new ship; a new fit at a step replaces only its own variant", async () => {
  const owned = {
    hangar: [issuedHull(1, TAYRA, "Tayra", 901, "hauler_2_f21"), issuedHull(2, KRYOS, "Kryos", 902, "hauler_2_f22")],
    activeHullID: `${CHAR}-1`, nextHullSerial: 3,
  };
  const inherited = haulerSetup({
    member: owned,
    ladder: [...HAULER_2, H(3, 21, TAYRA, "Tayra", [], { inheritedFit: true }), H(3, 22, KRYOS, "Kryos", [], { inheritedFit: true })],
  });
  const result = await inherited.ships.reviewShip(CHAR);
  assert.equal(result.data.order, null);
  assert.deepEqual(inherited.taken, []);
  assert.deepEqual(inherited.returned, []);

  const newFit = haulerSetup({
    member: owned,
    ladder: [...HAULER_2, H(3, 21, TAYRA, "Tayra", [], { inheritedFit: true }), H(3, 31, KRYOS, "Kryos")],
    kits: [haulerKit(903, KRYOS, "Kryos")],
  });
  await newFit.ships.reviewShip(CHAR);
  assert.deepEqual(newFit.taken.map((order) => order.rungID), ["hauler_3_f31"]);
  assert.deepEqual(newFit.returned, [902]);
  assert.deepEqual(newFit.rows.get(CHAR).hangar.map((hull) => hull.rungID), ["hauler_2_f21", "hauler_3_f31"]);
});

test("a Trader-sub pilot gets no hauler ships", async () => {
  const { ships, rows } = haulerSetup({ member: { subOccupation: "trader" }, ready: false });
  await ships.reviewShip(CHAR);
  const order = rows.get(CHAR).shipOrder;
  assert.deepEqual([order.kind, order.rungID, order.branchID], ["starter", "industrialist_1", undefined]);
});

test("a Hauler pilot asks for no Industrial hull, and its old Industrial ship goes back after the first hauler ship", async () => {
  const iteron = {
    hangar: [{ hullID: `${CHAR}-1`, typeID: ITERON, name: "Iteron Mark V", source: HULL_SOURCE_ISSUED, itemID: 800 }],
    activeHullID: `${CHAR}-1`, nextHullSerial: 2,
  };
  const { ships, rows, taken, returned } = haulerSetup({ member: iteron, kits: [haulerKit(901, TAYRA, "Tayra")] });
  await ships.reviewShip(CHAR);
  assert.deepEqual([taken[0].rungID, taken[0].kind], ["hauler_2_f21", "second"]);
  assert.deepEqual(returned, [800]);
  const row = rows.get(CHAR);
  assert.deepEqual(row.hangar.map((hull) => hull.typeID), [TAYRA]);
  assert.equal(row.activeHullID, row.hangar[0].hullID);

  const none = haulerSetup({ member: iteron, ladder: [] });
  const result = await none.ships.reviewShip(CHAR);
  assert.equal(result.data.order, null);
  assert.equal(none.ships.describe(none.rows.get(CHAR)).nextShip.reason, "NO_HULL_RUNGS");
  assert.deepEqual(none.returned, []);
  assert.deepEqual(none.rows.get(CHAR).hangar.map((hull) => hull.itemID), [800]);
  assert.equal(none.rows.get(CHAR).activeHullID, `${CHAR}-1`);
});

// Corp economy step 3b (E6a): a Hauler pilot's ships keep their own returns
// (returnStray) and no backup: neither its Industrial ships nor its Hauler ships show one.
test("a Hauler pilot keeps no backup ship", () => {
  const iterons = {
    hangar: [{ hullID: `${CHAR}-1`, typeID: ITERON, name: "Iteron Mark V", source: HULL_SOURCE_ISSUED, itemID: 800, acquiredAtMs: 1 },
      { hullID: `${CHAR}-2`, typeID: ITERON, name: "Iteron Mark V", source: HULL_SOURCE_ISSUED, itemID: 801, acquiredAtMs: 2 }],
    activeHullID: `${CHAR}-2`, nextHullSerial: 3,
  };
  const backups = (ctx) => ctx.ships.describe(ctx.rows.get(CHAR)).hangar.filter((hull) => hull.backup);
  assert.deepEqual(backups(haulerSetup({ member: iterons, ladder: [] })), []);
  // The same two ships on another Industrialist (no Hauler sub) show one.
  const plain = haulerSetup({ member: { ...iterons, subOccupation: null }, ladder: [] });
  assert.deepEqual(backups(plain).map((hull) => hull.itemID), [800]);
  const haulers = haulerSetup({ member: {
    hangar: [issuedHull(1, BADGER, "Badger", 900, "hauler_1_f11"), issuedHull(2, TAYRA, "Tayra", 901, "hauler_2_f21")],
    activeHullID: `${CHAR}-2`, nextHullSerial: 3,
  } });
  assert.deepEqual(backups(haulers), []);
});

test("a row written while a stray ship goes back keeps that write", async () => {
  const { ships, rows, returned } = haulerSetup({
    member: {
      hangar: [
        { hullID: `${CHAR}-1`, typeID: ITERON, name: "Iteron Mark V", source: HULL_SOURCE_ISSUED, itemID: 800 },
        issuedHull(2, TAYRA, "Tayra", 901, "hauler_2_f21"),
      ],
      activeHullID: `${CHAR}-1`, nextHullSerial: 3,
    },
    ready: false,
    onReturn: (all) => all.set(CHAR, { ...all.get(CHAR), lossCount: 3 }),
  });
  await ships.reviewShip(CHAR);
  assert.deepEqual(returned, [800]);
  const row = rows.get(CHAR);
  assert.equal(row.lossCount, 3);
  assert.deepEqual(row.hangar.map((hull) => hull.itemID), [901]);
  assert.equal(row.activeHullID, `${CHAR}-2`);
  assert.deepEqual([row.shipOrder.rungID, row.shipOrder.kind], ["hauler_2_f22", "second"]);
});

test("a Hauler pilot whose only ship it cannot fly is grounded: a replacement, not a second ship", async () => {
  const gallente = [{ typeID: GALLENTE_HAULER, level: 1 }];
  const { ships, rows } = haulerSetup({
    member: { hangar: [issuedHull(1, KRYOS, "Kryos", 902, "hauler_2_f22")], activeHullID: `${CHAR}-1`, nextHullSerial: 2 },
    skillsMet: (requirements) => !requirements.some((entry) => entry.typeID === GALLENTE_HAULER),
    hullSkills: (typeID) => (typeID === KRYOS ? gallente : []),
    ready: false,
  });
  await ships.reviewShip(CHAR);
  const order = rows.get(CHAR).shipOrder;
  assert.deepEqual([order.rungID, order.kind], ["hauler_2_f21", "replacement"]);
});

test("only the variant ordered next is WANTED: the rest of its step is QUEUED, a lower step PASSED", () => {
  const { ships, rows } = haulerSetup({
    member: { hangar: [issuedHull(1, BADGER, "Badger", 900, "hauler_1_f11")], activeHullID: `${CHAR}-1`, nextHullSerial: 2 },
    ladder: [H(1, 11, BADGER, "Badger"), H(1, 12, TAYRA, "Tayra"), H(2, 21, TAYRA, "Tayra"), H(2, 22, KRYOS, "Kryos")],
  });
  const branch = ships.describe(rows.get(CHAR)).branches[0];
  assert.deepEqual(Object.fromEntries(branch.ships.map((ship) => [ship.rungID, ship.reason])), {
    hauler_1_f11: null, hauler_1_f12: "PASSED", hauler_2_f21: "WANTED", hauler_2_f22: "QUEUED",
  });
});

test("kick, loss and pod with several Hauler hulls", async () => {
  const { POD_RETURN_MS } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
  const three = {
    hangar: [
      { hullID: `${CHAR}-1`, typeID: ITERON, name: "Iteron Mark V", source: HULL_SOURCE_ISSUED, itemID: 800 },
      issuedHull(2, TAYRA, "Tayra", 901, "hauler_2_f21"),
      issuedHull(3, KRYOS, "Kryos", 902, "hauler_2_f22"),
    ],
    activeHullID: `${CHAR}-2`, nextHullSerial: 4,
  };
  const kick = haulerSetup({ member: three });
  assert.deepEqual(kick.ships.returnAllIssuedHulls(kick.rows.get(CHAR)).returning.map((hull) => hull.itemID), [800, 901, 902]);

  const two = { hangar: three.hangar.slice(1), activeHullID: `${CHAR}-2`, nextHullSerial: 4 };
  const loss = haulerSetup({ member: two, ready: false });
  assert.equal(loss.ships.recordLoss(loss.rows.get(CHAR), { hullItemID: 902 }).success, true);
  assert.equal(loss.rows.get(CHAR).activeHullID, `${CHAR}-2`);
  loss.clock.nowMs = 5_000 + POD_RETURN_MS;
  loss.ships.processDue(5_000 + POD_RETURN_MS);
  assert.equal(loss.rows.get(CHAR).movement, null);
  await loss.ships.reviewShip(CHAR);
  const order = loss.rows.get(CHAR).shipOrder;
  assert.deepEqual([order.rungID, order.kind], ["hauler_2_f22", "second"]);

  const pod = haulerSetup({ member: two, ready: false });
  assert.equal(pod.ships.recordLoss(pod.rows.get(CHAR)).success, true);
  assert.equal(pod.rows.get(CHAR).activeHullID, null);
  pod.clock.nowMs = 5_000 + POD_RETURN_MS;
  pod.ships.processDue(5_000 + POD_RETURN_MS);
  assert.equal(pod.rows.get(CHAR).activeHullID, `${CHAR}-3`);
});

test("setActiveHull moves the active ship only from the expected one", () => {
  const { ships, rows } = haulerSetup({
    member: {
      hangar: [issuedHull(1, TAYRA, "Tayra", 901, "hauler_2_f21"), issuedHull(2, KRYOS, "Kryos", 902, "hauler_2_f22")],
      activeHullID: `${CHAR}-1`, nextHullSerial: 3,
    },
  });
  const stale = ships.setActiveHull(CHAR, `${CHAR}-2`, `${CHAR}-9`);
  assert.deepEqual([stale.success, stale.data.changed, rows.get(CHAR).activeHullID], [true, false, `${CHAR}-1`]);
  const moved = ships.setActiveHull(CHAR, `${CHAR}-2`, `${CHAR}-1`);
  assert.deepEqual([moved.data.changed, rows.get(CHAR).activeHullID], [true, `${CHAR}-2`]);
  // null: the best Hauler hull (one step, so the newest).
  rows.set(CHAR, { ...rows.get(CHAR), activeHullID: `${CHAR}-1` });
  const best = ships.setActiveHull(CHAR, null);
  assert.deepEqual([best.data.changed, rows.get(CHAR).activeHullID], [true, `${CHAR}-2`]);
  const unknown = ships.setActiveHull(CHAR, `${CHAR}-7`);
  assert.deepEqual([unknown.success, unknown.errorMsg], [false, "PLAYER_CORP_MEMBER_NO_SHIP"]);
});

// ---- operation centers, step 3: ships follow the pilot ----

const { createCorpHome } = require("../src/_secondary/playerCorporations/playerCorpHome");

const STATION_B = 60009999;
const STATION_C = 60001111;

// A fake itemStore that keeps contents as children: an item inside a ship has
// the ship's itemID as its locationID, and moving the ship changes only the
// ship's own row, the way eve.js's item move is expected to behave.
function movableStore(rows) {
  const items = new Map(rows.map((row) => [row.itemID, { singleton: 0, ...row }]));
  const store = {
    items,
    findItemById: (id) => items.get(id) || null,
    listContainerItems: (ownerID, locationID, flagID) => [...items.values()].filter((item) =>
      item.locationID === locationID && (ownerID === null || item.ownerID === ownerID) && (flagID === null || item.flagID === flagID)),
    moveItemToLocation: (itemID, locationID, flagID) => {
      Object.assign(items.get(itemID), { locationID, flagID });
      return { success: true, data: { changes: [] } };
    },
  };
  return store;
}

function homeOver(store, offices = [STATION, STATION_B]) {
  return createCorpHome({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: STATION_B }),
    getStationByID: (id) => ({ stationID: id, solarSystemID: 30000142, stationName: `S${id}` }),
    getCorporationOffices: () => offices.map((stationID, index) => ({ officeID: 700 + index, stationID })),
    itemStore: store,
  });
}

function carrySetup({ movement, busy = new Set(), offices }) {
  const store = movableStore(hangarRows());
  const hull = (serial, itemID, source) => ({ hullID: `${CHAR}-${serial}`, typeID: 603, name: "Merlin", source, itemID, acquiredAtMs: serial });
  const made = setup({
    member: {
      homeStationID: STATION,
      hangar: [hull(1, 1, "corp"), hull(2, 2, HULL_SOURCE_ISSUED), hull(3, 3, HULL_SOURCE_ISSUED), hull(4, 4, HULL_SOURCE_ISSUED)],
      activeHullID: `${CHAR}-2`,
      movement,
    },
    extra: { home: homeOver(store, offices), hullBusy: (characterID, hullID) => busy.has(hullID) },
  });
  return { ...made, store, busy };
}

const RELOCATING = { kind: "relocating", fromStationID: STATION, fromSystemID: 30000142, toStationID: STATION_B, toSystemID: 30000142, arrivesAtMs: 1_000 };
function hangarRows() {
  return [
    { itemID: 1, typeID: 603, ownerID: CORP, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 },
    { itemID: 2, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 },
    { itemID: 20, typeID: 3001, ownerID: CHAR, locationID: 2, flagID: 27, singleton: 1 },
    { itemID: 21, typeID: 210, ownerID: CHAR, locationID: 2, flagID: 5, stacksize: 40 },
    { itemID: 3, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 },
    { itemID: 4, typeID: 603, ownerID: CHAR, locationID: STATION_C, flagID: 4, singleton: 1, categoryID: 6 },
  ];
}
const where = (store, id) => store.items.get(id).locationID;

test("a relocation carries the corp hull and the member's own ship with its contents; a busy hull and a hull elsewhere stay", () => {
  const { ships, store, rows } = carrySetup({ movement: RELOCATING, busy: new Set([`${CHAR}-3`]) });
  ships.track(rows.get(CHAR));
  assert.deepEqual(ships.processDue(2_000), [CHAR]);
  assert.equal(where(store, 1), STATION_B);
  assert.equal(where(store, 2), STATION_B);
  // The fitted module and the cargo keep the ship as their location.
  assert.equal(where(store, 20), 2);
  assert.equal(where(store, 21), 2);
  assert.equal(where(store, 3), STATION, "the hull a courier flies stays");
  assert.equal(where(store, 4), STATION_C, "a hull that was elsewhere is not dragged along");
  assert.equal(rows.get(CHAR).homeStationID, STATION_B);
});

test("the next review gathers the hulls the relocation left behind once they are free", async () => {
  const { ships, store, rows, busy } = carrySetup({ movement: RELOCATING, busy: new Set([`${CHAR}-3`]) });
  ships.track(rows.get(CHAR));
  ships.processDue(2_000);
  await ships.reviewShip(CHAR);
  assert.equal(where(store, 3), STATION, "still busy, still left behind");
  assert.equal(where(store, 4), STATION_B, "the hull that was elsewhere is gathered at review");
  busy.clear();
  await ships.reviewShip(CHAR);
  assert.equal(where(store, 3), STATION_B);
  assert.equal(where(store, 20), 2);
});

test("relocate (center hauls) moves a docked member's base, the hulls at its old station and the boarded hull a haul still flies", () => {
  const { ships, store, rows } = carrySetup({ movement: null, busy: new Set([`${CHAR}-3`]) });
  const moved = ships.relocate(CHAR, STATION_B, 30000143, { hullID: `${CHAR}-3` });
  assert.equal(moved.success, true);
  assert.equal(rows.get(CHAR).homeStationID, STATION_B);
  assert.equal(rows.get(CHAR).homeSystemID, 30000143);
  assert.equal(where(store, 1), STATION_B);
  assert.equal(where(store, 2), STATION_B);
  assert.equal(where(store, 3), STATION_B, "the boarded hull goes by its id although a haul flies it");
  assert.equal(where(store, 4), STATION_C, "a hull that was elsewhere is not dragged along");
  assert.equal(where(store, 20), 2, "fitted modules stay in the ship");
  // Again, a no-op; a member that is travelling stays put.
  assert.equal(ships.relocate(CHAR, STATION_B, 30000143, { hullID: `${CHAR}-3` }).success, true);
  const away = carrySetup({ movement: RELOCATING });
  assert.equal(away.ships.relocate(CHAR, STATION_B, 30000143).errorMsg, "PLAYER_CORP_MEMBER_TRAVELLING");
  assert.equal(away.rows.get(CHAR).homeStationID, STATION);
});

test("a pod trip carries nothing", () => {
  const { ships, store, rows } = carrySetup({ movement: { ...RELOCATING, kind: "podded", fromStationID: null } });
  ships.track(rows.get(CHAR));
  ships.processDue(2_000);
  assert.equal(where(store, 1), STATION);
  assert.equal(where(store, 2), STATION);
});

test("a ship does not move to a station without a corp office, and a failed or wrong move leaves it where it is", () => {
  const { ships, store, rows } = carrySetup({ movement: RELOCATING, offices: [STATION] });
  ships.track(rows.get(CHAR));
  ships.processDue(2_000);
  assert.equal(where(store, 2), STATION);
  const home = homeOver(store);
  store.moveItemToLocation = () => ({ success: false, errorMsg: "BROKEN" });
  assert.equal(home.moveOwnedShip(CHAR, 2, STATION_B, { corporationID: CORP }).errorMsg, "BROKEN");
  assert.equal(where(store, 2), STATION);
  assert.equal(home.moveOwnedShip(CHAR, 999, STATION_B).errorMsg, "PLAYER_CORP_HULL_GONE");
  assert.equal(home.moveOwnedShip(CHAR + 1, 2, STATION_B).errorMsg, "PLAYER_CORP_HULL_GONE");
  assert.equal(home.moveOwnedShip(CHAR, 20, STATION_B).errorMsg, "PLAYER_CORP_HULL_GONE", "a module is not a ship");
});

function returnTakerFor(raw, offices, sessions) {
  return kitTakerFor(raw, {
    standIn: {
      rolesFor: () => 1n,
      sessionFor: (characterID, options) => {
        sessions.push(options);
        return { success: true, data: { session: { characterID, currentBoundObjectID: null } } };
      },
    },
    getHubOffice: () => ({ officeID: 264, stationID: STATION }),
    getOfficeAt: (corporationID, stationID) => offices.get(stationID) || null,
  });
}

test("a ship returned at a station with a corp office lands in that office's divisions, with a session docked there", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION_B, flagID: 4, singleton: 1, categoryID: 6 });
  // The fake invbroker treats office 264 as the corp office whatever its station.
  const sessions = [];
  const taker = returnTakerFor(raw, new Map([[STATION_B, { officeID: 264, stationID: STATION_B }]]), sessions);
  const result = await taker.returnShip({ characterID: CHAR, corporationID: CORP }, { itemID: 101 });
  assert.equal(result.success, true, JSON.stringify(result));
  const hull = raw.items.get(101);
  assert.deepEqual([hull.ownerID, hull.locationID, hull.flagID], [CORP, 264, 117]);
  assert.equal(sessions[0].stationID, STATION_B);
});

test("a ship at a station without a corp office is refused and stays with the member", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION_B, flagID: 4, singleton: 1, categoryID: 6 });
  const taker = returnTakerFor(raw, new Map(), []);
  const member = { characterID: CHAR, corporationID: CORP, hangar: [{ hullID: `${CHAR}-1`, typeID: 603, itemID: 101 }] };
  const result = await taker.returnShip(member, { itemID: 101 });
  assert.equal(result.errorMsg, "PLAYER_CORP_RETURN_NO_OFFICE");
  assert.deepEqual([raw.items.get(101).ownerID, raw.items.get(101).locationID], [CHAR, STATION_B]);
  assert.equal(member.hangar.length, 1);
  // A ship inside something else is not docked.
  raw.add({ itemID: 102, typeID: 603, ownerID: CHAR, locationID: 555, flagID: 5, singleton: 1, categoryID: 6 });
  assert.equal((await taker.returnShip(member, { itemID: 102 })).errorMsg, "PLAYER_CORP_RETURN_SHIP_NOT_DOCKED");
});

// Corp economy step 3b review (2026-11-21): returnShip is idempotent and owner-safe.
// A departed member's ship (no session, so the owner transfer) given back to
// the base office at STATION_B (office 265); the hub office is 264 at STATION.
function departedTaker(raw) {
  const offices = [{ officeID: 264, stationID: STATION }, { officeID: 265, stationID: STATION_B }];
  return kitTakerFor(raw, {
    standIn: { rolesFor: () => 1n, sessionFor: () => ({ success: false, errorMsg: "STANDIN_NOT_A_MEMBER" }) },
    getHubOffice: () => offices[0],
    getOffices: () => offices,
    getOfficeAt: (corporationID, stationID) => offices.find((office) => office.stationID === stationID) || null,
  });
}
const placeOf = (raw, id) => { const item = raw.items.get(id); return [item.ownerID, item.locationID, item.flagID]; };

test("returnShip twice on the same ship moves nothing the second time", async () => {
  // A docked member: the first call strips, repackages and hands it to the office.
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  const taker = returnTakerFor(raw, new Map([[STATION, { officeID: 264, stationID: STATION }]]), []);
  const member = { characterID: CHAR, corporationID: CORP };
  assert.equal((await taker.returnShip(member, { itemID: 101, source: HULL_SOURCE_ISSUED })).success, true);
  assert.deepEqual(placeOf(raw, 101), [CORP, 264, 117]);
  const calls = raw.calls.length;
  const again = await taker.returnShip(member, { itemID: 101, source: HULL_SOURCE_ISSUED });
  assert.equal(again.success, true, "already done");
  assert.equal(raw.calls.length, calls, "no call to the inventory");
  assert.deepEqual(placeOf(raw, 101), [CORP, 264, 117]);
  // A departed member's ship: the second call does not carry it on from the base office to the hub's.
  const gone = fakeRaw();
  gone.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION_B, flagID: 4, singleton: 1, categoryID: 6 });
  const departed = departedTaker(gone);
  assert.equal((await departed.returnShip(member, { itemID: 101, source: HULL_SOURCE_ISSUED })).success, true);
  assert.deepEqual(placeOf(gone, 101), [CORP, 265, 117]);
  assert.equal((await departed.returnShip(member, { itemID: 101, source: HULL_SOURCE_ISSUED })).success, true);
  assert.deepEqual(placeOf(gone, 101), [CORP, 265, 117], "still at the base office");
});

test("returnShip on a ship another pilot owns now touches nothing", async () => {
  const OTHER_PILOT = 90000002;
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: OTHER_PILOT, locationID: STATION_B, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 110, typeID: 3001, ownerID: OTHER_PILOT, locationID: 101, flagID: 27, singleton: 1 });
  // A ship the member bought that the corp holds outside an office is not the member's to give either.
  raw.add({ itemID: 102, typeID: 603, ownerID: CORP, locationID: STATION_B, flagID: 4, singleton: 1, categoryID: 6 });
  const member = { characterID: CHAR, corporationID: CORP };
  for (const taker of [departedTaker(raw), returnTakerFor(raw, new Map([[STATION_B, { officeID: 265, stationID: STATION_B }]]), [])]) {
    const result = await taker.returnShip(member, { itemID: 101, source: HULL_SOURCE_ISSUED });
    assert.deepEqual([result.success, result.data && result.data.gone], [true, true]);
    assert.equal((await taker.returnShip(member, { itemID: 102, source: HULL_SOURCE_ISSUED })).data.gone, true);
  }
  assert.deepEqual(placeOf(raw, 101), [OTHER_PILOT, STATION_B, 4]);
  assert.deepEqual(placeOf(raw, 110), [OTHER_PILOT, 101, 27]);
  assert.deepEqual(placeOf(raw, 102), [CORP, STATION_B, 4]);
  assert.equal(raw.calls.length, 0);
});

test("a corp-issued hull the corp still holds for the member goes back to the office; once there it stays", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: STATION_B, flagID: 4, singleton: 1, categoryID: 6 });
  const taker = departedTaker(raw);
  const member = { characterID: CHAR, corporationID: CORP };
  assert.equal((await taker.returnShip(member, { itemID: 101, source: HULL_SOURCE_CORP })).success, true);
  assert.deepEqual(placeOf(raw, 101), [CORP, 265, 117]);
  assert.equal((await taker.returnShip(member, { itemID: 101, source: HULL_SOURCE_CORP })).data.already, true);
  assert.deepEqual(placeOf(raw, 101), [CORP, 265, 117]);
});

test("a refit with the ship away from the hub is refused, and a take docks the session at the hub", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION_B, flagID: 4, singleton: 1, categoryID: 6 });
  const refitTaker = kitTakerFor(raw, {
    getHubOffice: () => ({ officeID: 264, stationID: STATION }),
    getRung: () => STEP_RUNGS[2],
    getFitting: () => ({ fittingID: 9, fitData: [[3001, 27, 1]] }),
  });
  const member = { characterID: CHAR, corporationID: CORP, hangar: [{ hullID: `${CHAR}-1`, typeID: 603, itemID: 101 }] };
  const result = await refitTaker.takeKit(member, { kind: "refit", hullID: `${CHAR}-1`, hullTypeID: 603, hullName: "Merlin", rungID: "combat_3" });
  assert.equal(result.errorMsg, "PLAYER_CORP_REFIT_SHIP_NOT_HERE");
  const seen = [];
  const takeTaker = kitTakerFor(raw, {
    getHubOffice: () => ({ officeID: 264, stationID: STATION }),
    standIn: { rolesFor: () => 1n, sessionFor: (id, options) => { seen.push(options); return { success: false, errorMsg: "STOP" }; } },
  });
  await takeTaker.takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603 });
  assert.equal(seen[0].stationID, STATION);
});

test("a review with the base apart from the hub returns strays at the base and takes no kit away from the hub", async () => {
  const iteron = {
    hangar: [
      { hullID: `${CHAR}-1`, typeID: ITERON, name: "Iteron Mark V", source: HULL_SOURCE_ISSUED, itemID: 800 },
      { hullID: `${CHAR}-2`, typeID: TAYRA, name: "Tayra", source: HULL_SOURCE_ISSUED, itemID: 901, branchID: "hauler", rungID: "hauler_2_f21" },
    ],
    activeHullID: `${CHAR}-2`, nextHullSerial: 3,
  };
  const hub = { stationID: STATION_B, solarSystemID: 30000142 };
  const base = { stationID: STATION, solarSystemID: 30000142 };
  const apart = haulerSetup({ member: iteron, extra: { baseOf: () => base, hubOf: () => hub } });
  await apart.ships.reviewShip(CHAR);
  assert.deepEqual(apart.returned, [800], "the stray goes back at the base");
  assert.deepEqual(apart.taken, [], "no kit is taken away from the hub");
  // Docked away from the base: nothing is returned.
  const elsewhere = haulerSetup({ member: iteron, extra: { baseOf: () => hub, hubOf: () => base } });
  await elsewhere.ships.reviewShip(CHAR);
  assert.deepEqual(elsewhere.returned, []);
});

test("a career with no hull ladder still orders its PI ship (phase 8 live check)", async () => {
  const PI_RUNG = { index: 0, rungID: "pi_1", branchID: "pi", label: "PI 1", hullTypeID: 649, hullName: "Tayra", requirements: [], fit: { fittingID: 31, name: "[Auto Corp] PI 1" }, closed: null, modules: [], charges: [] };
  const ladders = {
    getLadder: () => [],
    listCareers: () => ["combat"],
    getBranchLadder: (branchID) => (branchID === "pi" ? [PI_RUNG] : []),
    branchesFor: () => ["pi"],
  };
  const { ships, rows } = setup({ extra: { ladders } });
  await ships.reviewShip(CHAR);
  assert.deepEqual([rows.get(CHAR).shipOrder.kind, rows.get(CHAR).shipOrder.rungID, rows.get(CHAR).shipOrder.branchID], ["second", "pi_1", "pi"]);
  // With no PI ship wanted either, the reason stays.
  const bare = setup({ extra: { ladders: { ...ladders, branchesFor: () => [] } } });
  const result = await bare.ships.reviewShip(CHAR);
  assert.equal(result.data.order, null);
  assert.equal(bare.ships.describe(bare.rows.get(CHAR)).nextShip.reason, "NO_HULL_RUNGS");
});

// Work queue phase 2 (P2-2b): a kit split across offices.
test("kitShortAt names what the hull's office lacks of the kit; the hull office is where the hull is", () => {
  const raw = fakeRaw();
  // The hull and one module at A; one module and the charges at B.
  raw.add({ itemID: 301, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 1, categoryID: 6 });
  raw.add({ itemID: 302, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 1 });
  raw.add({ itemID: 303, typeID: 3001, ownerID: CORP, locationID: 364, flagID: 117, stacksize: 1 });
  raw.add({ itemID: 304, typeID: 210, ownerID: CORP, locationID: 364, flagID: 118, stacksize: 500 });
  const offices = [{ officeID: 264, stationID: STATION }, { officeID: 364, stationID: STATION_B_KIT }];
  const taker = kitTakerFor(raw, { getHubOffice: () => offices[0], getOffices: () => offices });
  const member = { characterID: CHAR, corporationID: CORP };
  const order = { hullTypeID: 603 };
  assert.equal(taker.kitDeliveryOffice(member, order).officeID, 264);
  assert.deepEqual(taker.kitLinesOf(member, order), [{ typeID: 603, quantity: 1 }, { typeID: 3001, quantity: 2 }, { typeID: 210, quantity: 80 }]);
  assert.deepEqual(taker.kitShortAt(member, order, 264), [{ typeID: 3001, quantity: 1 }, { typeID: 210, quantity: 80 }], "never the hull");
  // The member's own loose item at the office counts.
  raw.add({ itemID: 305, typeID: 3001, ownerID: CHAR, locationID: STATION, flagID: 4, stacksize: 1 });
  assert.deepEqual(taker.kitShortAt(member, order, 264), [{ typeID: 210, quantity: 80 }]);
  // The charges are at A too: the kit is whole there.
  raw.add({ itemID: 306, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 100 });
  assert.deepEqual(taker.kitShortAt(member, order, 264), []);
  assert.deepEqual(taker.kitShortAt(member, order, 99999), [], "an office that is not the corp's");
  // No hull anywhere: no office to bring the kit to.
  raw.items.delete(301);
  assert.equal(taker.kitDeliveryOffice(member, order), null);
});

test("a refit's kit comes together where the refit is made: the ship's office when the fit is whole there, and what the ship carries counts", () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION_B_KIT, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 111, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 27, singleton: 1, stacksize: 1 });
  raw.add({ itemID: 120, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 3 });
  const offices = [{ officeID: 264, stationID: STATION }, { officeID: 364, stationID: STATION_B_KIT }];
  const taker = kitTakerFor(raw, {
    getHubOffice: () => offices[0], getOffices: () => offices,
    getOfficeAt: (corporationID, stationID) => offices.find((office) => office.stationID === stationID) || null,
  });
  const member = { characterID: CHAR, corporationID: CORP, hangar: [{ hullID: `${CHAR}-1`, typeID: 603, itemID: 101 }] };
  const order = { kind: "refit", hullTypeID: 603, hullID: `${CHAR}-1` };
  // The ship at B carries one module of two; A has them all: the refit is made
  // at A (the member flies the ship there), and the delivery goes there too.
  assert.equal(taker.kitOfficeOf(member, order).officeID, 264);
  assert.equal(taker.kitDeliveryOffice(member, order).officeID, 264, "where the refit is made, not where the ship stands");
  assert.deepEqual(taker.kitLinesOf(member, order).map((line) => line.typeID), [3001, 210], "no hull line");
  assert.deepEqual(taker.kitOwnAt(member, order, 264), [{ typeID: 3001, quantity: 1 }], "the ship comes with the member");
  assert.deepEqual(taker.kitShortAt(member, order, 264), [{ typeID: 210, quantity: 80 }]);
  // One more at B makes the fit whole where the ship stands: B, though A has it all too.
  raw.add({ itemID: 121, typeID: 3001, ownerID: CORP, locationID: 364, flagID: 117, stacksize: 1 });
  assert.equal(taker.kitOfficeOf(member, order).officeID, 364);
  assert.equal(taker.kitDeliveryOffice(member, order).officeID, 364);
  assert.deepEqual(taker.kitShortAt(member, order, 364), [{ typeID: 210, quantity: 80 }]);
});

// ---- corp economy step 3a (2026-11-21): members buy their kits ----

const { createMemberWallets, DEBT_CAP } = require("../src/_secondary/playerCorporations/playerCorpWallet");
const { createMemberPurchases } = require("../src/_secondary/playerCorporations/playerCorpPurchases");

const PRICES = { 603: 10_000_000, 621: 60_000_000, 3001: 1_000_000, 210: 1000 };
const flatPrices = { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [typeID, quantity]) => sum + quantity * (PRICES[typeID] || 0), 0), unpriced: 0 }) };

// A member row store the ships, the wallets and the purchases share; box.saveFails
// counts saves of the member row to refuse (a crash before the hangar row lands);
// box.failAfterCharge refuses the member row save after the next wallet write
// (the charge). box.nowMs is the ships' clock.
function buyingSetup({ member = {}, balance = 0, takeKit = null, prices = flatPrices, skillsMet, owed = 0, ledger = null, ladders = null, extra = {} } = {}) {
  const rows = new Map([[CHAR, { characterID: CHAR, corporationID: CORP, careerRole: "combat", state: "active",
    homeStationID: STATION, homeSystemID: 30000142, hangar: [], ...member }]]);
  const walletRows = new Map();
  const box = { saveFails: 0, failAfterCharge: false, nowMs: 5_000 };
  const store = {
    getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveMember: (row) => {
      if (box.saveFails > 0) {
        box.saveFails -= 1;
        return { success: false, errorMsg: "WRITE_FAILED" };
      }
      rows.set(row.characterID, JSON.parse(JSON.stringify(row)));
      return { success: true };
    },
    getWallet: (id) => (walletRows.has(id) ? JSON.parse(JSON.stringify(walletRows.get(id))) : null),
    saveWallet: (row) => {
      walletRows.set(row.characterID, JSON.parse(JSON.stringify(row)));
      if (box.failAfterCharge) {
        box.failAfterCharge = false;
        box.saveFails = 1;
      }
      return { success: true };
    },
    listMembers: () => [...rows.values()],
  };
  const wallets = createMemberWallets({ store, now: () => 5_000, defer: () => {} });
  store.saveWallet({ characterID: CHAR, balance, journal: [], ...(owed ? { debt: { corporationID: CORP, owed } } : {}) });
  const purchases = createMemberPurchases({ store, wallets, prices, ...(ledger ? { ledger } : {}) });
  const built = setup({ ready: true, takeKit, ...(skillsMet ? { skillsMet } : {}),
    extra: { store, purchases: () => purchases, now: () => box.nowMs, ...(ladders ? { ladders } : {}), ...extra } });
  return { ...built, rows, walletRows, wallets, purchases, box };
}

const merlinTaken = async () => ({ success: true, data: { itemID: 1_000_001, typeID: 603, name: "Merlin", contents: [[3001, 2], [210, 80]] } });
const ownMerlin = () => ({ hangar: [{ hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 9, rungID: "combat_1" }],
  activeHullID: `${CHAR}-1`, nextHullSerial: 2 });

test("a taken kit is bought: the wallet pays first, the rest is a loan, and the hull carries its purchase", async () => {
  const { ships, rows, walletRows } = buyingSetup({ balance: 4_000_000, takeKit: merlinTaken });
  const result = await ships.reviewShip(CHAR);
  assert.equal(result.success, true, JSON.stringify(result));
  const hull = rows.get(CHAR).hangar[0];
  assert.deepEqual(hull.purchase, { key: `buy:kit:${CHAR}:5000:starter:combat_1`, price: 12_080_000, atMs: 5_000 });
  const wallet = walletRows.get(CHAR);
  assert.equal(wallet.balance, 0);
  assert.equal(wallet.debt.owed, 8_080_000);
  assert.deepEqual(wallet.debt.bought.map((line) => [line.kind, line.what, line.paid, line.loan]), [["starter", "Merlin kit", 4_000_000, 8_080_000]]);
});

test("a crash between the charge and the hangar row: the retry adopts the taken ship, takes and charges nothing more", async () => {
  let takes = 0;
  const { ships, rows, walletRows, box } = buyingSetup({ balance: 1_000_000, takeKit: async () => {
    takes += 1;
    box.failAfterCharge = true; // the hangar row after the charge does not land
    return merlinTaken();
  } });
  const failed = await ships.reviewShip(CHAR);
  assert.equal(failed.success, false, "the hangar row did not land");
  assert.equal(rows.get(CHAR).hangar.length, 0);
  const order = rows.get(CHAR).shipOrder;
  assert.equal(order.kind, "starter", "the order stands");
  assert.deepEqual([order.ship.itemID, order.ship.typeID], [1_000_001, 603], "the taken ship is on the order");
  const charged = walletRows.get(CHAR);
  assert.deepEqual([charged.balance, charged.debt.owed], [0, 11_080_000], "charged at the take");
  assert.deepEqual(charged.debt.bought[0].ship, { itemID: 1_000_001, stationID: 0, typeID: 603 }, "and on the bought line");
  const retried = await ships.reviewShip(CHAR);
  assert.equal(retried.success, true);
  assert.equal(takes, 1, "finished, not taken again");
  const after = walletRows.get(CHAR);
  assert.deepEqual([after.balance, after.debt.owed, after.debt.bought.length], [0, 11_080_000, 1], "charged once");
  const row = rows.get(CHAR);
  assert.equal(row.shipOrder, null);
  assert.deepEqual([row.hangar[0].itemID, row.activeHullID], [1_000_001, row.hangar[0].hullID]);
  assert.deepEqual(row.hangar[0].purchase, { key: `buy:kit:${CHAR}:5000:starter:combat_1`, price: 12_080_000, atMs: 5_000 });
});

test("a take whose charge was refused is finished on the next review: charged then, never taken again", async () => {
  let takes = 0;
  let refuse = true;
  const purchases = {
    buyKit: (member, order, taken) => (refuse ? { success: false, errorMsg: "PLAYER_CORP_WALLET_WRITE_FAILED" }
      : { success: true, data: { key: "k:starter", price: 1, atMs: 1, ship: taken.ship } }),
  };
  const { ships, rows } = setup({ ready: true, takeKit: async () => {
    takes += 1;
    return merlinTaken();
  }, extra: { purchases } });
  assert.equal((await ships.reviewShip(CHAR)).errorMsg, "PLAYER_CORP_WALLET_WRITE_FAILED");
  assert.deepEqual(rows.get(CHAR).shipOrder.ship.contents, [[3001, 2], [210, 80]], "what the price reads is recorded with the ship");
  refuse = false;
  assert.equal((await ships.reviewShip(CHAR)).success, true);
  assert.equal(takes, 1);
  assert.deepEqual([rows.get(CHAR).hangar[0].itemID, rows.get(CHAR).hangar[0].purchase.key], [1_000_001, "k:starter"]);
});

test("the real kit taker: a failed hangar save after the charge and a doctrine change; the retry adopts the paid ship and takes nothing more", async () => {
  const raw = fakeRaw();
  // Stock for two kits: a second take would draw from it.
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 201, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 4 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000 });
  const taker = kitTakerFor(raw);
  const doctrine = { rungs: RUNGS };
  const ctx = buyingSetup({ takeKit: taker.takeKit, ladders: { getLadder: () => doctrine.rungs, listCareers: () => ["combat"] },
    extra: { shipStands: taker.shipStands } });
  ctx.box.failAfterCharge = true;
  const failed = await ctx.ships.reviewShip(CHAR);
  assert.equal(failed.success, false, "the hangar row did not land");
  const order = ctx.rows.get(CHAR).shipOrder;
  assert.deepEqual([order.ship.itemID, order.ship.stationID, order.ship.typeID], [101, STATION, 603]);
  assert.equal(ctx.purchases.paid(ctx.rows.get(CHAR), order), true);
  const stock = () => [raw.items.get(102).stacksize, raw.items.get(103).stacksize, raw.items.get(201).ownerID];
  const before = stock();
  const adds = raw.calls.filter(([method]) => method === "Add").length;
  // The ship is fitted and loose in the member's hangar; the doctrine then drops its step.
  assert.equal([...raw.items.values()].filter((item) => item.locationID === 101 && item.typeID === 3001).length, 2);
  doctrine.rungs = [];
  const retried = await ctx.ships.reviewShip(CHAR);
  assert.equal(retried.success, true, JSON.stringify(retried));
  assert.deepEqual(stock(), before, "nothing more taken from the corp");
  assert.equal(raw.calls.filter(([method]) => method === "Add").length, adds, "no item moved");
  const row = ctx.rows.get(CHAR);
  assert.equal(row.shipOrder, null);
  assert.deepEqual([row.hangar.length, row.hangar[0].itemID, row.activeHullID], [1, 101, row.hangar[0].hullID]);
  const wallet = ctx.walletRows.get(CHAR);
  assert.deepEqual([wallet.debt.owed, wallet.debt.bought.length], [12_080_000, 1], "charged once");
});

test("a paid ship that is gone closes its order with a warning, and the review places a new one", async () => {
  const warnings = [];
  let gone = false;
  const ctx = buyingSetup({ takeKit: merlinTaken, extra: { shipStands: () => !gone, log: { warn: (line) => warnings.push(line), info: () => {} } } });
  ctx.box.failAfterCharge = true;
  await ctx.ships.reviewShip(CHAR);
  assert.equal(ctx.rows.get(CHAR).shipOrder.ship.itemID, 1_000_001);
  gone = true; // destroyed before its row landed
  ctx.box.nowMs = 9_000;
  await ctx.ships.reviewShip(CHAR);
  assert.ok(warnings.some((line) => /order closed: its ship is gone/.test(line)));
  // The same review placed a new order and, its kit in stock, took it under the new order's key.
  const row = ctx.rows.get(CHAR);
  assert.equal(row.shipOrder, null);
  assert.deepEqual(row.hangar.map((hull) => hull.purchase.key), [`buy:kit:${CHAR}:9000:starter:combat_1`]);
  assert.equal(ctx.walletRows.get(CHAR).debt.bought.length, 2, "the lost ship stays bought; the new one is bought too");
});

test("a loss while a paid ship waits unadopted keeps the order, and the next review adopts the ship", async () => {
  const ctx = buyingSetup({ member: { ...ownMerlin(), lossCount: 0 }, skillsMet: () => true, takeKit: async () =>
    ({ success: true, data: { itemID: 1_000_050, typeID: 621, name: "Caracal", contents: [] } }) });
  ctx.box.failAfterCharge = true;
  await ctx.ships.reviewShip(CHAR);
  const order = ctx.rows.get(CHAR).shipOrder;
  assert.deepEqual([order.kind, order.ship.itemID], ["upgrade", 1_000_050]);
  // The Merlin it flies is lost before the Caracal's row lands.
  assert.equal(ctx.ships.recordLoss(ctx.rows.get(CHAR)).success, true);
  assert.deepEqual(ctx.rows.get(CHAR).shipOrder, order, "the paid order is kept for the next review");
  ctx.rows.set(CHAR, { ...ctx.rows.get(CHAR), movement: null }); // the pod is home
  assert.equal((await ctx.ships.reviewShip(CHAR)).success, true);
  const row = ctx.rows.get(CHAR);
  assert.equal(row.shipOrder, null);
  assert.deepEqual(row.hangar.map((hull) => hull.itemID), [1_000_050]);
  assert.equal(row.activeHullID, row.hangar[0].hullID);
  assert.deepEqual([ctx.walletRows.get(CHAR).debt.bought.length], [1], "charged once");
});

test("a refused charge leaves the order open and the ship unrecorded; without purchases kits stay free", async () => {
  const refused = setup({ ready: true, takeKit: merlinTaken, extra: { purchases: { buyKit: () => ({ success: false, errorMsg: "PLAYER_CORP_WALLET_WRITE_FAILED" }) } } });
  const result = await refused.ships.reviewShip(CHAR);
  assert.equal(result.errorMsg, "PLAYER_CORP_WALLET_WRITE_FAILED");
  assert.equal(refused.rows.get(CHAR).hangar.length, 0);
  assert.equal(refused.rows.get(CHAR).shipOrder.kind, "starter");
  const thrown = setup({ ready: true, takeKit: merlinTaken, extra: { purchases: { buyKit: () => { throw new Error("broken"); } } } });
  assert.equal((await thrown.ships.reviewShip(CHAR)).errorMsg, "PLAYER_CORP_KIT_NOT_BOUGHT");
  const free = setup({ ready: true, takeKit: merlinTaken });
  await free.ships.reviewShip(CHAR);
  assert.equal(free.rows.get(CHAR).hangar[0].purchase, undefined);
  assert.deepEqual(free.posts, []);
  // buyKit answering null (nobody it charges) is free too.
  const none = setup({ ready: true, takeKit: merlinTaken, extra: { purchases: { buyKit: () => null } } });
  await none.ships.reviewShip(CHAR);
  assert.equal(none.rows.get(CHAR).hangar[0].purchase, undefined);
});

test("an upgrade is charged under its own key; the hull from before step 3 is never charged", async () => {
  const keys = [];
  const purchases = { buyKit: (member, order) => {
    keys.push(`${order.kind}:${order.rungID}`);
    return { success: true, data: { key: `k:${order.kind}`, price: 1, atMs: 1 } };
  } };
  const upgrade = setup({ ready: true, member: ownMerlin(), skillsMet: () => true,
    takeKit: async () => ({ success: true, data: { itemID: 1_000_002, typeID: 621, name: "Caracal" } }), extra: { purchases } });
  await upgrade.ships.reviewShip(CHAR);
  assert.deepEqual(keys, ["upgrade:combat_2"]);
  assert.equal(upgrade.rows.get(CHAR).hangar.find((hull) => hull.typeID === 621).purchase.key, "k:upgrade");
  assert.equal(upgrade.rows.get(CHAR).hangar.find((hull) => hull.typeID === 603).purchase, undefined);
});

test("a refit is charged too, and a refused charge keeps the refit order", async () => {
  const hull = { hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001, rungID: "combat_1" };
  const seen = [];
  let refuse = true;
  const { ships, rows } = stepSetup({
    hull,
    takeKit: async () => ({ success: true, data: { itemID: 1_000_001, typeID: 603, name: "Merlin", refit: true, before: [[3001, 2]], contents: [[3001, 1], [3002, 1]] } }),
    purchases: { buyKit: (member, order, taken) => {
      seen.push([order.kind, taken.before, taken.contents]);
      return refuse ? { success: false, errorMsg: "PLAYER_CORP_WALLET_WRITE_FAILED" } : { success: true, data: { key: "k:refit", price: 1, atMs: 1 } };
    } },
  });
  assert.equal((await ships.reviewShip(CHAR)).success, false);
  assert.equal(rows.get(CHAR).shipOrder.kind, "refit");
  assert.equal(rows.get(CHAR).hangar[0].rungID, "combat_1");
  refuse = false;
  assert.equal((await ships.reviewShip(CHAR)).success, true);
  assert.equal(rows.get(CHAR).hangar[0].rungID, "combat_3");
  assert.deepEqual(seen.map(([kind]) => kind), ["refit", "refit"]);
  assert.deepEqual(seen[1].slice(1), [[[3001, 2]], [[3001, 1], [3002, 1]]]);
});

test("over the debt cap an upgrade waits; a member with no ship gets the cheapest rung that does its job", async () => {
  const capped = buyingSetup({ member: ownMerlin(), owed: DEBT_CAP - 1_000_000, skillsMet: () => true });
  const wanted = capped.ships.wantedOrder(capped.rows.get(CHAR));
  assert.deepEqual([wanted.kind, wanted.reason, wanted.next.name], [null, "DEBT_CAP", "Caracal"]);
  assert.equal(capped.ships.describe(capped.rows.get(CHAR)).nextShip.reason, "DEBT_CAP");
  // With room for it (the wallet counts), the upgrade is ordered.
  const room = buyingSetup({ member: ownMerlin(), owed: DEBT_CAP - 1_000_000, balance: 60_000_000, skillsMet: () => true });
  assert.equal(room.ships.wantedOrder(room.rows.get(CHAR)).kind, "upgrade");
  // Grounded and over the cap: the Merlin (10 M) rather than the Caracal (60 M) it flies.
  const grounded = buyingSetup({ member: { lossCount: 1 }, owed: DEBT_CAP - 1_000_000, skillsMet: () => true,
    takeKit: async () => ({ success: true, data: { itemID: 1_000_003, typeID: 603, name: "Merlin", contents: [[3001, 2]] } }) });
  const replacement = grounded.ships.wantedOrder(grounded.rows.get(CHAR));
  assert.deepEqual([replacement.kind, replacement.rung.rungID], ["replacement", "combat_1"]);
  await grounded.ships.reviewShip(CHAR);
  assert.equal(grounded.rows.get(CHAR).hangar[0].typeID, 603);
  const wallet = grounded.walletRows.get(CHAR);
  assert.equal(wallet.debt.owed, DEBT_CAP, "the loan fills the cap");
  assert.equal(wallet.debt.writtenOff, 11_000_000, "12 M less the 1 M of room written off");
  // Under the cap: the highest rung it flies, as before.
  const fine = buyingSetup({ member: { lossCount: 1 }, skillsMet: () => true });
  assert.equal(fine.ships.wantedOrder(fine.rows.get(CHAR)).rung.rungID, "combat_2");
});

test("an order already paid for stands: the cap re-checked after a failed hangar save keeps it, and the retry charges nothing more", async () => {
  let takes = 0;
  let ctx = null;
  // Room for the 60 M Caracal (70 M), but not for it twice.
  ctx = buyingSetup({ member: ownMerlin(), owed: DEBT_CAP - 70_000_000, skillsMet: () => true, takeKit: async () => {
    takes += 1;
    ctx.box.failAfterCharge = true; // the hangar row after the charge does not land
    return { success: true, data: { itemID: 1_000_050, typeID: 621, name: "Caracal", contents: [] } };
  } });
  const failed = await ctx.ships.reviewShip(CHAR);
  assert.equal(failed.success, false);
  const order = ctx.rows.get(CHAR).shipOrder;
  assert.equal(order.kind, "upgrade");
  assert.equal(ctx.walletRows.get(CHAR).debt.owed, DEBT_CAP - 10_000_000, "charged at the take; 10 M of room is left");
  assert.equal(ctx.purchases.paid(ctx.rows.get(CHAR), order), true);
  const retried = await ctx.ships.reviewShip(CHAR);
  assert.equal(retried.success, true, JSON.stringify(retried));
  assert.equal(takes, 1, "the same order was finished, not dropped by the cap nor taken again");
  const wallet = ctx.walletRows.get(CHAR);
  assert.deepEqual([wallet.debt.owed, wallet.debt.bought.length, wallet.debt.writtenOff], [DEBT_CAP - 10_000_000, 1, 0], "charged once");
  const row = ctx.rows.get(CHAR);
  assert.equal(row.shipOrder, null);
  assert.equal(row.hangar.find((hull) => hull.typeID === 621).purchase.key, `buy:kit:${CHAR}:5000:upgrade:combat_2`);
});

test("the cap reads the wallet's balance: an upgrade stays ordered while the member is busy and may spend nothing", async () => {
  const ledger = { holder: () => ({ kind: "salerun" }) };
  const busy = buyingSetup({ member: ownMerlin(), owed: DEBT_CAP - 1_000_000, balance: 60_000_000, skillsMet: () => true, ledger });
  assert.equal(busy.purchases.spendableOf(busy.rows.get(CHAR)), 0);
  assert.equal(busy.ships.wantedOrder(busy.rows.get(CHAR)).kind, "upgrade");
  await busy.ships.reviewShip(CHAR);
  const placed = busy.rows.get(CHAR).shipOrder;
  assert.equal(placed.kind, "upgrade");
  await busy.ships.reviewShip(CHAR);
  assert.deepEqual(busy.rows.get(CHAR).shipOrder, placed, "not dropped and placed again");
});

test("a refit's estimate never counts the hull, even with no step it is fitted for now", () => {
  const hull = { hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID: 1_000_001, rungID: "combat_1" };
  const asked = [];
  const { ships, rows } = stepSetup({ hull, purchases: { roomOf: () => 1e12, estimate: (member, rung, fromRung, refit) => {
    asked.push([rung.rungID, refit]);
    return 0;
  }, buyKit: () => null } });
  assert.equal(ships.wantedOrder(rows.get(CHAR)).kind, "refit");
  assert.deepEqual(asked, [["combat_3", true]]);
});

test("over the cap a member with no ship gets the cheapest of several rungs it flies, not the first or the highest", async () => {
  const kestrel = { index: 1, rungID: "combat_k", label: "Combat K", hullTypeID: 602, hullName: "Kestrel", requirements: [],
    fit: { fittingID: 11, name: "[Auto Corp] Combat K" }, closed: null, modules: [], charges: [] };
  const three = [RUNGS[0], kestrel, { ...RUNGS[1], index: 2 }];
  const ladders = { getLadder: () => three, listCareers: () => ["combat"] };
  const prices = { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [typeID, quantity]) => sum + quantity * ({ ...PRICES, 602: 4_000_000 }[typeID] || 0), 0), unpriced: 0 }) };
  const grounded = buyingSetup({ member: { lossCount: 1 }, owed: DEBT_CAP - 1_000_000, skillsMet: () => true, ladders, prices });
  const wanted = grounded.ships.wantedOrder(grounded.rows.get(CHAR));
  assert.deepEqual([wanted.kind, wanted.rung.rungID], ["replacement", "combat_k"], "the 4 M Kestrel, not the 12 M Merlin or the 60 M Caracal");
  const fine = buyingSetup({ member: { lossCount: 1 }, skillsMet: () => true, ladders, prices });
  assert.equal(fine.ships.wantedOrder(fine.rows.get(CHAR)).rung.rungID, "combat_2", "under the cap: the highest it flies");
});

// The kit taker against a fake raw, with what the member owned pinned on the order.
const SCAN_PRICES = { 603: 10_000_000, 3001: 1_000_000, 3002: 5_000_000, 210: 1000 };
function chargeOf(member, order, taken) {
  const store = {
    getMember: () => ({ characterID: CHAR, corporationID: CORP, state: "active" }),
    getWallet: () => null,
    saveWallet: () => ({ success: true }),
  };
  const wallets = createMemberWallets({ store, defer: () => {} });
  const prices = { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [typeID, quantity]) => sum + quantity * (SCAN_PRICES[typeID] || 0), 0), unpriced: 0 }) };
  const bought = createMemberPurchases({ store, wallets, prices }).buyKit({ characterID: CHAR, corporationID: CORP }, order, taken);
  return bought.data.price;
}

// pinOwned as the member row keeps it: the order gains owned[stationID].
function pinning(order) {
  const box = { order, pins: 0 };
  box.pinOwned = (stationID, lines) => {
    box.pins += 1;
    box.order = { ...box.order, owned: { ...(box.order.owned || {}), [stationID]: lines } };
    return true;
  };
  return box;
}

test("a refit retried after a failed strip charges only the new module, not the old ones the member reuses", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 111, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 27, singleton: 1, stacksize: 1 });
  raw.add({ itemID: 112, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 28, singleton: 1, stacksize: 1 });
  raw.add({ itemID: 120, typeID: 3002, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 3 });
  const fit = raw.invbroker.callMethod.bind(raw.invbroker);
  let fits = 0;
  raw.invbroker.callMethod = (method, ...rest) => {
    if (method === "FitFitting" && (fits += 1) === 1) throw new Error("fit refused");
    return fit(method, ...rest);
  };
  const taker = kitTakerFor(raw, { getRung: () => STEP_RUNGS[2], getFitting: () => ({ fittingID: 9, fitData: [[3001, 27, 1], [3002, 19, 1]] }) });
  const member = { characterID: CHAR, corporationID: CORP, hangar: [{ hullID: `${CHAR}-1`, typeID: 603, itemID: 101 }] };
  const box = pinning({ kind: "refit", hullID: `${CHAR}-1`, hullTypeID: 603, hullName: "Merlin", rungID: "combat_3", placedAtMs: 5000 });
  const first = await taker.takeKit(member, box.order, { pinOwned: box.pinOwned });
  assert.equal(first.success, false);
  // The strip left the old Miner-like modules loose in the member's hangar.
  assert.equal([...raw.items.values()].filter((item) => item.typeID === 3001 && item.locationID === STATION && item.ownerID === CHAR).length, 2);
  assert.deepEqual(box.order.owned[STATION], [[3001, 2]], "pinned before anything moved");
  const retried = await taker.takeKit(member, box.order, { pinOwned: box.pinOwned });
  assert.equal(retried.success, true, JSON.stringify(retried));
  assert.equal(box.pins, 1, "the retry reads the pin back");
  assert.deepEqual(retried.data.before, [], "the ship was bare when the retry began");
  assert.equal(chargeOf(member, box.order, retried.data), 5_000_000, "only the new module");
});

test("a take that reuses the member's own loose items does not charge them", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000 });
  // The member's own two modules, loose at the station.
  raw.add({ itemID: 130, typeID: 3001, ownerID: CHAR, locationID: STATION, flagID: 4, stacksize: 2 });
  const taker = kitTakerFor(raw);
  const member = { characterID: CHAR, corporationID: CORP, hangar: [] };
  const box = pinning({ kind: "starter", hullTypeID: 603, hullName: "Merlin", rungID: "combat_1", placedAtMs: 5000 });
  const result = await taker.takeKit(member, box.order, { pinOwned: box.pinOwned });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(result.data.owned, [[3001, 2]]);
  assert.deepEqual(result.data.contents.sort((left, right) => left[0] - right[0]), [[210, 80], [3001, 2]], "its modules were fitted");
  assert.equal(chargeOf(member, box.order, result.data), 10_000_000 + 80 * 1000, "the hull and the charges, not its modules");
});

test("a second ship of a type the member owns takes the corp's hull and charges only the new one", async () => {
  const raw = fakeRaw();
  // The member's own Merlin stands assembled in its hangar.
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 201, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 5 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000 });
  const taker = kitTakerFor(raw);
  const member = { characterID: CHAR, corporationID: CORP, hangar: [{ hullID: `${CHAR}-1`, typeID: 603, itemID: 101, source: HULL_SOURCE_ISSUED }] };
  const box = pinning({ kind: "second", hullTypeID: 603, hullName: "Merlin", rungID: "combat_1", placedAtMs: 5000 });
  const result = await taker.takeKit(member, box.order, { pinOwned: box.pinOwned });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data.itemID, 201, "the corp's hull, not the member's own");
  assert.deepEqual([raw.items.get(101).locationID, raw.items.get(101).flagID], [STATION, 4]);
  assert.equal([...raw.items.values()].filter((item) => item.locationID === 101).length, 0, "its own ship is not fitted");
  assert.deepEqual(box.order.owned[STATION], [], "its own ship is not something the take reuses");
  assert.equal(chargeOf(member, box.order, result.data), 10_000_000 + 2_000_000 + 80 * 1000);
  // Only the member's ship and no corp hull: no kit to take.
  const bare = fakeRaw();
  bare.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  bare.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 5 });
  const none = kitTakerFor(bare);
  assert.equal((await none.takeKit(member, { kind: "second", hullTypeID: 603, rungID: "combat_1" })).errorMsg, "PLAYER_CORP_KIT_NOT_IN_STOCK");
  assert.match(String(none.kitAvailable(member, { kind: "second", hullTypeID: 603, rungID: "combat_1" })), /hull Merlin \(1 short\)/);
});

test("a new-ship take that fails part way hands back what it took from the corp, so a later order's snapshot never counts it", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 5 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000, categoryID: 8 });
  const fit = raw.invbroker.callMethod.bind(raw.invbroker);
  let fits = 0;
  raw.invbroker.callMethod = (method, ...rest) => {
    if (method === "FitFitting" && (fits += 1) === 1) throw new Error("fit refused");
    return fit(method, ...rest);
  };
  const taker = kitTakerFor(raw);
  const member = { characterID: CHAR, corporationID: CORP, hangar: [] };
  const first = pinning({ kind: "starter", hullTypeID: 603, hullName: "Merlin", rungID: "combat_1", placedAtMs: 5000 });
  assert.equal((await taker.takeKit(member, first.order, { pinOwned: first.pinOwned })).errorMsg, "PLAYER_CORP_KIT_NOT_TAKEN");
  const loose = [...raw.items.values()].filter((item) => item.ownerID === CHAR && item.locationID === STATION && item.categoryID !== 6);
  assert.deepEqual(loose, [], "the modules and charges went back to the corp");
  assert.deepEqual([raw.items.get(102).stacksize, raw.items.get(103).stacksize], [5, 1000]);
  assert.equal(raw.items.get(101).ownerID, CORP, "101 B4-3 (A3.11): the corp's hull goes back too; it is on no member row, so nothing else would return it");
  // A later order snapshots nothing of the corp's, and its take pays for the whole kit.
  const later = pinning({ kind: "starter", hullTypeID: 603, hullName: "Merlin", rungID: "combat_1", placedAtMs: 6000 });
  const result = await taker.takeKit(member, later.order, { pinOwned: later.pinOwned });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(later.order.owned[STATION], []);
  assert.equal(chargeOf(member, later.order, result.data), 10_000_000 + 2_000_000 + 80 * 1000);
});

test("a take whose pin of what the member owned fails moves nothing", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 5 });
  const taker = kitTakerFor(raw);
  const result = await taker.takeKit({ characterID: CHAR, corporationID: CORP, hangar: [] }, { kind: "starter", hullTypeID: 603, rungID: "combat_1" }, { pinOwned: () => false });
  assert.equal(result.errorMsg, "PLAYER_CORP_KIT_NOT_PINNED");
  assert.equal(raw.items.get(101).ownerID, CORP);
  assert.equal(raw.calls.filter(([method]) => method === "Add").length, 0);
});

test("the member row pins what the member owned on its order before the take, once", async () => {
  const pins = [];
  let ctx = null;
  ctx = buyingSetup({ takeKit: async (member, order, options) => {
    pins.push(options && typeof options.pinOwned === "function" ? options.pinOwned(STATION, [[3001, 2]]) : "none");
    pins.push(ctx.rows.get(CHAR).shipOrder.owned);
    const taken = await merlinTaken();
    return { ...taken, data: { ...taken.data, owned: [[3001, 2]] } };
  } });
  const result = await ctx.ships.reviewShip(CHAR);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(pins, [true, { [STATION]: [[3001, 2]] }], "on the stored order before the take went on");
  // The charge read the snapshot: the member's two modules are not charged.
  assert.equal(ctx.rows.get(CHAR).hangar[0].purchase.price, 10_000_000 + 80 * 1000);
  // A pin that cannot be saved refuses.
  const failing = buyingSetup({ takeKit: async (member, order, options) => {
    failing.box.saveFails = 1;
    return options.pinOwned(STATION, []) ? merlinTaken() : { success: false, errorMsg: "PLAYER_CORP_KIT_NOT_PINNED" };
  } });
  assert.equal((await failing.ships.reviewShip(CHAR)).errorMsg, "PLAYER_CORP_KIT_NOT_PINNED");
  assert.equal(failing.walletRows.get(CHAR).debt, undefined, "nothing charged");
});

// 101 B4-3: every kit item is handed back, tracked or refunded exactly once (A3.10, A3.11, A3-N1).
function refusingOffice(raw, refused) {
  const real = raw.invbroker.callMethod;
  raw.invbroker.callMethod = (method, args, session, kwargs) =>
    (method === "Add" && refused.has(args[0]) && session.currentBoundObjectID === "oid:264" ? null : real(method, args, session, kwargs));
}
function failingOnce(service, method, label) {
  const real = service.callMethod;
  let armed = true;
  service.callMethod = (name, args, session, kwargs) => {
    if (armed && name === method) { armed = false; throw new Error(label); }
    return real(name, args, session, kwargs);
  };
}
function strippedShipRaw() {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 110, typeID: 3001, ownerID: CHAR, locationID: 101, flagID: 27, singleton: 1 });
  return raw;
}
const OFFICE_AT_STATION = () => new Map([[STATION, { officeID: 264, stationID: STATION }]]);

test("A3.10: a refused hand-back is not a success, and the retry hands the refused module back", async () => {
  const raw = strippedShipRaw();
  const refused = new Set([110]);
  refusingOffice(raw, refused);
  const taker = returnTakerFor(raw, OFFICE_AT_STATION(), []);
  const member = { characterID: CHAR, corporationID: CORP };
  const first = await taker.returnShip(member, { itemID: 101 });
  assert.equal(first.success, false, "a refusal is not reported as a return");
  assert.equal(first.errorMsg, "PLAYER_CORP_SHIP_NOT_RETURNED");
  refused.clear();
  const retry = await taker.returnShip(member, { itemID: 101 });
  assert.equal(retry.success, true, JSON.stringify(retry));
  assert.equal(raw.items.get(110).ownerID, CORP, "the refused module is the corp's after the retry");
  assert.equal(raw.items.get(101).ownerID, CORP);
});

test("A3-N1: a retry after a failure past the strip hands back the stripped modules too", async () => {
  const raw = strippedShipRaw();
  failingOnce(raw.repackagingSvc, "RepackageItems", "service error");
  const taker = returnTakerFor(raw, OFFICE_AT_STATION(), []);
  const member = { characterID: CHAR, corporationID: CORP };
  assert.equal((await taker.returnShip(member, { itemID: 101 })).success, false);
  assert.equal((await taker.returnShip(member, { itemID: 101 })).success, true);
  assert.equal(raw.items.get(110).ownerID, CORP, "the module the first try stripped is not left with the member");
  assert.equal(raw.items.get(101).ownerID, CORP);
});

function failedTakeRaw(hullOwner) {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: hullOwner, locationID: hullOwner === CORP ? 264 : STATION, flagID: hullOwner === CORP ? 117 : 4, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 5 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000 });
  failingOnce(raw.invbroker, "FitFitting", "fit refused");
  return raw;
}

test("A3.11: a hull the corp gave for a take that failed goes back to the corp", async () => {
  const raw = failedTakeRaw(CORP);
  const taker = returnTakerFor(raw, OFFICE_AT_STATION(), []);
  const result = await taker.takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(result.errorMsg, "PLAYER_CORP_KIT_NOT_TAKEN");
  assert.equal(raw.items.get(101).ownerID, CORP, "the hull is not left with the member, on no row");
  const withMember = [...raw.items.values()].filter((item) => item.ownerID === CHAR);
  assert.deepEqual(withMember, [], "nothing of the corp's is left in the member's hands");
});

test("A3.11: a hull the member owned stays with it when a take fails", async () => {
  const raw = failedTakeRaw(CHAR);
  const taker = returnTakerFor(raw, OFFICE_AT_STATION(), []);
  const result = await taker.takeKit({ characterID: CHAR, corporationID: CORP }, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(result.errorMsg, "PLAYER_CORP_KIT_NOT_TAKEN");
  assert.equal(raw.items.get(101).ownerID, CHAR);
});

// 101 B4-3 fix round 1: rows for the held (stuck) goods paths.
test("A3.10 + hand-back: goods a refused return left with the member go back with the next failed take's hand-back", async () => {
  const raw = strippedShipRaw();
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 5 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000 });
  // the member's own module of a type the take never draws from the corp: only the held list can pick it up
  raw.add({ itemID: 111, typeID: 3002, ownerID: CHAR, locationID: 101, flagID: 28, singleton: 1 });
  const refused = new Set([110, 111]);
  refusingOffice(raw, refused);
  failingOnce(raw.invbroker, "FitFitting", "fit refused");
  const taker = returnTakerFor(raw, OFFICE_AT_STATION(), []);
  const member = { characterID: CHAR, corporationID: CORP };
  assert.equal((await taker.returnShip(member, { itemID: 101 })).success, false);
  const memberModules = () => [...raw.items.values()].filter((item) => item.typeID === 3002 && item.ownerID === CHAR);
  assert.equal(memberModules().length, 1, "the refused module is with the member");
  refused.clear();
  const taken = await taker.takeKit(member, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(taken.errorMsg, "PLAYER_CORP_KIT_NOT_TAKEN");
  assert.deepEqual(memberModules(), [], "the failed take's hand-back picked the held module up");
});

test("a take's leftover charges the corp office refuses are held: the ship's return hands them back", async () => {
  const raw = fakeRaw();
  raw.add({ itemID: 101, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 6 });
  raw.add({ itemID: 102, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 5 });
  raw.add({ itemID: 103, typeID: 210, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 1000 });
  const real = raw.invbroker.callMethod;
  const block = { ship: true, office: true };
  raw.invbroker.callMethod = (method, args, session, kwargs) => {
    const item = method === "Add" ? raw.items.get(args[0]) : null;
    if (item && item.typeID === 210 && ((session.currentBoundObjectID === "oid:101" && block.ship) || (session.currentBoundObjectID === "oid:264" && block.office))) return null;
    return real(method, args, session, kwargs);
  };
  const taker = returnTakerFor(raw, OFFICE_AT_STATION(), []);
  const member = { characterID: CHAR, corporationID: CORP };
  const taken = await taker.takeKit(member, { hullTypeID: 603, hullName: "Merlin" });
  assert.equal(taken.success, true, JSON.stringify(taken));
  const charges = () => [...raw.items.values()].filter((item) => item.typeID === 210 && item.ownerID === CHAR);
  assert.ok(charges().length > 0, "the refused leftover charges are with the member");
  block.ship = false; block.office = false;
  assert.equal((await taker.returnShip(member, { itemID: 101 })).success, true);
  assert.deepEqual(charges(), [], "the held charges went back to the corp, not counted as the member's own");
});
