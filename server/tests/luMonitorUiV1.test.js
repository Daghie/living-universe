"use strict";

// Monitor UI v1 (server half): the traded-items read, and the off-grid kills in the player Killmails
// list and as one killmail. Contract: internal-docs/reviewers/monitor/API-monitor-ui-v1-20261118.md.
//
//   node --test server/tests/luMonitorUiV1.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createMarketBrowser } = require("../src/_secondary/luMonitor/marketBrowser");
const marketRoutes = require("../src/_secondary/luMonitor/marketBrowserRoutes");
const killRoutes = require("../src/_secondary/luMonitor/killmailViewRoutes");
const { createOffgridKillView, isPilotRow } = require("../src/_secondary/luMonitor/offgridKillView");
const { createKillmailView } = require("../src/_secondary/luMonitor/killmailView");
const { createBattleReports, __testing: battleTesting } = require("../src/_secondary/luMonitor/battleReports");
const offgrid = require("../src/_secondary/offgridKills");
const monitorTesting = require("../src/_secondary/luMonitor/server").__testing;

const TOKEN = "u".repeat(64);
const NOW = 1_800_000_000_000;
const LU_VICTIM = 2_120_000_001;
const LU_ATTACKER = 2_120_000_202;
const TYPES = {
  587: { name: "Rifter", basePrice: 1_000 }, 17715: { name: "Gila", basePrice: 50_000 },
  3001: { name: "200mm AutoCannon I", basePrice: 100 }, 178: { name: "EMP S", basePrice: 1 },
  2048: { name: "Damage Control I", basePrice: 200 }, 2488: { name: "Warrior I", basePrice: 50 },
  34: { name: "Tritanium", basePrice: 2 },
};
const SLOT_FAMILY_FLAGS = { low: [11, 12], med: [19, 20], high: [27, 28], rig: [92], subsystem: [125], service: [164] };

// ---------- the traded-items read ----------

const summary = (typeID, ask, askQty, bid, bidQty) => ({ type_id: typeID, best_ask_price: ask, total_ask_quantity: askQty,
  best_ask_station_id: ask === null ? null : 60003760, best_bid_price: bid, total_bid_quantity: bidQty,
  best_bid_station_id: bid === null ? null : 60003760 });
const REGION_ROWS = [summary(34, 5.2, 5_000_000, 4.7, 120_000), summary(35, 9, 100, null, 0), summary(36, null, 0, 3, 40),
  summary(37, null, 0, null, 0), summary(38, 0, 0, 0, 0)];

function fakeDaemon({ fail = null, rows = REGION_ROWS } = {}) {
  const calls = [];
  return { calls, async call(method, params) {
    calls.push([method, params]);
    if (fail) throw fail;
    return JSON.parse(JSON.stringify(rows));
  } };
}

function browserWith(daemon, nowMs = { value: 1_000_000 }) {
  return { nowMs, browser: createMarketBrowser({ daemon, now: () => nowMs.value, typeName: (id) => ({ 34: "Tritanium", 35: "Pyerite" })[id] || null }) };
}

test("items: every item with an order, as compact rows from the daemon's own region summary, kept a minute", async () => {
  const daemon = fakeDaemon();
  const { browser, nowMs } = browserWith(daemon);
  const answer = await browser.itemsInRegion({ regionID: 10000002 });
  assert.equal(answer.running, true);
  assert.deepEqual(daemon.calls, [["GetRegionBest", { region_id: 10000002 }]]);
  assert.deepEqual(answer.rows, [
    [34, "Tritanium", 5.2, 4.7, 5_000_000, 120_000],
    [35, "Pyerite", 9, null, 100, 0],
    [36, null, null, 3, 0, 40],
  ], "items with no order, or a zero price on both sides, are not listed; a missing side is null with 0 units");
  nowMs.value += 30_000;
  await browser.itemsInRegion({ regionID: 10000002 });
  assert.equal(daemon.calls.length, 1, "inside the minute: no second daemon call");
  nowMs.value += 31_000;
  await browser.itemsInRegion({ regionID: 10000002 });
  assert.equal(daemon.calls.length, 2);
  assert.equal(browser.work.daemonCalls, 2);
});

