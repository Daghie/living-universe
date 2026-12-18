"use strict";

require("./helpers/testEnv")();

// Corp economy step 3b (E6a, 2026-11-21): the backup ship. A member whose
// ladder has one fit per step keeps one older ship when it upgrades, flies it
// after a loss while the upgrade for its step comes, and gives it back on a
// kick (lib/lu/playerCorpMemberShips).

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMemberShips, HULL_SOURCE_ISSUED, POD_RETURN_MS } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { createMemberWallets, DEBT_CAP } = require("../src/_secondary/playerCorporations/playerCorpWallet");
const { createMemberPurchases } = require("../src/_secondary/playerCorporations/playerCorpPurchases");

const CORP = 98000001;
const STATION = 60003760;
const CHAR = 2129000110;
const MERLIN = 603;
const CARACAL = 621;
const CERBERUS = 11993;
const VEXOR = 626;
const THORAX = 627;
const rung = (index, hullTypeID, hullName, fittingID, level) => ({
  index, rungID: `combat_${index + 1}`, label: `Combat ${index + 1}`, hullTypeID, hullName,
  requirements: level ? [[3330, level]] : [], fit: { fittingID, name: `[Auto Corp] Combat ${index + 1}` }, closed: null, modules: [], charges: [],
});
// Combat 1 a Merlin, 2 a Caracal (skill level 3), 3 a Cerberus (level 5).
const LADDER = [rung(0, MERLIN, "Merlin", 7, 0), rung(1, CARACAL, "Caracal", 8, 3), rung(2, CERBERUS, "Cerberus", 9, 5)];
const PRICES = { [MERLIN]: 10_000_000, [CARACAL]: 60_000_000, [CERBERUS]: 200_000_000, [VEXOR]: 40_000_000, [THORAX]: 90_000_000 };
const prices = { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [typeID, quantity]) => sum + quantity * (PRICES[typeID] || 0), 0), unpriced: 0 }) };

const ship = (serial, typeID, name, itemID, rungID, extra = {}) => ({ hullID: `${CHAR}-${serial}`, typeID, name,
  source: HULL_SOURCE_ISSUED, itemID, rungID, acquiredAtMs: serial, ...extra });

