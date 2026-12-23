"use strict";

// b23 O6: the player Monitor's bridge routes. /player/market/orders never sends debug data,
// /player/killmails lists grid killmails off the shared digest map, and /player/settings reads and
// changes exactly four sandbox options inside the config schema's own ranges, refusing (never
// clamping) anything outside them.

const test = require("node:test");
const assert = require("node:assert/strict");
const config = require("../src/config");
const { createMarketOrdersReader } = require("../src/_secondary/luMonitor/marketOrders");
const { createBattleReports, __testing: battleTesting } = require("../src/_secondary/luMonitor/battleReports");
const monitorTesting = require("../src/_secondary/luMonitor/server").__testing;

const TOKEN = "p".repeat(64);

function callRoute(seams, url) {
  return new Promise((resolve) => {
    const response = {
      writeHead(code) { this.code = code; },
      end(body) { resolve({ code: this.code, body: JSON.parse(body.toString("utf8")) }); },
    };
    monitorTesting.handleRequest(seams, { method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } }, response);
  });
}

function orderRow(over = {}, debug = {}) {
  return { side: "sell", stationID: 60001, systemID: 30001, regionID: 10000002, typeID: 34,
    price: 6, volumeLeft: 10, volumeEntered: 10, createdAtMs: 1, ...over,
    debug: { ownerKind: "faction", factionID: 500001, orderID: "4242", tradeID: "t", corporationID: 90, status: "open",
      source: "stationTrade", ...debug } };
}

function marketSeams(asked) {
  return {
    worldData: { getStationByID: () => ({ stationName: "Jita IV - Moon 4", solarSystemID: 30000142, regionID: 10000002 }),
      getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.9 }) },
    itemTypes: { resolveItemByTypeID: () => ({ name: "Tritanium" }) },
    livingEconomy: {
      listFactionMarketOrders: () => { asked.push("faction"); return { running: true, rows: [orderRow()], totalOpen: 1,
        truncated: false, orderIDs: { open: { first: "4242", last: "4242", count: 1 }, retained: { first: "4242", last: "4242", count: 1 } } }; },
      listPhantomMarketOrders: async () => { asked.push("phantom");
        return { running: true, rows: [orderRow({ side: "buy", createdAtMs: null }, { ownerKind: "phantom", factionID: null, cycleId: "c9" })], next: null }; },
      spotCheckShopStock: async () => { asked.push("spot"); return { running: true, rows: [] }; },
    },
  };
}

// Nothing a player may not see: owner kind, faction, order/trade IDs, phantom cycle, the order-ID
// range, the debug half, and age (phantom rows have none, so age alone would name them).
function assertNoDebug(body) {
  const text = JSON.stringify(body);
  for (const leak of ["debug\":{", "ownerKind", "factionID", "orderID", "tradeID", "cycleId", "c9", "4242", "500001",
    "createdAtMs", "orderIDs", "\"faction\":", "\"phantom\":"]) {
    assert.equal(text.includes(leak), false, `player answer leaks ${leak}: ${text}`);
  }
}

test("O6: /player/market/orders sends no debug data even with debug=1 on a debug-allowed mount", async () => {
  monitorTesting.setBridgeTokenForTest(TOKEN);
  monitorTesting.resetMarketOrdersForTest();
  const asked = [];
  const seams = marketSeams(asked);
  const answer = await callRoute(seams,
    "/player/market/orders?regionID=10000002&debug=1&owner=phantom&factionID=500001&sort=age");
  assert.equal(answer.code, 200);
  assert.equal(answer.body.debug, false);
  assert.equal(answer.body.orders.rows.length, 2, "faction and phantom rows, one neutral list");
  assert.equal(answer.body.orders.rows[0].typeName, "Tritanium");
  assertNoDebug(answer.body);
  // The operator route on the same mount still has debug, and shares the one faction build.
  const operator = await callRoute(seams, "/market/orders?regionID=10000002&debug=1");
  assert.equal(operator.body.faction.rows[0].debug.orderID, "4242");
  assert.equal(asked.filter((kind) => kind === "faction").length, 1, "player and operator share the cached build");
  monitorTesting.resetMarketOrdersForTest();
});

