"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { RETRY_CHARGE_MS, createAmmoUse } = require("../src/_secondary/playerCorporations/jobs/ammoUse");

const CORP = 98000001;
const KESTREL = 602;
const LAUNCHER = 499;
const MISSILE = 209;
const RUNG = {
  hullTypeID: KESTREL,
  fit: { name: "[Auto Corp] Kestrel" },
  modules: [{ typeID: LAUNCHER, quantity: 4 }],
  charges: [{ typeID: MISSILE, moduleTypeIDs: [LAUNCHER], quantityPerModule: 40 }],
};

function setup(stacks = [{ itemID: 71, typeID: MISSILE, ownerID: CORP, quantity: 100 }, { itemID: 72, typeID: MISSILE, ownerID: CORP, quantity: 500 }]) {
  const items = new Map(stacks.map((item) => [item.itemID, { ...item }]));
  const receipts = new Map();
  const itemStore = {
    consumeInventoryItemQuantityIdempotent: (itemID, quantity, { receiptKey }) => {
      if (receipts.has(receiptKey)) return receipts.get(receiptKey);
      const item = items.get(itemID);
      if (!item || item.quantity < quantity) return { success: false, errorMsg: "INSUFFICIENT_ITEMS" };
      item.quantity -= quantity;
      if (!item.quantity) items.delete(itemID);
      receipts.set(receiptKey, { success: true });
      return { success: true };
    },
  };
  let nowMs = 10 * 24 * 3600 * 1000;
  const ammo = createAmmoUse({
    rungOf: (member, typeID) => (typeID === KESTREL ? RUNG : null),
    listConsumableStacks: () => [...items.values()],
    itemStore: () => itemStore,
    now: () => nowMs,
  });
  return { ammo, items, setNow: (value) => { nowMs = value; } };
}

const member = { characterID: 5, corporationID: CORP, careerRole: "combat" };

test("a ratting window draws one load of its fit's charges from Consumables, once", () => {
  const { ammo, items } = setup();
  const window = { corporationID: CORP, characterID: 5, key: "w:5:1", activity: "ratting", shipTypeID: KESTREL, windowEndMs: 10 * 24 * 3600 * 1000 };
  // 4 launchers x 40 = 160: all of the first stack, 60 of the second.
  assert.equal(ammo.onWindow(window, member), 160);
  assert.equal(items.has(71), false);
  assert.equal(items.get(72).quantity, 440);
  assert.equal(ammo.onWindow(window, member), 0, "the same window again draws nothing");
  assert.equal(items.get(72).quantity, 440);
  assert.equal(ammo.onWindow({ ...window, key: "w:5:2", activity: "mining" }, member), 0, "only ratting burns");
  assert.deepEqual(ammo.targets(CORP), [{ typeID: MISSILE, quantity: 160 }]);
});

test("a window short of ammo still counts its use; the target is the last seven days", () => {
  const { ammo, setNow } = setup([]);
  const day = 24 * 3600 * 1000;
  ammo.onWindow({ corporationID: CORP, key: "a", activity: "ratting", shipTypeID: KESTREL, windowEndMs: 2 * day }, member);
  ammo.onWindow({ corporationID: CORP, key: "b", activity: "ratting", shipTypeID: KESTREL, windowEndMs: 9 * day }, member);
  assert.deepEqual(ammo.targets(CORP), [{ typeID: MISSILE, quantity: 160 }], "the window 8 days ago is dropped");
  setNow(20 * day);
  assert.deepEqual(ammo.targets(CORP), []);
});

const NOW = 10 * 24 * 3600 * 1000;
const fighter = (characterID) => ({ characterID, shipTypeID: KESTREL, member: { characterID, corporationID: CORP, careerRole: "combat" } });

test("an op's fighting draws one load per member, keyed by op, unit and member", () => {
  const { ammo, items } = setup();
  const fight = { corporationID: CORP, opID: `${CORP}-3`, unit: "chunk:1", atMs: NOW, attendees: [fighter(6), fighter(5)] };
  assert.deepEqual(ammo.onFight(fight), { loads: 2, missing: 0, roundsByType: { [MISSILE]: 320 } });
  // 2 x 160 of the 600 on hand.
  assert.equal(items.has(71), false);
  assert.equal(items.get(72).quantity, 280);
  assert.deepEqual(ammo.onFight(fight), { loads: 2, missing: 0, roundsByType: { [MISSILE]: 320 } }, "a replayed chunk reports the same and draws nothing more");
  assert.equal(items.get(72).quantity, 280);
  // The next unit draws again: 280 left, 320 wanted, so one load is 40 short.
  assert.deepEqual(ammo.onFight({ ...fight, unit: "chunk:3" }), { loads: 2, missing: 1, roundsByType: { [MISSILE]: 280 } });
  assert.equal(items.has(72), false);
});

test("fighting counts toward the same seven day target as idle windows", () => {
  const { ammo } = setup();
  ammo.onWindow({ corporationID: CORP, key: "w:5:1", activity: "ratting", shipTypeID: KESTREL, windowEndMs: NOW }, member);
  ammo.onFight({ corporationID: CORP, opID: `${CORP}-3`, unit: "stop:0", atMs: NOW, attendees: [fighter(5), fighter(6)] });
  assert.deepEqual(ammo.targets(CORP), [{ typeID: MISSILE, quantity: 480 }]);
});