// box.level: the member's skill level; box.nowMs the clock; box.failAfterCharge
// refuses the member row save after the next charge (a crash before the hangar row).
// box.owners: who owns each ship item now (shipStands reads it); box.returned
// lists every returnShip call, box.moved the ships it really gave back (as
// kitTaker's returnShip, it moves only a ship the member owns).
function backupSetup({ member = {}, ladder = LADDER, owed = 0, balance = 0, level = 3, ladders = null, ledger = null, log = null } = {}) {
  const rows = new Map([[CHAR, { characterID: CHAR, corporationID: CORP, careerRole: "combat", state: "active",
    homeStationID: STATION, homeSystemID: 30000142, hangar: [], ...member }]]);
  const walletRows = new Map();
  const box = { level, nowMs: 5_000, saveFails: 0, failAfterCharge: false, takes: [], returned: [], moved: [], destroyed: [], nextItemID: 100,
    owners: new Map((member.hangar || []).filter((hull) => hull.itemID).map((hull) => [hull.itemID, CHAR])) };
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
  const wallets = createMemberWallets({ store, now: () => box.nowMs, defer: () => {} });
  store.saveWallet({ characterID: CHAR, balance, journal: [], ...(owed ? { debt: { corporationID: CORP, owed } } : {}) });
  const purchases = createMemberPurchases({ store, wallets, prices, now: () => box.nowMs, ...(ledger ? { ledger } : {}), ...(log ? { log } : {}) });
  const ships = createMemberShips({
    store,
    ladders: ladders || { getLadder: () => ladder, listCareers: () => ["combat"] },
    training: { requirementsMet: (skills, requirements) => requirements.every(([, needed]) => needed <= box.level), itemRequirements: () => [] },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: {
      resolve: () => ({ corporationID: CORP, stationID: STATION, solarSystemID: 30000142, office: { officeID: 264 } }),
      destroyIssuedHull: (ownerID, itemID) => {
        box.destroyed.push(itemID);
        box.owners.delete(itemID);
        return { success: true };
      },
      returnHull: () => ({ success: true }),
      moveIssuedHull: () => ({ success: true }),
    },
    projectSkills: () => ({}),
    publish: () => {},
    DeadlineQueue,
    orderStatus: () => ({ ready: true, status: "ready", reason: null }),
    // A new ship is a new item; a refit keeps the ship's item.
    takeKit: async (row, order) => {
      box.takes.push([order.kind, order.rungID, order.hullID || null]);
      if (order.kind === "refit") {
        const hull = row.hangar.find((entry) => entry.hullID === order.hullID);
        return { success: true, data: { itemID: hull.itemID, typeID: hull.typeID, name: hull.name, refit: true, before: [], contents: [[3001, 1]] } };
      }
      box.nextItemID += 1;
      box.owners.set(box.nextItemID, CHAR);
      return { success: true, data: { itemID: box.nextItemID, typeID: order.hullTypeID, name: order.hullName, contents: [] } };
    },
    returnShip: async (row, hull) => {
      box.returned.push(hull.itemID);
      if (box.owners.get(hull.itemID) !== row.characterID) return { success: true, data: { gone: true } };
      box.owners.set(hull.itemID, CORP);
      box.moved.push(hull.itemID);
      return { success: true };
    },
    shipStands: (row, shipRef) => box.owners.get(shipRef.itemID) === row.characterID,
    purchases: () => purchases,
    now: () => box.nowMs,
    setTimer: () => null,
    clearTimer: () => {},
  });
  const row = () => rows.get(CHAR);
  const items = () => row().hangar.map((hull) => hull.itemID);
  const backups = () => ships.describe(row(), box.nowMs).hangar.filter((hull) => hull.backup).map((hull) => hull.itemID);
  const activeItem = () => (row().hangar.find((hull) => hull.hullID === row().activeHullID) || {}).itemID || null;
  return { ships, rows, walletRows, wallets, purchases, box, row, items, backups, activeItem };
}

const flyingMerlin = () => ({ hangar: [ship(1, MERLIN, "Merlin", 11, "combat_1")], activeHullID: `${CHAR}-1`, nextHullSerial: 2 });

test("an upgrade keeps the old ship as the one backup; the next upgrade gives the older backup back", async () => {
  const ctx = backupSetup({ member: flyingMerlin() });
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.box.takes, [["upgrade", "combat_2", null]]);
  assert.deepEqual(ctx.box.returned, [], "the Merlin stays");
  assert.deepEqual(ctx.items(), [11, 101]);
  assert.equal(ctx.activeItem(), 101, "the Caracal is flown");
  assert.deepEqual(ctx.backups(), [11]);
  // Trained for Combat 3: the Cerberus comes, the Merlin goes back, the Caracal is the backup.
  ctx.box.level = 5;
  ctx.box.nowMs = 9_000;
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.box.takes.map(([kind, rungID]) => [kind, rungID]), [["upgrade", "combat_2"], ["upgrade", "combat_3"]]);
  assert.deepEqual(ctx.box.returned, [11]);
  assert.deepEqual(ctx.items(), [101, 102]);
  assert.equal(ctx.activeItem(), 102);
  assert.deepEqual(ctx.backups(), [101]);
  // The backup was bought (it carries its purchase); keeping it charged nothing more.
  const caracal = ctx.row().hangar.find((hull) => hull.itemID === 101);
  assert.equal(caracal.purchase.key, `buy:kit:${CHAR}:5000:upgrade:combat_2`);
  const debt = ctx.walletRows.get(CHAR).debt;
  assert.deepEqual(debt.bought.map((line) => [line.kind, line.price]), [["upgrade", 60_000_000], ["upgrade", 200_000_000]]);
  assert.equal(debt.owed, 260_000_000);
});