test("items: simultaneous asks share one read; a failed read is not kept; no region is a plain ask", async () => {
  const daemon = fakeDaemon();
  const { browser } = browserWith(daemon);
  await Promise.all([browser.itemsInRegion({ regionID: 10000002 }), browser.itemsInRegion({ regionID: 10000002 })]);
  assert.equal(daemon.calls.length, 1);
  const down = browserWith(fakeDaemon({ fail: new Error("socket closed") }));
  const failed = await down.browser.itemsInRegion({ regionID: 10000002 });
  assert.equal(failed.running, false);
  assert.match(failed.reason, /did not answer/);
  assert.doesNotMatch(failed.reason, /socket closed/, "the raw error text stays out of the answer");
  const again = await down.browser.itemsInRegion({ regionID: 10000002 });
  assert.equal(again.running, false);
  assert.equal(down.browser.work.daemonCalls, 2, "the failure was asked again, not kept");
  const none = await browser.itemsInRegion({});
  assert.deepEqual([none.running, none.needsPick], [false, true]);
  const noDaemon = await browserWith(null).browser.itemsInRegion({ regionID: 1 });
  assert.equal(noDaemon.running, false);
});

test("items: a failed daemon read is logged once a minute for the operator, while the player answer stays plain", async t => {
  const logger = require("../src/utils/logger");
  const lines = [];
  t.mock.method(logger, "warn", (line) => { lines.push(String(line)); });
  const { browser, nowMs } = browserWith(fakeDaemon({ fail: new Error("socket closed") }));
  const first = await browser.itemsInRegion({ regionID: 10000002 });
  assert.equal(first.reason, "the market daemon did not answer");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /market items read failed region=10000002: socket closed/);
  await browser.itemsInRegion({ regionID: 10000002 });
  assert.equal(lines.length, 1, "a second failure inside the minute is not logged again");
  nowMs.value += 61_000;
  await browser.itemsInRegion({ regionID: 10000002 });
  assert.equal(lines.length, 2, "a minute later it is");
});

test("items: an ID that is not a K-space region is refused with no daemon call and evicts nothing", async () => {
  const daemon = fakeDaemon();
  const nowMs = { value: 1_000_000 };
  const browser = createMarketBrowser({ daemon, now: () => nowMs.value, typeName: () => null, listRegions: () => [10000002, 10000043] });
  await browser.itemsInRegion({ regionID: 10000002 });
  for (const bogus of [1, 2, 3, 4, 5, 99999999]) {
    const answer = await browser.itemsInRegion({ regionID: bogus });
    assert.deepEqual([answer.running, answer.reason], [false, "unknown region"]);
  }
  assert.equal(daemon.calls.length, 1, "no daemon call for an invented region");
  await browser.itemsInRegion({ regionID: 10000002 });
  assert.equal(daemon.calls.length, 1, "the real region is still cached");
  const broken = createMarketBrowser({ daemon: fakeDaemon(), now: () => 1, typeName: () => null, listRegions: () => { throw new Error("x"); } });
  assert.equal((await broken.itemsInRegion({ regionID: 7 })).running, true, "no region list: the check is skipped, the read goes on");
});

test("items: only 4 regions are kept (memory bound)", async () => {
  const daemon = fakeDaemon();
  const { browser } = browserWith(daemon);
  for (const region of [1, 2, 3, 4, 5]) await browser.itemsInRegion({ regionID: region });
  assert.equal(daemon.calls.length, 5);
  await browser.itemsInRegion({ regionID: 1 });
  assert.equal(daemon.calls.length, 6, "region 1 was pushed out by region 5");
  await browser.itemsInRegion({ regionID: 5 });
  assert.equal(daemon.calls.length, 6, "the newest are still cached");
});

