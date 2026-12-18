"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");

// Market lane B (7 Dec 2026): the trade-war state left the economy's faction-markets row. The check
// stamp and the border-tension map live in `livingEconomyTradeWarMetaV1`; each campaign is one entity
// row of `livingEconomyTradeWarCampaignsV1` (a npcRuntimeState row group). Proof rows:
//   B1: a written campaign lands in its own row; the faction-markets row no longer carries tradeWars.
//   B2: a save that moves one campaign rewrites that campaign row only (the row must bite).
//   B3: an old save (campaigns inside the faction-markets row) loads them through the fallback, and
//       its next save moves them out.
// RED on c5c8a9344: the campaign row and the stamp row do not exist; tradeWars is inside the
// faction-markets row, so B1's row keys and B2's changed-set both fail.

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const economyStorage = require("../src/space/npc/ambientTraffic/livingEconomySplitStorage");
const { SEP, diskRows, changedBytes, installRows } = require("./helpers/rowImage");

test.after(() => { database.flushTableSync("npcRuntimeState"); database._closeSqliteForTests(); });

const TABLE = "npcRuntimeState";
const ECONOMY = "livingEconomy";
const MANIFEST = "livingEconomyStorageV2";
const STAMP_ROW = "livingEconomyTradeWarMetaV1";
const CAMPAIGN_ROW = "livingEconomyTradeWarCampaignsV1";
const SAVE = { fullRewrite: false, telemetryDirty: false, clocksDirty: false, mineralPolicyDirty: false, dirtyJobsIDs: [] };

function campaign(id, extra = {}) {
  return { id, factionID: 500001, enemyFactionID: 500002, regionID: 10000002, basket: [], budgetCents: 100,
    spentCents: 0, counted: {}, openedAtMs: 1000, endsAtMs: 2000, lastWarAtMs: 1000, status: "open", ...extra };
}
function tradedState() {
  const state = stateStore.buildDefaultState();
  state.createdAtMs = 1_700_000_000_000;
  state.updatedAtMs = 50_000;
  state.factionMarkets = {
    revision: 3,
    stations: { 60003760: { lastRestockAtMs: 1 } },
    tradeWars: {
      checkedAtMs: 1234,
      tension: { "500001:500002:30000142-30000144": 999 },
      campaigns: { "tw:1": campaign("tw:1"), "tw:2": campaign("tw:2", { spentCents: 7 }) },
    },
  };
  return state;
}
const expected = state => ({ stationTrades: {}, ...stateStore._testing.normalizeState(state) });
function flush() {
  assert.equal(stateStore.flushDurably().success, true);
  assert.equal(database.flushTableSync(TABLE).success, true);
  return diskRows(sqlite.getDatabasePath());
}
function economyRows(rows) {
  return Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith(ECONOMY)));
}
function clearEconomy() {
  stateStore.removeState();
  for (const key of Object.keys(economyRows(diskRows(sqlite.getDatabasePath())))) {
    database.remove(TABLE, "/" + key.split(SEP).join("/"));
  }
  flush();
}
const row = (rows, key) => JSON.parse(rows[key]);

test("B1: campaigns are one row each; the stamp row and the faction-markets row carry no campaign map", () => {
  clearEconomy();
  const state = tradedState();
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const rows = economyRows(flush());
  assert.ok(rows[`${CAMPAIGN_ROW}${SEP}tw:1`], "campaign 1 has its own row");
  assert.ok(rows[`${CAMPAIGN_ROW}${SEP}tw:2`], "campaign 2 has its own row");
  const stamp = row(rows, STAMP_ROW);
  assert.equal(stamp.tradeWars.checkedAtMs, 1234);
  assert.equal(stamp.tradeWars.tension["500001:500002:30000142-30000144"], 999);
  assert.equal("campaigns" in stamp.tradeWars, false, "the stamp row has no campaign map");
  const markets = row(rows, "livingEconomyFactionMarketsV1");
  assert.equal("tradeWars" in markets.factionMarkets, false, "factionMarkets no longer carries tradeWars");
  assert.equal(markets.factionMarkets.revision, 3, "the rest of factionMarkets stays");
  assert.deepEqual(stateStore.readState({}), expected(state), "the state round-trips");
});

test("B2: a save that moves one campaign rewrites that campaign row only (the row bites)", () => {
  clearEconomy();
  const state = tradedState();
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const before = economyRows(flush());
  const loaded = stateStore.readState({});
  loaded.factionMarkets.tradeWars.campaigns["tw:2"].spentCents = 42;
  assert.equal(stateStore.writeState(loaded, SAVE).success, true);
  const after = economyRows(flush());
  const written = changedBytes(before, after, ECONOMY);
  assert.deepEqual(written.keys.sort(), [`${CAMPAIGN_ROW}${SEP}tw:2`, MANIFEST].sort(),
    "only the moved campaign row and the manifest change");
  assert.equal(row(after, `${CAMPAIGN_ROW}${SEP}tw:2`).spentCents, 42);
  assert.equal(after[`${CAMPAIGN_ROW}${SEP}tw:1`], before[`${CAMPAIGN_ROW}${SEP}tw:1`], "the other campaign is untouched");
});

test("B3: an old save (campaigns inside the faction-markets row) loads through the fallback and converts", () => {
  clearEconomy();
  const state = tradedState();
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const converted = economyRows(flush());
  // Build the older image: tradeWars back inside the faction-markets row, no new rows, no new manifest counts.
  const old = { ...converted };
  const markets = row(old, "livingEconomyFactionMarketsV1");
  const stamp = row(old, STAMP_ROW);
  markets.factionMarkets.tradeWars = { ...stamp.tradeWars, campaigns: {
    "tw:1": row(old, `${CAMPAIGN_ROW}${SEP}tw:1`), "tw:2": row(old, `${CAMPAIGN_ROW}${SEP}tw:2`) } };
  old["livingEconomyFactionMarketsV1"] = JSON.stringify(markets);
  delete old[STAMP_ROW];
  for (const key of Object.keys(old)) if (key.startsWith(CAMPAIGN_ROW)) delete old[key];
  const manifest = row(old, MANIFEST);
  delete manifest.tradeWarCampaignsCount;
  delete manifest.tradeWarRowsRevision;
  old[MANIFEST] = JSON.stringify(manifest);

  clearEconomy();
  installRows(database, old);
  flush();
  assert.deepEqual(stateStore.readState({}), expected(state), "the old layout loads its campaigns");
  const loaded = stateStore.readState({});
  loaded.updatedAtMs = 52_000;
  assert.equal(stateStore.writeState(loaded, SAVE).success, true);
  const next = economyRows(flush());
  assert.ok(next[`${CAMPAIGN_ROW}${SEP}tw:1`], "the first save moved campaign 1 to its own row");
  assert.ok(next[`${CAMPAIGN_ROW}${SEP}tw:2`], "and campaign 2");
  assert.equal("tradeWars" in row(next, "livingEconomyFactionMarketsV1").factionMarkets, false,
    "the faction-markets row no longer carries tradeWars");
  assert.deepEqual(stateStore.readState({}), expected(loaded));
});