test("of several older ships the best-ranked stays as the backup, the one flown among equals; the rest go back", async () => {
  const ctx = backupSetup({ level: 5, member: {
    hangar: [ship(1, MERLIN, "Merlin", 11, "combat_1"), ship(2, CARACAL, "Caracal", 12, "combat_2"),
      ship(3, CARACAL, "Caracal", 13, "combat_2"), ship(4, MERLIN, "Merlin", 14, "combat_1")],
    activeHullID: `${CHAR}-3`, nextHullSerial: 5,
  } });
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.box.returned, [11, 12, 14]);
  assert.deepEqual(ctx.items(), [13, 101]);
  assert.deepEqual(ctx.backups(), [13]);
});

test("after a loss the pod lands, the member flies the backup, and the upgrade for its step is a new loan on the same debt", async () => {
  const ctx = backupSetup({ member: flyingMerlin() });
  await ctx.ships.reviewShip(CHAR);
  const owedBefore = ctx.walletRows.get(CHAR).debt.owed;
  assert.equal(ctx.ships.recordLoss(ctx.row(), { solarSystemID: 30000142 }).success, true);
  assert.deepEqual(ctx.box.destroyed, [101], "the Caracal is lost");
  assert.equal(ctx.row().activeHullID, null, "in its pod");
  assert.equal(ctx.row().shipOrder, null, "no order while the pod flies");
  // The pod lands: the Merlin it kept is its ship again, and no longer a backup.
  ctx.box.nowMs += POD_RETURN_MS;
  assert.deepEqual(ctx.ships.processDue(ctx.box.nowMs), [CHAR]);
  assert.equal(ctx.activeItem(), 11);
  assert.deepEqual(ctx.backups(), []);
  const wanted = ctx.ships.wantedOrder(ctx.row(), ctx.box.nowMs);
  assert.deepEqual([wanted.kind, wanted.rung.rungID], ["upgrade", "combat_2"], "an upgrade, not a replacement");
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.box.takes.map(([kind, rungID]) => [kind, rungID]), [["upgrade", "combat_2"], ["upgrade", "combat_2"]]);
  assert.deepEqual(ctx.box.returned, [], "the Merlin is the backup again");
  assert.deepEqual(ctx.items(), [11, 102]);
  assert.equal(ctx.activeItem(), 102);
  assert.deepEqual(ctx.backups(), [11]);
  const debt = ctx.walletRows.get(CHAR).debt;
  assert.equal(debt.owed, owedBefore + 60_000_000, "the new Caracal is a new loan on the same debt");
  assert.equal(debt.bought.length, 2);
});

test("over the debt cap no upgrade is ordered while the backup flies", async () => {
  const ctx = backupSetup({ member: {
    hangar: [ship(1, MERLIN, "Merlin", 11, "combat_1"), ship(2, CARACAL, "Caracal", 12, "combat_2")],
    activeHullID: `${CHAR}-2`, nextHullSerial: 3,
  }, owed: DEBT_CAP - 1_000_000 });
  assert.equal(ctx.ships.recordLoss(ctx.row(), { solarSystemID: 30000142 }).success, true);
  ctx.box.nowMs += POD_RETURN_MS;
  ctx.ships.processDue(ctx.box.nowMs);
  assert.equal(ctx.activeItem(), 11, "the backup flies");
  const result = await ctx.ships.reviewShip(CHAR);
  assert.equal(result.data.order, null);
  assert.equal(result.data.reason, "DEBT_CAP");
  assert.equal(ctx.row().shipOrder, null);
  assert.deepEqual(ctx.box.takes, []);
  assert.equal(ctx.ships.describe(ctx.row(), ctx.box.nowMs).nextShip.reason, "DEBT_CAP");
  assert.equal(ctx.walletRows.get(CHAR).debt.owed, DEBT_CAP - 1_000_000, "nothing charged");
});