test("items: the player route answers listed fields only", async () => {
  marketRoutes.resetForTest();
  const answer = await marketRoutes.answer({ marketDaemon: fakeDaemon(), itemTypes: { resolveItemByTypeID: () => ({ name: "X" }) } },
    "/player/market/items", "/player/market/items?regionID=10000002");
  assert.deepEqual(Object.keys(answer).sort(), ["ageMs", "cacheMs", "ok", "regionID", "rows", "running", "serverTime"]);
  marketRoutes.resetForTest();
});

// ---------- off-grid kills ----------

function offgridRow(id, atMs, over = {}) {
  const attackers = over.attackers || [
    { actorID: "z2", characterID: LU_ATTACKER, name: "Rei Noh", shipTypeID: 17715, corporationID: 98000002, factionID: 0 },
    { actorID: "z3", characterID: LU_ATTACKER + 1, name: "Ann Lee", shipTypeID: 587, corporationID: 98000002, factionID: 0 },
  ];
  const row = offgrid.buildRow({
    encounter: { encounterID: `enc-${id}`, kind: "raid", campaignName: "Siege of Jita", targetSystemID: 30000142 }, atMs, nowMs: atMs,
    victim: { actorID: `a${id}`, characterID: LU_VICTIM, name: "Aki Kisune", role: "hauler", corporationID: 98000001,
      corporationName: "Kisune Haulage", factionID: 500001, factionName: "Caldari State", shipTypeID: 587, shipName: "Rifter",
      systemID: 30000142 },
    fit: offgrid.describeFit({ loadout: { modules: [{ typeID: 3001, flagIDs: [27, 28] }, { typeID: 2048, flagIDs: [11] }],
      charges: [{ typeID: 178, quantityPerModule: 80, moduleFlagIDs: [27] }], droneBay: [{ typeID: 2488, quantity: 3 }] } }),
    opponents: attackers,
  });
  row.attackerCount = over.attackerCount || attackers.length;
  if (over.mutate) over.mutate(row);
  return row;
}

function seamsWith(rows, extra = {}) {
  return {
    killmails: { listKillmailsSince: () => [], getKillmailRecord: () => null },
    livingUniverse: { inspect: { listOffgridKills: () => rows } },
    pilotDirectory: { getPilotRecord: () => null },
    corporations: { getOwnerLookupRecord: (id) => ({ 98000001: { ownerName: "Kisune Haulage" }, 98000002: { ownerName: "Noh Raiders" } })[id] || null,
      getCorporationRecord: () => null },
    itemTypes: { resolveItemByTypeID: (typeID) => TYPES[typeID] || null },
    worldData: { getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.946 }) },
    fitting: { SLOT_FAMILY_FLAGS, getShipSlotCounts: () => ({ high: 3, med: 1, low: 2, rig: 0 }) },
    ...extra,
  };
}

function freshRoutes() {
  killRoutes.resetForTest();
  monitorTesting.invalidateBattleReports();
  monitorTesting.setBridgeTokenForTest(TOKEN);
}

function callRoute(seams, url) {
  return new Promise((resolve) => {
    const response = { writeHead(code) { this.code = code; }, end(body) { resolve({ code: this.code, body: JSON.parse(body.toString("utf8")) }); } };
    monitorTesting.handleRequest(seams, { method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } }, response);
  });
}