test("#476 LOW: without debug, rows carry no age and an age sort is not honoured", async () => {
  const market = createMarketOrdersReader({ economy: marketSeams([]).livingEconomy, now: () => 1_000 });
  const plain = await market.orders({ regionID: 10000002, sort: "age" });
  assertNoDebug(plain);
  const narrowed = await market.orders({ regionID: 10000002, debug: true }, { allowDebug: false });
  assertNoDebug(narrowed);
  const debug = await market.orders({ regionID: 10000002, debug: true });
  assert.equal(debug.faction.rows[0].createdAtMs, 1, "debug keeps age");
});

test("#476 LOW: the stock spot check is debug data; a mount or call without debug refuses it", async () => {
  const asked = [];
  const economy = marketSeams(asked).livingEconomy;
  const closed = createMarketOrdersReader({ economy, allowDebug: false });
  const refused = await closed.stockCheck({ stationID: 60003760 });
  assert.equal(refused.running, false);
  assert.equal(refused.debugOnly, true);
  const open = createMarketOrdersReader({ economy });
  assert.equal((await open.stockCheck({ stationID: 60003760 }, { allowDebug: false })).debugOnly, true);
  assert.equal((await open.stockCheck({ stationID: 60003760 })).running, true);
  assert.deepEqual(asked, ["spot"], "the economy is asked only when debug is allowed");
});

function killRecord(killID, minutesAgo, nowMs, over = {}) {
  return { killID, killTime: battleTesting.msToFiletime(nowMs - minutesAgo * 60_000), solarSystemID: 30000142,
    victimCharacterID: 140009001, victimCorporationID: 98000001, victimShipTypeID: 587, iskLost: 1_500_000,
    finalCharacterID: 140009002, finalCorporationID: 98000002, finalShipTypeID: 603, attackers: [{ characterID: 140009003 }], ...over };
}

test("O6: listKills pages grid killmails newest first and re-reads only when a scan finds new kills", () => {
  const nowMs = 1_800_000_000_000;
  let records = [killRecord(1, 30, nowMs), killRecord(2, 10, nowMs), killRecord(3, 20, nowMs)];
  const walked = [];
  const reports = createBattleReports({
    listKillmailsSince: () => { walked.push(records.length); return records; },
    ownerName: (id) => ({ 98000001: "Victim Corp", 98000002: "Killer Corp" })[id] || null,
    pilotName: (id) => ({ name: `Pilot ${id}`, actorID: "lu-actor-secret" }),
    describeType: (id) => ({ typeName: `Ship ${id}`, basePrice: 0 }),
    describeSystem: () => ({ systemName: "Jita", security: 0.95 }),
  }, { scanMs: 5_000 });
  const first = reports.listKills({ nowMs });
  assert.equal(first.available, true);
  assert.deepEqual(first.rows.map((row) => row.killID), [2, 3, 1]);
  const row = first.rows[0];
  assert.equal(row.victim.name, "Pilot 140009001");
  assert.equal(row.victim.corporationName, "Victim Corp");
  assert.equal(row.victim.shipName, "Ship 587");
  assert.equal(row.finalBlow.name, "Pilot 140009002");
  assert.equal(row.attackerCount, 2);
  assert.equal(JSON.stringify(first).includes("lu-actor-secret"), false, "no LU actor IDs");
  // Inside the scan window: no killmail walk, no re-sort.
  reports.listKills({ nowMs: nowMs + 1_000 });
  assert.equal(walked.length, 1);
  assert.equal(reports.killWork.sorts, 1);
  // After it, one walk; with nothing new the order is not rebuilt.
  reports.listKills({ nowMs: nowMs + 6_000 });
  assert.equal(walked.length, 2);
  assert.equal(reports.killWork.sorts, 1, "no new kill, no re-sort");
  records = [...records, killRecord(4, 0, nowMs + 12_000)];
  const later = reports.listKills({ nowMs: nowMs + 12_000 });
  assert.equal(later.rows[0].killID, 4);
  assert.equal(reports.killWork.sorts, 2);
  // A battles read that scans first still shows up in the list.
  records = [...records, killRecord(5, 0, nowMs + 20_000)];
  reports.listBattles({ nowMs: nowMs + 20_000 });
  assert.equal(reports.listKills({ nowMs: nowMs + 21_000 }).rows[0].killID, 5);
});