test("a fleet short of ammo still fights and counts the loads it could not fill, once", () => {
  const { ammo } = setup([{ itemID: 71, typeID: MISSILE, ownerID: CORP, quantity: 200 }]);
  const fight = { corporationID: CORP, opID: `${CORP}-3`, unit: "chunk:1", atMs: NOW, attendees: [fighter(5), fighter(6), fighter(7)] };
  // 200 on hand: the first load is filled, the second is 40 short, the third gets none.
  assert.deepEqual(ammo.onFight(fight), { loads: 3, missing: 2, roundsByType: { [MISSILE]: 200 } });
  assert.deepEqual(ammo.onFight(fight), { loads: 3, missing: 2, roundsByType: { [MISSILE]: 200 } }, "the saved result, not a new count");
  assert.deepEqual(ammo.targets(CORP), [{ typeID: MISSILE, quantity: 480 }], "use is recorded whether or not it was drawn");
});

test("a hull whose fit carries no charges, or a member not known, draws nothing", () => {
  const { ammo } = setup();
  const result = ammo.onFight({
    corporationID: CORP,
    opID: `${CORP}-3`,
    unit: "chunk:1",
    attendees: [{ characterID: 5, shipTypeID: 99999, member }, { characterID: 6, shipTypeID: KESTREL, member: null }],
  });
  assert.deepEqual(result, { loads: 0, missing: 0, roundsByType: {} });
});

// ---- per base (operation centers step 8b) ----

const HQ_STATION = 60000001;
const BASE_STATION = 60000002;

function setupStations({ hq = [], base = [], baseOf = () => BASE_STATION, flushTableSync, syncWaitMs } = {}) {
  const offices = { 0: new Map(hq.map((item) => [item.itemID, { ...item }])), [BASE_STATION]: new Map(base.map((item) => [item.itemID, { ...item }])) };
  const asked = [];
  const itemStore = {
    findItemById: (itemID) => Object.values(offices).map(items => items.get(itemID)).find(Boolean),
    consumeInventoryItemQuantityIdempotent: (itemID, quantity) => {
      for (const items of Object.values(offices)) {
        const item = items.get(itemID);
        if (!item) continue;
        item.quantity -= quantity;
        if (!item.quantity) items.delete(itemID);
        return { success: true };
      }
      return { success: false, errorMsg: "GONE" };
    },
  };
  const rows = {};
  const repo = {
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: rows[path] };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = value;
      return { success: true, data: Object.keys(data).length ? data : null };
    },
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: (table, path) => { delete rows[path]; return { success: true }; },
    flushTableSync,
  };
  const ammo = createAmmoUse({
    rungOf: () => RUNG,
    listConsumableStacks: (corpID, stationID) => { asked.push(stationID || 0); return [...offices[stationID || 0].values()]; },
    itemStore: () => itemStore,
    baseStationOf: baseOf,
    hqStationOf: () => HQ_STATION,
    repo,
    table: "t",
    syncWaitMs,
    now: () => NOW,
  });
  return { ammo, offices, asked, rows };
}

const window = (key) => ({ corporationID: CORP, characterID: 5, key, activity: "ratting", shipTypeID: KESTREL, windowEndMs: NOW });

test("a pending fleet draw keeps its original office, division and stack on retry", () => {
  let durable = false;
  const fences = [];
  const { ammo, offices, rows } = setupStations({
    base: [{ itemID: 2, typeID: MISSILE, ownerID: CORP, locationID: 70, flagID: 118, quantity: 160 }],
    hq: [{ itemID: 3, typeID: MISSILE, ownerID: CORP, locationID: 71, flagID: 118, quantity: 500 }],
    syncWaitMs: () => 250,
    flushTableSync: (table, options) => {
      fences.push({ table, ...options });
      return { success: durable, pending: !durable };
    },
  });
  const fight = { corporationID: CORP, opID: `${CORP}-3`, unit: "slot:0", atMs: NOW, attendees: [fighter(5)] };
  assert.deepEqual(ammo.onFight(fight), { loads: 0, missing: 0, pending: true });
  assert.deepEqual(fences, [{ table: "t", syncWaitMs: 250, caller: "playerCorp.ammoPlan", onlyPaths: Object.keys(rows) }]);
  assert.deepEqual(Object.values(rows)[0].draws, [{ itemID: 2, typeID: MISSILE, locationID: 70, flagID: 118, quantity: 160 }]);
  assert.equal(offices[BASE_STATION].get(2).quantity, 160);
  offices[BASE_STATION].get(2).flagID = 117;
  durable = true;
  assert.deepEqual(ammo.onFight(fight), { loads: 1, missing: 1, roundsByType: {} });
  assert.deepEqual(Object.values(rows)[0].acceptedDrawIndexes, [], "a planned draw is not evidence of a debit");
  assert.equal(offices[BASE_STATION].get(2).quantity, 160, "the stock left its planned division");
  assert.equal(offices[0].get(3).quantity, 500, "the retry cannot plan a second withdrawal");
});