test("off-grid detail: the fit as a destroyed killmail, the other side counted, no damage record", async () => {
  freshRoutes();
  const seams = seamsWith([offgridRow(1, NOW - 60_000)]);
  const found = await callRoute(seams, "/player/killmail?ref=enc-1%3Aa1");
  assert.equal(found.code, 200);
  const body = found.body;
  assert.equal(body.available, true);
  assert.equal(body.source, "offgrid");
  assert.equal(body.killID, null);
  assert.equal(body.ref, "enc-1:a1");
  assert.equal(body.noDamageRecord, true);
  assert.equal(body.campaignName, "Siege of Jita");
  assert.equal(body.systemName, "Jita");
  assert.deepEqual([body.victim.name, body.victim.kind, body.victim.shipName, body.victim.corporationName, body.victim.factionName],
    ["Aki Kisune", "lu", "Rifter", "Kisune Haulage", "Caldari State"]);
  assert.equal(body.victim.damageTaken, 0);
  // Slots: two guns in high 27/28, a damage control in low 11; the charge rides on gun 27.
  const high = body.slots.find((group) => group.key === "high");
  assert.deepEqual(high.items.map((item) => [item.flag, item.typeName, item.qtyDestroyed, item.qtyDropped]),
    [[27, "200mm AutoCannon I", 1, 0], [27, "EMP S", 80, 0], [28, "200mm AutoCannon I", 1, 0]]);
  const ring = body.fitting.slots.high;
  assert.equal(ring.length, 2);
  assert.deepEqual([ring[0].typeName, ring[0].chargeName, ring[0].chargeQuantity, ring[0].lost, ring[0].dropped],
    ["200mm AutoCannon I", "EMP S", 80, true, false]);
  assert.equal(body.fitting.slots.low[0].typeName, "Damage Control I");
  assert.deepEqual(body.holds.map((group) => group.key), ["drones"]);
  assert.equal(body.holds[0].items[0].qtyDestroyed, 3);
  // Values: hull 1,000 + guns 200 + EMP 80 + DC 200 + drones 150 = 1,630, all destroyed, marked an estimate.
  assert.deepEqual(body.values, { hull: 1_000, dropped: 0, destroyed: 1_630, total: 1_630, estimate: true });
  // Attackers: the final blow is the most valuable hull; damage columns are null.
  assert.equal(body.attackerCount, 2);
  assert.equal(body.attackersShown, 2);
  assert.equal(body.trimmed, false);
  assert.deepEqual(body.attackers.map((row) => [row.name, row.shipName, row.finalBlow, row.kind, row.corporationName]),
    [["Rei Noh", "Gila", true, "lu", "Noh Raiders"], ["Ann Lee", "Rifter", false, "lu", "Noh Raiders"]]);
  for (const attacker of body.attackers) {
    assert.deepEqual([attacker.damageDone, attacker.damagePercent, attacker.weaponTypeID], [null, null, null]);
  }
});

test("off-grid detail: the player answer carries picture IDs only, no actor or faction ones", async () => {
  freshRoutes();
  const found = await callRoute(seamsWith([offgridRow(1, NOW - 60_000)]), "/player/killmail?ref=enc-1%3Aa1");
  const text = JSON.stringify(found.body);
  for (const leak of ["500001", "actorID", "factionID",
    "encounterID", "livingPilot", "\"a1\"", "z2"]) {
    assert.equal(text.includes(leak), false, `player off-grid detail leaks ${leak}`);
  }
  assert.deepEqual(Object.keys(found.body.victim).sort(),
    ["allianceID", "allianceName", "characterID", "corporationID", "corporationName", "damageTaken", "factionName", "kind",
      "name", "shipName", "shipTypeID"]);
});

test("off-grid detail: a capped attacker list says so; an unknown or non-pilot ref is unavailable with a reason", async () => {
  freshRoutes();
  const many = offgridRow(2, NOW - 1_000, { attackerCount: 40, mutate: (row) => { row.trimmed = true; } });
  const seams = seamsWith([many, offgridRow(3, NOW - 5_000, { attackers: [{ actorID: "r1", characterID: 0, name: "Rat", shipTypeID: 587 }] })]);
  const capped = await callRoute(seams, "/player/killmail?ref=enc-2%3Aa2");
  assert.equal(capped.body.attackerCount, 40);
  assert.equal(capped.body.attackersShown, 2);
  assert.equal(capped.body.trimmed, true);
  const missing = await callRoute(seams, "/player/killmail?ref=nope");
  assert.deepEqual([missing.body.available, typeof missing.body.reason], [false, "string"]);
  const rat = await callRoute(seams, "/player/killmail?ref=enc-3%3Aa3");
  assert.equal(rat.body.available, false, "pilot against pilot only: a row whose attackers are not pilots is not listed or opened");
  freshRoutes();
  const noRuntime = await callRoute(seamsWith(null, { livingUniverse: null }), "/player/killmail?ref=enc-2%3Aa2");
  assert.equal(noRuntime.body.available, false);
  assert.match(noRuntime.body.reason, /does not record/);
});