test("a kicked member's backup goes back with its other ships", () => {
  const ctx = backupSetup({ member: {
    hangar: [ship(1, MERLIN, "Merlin", 11, "combat_1"), ship(2, CARACAL, "Caracal", 12, "combat_2")],
    activeHullID: `${CHAR}-2`, nextHullSerial: 3,
  } });
  assert.deepEqual(ctx.backups(), [11]);
  const result = ctx.ships.returnAllIssuedHulls(ctx.row());
  assert.deepEqual(result.returning.map((hull) => hull.itemID), [11, 12]);
  assert.deepEqual(result.member.hangar, []);
  assert.equal(result.member.activeHullID, null);
});

test("a paid upgrade adopted after a failed hangar save keeps the same one backup", async () => {
  const ctx = backupSetup({ level: 5, member: {
    hangar: [ship(1, MERLIN, "Merlin", 11, "combat_1"), ship(2, CARACAL, "Caracal", 12, "combat_2")],
    activeHullID: `${CHAR}-2`, nextHullSerial: 3,
  } });
  ctx.box.failAfterCharge = true;
  assert.equal((await ctx.ships.reviewShip(CHAR)).success, false, "the hangar row did not land");
  assert.equal(ctx.purchases.paid(ctx.row(), ctx.row().shipOrder), true);
  assert.equal((await ctx.ships.reviewShip(CHAR)).success, true);
  assert.equal(ctx.box.takes.length, 1, "adopted, not taken again");
  // The Merlin went back on the first try (before the row save failed), and
  // only then: the retry drops it from the row instead of giving it back again.
  assert.deepEqual(ctx.box.returned, [11]);
  assert.deepEqual(ctx.box.moved, [11]);
  assert.deepEqual(ctx.items(), [12, 101]);
  assert.deepEqual(ctx.backups(), [12]);
  assert.equal(ctx.walletRows.get(CHAR).debt.bought.length, 1, "charged once");
});

// stepUp refits the highest-ranked ship of the step's hull type. Decided
// 2026-11-21: refitting the backup when only it matches is accepted (the
// member buys only the new modules, no new hull); it then outranks the ship
// flown, so it is flown and the other one is the backup.
const V = (index, hullTypeID, hullName, fittingID) => rung(index, hullTypeID, hullName, fittingID, 0);

test("a refit that only the backup's hull type matches refits the backup, which is then flown; the old ship is the backup", async () => {
  const ladder = [V(0, VEXOR, "Vexor", 21), V(1, THORAX, "Thorax", 22), V(2, VEXOR, "Vexor", 23)];
  const ctx = backupSetup({ ladder, member: {
    hangar: [ship(1, VEXOR, "Vexor", 11, "combat_1"), ship(2, THORAX, "Thorax", 12, "combat_2")],
    activeHullID: `${CHAR}-2`, nextHullSerial: 3,
  } });
  assert.deepEqual(ctx.backups(), [11]);
  const wanted = ctx.ships.wantedOrder(ctx.row(), ctx.box.nowMs);
  assert.deepEqual([wanted.kind, wanted.hull.itemID], ["refit", 11]);
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.box.takes, [["refit", "combat_3", `${CHAR}-1`]]);
  assert.deepEqual(ctx.items(), [11, 12], "no new hull, nothing returned");
  assert.deepEqual(ctx.box.returned, []);
  assert.equal(ctx.row().hangar[0].rungID, "combat_3");
  assert.equal(ctx.activeItem(), 11, "the refitted Vexor is flown");
  assert.deepEqual(ctx.backups(), [12], "the Thorax is the backup");
  assert.deepEqual(ctx.walletRows.get(CHAR).debt.bought.map((line) => [line.kind, line.price]), [["refit", 0]], "only the new modules");
});