test("a completed legacy plan with no debit detail is left unpriced and is never redrawn", () => {
  const { ammo, offices, rows } = setupStations({
    hq: [{ itemID: 3, typeID: MISSILE, ownerID: CORP, quantity: 500 }],
  });
  const opID = `${CORP}-3`;
  const unit = "slot:0";
  const key = `/ammoUse/${CORP}/${encodeURIComponent(`op:${opID}:${unit}:5`)}`;
  rows[key] = { atMs: NOW, done: true, short: true,
    lines: [{ typeID: MISSILE, quantity: 160 }], draws: [{ itemID: 2, typeID: MISSILE, quantity: 100 }] };
  const result = ammo.onFight({ corporationID: CORP, opID, unit, atMs: NOW, attendees: [fighter(5)] });
  assert.deepEqual(result, { loads: 1, missing: 1, roundsByType: {}, unverifiedLoads: 1 });
  assert.equal(offices[0].get(3).quantity, 500);
});

test("per base: the load is drawn at the base office and recorded with its station", () => {
  const { ammo, offices, rows } = setupStations({ hq: [{ itemID: 1, typeID: MISSILE, ownerID: CORP, quantity: 1000 }], base: [{ itemID: 2, typeID: MISSILE, ownerID: CORP, quantity: 500 }] });
  assert.equal(ammo.onWindow(window("w1"), member), 160);
  assert.equal(offices[BASE_STATION].get(2).quantity, 340);
  assert.equal(offices[0].get(1).quantity, 1000, "the HQ is untouched");
  assert.equal(Object.values(rows)[0].stationID, BASE_STATION);
});

test("per base: what the base office lacks is drawn from the HQ office; no base office stock falls back whole", () => {
  const stacks = setupStations({ hq: [{ itemID: 1, typeID: MISSILE, ownerID: CORP, quantity: 1000 }], base: [{ itemID: 2, typeID: MISSILE, ownerID: CORP, quantity: 100 }] });
  assert.equal(stacks.ammo.onWindow(window("w1"), member), 160);
  assert.equal(stacks.offices[BASE_STATION].size, 0);
  assert.equal(stacks.offices[0].get(1).quantity, 940);
  const empty = setupStations({ hq: [{ itemID: 1, typeID: MISSILE, ownerID: CORP, quantity: 1000 }] });
  assert.equal(empty.ammo.onWindow(window("w1"), member), 160);
  assert.equal(empty.offices[0].get(1).quantity, 840);
  // The use still belongs to the base.
  assert.deepEqual(empty.ammo.targetsByStation(CORP), { [BASE_STATION]: [{ typeID: MISSILE, quantity: 160 }] });
});

test("per base: a member with no base, or at the HQ, draws at the HQ", () => {
  const stacks = setupStations({ hq: [{ itemID: 1, typeID: MISSILE, ownerID: CORP, quantity: 1000 }], base: [{ itemID: 2, typeID: MISSILE, ownerID: CORP, quantity: 500 }], baseOf: () => 0 });
  stacks.ammo.onWindow(window("w1"), member);
  assert.equal(stacks.offices[0].get(1).quantity, 840);
  assert.equal(stacks.offices[BASE_STATION].get(2).quantity, 500);
  assert.deepEqual(Object.keys(stacks.ammo.targetsByStation(CORP)), [String(HQ_STATION)]);
});

test("per base: targetsByStation splits the last seven days, the total stays the HQ target, old events count as HQ", () => {
  // An event saved before step 8b has no station: it is the HQ's.
  const { ammo: live, rows } = setupStations({});
  rows[`/ammoUse/${CORP}/old`] = { atMs: NOW - 1000, lines: [{ typeID: MISSILE, quantity: 50 }], draws: [], done: true, short: false };
  rows[`/ammoUse/${CORP}/stale`] = { atMs: NOW - 9 * 24 * 3600 * 1000, stationID: BASE_STATION, lines: [{ typeID: MISSILE, quantity: 999 }], draws: [], done: true, short: false };
  live.onWindow(window("w1"), member);
  assert.deepEqual(live.targetsByStation(CORP), {
    [HQ_STATION]: [{ typeID: MISSILE, quantity: 50 }],
    [BASE_STATION]: [{ typeID: MISSILE, quantity: 160 }],
  });
  assert.deepEqual(live.targets(CORP), [{ typeID: MISSILE, quantity: 210 }], "the HQ total is the sum of every base");
});

// ---- X1-b (bounded fences): a draw whose items fence is still pending is NOT done ----------------------------------------------------------------------------------
function setupBounded({ pendings = 0, withBudget = true, refuse = false } = {}) {
  const items = new Map([[71, { itemID: 71, typeID: MISSILE, ownerID: CORP, quantity: 1000 }]]);
  const receipts = new Set();
  const calls = [];
  let held = pendings;
  const itemStore = {
    consumeInventoryItemQuantityIdempotent: (itemID, quantity, options) => {
      calls.push({ itemID, quantity, ...options });
      if (refuse) return { success: false, errorMsg: "ITEM_NOT_FOUND" };                // gone since it was planned: final, not pending
      if (receipts.has(options.receiptKey)) return { success: true, duplicate: true };   // the retry finds the receipt and fences again (now settled)
      const item = items.get(itemID);
      if (!item || item.quantity < quantity) return { success: false, errorMsg: "INSUFFICIENT_ITEMS" };
      item.quantity -= quantity;
      receipts.add(options.receiptKey);
      if (held > 0) { held -= 1; return { success: false, ambiguous: true, pending: true, errorMsg: "FLUSH_PENDING" }; }   // in memory and queued, not durable yet
      return { success: true };
    },
  };
  let nowMs = 10 * 24 * 3600 * 1000;
  const warns = [];
  const ammo = createAmmoUse({
    rungOf: (member, typeID) => (typeID === KESTREL ? RUNG : null),
    listConsumableStacks: () => [...items.values()],
    itemStore: () => itemStore,
    now: () => nowMs,
    log: { warn: line => warns.push(line) },
    ...(withBudget ? { syncWaitMs: () => 250 } : {}),
  });
  return { ammo, items, calls, warns };
}
const windowOf = (key) => ({ corporationID: CORP, characterID: 5, key, activity: "ratting", shipTypeID: KESTREL, windowEndMs: 10 * 24 * 3600 * 1000 });