test("pilot rule: the victim is a pilot and at least one attacker is", () => {
  assert.equal(isPilotRow(offgridRow(1, NOW)), true);
  assert.equal(isPilotRow(offgridRow(1, NOW, { mutate: (row) => { row.victim.characterID = 0; } })), false);
  assert.equal(isPilotRow(offgridRow(1, NOW, { attackers: [{ actorID: "r", characterID: 0, shipTypeID: 587 }] })), false);
  assert.equal(isPilotRow(null), false);
});

// ---------- the merged list ----------

function reportsWith(gridRecords, rows) {
  const view = createKillmailView({ getKillmailRecord: () => null, characterName: () => null, ownerName: () => null,
    describeType: (typeID) => ({ typeName: (TYPES[typeID] || {}).name || null, basePrice: (TYPES[typeID] || {}).basePrice || 0 }),
    describeSystem: () => ({ systemName: "Jita", security: 0.9 }), placeFlag: () => null });
  const offgridView = createOffgridKillView({ readRows: () => rows, killmailView: view,
    describeType: (typeID) => ({ typeName: (TYPES[typeID] || {}).name || null, basePrice: (TYPES[typeID] || {}).basePrice || 0 }),
    describeSystem: () => ({ systemName: "Jita", security: 0.9 }) });
  return createBattleReports({ listKillmailsSince: () => gridRecords, ownerName: () => "Corp", pilotName: () => ({ name: "Pilot", actorID: null }),
    describeType: () => ({ typeName: "Ship", basePrice: 0 }), describeSystem: () => ({ systemName: "Jita", security: 0.9 }),
    offgridKills: offgridView });
}

const gridKill = (killID, atMs) => ({ killID, killTime: battleTesting.msToFiletime(atMs), solarSystemID: 30000142,
  victimCharacterID: 140009001, victimCorporationID: 98000001, victimShipTypeID: 587, iskLost: 1_500_000,
  finalCharacterID: 140009002, finalCorporationID: 98000002, finalShipTypeID: 603, attackers: [{ characterID: 140009003 }] });

test("list: grid and off-grid kills merge newest first, with counts for the filter chips", () => {
  const reports = reportsWith([gridKill(1, NOW - 50_000), gridKill(2, NOW - 10_000)],
    [offgridRow(7, NOW - 30_000), offgridRow(8, NOW - 5_000)]);
  const all = reports.listKills({ nowMs: NOW });
  assert.deepEqual(all.rows.map((row) => row.kind + ":" + (row.killID || row.ref)), ["offgrid:enc-8:a8", "grid:2", "offgrid:enc-7:a7", "grid:1"]);
  assert.deepEqual([all.kind, all.total, all.counts], ["all", 4, { all: 4, grid: 2, offgrid: 2 }]);
  const grid = reports.listKills({ nowMs: NOW, kind: "grid" });
  assert.deepEqual(grid.rows.map((row) => row.killID), [2, 1]);
  assert.deepEqual([grid.total, grid.counts.offgrid], [2, 2], "counts do not depend on the filter");
  const off = reports.listKills({ nowMs: NOW, kind: "offgrid" });
  assert.deepEqual(off.rows.map((row) => row.ref), ["enc-8:a8", "enc-7:a7"]);
  assert.equal(off.rows[0].iskEstimate, true);
  assert.equal(off.rows[0].iskLost, 1_630);
  assert.equal(off.rows[0].attackerCount, 2);
  assert.equal(off.rows[0].finalBlow.shipName, "Gila");
  assert.equal(off.rows[0].campaignName, "Siege of Jita");
  assert.equal(off.offgrid.available, true);
  assert.equal(off.offgrid.oldestAtMs, NOW - 30_000);
  assert.equal(Object.prototype.hasOwnProperty.call(off.offgrid, "count"), false, "the player block has no row count (the chip counts are `counts`)");
  assert.equal(reports.listKills({ nowMs: NOW, kind: "bogus" }).kind, "all", "an unknown kind is all");
});