test("O6: listKills pages 50 at a time", () => {
  const nowMs = 1_800_000_000_000;
  const records = Array.from({ length: 120 }, (_, index) => killRecord(index + 1, index, nowMs));
  const reports = createBattleReports({ listKillmailsSince: () => records, ownerName: () => null,
    pilotName: () => null, describeType: () => ({}), describeSystem: () => ({}) });
  const page = reports.listKills({ nowMs, page: 2 });
  assert.equal(page.pages, 3);
  assert.equal(page.rows.length, 20);
  assert.equal(page.total, 120);
});

function settingsSeams({ values = {}, sources = {}, saves = [], speeds = [] } = {}) {
  const live = { skillTrainingSpeed: 1, industryJobSpeedMultiplier: 1, sandboxRatLootChanceMultiplier: 1,
    newCharacterStartingIsk: 2_000_000, ...values };
  return {
    config: {
      ...live,
      getConfigDefinitions: () => config.getConfigDefinitions(),
      getConfigStateSnapshot: () => ({ sources }),
      saveConfig(writes, options) { saves.push({ writes, options }); Object.assign(this, writes); },
    },
    skillTrainingControl: { setSkillTrainingSpeed(value) { speeds.push(value); return { multiplier: value, warnings: [] }; } },
    livingUniverse: { getStatus() { throw new Error("the player settings must not walk the population"); } },
  };
}

test("O6: /player/settings reads the sandbox options including recruitmentRate, with the schema's ranges, and no status walk", async () => {
  monitorTesting.setBridgeTokenForTest(TOKEN);
  const answer = await callRoute(settingsSeams(), "/player/settings");
  assert.equal(answer.code, 200);
  const byID = Object.fromEntries(answer.body.settings.map((setting) => [setting.id, setting]));
  assert.deepEqual(Object.keys(byID), ["skillTrainingSpeed", "recruitmentRate", "industryJobSpeedMultiplier",
    "sandboxRatLootChanceMultiplier", "newCharacterStartingIsk"]);
  assert.deepEqual([byID.recruitmentRate.minimum, byID.recruitmentRate.maximum, byID.recruitmentRate.step, byID.recruitmentRate.control],
    [0.5, 10, 0.5, "slider"], "recruitment: 0.5-10x slider next to skill training speed");
  assert.equal(byID.recruitmentRate.allowed, "from 0.5 to 10");
  assert.deepEqual([byID.sandboxRatLootChanceMultiplier.minimum, byID.sandboxRatLootChanceMultiplier.maximum], [0.5, 5]);
  assert.deepEqual([byID.industryJobSpeedMultiplier.minimum, byID.industryJobSpeedMultiplier.maximum,
    byID.industryJobSpeedMultiplier.exclusiveMinimum], [0.1, 100, false], "industry: 0.1-100 on the player page");
  assert.deepEqual([byID.newCharacterStartingIsk.minimum, byID.newCharacterStartingIsk.maximum,
    byID.newCharacterStartingIsk.integer], [0, 1e12, false], "ISK: as #463 validates it");
  assert.deepEqual([byID.skillTrainingSpeed.minimum, byID.skillTrainingSpeed.maximum], [0.01, 1000],
    "training: the live control's own clamp range");
  assert.equal(byID.sandboxRatLootChanceMultiplier.allowed, "from 0.5 to 5");
  assert.equal(byID.industryJobSpeedMultiplier.allowed, "from 0.1 to 100");
  const text = JSON.stringify(answer.body);
  for (const leak of ["population", "faction", "gateCamps", "maxMaterialized", "configFile", "EVEJS_"]) {
    assert.equal(text.includes(leak), false, `settings answer mentions ${leak}`);
  }
});