test("X1-b: each draw's fence is the bounded one ({ syncWaitMs, caller }); without a budget dependency it is the full fence (no options)", () => {
  const bounded = setupBounded();
  bounded.ammo.onWindow(windowOf("w:1"), member);
  assert.ok(bounded.calls.length >= 1);
  assert.ok(bounded.calls.every(call => call.syncWaitMs === 250 && call.caller === "playerCorp.ammo"), JSON.stringify(bounded.calls[0]));
  const plain = setupBounded({ withBudget: false });
  plain.ammo.onWindow(windowOf("w:1"), member);
  assert.ok(plain.calls.every(call => call.syncWaitMs === undefined && call.caller === undefined));
});

test("X1-b: a pending draw is not marked done - the same key's replay finishes it, the stack is drawn once, and a settled event makes no more calls (RED if done:true on pending)", () => {
  const h = setupBounded({ pendings: 1 });
  assert.equal(h.ammo.onWindow(windowOf("w:1"), member), null, "the idle window must wait for the in-memory debit to become durable");
  assert.equal(h.items.get(71).quantity, 840, "drawn once in memory");
  const callsAfterFirst = h.calls.length;
  assert.equal(h.ammo.onWindow(windowOf("w:1"), member), 0, "a replayed window reports nothing new");
  assert.ok(h.calls.length > callsAfterFirst, "the unfinished event is taken again (not skipped as done)");
  assert.equal(h.items.get(71).quantity, 840, "still drawn exactly once: the receipt key answers the retry");
  const settled = h.calls.length;
  h.ammo.onWindow(windowOf("w:1"), member);
  assert.equal(h.calls.length, settled, "now done: a further replay makes no item call");
});

test("X1-b: the next window of the corp finishes an unfinished event first (<= 4 per call); everything is drawn exactly once", () => {
  const h = setupBounded({ pendings: 1 });
  h.ammo.onWindow(windowOf("w:A"), member);                     // pending: A unfinished
  assert.equal(h.items.get(71).quantity, 840);
  const callsOfA = () => h.calls.filter(call => /:w:A:/.test(call.receiptKey)).length;
  assert.equal(callsOfA(), 1);
  h.ammo.onWindow(windowOf("w:B"), member);                     // finishes A (its receipt), then draws B
  assert.equal(callsOfA(), 2, "the next window of the corp took A's unfinished draw again (RED on 50d3a3dc2: the pending draw was marked done, never retried)");
  assert.equal(h.items.get(71).quantity, 680, "A once + B once = 2 x 160");
  const calls = h.calls.length;
  h.ammo.onWindow(windowOf("w:A"), member);
  h.ammo.onWindow(windowOf("w:B"), member);
  assert.equal(h.calls.length, calls, "both events are done");
});

test("X1-b: an ordinary 'gone since planned' answer is final: warned once, the event is done at once (no retry loop)", () => {
  const h = setupBounded({ refuse: true });
  h.ammo.onWindow(windowOf("w:1"), member);
  assert.ok(h.warns.some(line => /not drawn/.test(line)), h.warns.join(" | "));
  const calls = h.calls.length;
  h.ammo.onWindow(windowOf("w:1"), member);
  assert.equal(h.calls.length, calls, "done: the replay makes no item call");
});

// path-keyed repo (read of a prefix returns its children), so a second createAmmoUse over the same repo is a restart
function pathRepo() {
  const rows = new Map();
  return {
    read(_table, path) {
      if (rows.has(path)) return { success: true, data: structuredClone(rows.get(path)) };
      const prefix = `${path}/`;
      const children = {};
      for (const [key, value] of rows) if (key.startsWith(prefix)) children[key.slice(prefix.length)] = structuredClone(value);
      return Object.keys(children).length ? { success: true, data: children } : { success: false, errorMsg: "ENTRY_NOT_FOUND" };
    },
    write(_table, path, value) { rows.set(path, structuredClone(value)); return { success: true }; },
    remove(_table, path) { rows.delete(path); return { success: true }; },
  };
}