test("list: paging walks the merge (50 a page), a tie lists the grid kill first", () => {
  const grid = [], rows = [];
  for (let n = 0; n < 60; n += 1) grid.push(gridKill(1000 + n, NOW - n * 2_000));
  for (let n = 0; n < 60; n += 1) rows.push(offgridRow(n, NOW - n * 2_000 - (n === 3 ? 0 : 1_000)));
  const reports = reportsWith(grid, rows);
  const first = reports.listKills({ nowMs: NOW, page: 0 });
  const second = reports.listKills({ nowMs: NOW, page: 1 });
  const third = reports.listKills({ nowMs: NOW, page: 2 });
  assert.deepEqual([first.pages, first.rows.length, second.rows.length, third.rows.length], [3, 50, 50, 20]);
  const seen = [...first.rows, ...second.rows, ...third.rows];
  assert.equal(new Set(seen.map((row) => row.kind + (row.killID || row.ref))).size, 120, "no row twice, none dropped");
  for (let index = 1; index < seen.length; index += 1) assert.ok(seen[index - 1].atMs >= seen[index].atMs, "newest first across pages");
  const tie = seen.findIndex((row) => row.ref === "enc-3:a3");
  assert.equal(seen[tie - 1].kind, "grid", "the grid kill at the same moment comes first");
});

test("list: no recorder rows or no runtime means no off-grid rows and a reason; the grid list is unharmed", () => {
  const none = reportsWith([gridKill(1, NOW - 1_000)], null);
  const all = none.listKills({ nowMs: NOW });
  assert.deepEqual(all.rows.map((row) => row.kind), ["grid"]);
  assert.equal(all.offgrid.available, false);
  const only = none.listKills({ nowMs: NOW, kind: "offgrid" });
  assert.deepEqual([only.available, only.rows.length], [false, 0]);
  assert.match(only.reason, /does not record/);
  const plain = createBattleReports({ listKillmailsSince: () => [gridKill(1, NOW - 1_000)], ownerName: () => "C", pilotName: () => ({ name: "P" }),
    describeType: () => ({ typeName: "S" }), describeSystem: () => ({ systemName: "Jita", security: 1 }) });
  assert.equal(plain.listKills({ nowMs: NOW }).rows.length, 1, "a reports instance built without the off-grid view still lists grid kills");
});

test("list: the off-grid rows are read at most once per scan window, not per request", () => {
  let reads = 0;
  const view = createKillmailView({ getKillmailRecord: () => null, characterName: () => null, ownerName: () => null,
    describeType: () => ({}), describeSystem: () => ({}), placeFlag: () => null });
  const listed = createOffgridKillView({ readRows: () => { reads += 1; return [offgridRow(1, NOW)]; }, killmailView: view,
    describeType: () => ({}), describeSystem: () => ({}) }, { scanMs: 15_000 });
  for (let n = 0; n < 20; n += 1) { listed.read(NOW + n * 100); listed.info(NOW + n * 100); }
  assert.equal(reads, 1);
  listed.read(NOW + 16_000);
  assert.equal(reads, 2);
});

test("player list route: rows of both kinds carry exactly the allowlisted fields; no systemID", async () => {
  freshRoutes();
  const seams = seamsWith([offgridRow(1, NOW - 60_000)], { killmails: { getKillmailRecord: () => null,
    listKillmailsSince: () => [{ ...gridKill(5, Date.now() - 5_000), secretOwner: "x" }] } });
  const all = await callRoute(seams, "/player/killmails?kind=all");
  assert.equal(all.code, 200);
  assert.deepEqual(Object.keys(all.body).sort(), [...killRoutes.PLAYER_KILL_LIST_FIELDS, "rows"].filter((key) => key in all.body || key === "rows").sort());
  assert.equal(all.body.rows.length, 2);
  for (const row of all.body.rows) {
    assert.ok(Object.keys(row).every((key) => killRoutes.PLAYER_KILL_ROW_FIELDS.includes(key)), `row keys: ${Object.keys(row)}`);
    assert.equal("systemID" in row, false);
  }
  const text = JSON.stringify(all.body);
  for (const leak of ["actorID", "encounterID", "secretOwner", "livingPilot"]) {
    assert.equal(text.includes(leak), false, `player list leaks ${leak}`);
  }
  const off = await callRoute(seams, "/player/killmails?kind=offgrid");
  assert.deepEqual(off.body.rows.map((row) => row.kind), ["offgrid"]);
  assert.deepEqual(off.body.counts, { all: 2, grid: 1, offgrid: 1 });
});