test("O6: in-range values save through the config manager; out-of-range values are refused, never clamped", async () => {
  const saves = [], speeds = [];
  const seams = settingsSeams({ saves, speeds });
  let state = monitorTesting.readPlayerSettings(seams);
  let result = await monitorTesting.applyPlayerSettings(seams, { expectedRevision: state.revision,
    changes: { sandboxRatLootChanceMultiplier: 5, industryJobSpeedMultiplier: 100, newCharacterStartingIsk: 2_500_000.5 } });
  assert.equal(result.body.ok, true, JSON.stringify(result.body.refused));
  // #529: the job speed saves through its own apply (then re-times running jobs); the rest in one write.
  assert.deepEqual(saves[0].writes, { industryJobSpeedMultiplier: 100 });
  assert.deepEqual(saves[0].options.domains, ["mining"]);
  assert.deepEqual(saves[1].writes, { sandboxRatLootChanceMultiplier: 5, newCharacterStartingIsk: 2_500_000.5 });
  assert.deepEqual(saves[1].options.domains, ["gameplay"]);

  for (const [id, bad] of [["sandboxRatLootChanceMultiplier", 0.4], ["sandboxRatLootChanceMultiplier", 5.1],
    ["industryJobSpeedMultiplier", 0.09], ["industryJobSpeedMultiplier", 100.5], ["newCharacterStartingIsk", -1], ["newCharacterStartingIsk", 1e12 + 1],
    ["skillTrainingSpeed", 1001], ["skillTrainingSpeed", 0.001], ["sandboxRatLootChanceMultiplier", "3"]]) {
    state = monitorTesting.readPlayerSettings(seams);
    result = await monitorTesting.applyPlayerSettings(seams, { expectedRevision: state.revision, changes: { [id]: bad } });
    assert.equal(result.body.ok, false, `${id}=${bad} must be refused`);
    assert.equal(result.body.refused[0].id, id);
  }
  assert.equal(saves.length, 2, "no refused value reached the config file");

  state = monitorTesting.readPlayerSettings(seams);
  result = await monitorTesting.applyPlayerSettings(seams, { expectedRevision: state.revision, changes: { skillTrainingSpeed: 10 } });
  assert.equal(result.body.ok, true);
  assert.deepEqual(speeds, [10], "training goes through the live re-anchor control, not a bare config write");

  state = monitorTesting.readPlayerSettings(seams);
  result = await monitorTesting.applyPlayerSettings(seams, { expectedRevision: state.revision,
    changes: { populationTarget: 1000, gateCampsEnabled: false } });
  assert.equal(result.body.ok, false);
  assert.deepEqual(result.body.refused.map((entry) => entry.id).sort(), ["gateCampsEnabled", "populationTarget"]);
  assert.equal(saves.length, 2);
});

test("O6: a stale revision is 409 and an env-locked option is refused", async () => {
  const saves = [];
  const seams = settingsSeams({ saves, sources: { sandboxRatLootChanceMultiplier: "env" } });
  const stale = await monitorTesting.applyPlayerSettings(seams, { expectedRevision: "nope", changes: { industryJobSpeedMultiplier: 2 } });
  assert.equal(stale.statusCode, 409);
  const state = monitorTesting.readPlayerSettings(seams);
  assert.equal(state.settings.find((setting) => setting.id === "sandboxRatLootChanceMultiplier").locked, true);
  const locked = await monitorTesting.applyPlayerSettings(seams, { expectedRevision: state.revision,
    changes: { sandboxRatLootChanceMultiplier: 2 } });
  assert.equal(locked.body.ok, false);
  assert.equal(saves.length, 0);
});