test("X1-b crash: a restart in the middle of a load (one draw pending, the event not done) finishes it from its own key - every draw is taken exactly once", () => {
  const items = new Map([[71, { itemID: 71, typeID: MISSILE, ownerID: CORP, quantity: 100 }], [72, { itemID: 72, typeID: MISSILE, ownerID: CORP, quantity: 500 }]]);
  const receipts = new Map();
  let held = 1;
  const itemStore = {
    consumeInventoryItemQuantityIdempotent: (itemID, quantity, options) => {
      if (receipts.has(options.receiptKey)) return { success: true, duplicate: true };
      const item = items.get(itemID);
      item.quantity -= quantity;
      if (!item.quantity) items.delete(itemID);
      receipts.set(options.receiptKey, { operation: "consume-inventory-item-quantity", fingerprint: options.fingerprint });
      if (held > 0) { held -= 1; return { success: false, ambiguous: true, pending: true, errorMsg: "FLUSH_PENDING" }; }
      return { success: true };
    },
    getIdempotentGrantReceipt: (key, options) => {
      assert.equal(options.syncWaitMs, 250, "recovery of an exhausted stack also uses the bounded wait");
      const data = receipts.get(key);
      return { success: true, found: Boolean(data), durable: Boolean(data), data };
    },
  };
  const repo = pathRepo();
  const make = () => createAmmoUse({ rungOf: (m, typeID) => (typeID === KESTREL ? RUNG : null), listConsumableStacks: () => [...items.values()].filter(item => item.quantity > 0),
    itemStore: () => itemStore, repo, table: "playerCorpPlanning", now: () => 10 * 24 * 3600 * 1000, syncWaitMs: () => 250 });
  const first = make();
  first.onWindow(windowOf("w:crash"), member);                       // draw 1 applied + pending: the event stays unfinished, the process dies here
  assert.equal(items.has(71), false, "the first stack is gone in memory");
  assert.equal(items.get(72).quantity, 500, "the second draw has not yet started");
  const restarted = make();                                          // a new process: empty in-memory 'unfinished', the saved event is done:false
  restarted.onWindow(windowOf("w:crash"), member);                   // the key's own replay finishes the event
  assert.equal(items.has(71), false);
  assert.equal(items.get(72).quantity, 440, "the second draw is taken by the replay; the first is not taken again");
  assert.deepEqual(Object.values(repo.read("playerCorpPlanning", `/ammoUse/${CORP}`).data)[0].acceptedDrawIndexes, [0, 1]);
  const settled = receipts.size;
  restarted.onWindow(windowOf("w:crash"), member);
  assert.equal(receipts.size, settled, "done: nothing more is drawn");
});

// ---- supplies bought by the member (corp economy step 3c, 2026-11-21) ----

const { DEBT_CAP, createMemberWallets } = require("../src/_secondary/playerCorporations/playerCorpWallet");
const { createMemberPurchases } = require("../src/_secondary/playerCorporations/playerCorpPurchases");

function repoRows() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: rows[path] };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = value;
      return { success: true, data: Object.keys(data).length ? data : null };
    },
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: (table, path) => { delete rows[path]; return { success: true }; },
  };
}

// A corp office with stock, a saved-events repo and a recording onDrawn.
function chargingSetup({ stock = 500, onDrawn = null } = {}) {
  const clock = { nowMs: NOW };
  const items = new Map([[71, { itemID: 71, typeID: MISSILE, ownerID: CORP, quantity: stock }]]);
  const receipts = new Map();
  const itemStore = {
    consumeInventoryItemQuantityIdempotent: (itemID, quantity, { receiptKey }) => {
      if (receipts.has(receiptKey)) return receipts.get(receiptKey);
      const item = items.get(itemID);
      if (!item || item.quantity < quantity) return { success: false, errorMsg: "INSUFFICIENT_ITEMS" };
      item.quantity -= quantity;
      receipts.set(receiptKey, { success: true });
      return { success: true };
    },
  };
  const repo = repoRows();
  const calls = [];
  const drawnAt = [];
  const ammo = createAmmoUse({
    rungOf: () => RUNG,
    listConsumableStacks: () => [...items.values()].filter((item) => item.quantity > 0),
    itemStore: () => itemStore,
    onDrawn: (corpID, key, characterID, lines, atMs) => {
      calls.push({ corpID, key, characterID, lines });
      drawnAt.push(atMs);
      return onDrawn ? onDrawn(corpID, key, characterID, lines, calls.length) : true;
    },
    repo,
    table: "t",
    now: () => clock.nowMs,
  });
  return { ammo, items, repo, calls, clock, drawnAt };
}

test("supplies: a drawn load is charged once, under its key, for the taken lines", () => {
  const { ammo, calls, repo } = chargingSetup();
  assert.equal(ammo.onWindow(window("w1"), member), 160);
  assert.deepEqual(calls, [{ corpID: CORP, key: `buy:ammo:${CORP}:w1`, characterID: 5, lines: [{ typeID: MISSILE, quantity: 160 }] }]);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, true);
  ammo.onWindow(window("w1"), member);
  assert.equal(calls.length, 1, "the same window again charges nothing more");
});

test("supplies: a replayed event that was not charged is charged, on the same key", () => {
  let fail = true;
  const { ammo, calls, repo } = chargingSetup({ onDrawn: () => !fail });
  ammo.onWindow(window("w1"), member);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].done, true);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, undefined, "a refused charge leaves the event open");
  fail = false;
  ammo.onWindow(window("w1"), member);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].key, calls[0].key);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, true);
  ammo.onWindow(window("w1"), member);
  assert.equal(calls.length, 2);
});

test("supplies: a charge that throws is tried again on the replay", () => {
  let boom = true;
  const { ammo, calls } = chargingSetup({ onDrawn: () => { if (boom) throw new Error("wallet row busy"); return true; } });
  assert.doesNotThrow(() => ammo.onWindow(window("w1"), member));
  boom = false;
  ammo.onWindow(window("w1"), member);
  assert.equal(calls.length, 2);
});