test("nit 7: the solo-split status block is not in any player answer", async () => {
  freshRoutes();
  const status = { soloSplit: { enabled: true, roles: { hauler: { sharePercent: 10 } }, blocked: [{ reason: "x", count: 1 }] } };
  const seams = seamsWith([offgridRow(1, NOW - 1_000)], { livingUniverse: { inspect: { listOffgridKills: () => [], getStatus: () => status } } });
  for (const url of ["/player/killmails", "/player/killmail?ref=x", "/player/market/items?regionID=1"]) {
    const answer = await callRoute(seams, url);
    assert.equal(JSON.stringify(answer.body).includes("soloSplit"), false, `${url} carries the solo-split block`);
  }
  const monitorSource = require("node:fs").readFileSync(path.join(__dirname, "..", "..", "tools", "lu-monitor", "panel.js"), "utf8");
  const routeList = monitorSource.slice(monitorSource.indexOf("const PLAYER_GET_ROUTES"), monitorSource.indexOf("const PLAYER_POST_ROUTES"));
  assert.equal(/\/api\/universe|\/api\/status/.test(routeList), false, "the operator status route is not a player route");
});

test("startup: a runtime that is not ready answers with a reason and is asked again, never a throw or an empty list as truth", async () => {
  freshRoutes();
  let ready = false;
  const seams = seamsWith(null, { livingUniverse: { inspect: { listOffgridKills: () => {
    if (!ready) throw new Error("LIVING_UNIVERSE_STARTUP_PENDING");
    return [offgridRow(1, Date.now() - 1_000)];
  } } } });
  const early = await callRoute(seams, "/player/killmails?kind=offgrid");
  assert.equal(early.code, 200);
  assert.deepEqual([early.body.available, early.body.rows.length], [false, 0]);
  assert.match(early.body.reason, /still starting/);
  const detail = await callRoute(seams, "/player/killmail?ref=enc-1%3Aa1");
  assert.deepEqual([detail.body.available, /still starting/.test(detail.body.reason)], [false, true]);
  ready = true;
  // The failed read is remembered only for the scan window (15 s), then asked again.
  const view = killRoutes.offgridFor(seams);
  assert.equal(view.read(Date.now() + 20_000).available, true);
});

test("operator /killmail?ref= opens an off-grid kill with the same shape and no pilot restriction on the route", async () => {
  freshRoutes();
  const found = await callRoute(seamsWith([offgridRow(1, NOW - 1_000)]), "/killmail?ref=enc-1%3Aa1");
  assert.equal(found.body.available, true);
  assert.equal(found.body.source, "offgrid");
  assert.equal(found.body.victim.characterID, LU_VICTIM, "the operator answer keeps its IDs");
});

test("read-only: listing and opening off-grid kills never changes the runtime's row objects", async () => {
  freshRoutes();
  const deepFreeze = (value) => { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(deepFreeze); } return value; };
  const rows = [offgridRow(1, NOW - 2_000), offgridRow(2, NOW - 1_000)];
  const before = JSON.stringify(rows);
  deepFreeze(rows);   // a write to any row in strict mode would throw
  const seams = seamsWith(rows, { killmails: { getKillmailRecord: () => null, listKillmailsSince: () => [] } });
  const list = await callRoute(seams, "/player/killmails?kind=offgrid");
  assert.equal(list.body.rows.length, 2);
  for (const url of ["/player/killmail?ref=enc-1%3Aa1", "/killmail?ref=enc-2%3Aa2"]) assert.equal((await callRoute(seams, url)).body.available, true, url);
  assert.equal(JSON.stringify(rows), before);
});