test("O6 ruling 3: every player payload row has exactly its allowlisted keys", async () => {
  monitorTesting.setBridgeTokenForTest(TOKEN);
  monitorTesting.resetMarketOrdersForTest();
  const seams = marketSeams([]);
  // A field a later change might add to the operator row must not reach the player view.
  seams.livingEconomy.listFactionMarketOrders = () => ({ running: true, totalOpen: 1, truncated: false,
    orderIDs: {}, rows: [{ ...orderRow(), futureOwnerHint: "faction-x", secretOwner: { factionID: 500001 } }] });
  // Phantom rows too: the merged list sorts buy before sell, so the first row is a phantom one.
  seams.livingEconomy.listPhantomMarketOrders = async () => ({ running: true, next: null,
    rows: [{ ...orderRow({ side: "buy", createdAtMs: null }, { ownerKind: "phantom", factionID: null }), secretOwner: "phantom" }] });
  const market = await callRoute(seams, "/player/market/orders?regionID=10000002");
  assert.equal(market.body.orders.rows.length, 2, "one faction and one phantom row");
  for (const row of market.body.orders.rows) {
    assert.deepEqual(Object.keys(row).sort(), [...monitorTesting.PLAYER_MARKET_ROW_FIELDS].sort(),
      `player row keys must equal PLAYER_MARKET_ROW_FIELDS exactly: ${Object.keys(row).join(",")}`);
  }
  assert.deepEqual(Object.keys(market.body.orders).sort(),
    ["ageMs", "cacheMs", "next", "notes", "page", "pages", "rows", "running"]);
  assert.deepEqual(Object.keys(market.body).sort(), ["debug", "ok", "orders", "serverTime"]);
  monitorTesting.resetMarketOrdersForTest();

  const nowMs = 1_800_000_000_000;
  const reports = createBattleReports({ listKillmailsSince: () => [killRecord(1, 1, nowMs, { victimFactionID: 500001, secretOwner: "x", attackers: [{ characterID: 140009003, secretOwner: "y" }] })],
    ownerName: () => "X", pilotName: () => ({ name: "P", actorID: "a" }), describeType: () => ({ typeName: "S" }),
    describeSystem: () => ({ systemName: "Jita", security: 1 }) });
  const kill = reports.listKills({ nowMs }).rows[0];
  // Monitor UI v1: `kind`, `ref` and `iskEstimate` joined the row (off-grid rows share it); the route then cuts it to
  // PLAYER_KILL_ROW_FIELDS, which has no systemID (luMonitorUiV1.test.js).
  assert.deepEqual(Object.keys(kill).sort(), ["atMs", "attackerCount", "droppedISK", "finalBlow", "iskEstimate", "iskLost",
    "killID", "kind", "luOnly", "moonName", "ref", "security", "systemID", "systemName", "victim", "virtual"]);
  // b26 #532: `kind` (player, lu or npc) and an NPC's faction name joined the named owner. The killmail redesign added
  // the three IDs its portraits and logos are asked for by.
  const ownerKeys = ["allianceID", "allianceName", "characterID", "corporationID", "corporationName", "factionName", "kind",
    "name", "shipName", "shipTypeID"];
  assert.deepEqual(Object.keys(kill.victim).sort(), ownerKeys);
  assert.deepEqual(Object.keys(kill.finalBlow).sort(), ownerKeys);

  const settings = monitorTesting.readPlayerSettings(settingsSeams());
  assert.deepEqual(Object.keys(settings).sort(), ["ok", "revision", "serverTime", "settings"]);
  for (const setting of settings.settings) {
    assert.deepEqual(Object.keys(setting).sort(), ["allowed", "choices", "control", "exclusiveMinimum", "id", "integer", "label",
      "locked", "maximum", "minimum", "note", "step", "unit", "value"]);
  }
});

test("#529: a new industry job speed is saved, then running jobs are re-timed by old/new", async () => {
  const saves = [], retimes = [];
  const seams = settingsSeams({ saves, values: { industryJobSpeedMultiplier: 2 } });
  seams.industryJobs = { retimeInstalledIndustryJobs(factor) {
    retimes.push({ factor, savedFirst: saves.length === 1 });
    return { success: true, data: { changedJobIDs: [11, 12] } };
  } };
  const state = monitorTesting.readPlayerSettings(seams);
  const result = await monitorTesting.applyPlayerSettings(seams, { expectedRevision: state.revision,
    changes: { industryJobSpeedMultiplier: 5 } });
  assert.equal(result.body.ok, true, JSON.stringify(result.body.refused));
  assert.deepEqual(saves.map((entry) => entry.writes), [{ industryJobSpeedMultiplier: 5 }]);
  assert.deepEqual(retimes, [{ factor: 2 / 5, savedFirst: true }], "re-timed once, after the save, by old/new");
  assert.match(result.body.applied[0].message, /2 running jobs/);
  assert.equal(seams.config.industryJobSpeedMultiplier, 5);
});

test("#529: a refused save re-times nothing; no industry seam still saves the speed", async () => {
  const retimes = [];
  const seams = settingsSeams();
  seams.config.saveConfig = () => { throw new Error("disk full"); };
  seams.industryJobs = { retimeInstalledIndustryJobs(factor) { retimes.push(factor); return { success: true, data: { changedJobIDs: [] } }; } };
  let state = monitorTesting.readPlayerSettings(seams);
  let result = await monitorTesting.applyPlayerSettings(seams, { expectedRevision: state.revision,
    changes: { industryJobSpeedMultiplier: 2 } });
  assert.equal(result.body.ok, false);
  assert.deepEqual(retimes, [], "no re-time when the new speed was not saved");

  const saves = [];
  const bare = settingsSeams({ saves });
  state = monitorTesting.readPlayerSettings(bare);
  result = await monitorTesting.applyPlayerSettings(bare, { expectedRevision: state.revision,
    changes: { industryJobSpeedMultiplier: 2 } });
  assert.equal(result.body.ok, true, JSON.stringify(result.body.refused));
  assert.deepEqual(saves.map((entry) => entry.writes), [{ industryJobSpeedMultiplier: 2 }]);
});