test("supplies: an event from before step 3c has no charge flag and is never charged", () => {
  const { ammo, calls, repo } = chargingSetup();
  const old = { atMs: NOW, stationID: 0, lines: [{ typeID: MISSILE, quantity: 160 }], draws: [{ itemID: 71, typeID: MISSILE, quantity: 160 }], short: false };
  repo.rows[`/ammoUse/${CORP}/old`] = { ...old, done: true };
  repo.rows[`/ammoUse/${CORP}/old2`] = { ...old, done: false };
  ammo.onWindow(window("old"), member);
  ammo.onWindow(window("old2"), member);
  assert.equal(calls.length, 0);
  assert.equal(repo.rows[`/ammoUse/${CORP}/old2`].charged, undefined);
});

test("supplies: only the draws that were taken are charged", () => {
  const { ammo, repo, calls } = chargingSetup({ stock: 500 });
  // A plan saved before a restart, one of whose stacks is gone by the take.
  repo.rows[`/ammoUse/${CORP}/w2`] = { atMs: NOW, stationID: 0, characterID: 5, lines: [{ typeID: MISSILE, quantity: 210 }],
    draws: [{ itemID: 71, typeID: MISSILE, quantity: 160 }, { itemID: 99, typeID: MISSILE, quantity: 50 }], done: false, short: false, charge: true };
  ammo.onWindow(window("w2"), member);
  assert.deepEqual(calls[0].lines, [{ typeID: MISSILE, quantity: 160 }], "item 99 was gone: not charged");
  assert.deepEqual(repo.rows[`/ammoUse/${CORP}/w2`].acceptedDrawIndexes, [0], "only the confirmed debit");
});

test("supplies: a window with no stock to draw charges nothing", () => {
  const { ammo, calls, repo } = chargingSetup({ stock: 0 });
  ammo.onWindow(window("w1"), member);
  assert.equal(calls.length, 0);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, true, "nothing to charge settles the event");
});

// The real wallet and purchases behind onDrawn: wallet first, then a loan, then the cap.
function paidSetup({ balance = 0, perUnit = 1000, owed = 0, walletsDurable = null, order = [] } = {}) {
  const rows = new Map();
  const store = {
    getWallet: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveWallet: (row) => { order.push("wallet saved"); rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    getMember: (id) => (id === 5 ? { characterID: 5, corporationID: CORP, state: "active" } : null),
    listMembers: () => [],
  };
  const wallets = createMemberWallets({ store, now: () => NOW, defer: () => undefined });
  if (balance || owed) store.saveWallet({ characterID: 5, balance, journal: [], ...(owed ? { debt: { corporationID: CORP, owed } } : {}) });
  const purchases = createMemberPurchases({
    store, wallets, now: () => NOW, ...(walletsDurable ? { walletsDurable } : {}),
    prices: { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [, quantity]) => sum + quantity * perUnit, 0), unpriced: 0 }) },
  });
  const set = chargingSetup({ onDrawn: (corpID, key, characterID, lines) => {
    const bought = purchases.buySupplies({ characterID, corporationID: corpID, key, lines });
    return !bought || bought.success === true;
  } });
  const write = set.repo.write;
  set.repo.write = (table, path, value) => {
    if (value && value.charged === true) order.push("event charged");
    return write(table, path, value);
  };
  return { ...set, wallets, store, purchases };
}

// Second review (N9): the wallet buy (playerCorpMembers) and charged: true (playerCorpPlanning) reach
// disk apart, so the wallet table is fenced first; a failed fence leaves the event to be charged again.
test("LU: a supply buy is durable before its event is marked charged; a failed fence charges again, once", () => {
  const order = [];
  let fenceOk = false;
  const { ammo, repo, wallets } = paidSetup({ balance: 1_000_000, order, walletsDurable: () => {
    order.push("wallets flushed");
    return { success: fenceOk };
  } });
  order.length = 0; // the seeded balance
  ammo.onWindow(window("w1"), member);
  assert.deepEqual(order, ["wallet saved", "wallets flushed"], "a failed fence: not marked charged");
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, undefined);
  fenceOk = true;
  ammo.onWindow(window("w1"), member);
  assert.deepEqual(order, ["wallet saved", "wallets flushed", "wallets flushed", "event charged"], "the replay is a duplicate buy, fenced, then charged");
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, true);
  assert.equal(wallets.getBalance(5), 1_000_000 - 160_000, "paid once");
});

test("supplies: the member pays from the wallet first, then a loan, and the cost shows in supplies7d", () => {
  const { ammo, wallets } = paidSetup({ balance: 100_000 });
  ammo.onWindow(window("w1"), member);
  // 160 x 1000 = 160000: 100000 from the wallet, 60000 on loan.
  assert.equal(wallets.getBalance(5), 0);
  const debt = wallets.debtOf(5);
  assert.equal(debt.owed, 60_000);
  assert.equal(debt.supplies7d, 160_000);
  assert.deepEqual(debt.bought, [], "supplies stay out of the kit lines");
  assert.deepEqual(debt.pending.map((entry) => [entry.key, entry.amount]), [[`buy:ammo:${CORP}:w1:buy`, 100_000]]);
  ammo.onWindow(window("w1"), member);
  assert.equal(wallets.debtOf(5).supplies7d, 160_000, "once");
});

test("supplies: a loan past the 1 bil cap is written off", () => {
  const { ammo, wallets } = paidSetup({ perUnit: 1000, owed: DEBT_CAP - 50_000 });
  ammo.onWindow(window("w1"), member);
  const debt = wallets.debtOf(5);
  assert.equal(debt.owed, DEBT_CAP);
  assert.equal(debt.writtenOff, 110_000);
});