test("a refit both the flown ship and the backup could take goes to the flown ship", async () => {
  const ladder = [V(0, VEXOR, "Vexor", 21), V(1, VEXOR, "Vexor", 22), V(2, VEXOR, "Vexor", 23)];
  const ctx = backupSetup({ ladder, member: {
    hangar: [ship(1, VEXOR, "Vexor", 11, "combat_1"), ship(2, VEXOR, "Vexor", 12, "combat_2")],
    activeHullID: `${CHAR}-2`, nextHullSerial: 3,
  } });
  const wanted = ctx.ships.wantedOrder(ctx.row(), ctx.box.nowMs);
  assert.deepEqual([wanted.kind, wanted.hull.itemID], ["refit", 12]);
  await ctx.ships.reviewShip(CHAR);
  assert.equal(ctx.activeItem(), 12);
  assert.deepEqual(ctx.backups(), [11]);
});

// ---- review findings (2026-11-21) ----

test("a ship given back by a try whose row save failed is never flown, kept or given back again after a loss", async () => {
  const ctx = backupSetup({ level: 5, member: {
    hangar: [ship(1, MERLIN, "Merlin", 11, "combat_1"), ship(2, CARACAL, "Caracal", 12, "combat_2")],
    activeHullID: `${CHAR}-2`, nextHullSerial: 3,
  } });
  ctx.box.failAfterCharge = true;
  assert.equal((await ctx.ships.reviewShip(CHAR)).success, false, "the Cerberus is charged, the row save fails");
  assert.deepEqual(ctx.box.moved, [11], "the Merlin went back before the save");
  assert.deepEqual(ctx.items(), [11, 12], "the stored row still lists it");
  // The Caracal is lost before the retry; the paid order stays.
  assert.equal(ctx.ships.recordLoss(ctx.row(), { solarSystemID: 30000142 }).success, true);
  assert.ok(ctx.row().shipOrder, "the paid order is kept");
  // The pod lands: the Merlin is the corp's now, so it is dropped, not flown.
  ctx.box.nowMs += POD_RETURN_MS;
  ctx.ships.processDue(ctx.box.nowMs);
  assert.equal(ctx.activeItem(), null);
  assert.deepEqual(ctx.items(), []);
  // The retry adopts the paid Cerberus; no ghost backup, nothing given back twice.
  assert.equal((await ctx.ships.reviewShip(CHAR)).success, true);
  assert.deepEqual(ctx.items(), [101]);
  assert.equal(ctx.activeItem(), 101);
  assert.deepEqual(ctx.backups(), []);
  assert.deepEqual(ctx.box.returned, [11], "returnShip was not called on the Merlin again");
  assert.deepEqual(ctx.box.takes.length, 1);
});

test("an upgrade drops a ship the member no longer owns from its row instead of keeping it as the backup", async () => {
  const ctx = backupSetup({ level: 5, member: {
    hangar: [ship(1, MERLIN, "Merlin", 11, "combat_1"), ship(2, CARACAL, "Caracal", 12, "combat_2")],
    activeHullID: `${CHAR}-1`, nextHullSerial: 3,
  } });
  // The Caracal (the best-ranked old ship) is another pilot's now.
  ctx.box.owners.set(12, 90000002);
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.items(), [11, 101], "the Merlin it owns is the backup; the Caracal left the row");
  assert.deepEqual(ctx.backups(), [11]);
  assert.deepEqual(ctx.box.returned, [], "the other pilot's ship was never handed to returnShip");
  assert.equal(ctx.box.owners.get(12), 90000002);
});

// A plan raised after the member held a step: Combat 3 now needs level 6 by its
// plan, while its fit's own skills stay at level 5.
const raisedLadder = () => {
  const ladder = LADDER.map((entry) => ({ ...entry }));
  ladder[2] = { ...ladder[2], requirements: [[3330, 5]], fitRequirements: [[3330, 5]] };
  return ladder;
};