// MON-F1: GET /player/orders went through MEASURED_ROUTES and the panel proxy but had no handleRequest branch (404).
test("GET /player/orders through handleRequest answers the first character's open orders", async () => {
  monitorTesting.setBridgeTokenForTest(TOKEN);
  const marketDaemon = { call: async () => [{ state: "open", row: { type_id: 34, bid: false, price: 5, vol_remaining: 10, vol_entered: 20, station_id: 60000004, issued_at: "2026-12-01T00:00:00Z", duration_days: 90 } }] };
  const seams = { sessionRegistry: { getSessions: () => [{ characterID: 7, characterName: "Pilot" }] }, marketDaemon,
    itemTypes: { resolveItemByTypeID: () => ({ name: "Tritanium" }) },
    worldData: { getStationByID: () => ({ stationName: "Jita IV - Moon 4" }) } };
  const answer = await callRoute(seams, "/player/orders");
  assert.equal(answer.code, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.ok, true);
  assert.equal(answer.body.character, "Pilot");
  assert.equal(answer.body.orders.length, 1);
});

// ---- C34-R1: Corp recruitment rate slider in PLAYER Sandbox options ----
test("C34-R1 server: recruitmentRate reads via UNIVERSE_SETTINGS, saves through /player/settings, refuses outside 0.5-10, keeps 1.3, locks override", async () => {
  const saves = [];
  const seams = settingsSeams({ saves });
  let state = monitorTesting.readPlayerSettings(seams);
  const rec = () => state.settings.find((entry) => entry.id === "recruitmentRate");
  assert.ok(rec(), "present in player settings answer");
  assert.equal(rec().value, 1);
  assert.equal(rec().control, "slider");
  assert.equal(rec().step, 0.5);
  assert.equal(rec().minimum, 0.5);
  assert.equal(rec().maximum, 10);
  for (const id of ["skillTrainingSpeed", "industryJobSpeedMultiplier", "sandboxRatLootChanceMultiplier", "newCharacterStartingIsk"]) {
    assert.equal(state.settings.find((entry) => entry.id === id).control, null, `${id} keeps non-slider control`);
  }

  // Saved through the player route (delegating to UNIVERSE_SETTINGS -> playerCorpRecruitmentRate in xeve).
  let result = await monitorTesting.applyPlayerSettings(seams, { expectedRevision: state.revision, changes: { recruitmentRate: 2.5 } });
  assert.equal(result.body.ok, true, JSON.stringify(result.body.refused));
  assert.deepEqual(saves.map((entry) => entry.writes), [{ playerCorpRecruitmentRate: 2.5 }]);
  assert.deepEqual(saves[0].options.domains, ["xeve"]);
  state = monitorTesting.readPlayerSettings(seams);
  assert.equal(rec().value, 2.5);

  // Refused outside 0.5-10 (never clamped on the player route).
  for (const bad of [0.4, 10.5, 0, -1, "2.5"]) {
    state = monitorTesting.readPlayerSettings(seams);
    result = await monitorTesting.applyPlayerSettings(seams, { expectedRevision: state.revision, changes: { recruitmentRate: bad } });
    assert.equal(result.body.ok, false, `recruitmentRate=${bad} must be refused`);
    assert.equal(result.body.refused[0].id, "recruitmentRate");
  }
  assert.equal(saves.length, 1, "no refused value reached saveConfig");

  // 1.3 off-step value kept unrounded and untouched on no-op.
  const oddSaves = [];
  const oddSeams = settingsSeams({ saves: oddSaves, values: { playerCorpRecruitmentRate: 1.3 } });
  const oddState = monitorTesting.readPlayerSettings(oddSeams);
  assert.equal(oddState.settings.find((entry) => entry.id === "recruitmentRate").value, 1.3);
  const noop = await monitorTesting.applyPlayerSettings(oddSeams, { expectedRevision: oddState.revision, changes: { recruitmentRate: 1.3 } });
  assert.equal(noop.body.ok, true);
  assert.equal(oddSaves.length, 0, "1.3 unchanged writes nothing");

  // Env override locked and refused without leaking env source.
  const lockedSaves = [];
  const lockedSeams = settingsSeams({ saves: lockedSaves, sources: { playerCorpRecruitmentRate: "env" } });
  const lockedState = monitorTesting.readPlayerSettings(lockedSeams);
  const lockedEntry = lockedState.settings.find((entry) => entry.id === "recruitmentRate");
  assert.equal(lockedEntry.locked, true);
  assert.equal(JSON.stringify(lockedEntry).includes("env"), false, "player payload does not leak override source");
  const lockedReply = await monitorTesting.applyPlayerSettings(lockedSeams, { expectedRevision: lockedState.revision, changes: { recruitmentRate: 3 } });
  assert.equal(lockedReply.body.ok, false);
  assert.equal(lockedSaves.length, 0);
});