test("supplies: someone who is not an active member of the corp is never charged", () => {
  const { ammo, wallets, calls } = paidSetup({ balance: 1_000_000_000 });
  const stranger = { characterID: 7, corporationID: CORP, careerRole: "combat" };
  assert.equal(ammo.onWindow({ ...window("w9"), characterID: 7 }, stranger), 160);
  assert.equal(calls.length, 1);
  assert.equal(wallets.getBalance(7), 0);
  assert.equal(wallets.debtOf(7).supplies7d, 0);
  assert.equal(wallets.getBalance(5), 1_000_000_000);
});

// ---- review fixes (2026-11-21) ----

const DAY = 24 * 3600 * 1000;

test("supplies: a refused charge is charged on the next sweep (usage), once, at most every RETRY_CHARGE_MS", () => {
  let fail = true;
  const { ammo, calls, repo, clock } = chargingSetup({ onDrawn: () => !fail });
  ammo.onWindow(window("w1"), member);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, undefined);
  ammo.targets(CORP);
  assert.equal(calls.length, 2, "the sweep tried it again, still refused");
  fail = false;
  // LU review (N9): the planner reads usage all the time; a refused charge waits RETRY_CHARGE_MS.
  for (let read = 0; read < 5; read += 1) ammo.targets(CORP);
  assert.equal(calls.length, 2, "planner reads within the retry time do not try again");
  clock.nowMs += RETRY_CHARGE_MS;
  ammo.targets(CORP);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].key, calls[0].key);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, true);
  ammo.targets(CORP);
  ammo.targets(CORP);
  assert.equal(calls.length, 3, "charged once");
});

test("supplies: an old event still refused is charged by the sweep before it is dropped", () => {
  let fail = true;
  const { ammo, calls, repo, clock } = chargingSetup({ onDrawn: () => !fail });
  ammo.onWindow(window("w1"), member);
  repo.rows[`/ammoUse/${CORP}/w1`].atMs = NOW - 8 * DAY;
  ammo.targets(CORP);
  assert.ok(repo.rows[`/ammoUse/${CORP}/w1`], "kept while the charge is refused");
  fail = false;
  clock.nowMs += RETRY_CHARGE_MS;
  ammo.targets(CORP);
  assert.equal(calls.length, 3);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`], undefined, "charged, then dropped as old");
  repo.rows[`/ammoUse/${CORP}/w2`] = { atMs: NOW - 31 * DAY, done: true, charge: true, characterID: 5, lines: [], draws: [{ itemID: 71, typeID: MISSILE, quantity: 5 }], acceptedDrawIndexes: [0] };
  fail = true;
  ammo.targets(CORP);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w2`], undefined, "past 30 days it is dropped");
});

test("supplies: a charge that throws ends up charged on the replay", () => {
  let boom = true;
  const { ammo, repo } = chargingSetup({ onDrawn: () => { if (boom) throw new Error("wallet row busy"); return true; } });
  ammo.onWindow(window("w1"), member);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, undefined);
  boom = false;
  ammo.onWindow(window("w1"), member);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, true);
});

test("supplies: a crash after the buy, before the charged mark, charges nothing more on the replay", () => {
  const { ammo, wallets, repo } = paidSetup({ balance: 100_000 });
  ammo.onWindow(window("w1"), member);
  const before = JSON.stringify(wallets.getWallet(5));
  delete repo.rows[`/ammoUse/${CORP}/w1`].charged;
  ammo.onWindow(window("w1"), member);
  ammo.targets(CORP);
  assert.equal(JSON.stringify(wallets.getWallet(5)), before, "the wallet key deduped the buy");
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, true);
});

test("supplies: a member who left the corp or changed corp between the draw and a replay is not charged", () => {
  const { ammo, wallets, store, repo } = paidSetup({ balance: 1_000_000 });
  let state = { corporationID: CORP, state: "active" };
  store.getMember = (id) => (id === 5 ? { characterID: 5, ...state } : null);
  let fail = true;
  const realSave = store.saveWallet;
  store.saveWallet = (row) => (fail ? { success: false } : realSave(row));
  ammo.onWindow(window("w1"), member);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, undefined, "the wallet save failed: not charged yet");
  fail = false;
  state = { corporationID: CORP + 1, state: "active" };
  ammo.onWindow(window("w1"), member);
  assert.equal(wallets.getBalance(5), 1_000_000);
  assert.equal(wallets.debtOf(5).supplies7d, 0);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, true, "nothing to charge settles it");
  state = { corporationID: CORP, state: "kicked" };
  ammo.onWindow(window("w2"), member);
  assert.equal(wallets.getBalance(5), 1_000_000);
  assert.equal(wallets.debtOf(5).supplies7d, 0);
});

function walletClock() {
  const rows = new Map();
  const clock = { now: NOW };
  const store = {
    getWallet: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveWallet: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
  };
  const wallets = createMemberWallets({ store, now: () => clock.now, defer: () => undefined });
  return { wallets, clock };
}