test("after a loss the order is the step it held, with a backup and without, when the CEO raised that step's plan", async () => {
  const ladder = raisedLadder();
  const ctx = backupSetup({ ladder, level: 5, member: flyingMerlin() });
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual([ctx.items(), ctx.backups(), ctx.row().maxHeldRungIndex], [[11, 101], [11], 2], "Cerberus flown, Merlin kept");
  ladder[2].requirements = [[3330, 6]];
  // Without a backup: the replacement at the held step.
  const lone = { ...ctx.row(), hangar: [], activeHullID: null, lossCount: 1 };
  const grounded = ctx.ships.wantedOrder(lone, ctx.box.nowMs);
  assert.deepEqual([grounded.kind, grounded.rung.rungID], ["replacement", "combat_3"]);
  // With a backup: the Cerberus is lost, the Merlin flies, the upgrade is to the held step too.
  ctx.ships.recordLoss(ctx.row(), { solarSystemID: 30000142 });
  ctx.box.nowMs += POD_RETURN_MS;
  ctx.ships.processDue(ctx.box.nowMs);
  assert.equal(ctx.activeItem(), 11);
  const wanted = ctx.ships.wantedOrder(ctx.row(), ctx.box.nowMs);
  assert.deepEqual([wanted.kind, wanted.rung.rungID], ["upgrade", "combat_3"]);
  // A step it never held still needs its plan's skills.
  const fresh = { ...ctx.row(), maxHeldRungIndex: 0 };
  const below = ctx.ships.wantedOrder(fresh, ctx.box.nowMs);
  assert.deepEqual([below.kind, below.rung.rungID], ["upgrade", "combat_2"]);
});

test("of two equal-ranked old ships the one flown stays as the backup, though the other is newer", async () => {
  const ctx = backupSetup({ level: 5, member: {
    hangar: [ship(1, CARACAL, "Caracal", 11, "combat_2"), ship(2, CARACAL, "Caracal", 12, "combat_2")],
    activeHullID: `${CHAR}-1`, nextHullSerial: 3,
  } });
  assert.deepEqual(ctx.backups(), [12], "before the upgrade the flown Caracal is the main ship");
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.box.returned, [12]);
  assert.deepEqual(ctx.items(), [11, 101]);
  assert.deepEqual(ctx.backups(), [11]);
});

// Review (N9): only a ship of the member's own ladder may be its backup.
test("LU: an off-ladder ship (an old industrial hull) is never kept as the backup on an upgrade", async () => {
  const ITERON = 650;
  const ctx = backupSetup({ member: {
    hangar: [ship(1, ITERON, "Iteron", 10, "industrial_1"), ship(2, MERLIN, "Merlin", 11, "combat_1")],
    activeHullID: `${CHAR}-2`, nextHullSerial: 3,
  } });
  assert.deepEqual(ctx.backups(), [], "the Iteron is no combat backup");
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.box.takes, [["upgrade", "combat_2", null]]);
  assert.deepEqual(ctx.box.moved, [10], "the Iteron goes back");
  assert.deepEqual(ctx.backups(), [11], "the Merlin is the backup");
});

// Second review (N9): a kit over the debt cap waits for the member to pay. The review goes on, the
// warning is logged once, and the kit is charged exactly once when the hold clears.
test("LU: an upgrade over the cap while the wallet is held waits, then is charged once when the hold clears", async () => {
  const hold = { kind: "saleRun" };
  const warnings = [];
  const ctx = backupSetup({ member: flyingMerlin(), owed: DEBT_CAP - 1_000_000, balance: 60_000_000,
    ledger: { holder: () => hold.kind ? hold : null }, log: { warn: (line) => warnings.push(line) } });
  const first = await ctx.ships.reviewShip(CHAR);
  assert.equal(first.success, true, JSON.stringify(first));
  assert.deepEqual(ctx.box.takes, [["upgrade", "combat_2", null]]);
  assert.ok(ctx.row().shipOrder && ctx.row().shipOrder.ship.itemID === 101, "the taken Caracal waits on its order");
  assert.deepEqual(ctx.items(), [11], "not on the row yet");
  const debtOf = () => ctx.walletRows.get(CHAR).debt;
  assert.deepEqual([debtOf().owed, debtOf().writtenOff || 0, ctx.walletRows.get(CHAR).balance], [DEBT_CAP - 1_000_000, 0, 60_000_000], "nothing charged or written off");
  // More docked reviews while the hold stands: no new take, one warning in all.
  for (let review = 0; review < 3; review += 1) {
    ctx.box.nowMs += 1000;
    assert.equal((await ctx.ships.reviewShip(CHAR)).success, true);
  }
  assert.equal(ctx.box.takes.length, 1);
  assert.equal(warnings.filter((line) => /PLAYER_CORP_DEBT_CAP/.test(line)).length, 1);
  // The hold clears: the wallet pays, the Caracal joins the row, the Merlin is the backup.
  hold.kind = null;
  ctx.box.nowMs += 1000;
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.items(), [11, 101]);
  assert.equal(ctx.activeItem(), 101);
  assert.deepEqual(ctx.backups(), [11]);
  assert.deepEqual([ctx.walletRows.get(CHAR).balance, debtOf().owed, debtOf().writtenOff || 0], [0, DEBT_CAP - 1_000_000, 0]);
  assert.equal(debtOf().bought.length, 1);
  // Charged once: later reviews change nothing.
  ctx.box.nowMs += 1000;
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual([ctx.box.takes.length, debtOf().bought.length, ctx.walletRows.get(CHAR).balance], [1, 1, 0]);
});