test("MON-F3: a failed re-time says so, and saving the same speed again re-times the running jobs once", async () => {
  const saves = [], calls = [];
  const seams = settingsSeams({ saves, values: { industryJobSpeedMultiplier: 1 } });
  let failing = "return";
  seams.industryJobs = { retimeInstalledIndustryJobs(factor, options = {}) {
    calls.push({ factor, ...options });
    if (failing === "throw") throw new Error("table busy");
    return failing ? { success: false, errorMsg: "WRITE_ERROR" } : { success: true, data: { changedJobIDs: factor === 1 ? [] : [11] } };
  } };
  const save = (value) => monitorTesting.applyPlayerSettings(seams,
    { expectedRevision: monitorTesting.readPlayerSettings(seams).revision, changes: { industryJobSpeedMultiplier: value } });

  let result = await save(10);
  assert.equal(result.body.ok, true, "the speed was saved, so it is not shown as refused");
  assert.match(result.body.applied[0].message, /set to 10\. Running jobs could not be re-timed \(WRITE_ERROR\).*Save the speed again/);
  failing = "throw";
  result = await save(10);
  assert.equal(result.body.ok, true);
  assert.deepEqual(result.body.refused, []);
  assert.match(result.body.applied[0].message, /could not be re-timed \(table busy\)/);

  failing = "";
  calls.length = 0;
  result = await save(10);
  assert.match(result.body.applied[0].message, /1 running jobs re-timed\./);
  assert.equal(calls[0].factor, 1 / 10, "the old jobs still run at speed 1");
  assert.ok(typeof calls[0].startedBefore === "bigint" && calls[0].startedFrom === undefined, "only jobs installed before the first save");
  assert.deepEqual(calls.slice(1).map((call) => call.factor), [1, 1], "jobs installed since are already at 10");
  calls.length = 0;
  result = await save(10);
  assert.deepEqual([calls.length, result.body.applied], [0, []], "nothing left to do: nothing re-timed twice");
});

test("MON-F3: another speed after a failed re-time scales each job from the speed it really runs at", async () => {
  const calls = [];
  const seams = settingsSeams({ values: { industryJobSpeedMultiplier: 1 } });
  let failing = true;
  seams.industryJobs = { retimeInstalledIndustryJobs(factor, options = {}) {
    calls.push({ factor, ...options });
    return failing ? { success: false, errorMsg: "WRITE_ERROR" } : { success: true, data: { changedJobIDs: [] } };
  } };
  const save = (value) => monitorTesting.applyPlayerSettings(seams,
    { expectedRevision: monitorTesting.readPlayerSettings(seams).revision, changes: { industryJobSpeedMultiplier: value } });
  await save(10);
  failing = false;
  calls.length = 0;
  await save(5);
  assert.deepEqual(calls.map((call) => call.factor), [1 / 5, 10 / 5]);
  assert.equal(calls[1].startedFrom, calls[0].startedBefore, "the two windows meet: no job in both");
});

test("MON-F3: a server that cannot re-time says so", async () => {
  const seams = settingsSeams();
  const result = await monitorTesting.applyPlayerSettings(seams,
    { expectedRevision: monitorTesting.readPlayerSettings(seams).revision, changes: { industryJobSpeedMultiplier: 2 } });
  assert.match(result.body.applied[0].message, /Running jobs were not re-timed/);
});