test("supplies: supplies7d counts only day buckets within the last 7 days", () => {
  const { wallets, clock } = walletClock();
  const buy = (key, price) => wallets.buy({ characterID: 5, corporationID: CORP, key, price, spendable: 0, what: "supplies", kind: "supplies" });
  const day0 = Math.floor(NOW / DAY) * DAY;
  clock.now = day0 + 3600_000;
  buy("a", 100);
  clock.now = day0 + 7 * DAY + 1800_000;
  assert.equal(wallets.debtOf(5).supplies7d, 0, "a bucket whose day began over 7 days ago is out, though its end is not");
  buy("b", 50);
  assert.equal(wallets.debtOf(5).supplies7d, 50);
  clock.now = day0 + 6 * DAY + 1800_000;
  assert.equal(wallets.debtOf(5).supplies7d, 150, "day 0 is 6 days back: it counts (with the later bucket)");
});

test("supplies: more than 200 supply buys never push kit keys out, and leave the journal alone", () => {
  const { wallets, clock } = walletClock();
  wallets.post({ characterID: 5, key: "seed", amount: 1_000_000 });
  const kit = { characterID: 5, corporationID: CORP, key: "buy:kit:5:1:starter:r", price: 10, spendable: 1_000_000, what: "kit", kind: "starter" };
  wallets.buy(kit);
  const journal = wallets.getWallet(5).journal;
  for (let i = 0; i < 450; i += 1) {
    clock.now += 60_000;
    wallets.buy({ characterID: 5, corporationID: CORP, key: `buy:ammo:${CORP}:w${i}`, price: 10, spendable: 1_000_000, what: "supplies", kind: "supplies" });
  }
  const debt = wallets.debtOf(5);
  assert.ok(debt.keys.includes(kit.key), "the kit key survives");
  assert.equal(debt.supplyKeys.length, 200);
  assert.deepEqual(wallets.getWallet(5).journal, journal, "supply buys journal nothing");
  assert.equal(wallets.buy(kit).data.duplicate, true);
  const purchases = createMemberPurchases({ store: { getMember: () => null }, wallets, now: () => clock.now });
  assert.equal(purchases.paid({ characterID: 5 }, { kind: "starter", placedAtMs: 1, rungID: "r" }), true, "paid(member, order) still sees the kit");
});

test("supplies: the E12 reset on a corp change clears the supplies buckets", () => {
  const { wallets } = walletClock();
  wallets.buy({ characterID: 5, corporationID: CORP, key: "a", price: 100, spendable: 0, what: "supplies", kind: "supplies" });
  assert.equal(wallets.debtOf(5).supplies7d, 100);
  wallets.buy({ characterID: 5, corporationID: CORP + 1, key: "b", price: 30, spendable: 0, what: "supplies", kind: "supplies" });
  const debt = wallets.debtOf(5);
  assert.equal(debt.corporationID, CORP + 1);
  assert.equal(debt.supplies7d, 30, "the old corp's supplies are gone");
});

// Last N9 check: the fence is the non-blocking handoff fence. A pending answer leaves the event
// uncharged; the usage() retry buys again under the same key (a duplicate), fences, then charges.
test("LU: a pending handoff fence leaves the supply event uncharged; the usage() retry charges it once", () => {
  const order = [];
  let answer = { success: true, pending: true };
  const { ammo, repo, wallets, clock } = paidSetup({ balance: 1_000_000, order, walletsDurable: () => {
    order.push(answer.pending ? "handoff pending" : "handoff durable");
    return answer;
  } });
  order.length = 0;
  ammo.onWindow(window("w1"), member);
  assert.deepEqual(order, ["wallet saved", "handoff pending"]);
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, undefined, "pending: not marked charged");
  // The save worker took the batch: the next planner read retries.
  answer = { success: true, durable: true };
  clock.nowMs += RETRY_CHARGE_MS;
  ammo.targets(CORP);
  assert.deepEqual(order, ["wallet saved", "handoff pending", "handoff durable", "event charged"], "a duplicate buy, no second wallet write");
  assert.equal(repo.rows[`/ammoUse/${CORP}/w1`].charged, true);
  assert.equal(wallets.getBalance(5), 1_000_000 - 160_000, "paid once");
});

// Plan decision 4 (2026-12-07): profit-share ops already take the ammo burned off the gross, so a fight draw is never charged.
test("supplies: an op or roam fight draw is not charged; only window draws are", () => {
  const { ammo, calls, repo } = chargingSetup({ stock: 1000 });
  const fight = { corporationID: CORP, opID: `${CORP}-3`, unit: "chunk:1", atMs: NOW, attendees: [fighter(5), fighter(6)] };
  assert.deepEqual(ammo.onFight(fight), { loads: 2, missing: 0, roundsByType: { [MISSILE]: 320 } });
  assert.equal(calls.length, 0, "no charge for the fight");
  const saved = Object.entries(repo.rows).filter(([path]) => path.includes("op%3A"));
  assert.equal(saved.length, 2);
  for (const [, event] of saved) assert.equal(event.charge, undefined, "a fight event carries no charge flag");
  ammo.targets(CORP);
  assert.equal(calls.length, 0, "the usage sweep does not charge it either");
  ammo.onWindow(window("w1"), member);
  assert.equal(calls.length, 1, "a window draw is charged");
});

test("supplies: the charge carries the draw's time, also when it is retried later", () => {
  let fail = true;
  const { ammo, drawnAt, clock } = chargingSetup({ onDrawn: () => !fail });
  const drawn = { ...window("w1"), windowEndMs: NOW - 5_000 };
  ammo.onWindow(drawn, member);
  fail = false;
  clock.nowMs += RETRY_CHARGE_MS + 1;
  ammo.onWindow(drawn, member);
  assert.deepEqual(drawnAt, [NOW - 5_000, NOW - 5_000]);
});