test("LU: a member that loses its ship while an upgrade waits at the cap gets it, the excess written off (E11)", async () => {
  const hold = { kind: "saleRun" };
  const ctx = backupSetup({ member: flyingMerlin(), owed: DEBT_CAP - 1_000_000, balance: 60_000_000, ledger: { holder: () => hold.kind ? hold : null } });
  await ctx.ships.reviewShip(CHAR);
  assert.equal(ctx.row().shipOrder.ship.itemID, 101, "waiting at the cap");
  // The Merlin is lost: the waiting order stays, the pod lands with no ship it can fly.
  assert.equal(ctx.ships.recordLoss(ctx.row(), { solarSystemID: 30000142 }).success, true);
  assert.deepEqual(ctx.box.destroyed, [11]);
  ctx.box.nowMs += POD_RETURN_MS;
  ctx.ships.processDue(ctx.box.nowMs);
  assert.equal(ctx.row().shipOrder.ship.itemID, 101);
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.items(), [101], "the Caracal is its ship now");
  assert.equal(ctx.activeItem(), 101);
  const debt = ctx.walletRows.get(CHAR).debt;
  assert.deepEqual([debt.owed, debt.writtenOff], [DEBT_CAP, 59_000_000], "1 M on loan, the rest over the cap written off");
});

// Last N9 check: a kit whose charge waits at the cap lives only on its order's ship.
test("LU: a kicked member's waiting kit ship goes back with its other ships", async () => {
  const ctx = backupSetup({ member: flyingMerlin(), owed: DEBT_CAP - 1_000_000, balance: 60_000_000, ledger: { holder: () => ({ kind: "saleRun" }) } });
  await ctx.ships.reviewShip(CHAR);
  assert.equal(ctx.row().shipOrder.ship.itemID, 101, "waiting at the cap, not on the row");
  const result = ctx.ships.returnAllIssuedHulls(ctx.row());
  assert.deepEqual(result.returning.map((hull) => hull.itemID), [11, 101], "the Merlin and the waiting Caracal");
  assert.equal(result.member.shipOrder, null);
  assert.deepEqual(result.member.hangar, []);
  // Given back as the kick does it (returnShips): the corp holds both again.
  await Promise.all(result.returning.map((hull) => ctx.ships.returnShips(ctx.row(), [hull])));
  assert.deepEqual([ctx.box.owners.get(11), ctx.box.owners.get(101)], [CORP, CORP]);
});

test("LU: a waiting kit ship that is gone before it is charged closes its order; nothing is charged or written off", async () => {
  const hold = { kind: "saleRun" };
  const ctx = backupSetup({ member: flyingMerlin(), owed: DEBT_CAP - 1_000_000, balance: 60_000_000, ledger: { holder: () => hold.kind ? hold : null } });
  await ctx.ships.reviewShip(CHAR);
  assert.equal(ctx.row().shipOrder.ship.itemID, 101);
  // The Caracal is destroyed (or now another pilot's) before the hold clears.
  ctx.box.owners.delete(101);
  hold.kind = null;
  ctx.box.nowMs += 1000;
  await ctx.ships.reviewShip(CHAR);
  const debt = ctx.walletRows.get(CHAR).debt;
  assert.deepEqual([debt.owed, debt.writtenOff || 0, (debt.bought || []).length, ctx.walletRows.get(CHAR).balance], [DEBT_CAP - 1_000_000, 0, 1, 0],
    "only the new order's kit is charged, from the wallet, once");
  assert.ok(!ctx.items().includes(101), "the gone ship never joins the row");
  assert.deepEqual(ctx.box.takes.map(([kind]) => kind), ["upgrade", "upgrade"], "the closed order is placed and taken again");
  assert.deepEqual(ctx.items(), [11, 102]);
});

// ---- money review fixes (2026-12-07) ----

const piCost = (ctx, amount) => {
  const wallet = ctx.walletRows.get(CHAR);
  ctx.walletRows.set(CHAR, { ...wallet, journal: [...(wallet.journal || []), { key: `raw:pi-tax:${ctx.box.nowMs}`, amount: -amount, atMs: ctx.box.nowMs }] });
};

test("LU: the order cap counts only what the charge may spend: a PI pilot's reserve keeps an upgrade it cannot pay for untaken", async () => {
  const ctx = backupSetup({ member: flyingMerlin(), owed: DEBT_CAP - 1_000_000, balance: 60_000_000 });
  piCost(ctx, 55_000_000);
  assert.equal(ctx.purchases.roomOf(ctx.row()), 6_000_000, "1 M of loan room and 5 M the wallet may spend");
  assert.equal(ctx.ships.wantedOrder(ctx.row()).reason, "DEBT_CAP");
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.box.takes, [], "no kit is taken that the charge would refuse");
  assert.equal(ctx.walletRows.get(CHAR).balance, 60_000_000);
});

test("LU: a taken kit waiting at the cap goes back to the corp after a day, and its order closes", async () => {
  const hold = { kind: "saleRun" };
  const warnings = [];
  const ctx = backupSetup({ member: flyingMerlin(), owed: DEBT_CAP - 1_000_000, balance: 60_000_000,
    ledger: { holder: () => (hold.kind ? hold : null) }, log: { warn: (line) => warnings.push(line) } });
  await ctx.ships.reviewShip(CHAR);
  assert.equal(ctx.row().shipOrder.ship.itemID, 101, "the taken Caracal waits on its order");
  ctx.box.nowMs += 1000;
  await ctx.ships.reviewShip(CHAR);
  const since = ctx.row().shipOrder.capWaitSinceMs;
  assert.ok(since > 0, "the wait is stamped");
  ctx.box.nowMs = since + 23 * 3600 * 1000;
  await ctx.ships.reviewShip(CHAR);
  assert.equal(ctx.row().shipOrder.ship.itemID, 101, "still waiting within the day");
  assert.deepEqual(ctx.box.moved, []);
  // Its PI costs rose meanwhile: the charge can never be paid from the wallet.
  piCost(ctx, 59_000_000);
  ctx.box.nowMs = since + 24 * 3600 * 1000;
  await ctx.ships.reviewShip(CHAR);
  assert.deepEqual(ctx.box.moved, [101], "the kit went back to the corp");
  assert.equal(ctx.row().shipOrder, null, "the order closed; the cap holds the next before a take");
  assert.equal(ctx.box.takes.length, 1, "nothing taken again");
  assert.deepEqual([ctx.walletRows.get(CHAR).debt.owed, (ctx.walletRows.get(CHAR).debt.bought || []).length], [DEBT_CAP - 1_000_000, 0], "nothing charged");
  assert.deepEqual(ctx.items(), [11], "the member keeps flying its Merlin");
});
