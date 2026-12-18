"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");

// b28: the record of a ship an off-grid LU fight destroyed -- the pure row builder and prune, and the
// storage collection that keeps the rows (one row each, written once, empty for an existing world, pruned to
// 30 days / 20,000 rows, every crash point either the old world or the new one).

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
const kills = require("../src/_secondary/offgridKills");
const world = require("./helpers/livingWorld");
const { tapJournal } = require("./helpers/journalTap");
const fixtures = require("./helpers/rowSplitFixtures");
const { SEP, readOldLayout, diskRows, changedBytes, fakeDatabase, installRows } = require("./helpers/rowImage");

test.after(() => {
  database.flushTableSync("npcRuntimeState");
  database._closeSqliteForTests();
});

const GROUP = "livingUniverseOffgridKillsV2";
const UNIVERSE = "livingUniverse";
const DAY = 24 * 60 * 60 * 1000;

const actorRow = (id, overrides = {}) => ({ actorID: id, shipTypeID: 587, corporationID: 1000035, factionID: 500001,
  pilot: { characterID: 2_120_000_000 + Number(id.replace(/\D/g, "") || 0), characterName: `Pilot ${id}` }, ...overrides });

function row(id, atMs = 1_000_000, extra = {}) {
  return kills.buildRow({ encounter: { encounterID: "LUC-1", kind: "pirate_interdiction", targetSystemID: 30000142 },
    victim: { actorID: id, characterID: 2_120_000_001, name: "Victim", role: "hauler", corporationID: 1, factionID: 2,
      shipTypeID: 648, shipName: "Badger" },
    fit: kills.describeFit({ loadout: { modules: [{ typeID: 1319, flagIDs: [11, 12] }, { typeID: 2048, flagIDs: [19] }] } }),
    opponents: kills.snapshotOpponents([actorRow("a1"), actorRow("a2", { shipTypeID: 631 })], t => t === 631 ? 10 : 1),
    atMs, nowMs: atMs, ...extra });
}

test("describeFit keeps the slot of every module, the charge it holds and the drone bay", () => {
  const fit = kills.describeFit({
    loadout: {
      modules: [{ typeID: 100, quantity: 2, flagIDs: [27, 28] }, { typeID: 200, quantity: 1, flagIDs: [19] }],
      charges: [{ typeID: 300, quantityPerModule: 50, moduleFlagIDs: [27, 28] }],
      droneBay: [{ typeID: 400, quantity: 5 }],
    },
  });
  assert.deepEqual(fit.items, [{ typeID: 100, flag: 27, quantity: 1 }, { typeID: 100, flag: 28, quantity: 1 },
    { typeID: 200, flag: 19, quantity: 1 }]);
  assert.deepEqual(fit.charges, [{ typeID: 300, quantity: 50, flags: [27, 28] }]);
  assert.deepEqual(fit.drones, [{ typeID: 400, quantity: 5 }]);
  // An issued stock hull's own modules win over the doctrine loadout.
  assert.deepEqual(kills.describeFit({ loadout: { modules: [{ typeID: 1, flagIDs: [11] }] },
    equipmentModules: [{ typeID: 9, flagID: 12 }] }).items, [{ typeID: 9, flag: 12, quantity: 1 }]);
  // A hull whose loadout is gone falls back to the flat issued list, without the hull (the first entry).
  assert.deepEqual(kills.describeFit({ deploymentItems: [{ typeID: 648, quantity: 1 }, { typeID: 77, quantity: 3 }] }).items,
    [{ typeID: 77, flag: 0, quantity: 3 }]);
  assert.deepEqual(kills.describeFit({}), { items: [], charges: [], drones: [] });
});

test("a row keeps 16 attacker pilots, ordered by hull value then actor id, with the true count and the final blow", () => {
  const actors = Array.from({ length: 80 }, (_, index) => actorRow(`a${String(index).padStart(3, "0")}`,
    { shipTypeID: index === 41 ? 999 : 500 }));
  const snapshot = kills.snapshotOpponents(actors, typeID => (typeID === 999 ? 50 : 1));
  assert.equal(snapshot.length, 80, "the snapshot is the whole side; the row keeps the first 16");
  const many = kills.buildRow({ encounter: { encounterID: "E" }, victim: { actorID: "v" }, opponents: snapshot, atMs: 5 });
  assert.equal(kills.MAX_ATTACKERS, 16);
  assert.equal(many.attackers.length, 16);
  assert.equal(many.attackerCount, 80, "attackerCount stays the true number");
  assert.equal(many.attackers[0].actorID, "a041", "the final blow is kept");
  assert.equal(snapshot[0].actorID, "a041", "the most valuable hull is first");
  assert.equal(snapshot[1].actorID, "a000", "then the lowest actor id");
  assert.deepEqual(Object.keys(snapshot[0]).sort(), ["actorID", "characterID", "corporationID", "factionID", "name", "shipTypeID"]);
  const reversed = kills.snapshotOpponents([...actors].reverse(), typeID => (typeID === 999 ? 50 : 1));
  assert.deepEqual(reversed, snapshot, "the order does not depend on who asks first");
  const built = row("victim-1");
  assert.equal(built.attackerCount, 2);
  assert.equal(built.attackers[0].shipTypeID, 631);
  assert.equal(built.finalBlowIndex, 0);
  assert.equal(built.source, "offgrid");
  assert.equal(built.killRef, "LUC-1:victim-1");
  assert.equal(kills.buildRow({ encounter: { encounterID: "E" }, victim: { actorID: "v" }, opponents: [], atMs: 5 }).finalBlowIndex, -1);
});

test("a row stays under MAX_ROW_BYTES whatever the fit and the names; the victim and final blow are kept", () => {
  const long = "X".repeat(400);
  const opponents = kills.snapshotOpponents(Array.from({ length: 40 }, (_, index) => actorRow(`a${index}`,
    { pilot: { characterID: 1000 + index, characterName: long } })), () => 1);
  const fit = { items: Array.from({ length: 300 }, (_, index) => ({ typeID: 3000 + index, flag: index, quantity: 1 })),
    charges: Array.from({ length: 100 }, (_, index) => ({ typeID: 4000 + index, quantity: 50, flags: [index, index + 1] })),
    drones: Array.from({ length: 50 }, (_, index) => ({ typeID: 5000 + index, quantity: 5 })) };
  const built = kills.buildRow({ encounter: { encounterID: "E", campaignName: long }, victim: { actorID: "v", name: long, shipTypeID: 648 },
    fit, opponents, atMs: 5 });
  assert.ok(JSON.stringify(built).length <= kills.MAX_ROW_BYTES, `${JSON.stringify(built).length} bytes`);
  assert.equal(kills.MAX_ROW_BYTES, 6144);
  assert.equal(built.attackerCount, 40);
  assert.equal(built.attackers[0].actorID, opponents[0].actorID, "the final blow is the last attacker dropped");
  assert.equal(built.finalBlowIndex, 0);
  assert.equal(built.victim.shipTypeID, 648);
  assert.equal(built.trimmed, true, "a trimmed row says so");
  // An ordinary row is untouched.
  const plain = row("victim-1");
  assert.equal(plain.trimmed, undefined);
  assert.equal(plain.attackers.length, 2);
});

test("addRow is idempotent and prune keeps 30 days and 5,000 rows", () => {
  assert.equal(kills.MAX_ROWS, 5_000);
  assert.equal(kills.RETENTION_MS, 30 * DAY);
  const state = { offgridKills: {} };
  const first = kills.addRow(state, row("v1", 1000), 1000);
  assert.equal(first.added, true);
  assert.equal(kills.addRow(state, row("v1", 1000), 1000).added, false, "a replay writes the same row once");
  assert.equal(Object.keys(state.offgridKills).length, 1);
  // older than 30 days leaves with the next write
  const now = 1000 + 31 * DAY;
  const second = kills.addRow(state, row("v2", now), now);
  assert.deepEqual(second.removed, ["LUC-1:v1"]);
  assert.deepEqual(Object.keys(state.offgridKills), ["LUC-1:v2"]);
  // over the row cap the oldest go first, never the new row
  const capped = { offgridKills: {} };
  for (let index = 0; index < 5; index += 1) kills.addRow(capped, row(`c${index}`, 1000 + index), 2000, { maxRows: 3 });
  assert.deepEqual(Object.keys(capped.offgridKills).sort(), ["LUC-1:c2", "LUC-1:c3", "LUC-1:c4"]);
});

test("the log lines name the kill, its hull, fit and attackers, and the loaded rows with the oldest one", () => {
  assert.equal(kills.recordedLine(row("v1")), "[OffgridKills] recorded kill=LUC-1:v1 system=30000142 hull=648 items=3 attackers=2");
  const state = { offgridKills: { a: row("v1", Date.UTC(2026, 10, 17, 10, 0, 0)), b: row("v2", Date.UTC(2026, 10, 16, 8, 30, 0)) } };
  assert.equal(kills.loadedLine(state), "[OffgridKills] loaded 2 rows (oldest=2026-11-16T08:30:00.000Z)");
  assert.equal(kills.loadedLine({ offgridKills: {} }), "[OffgridKills] loaded 0 rows (oldest=none)");
  assert.equal(kills.loadedLine({}), "[OffgridKills] loaded 0 rows (oldest=none)");
});

function universeState(offgridKills = {}) {
  const actors = [world.actor("living_actor_0001")];
  return world.buildUniverseState({ actors, ...fixtures.universeOverlay(), offgridKills });
}

function flush() {
  assert.equal(stateStore.flushDurably().success, true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  return diskRows(sqlite.getDatabasePath());
}

const universeRows = rows => Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith(UNIVERSE)));

function clearUniverse() {
  stateStore.removeState();
  for (const key of Object.keys(universeRows(diskRows(sqlite.getDatabasePath())))) {
    database.remove("npcRuntimeState", "/" + key.split(SEP).join("/"));
  }
  flush();
}

const expectedState = state => stateStore._testing.normalizeState(state);
const loadImage = rows => stateStore._testing.createStorage(fakeDatabase(rows), null).readSnapshot("/livingUniverse");

test("the rows are a collection of their own: one row each, counted in the manifest, absent from the meta row", () => {
  clearUniverse();
  const state = universeState({ [row("v1").killRef]: row("v1"), [row("v2", 2_000_000).killRef]: row("v2", 2_000_000) });
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const rows = flush();
  assert.deepEqual(Object.keys(rows).filter(key => key.startsWith(GROUP + SEP)).sort(),
    [GROUP + SEP + "LUC-1:v1", GROUP + SEP + "LUC-1:v2"]);
  assert.equal(JSON.parse(rows["livingUniverseStorageV2"]).offgridKillCount, 2);
  assert.equal("offgridKills" in JSON.parse(rows["livingUniverseMetaV2"]), false);
  assert.deepEqual(stateStore.readState(), expectedState(state));
});

test("a new loss writes that one row; pruning removes only the named row", () => {
  clearUniverse();
  const state = universeState({ [row("v1").killRef]: row("v1") });
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  const added = row("v2", 3_000_000);
  state.offgridKills[added.killRef] = added;
  assert.equal(stateStore.writeState(state, { fullRewrite: false, metaDirty: false, dirtyOffgridKillIDs: [added.killRef] }).success, true);
  const after = flush();
  assert.deepEqual(changedBytes(before, after, GROUP + SEP).keys, [GROUP + SEP + added.killRef]);
  delete state.offgridKills["LUC-1:v1"];
  assert.equal(stateStore.writeState(state, { fullRewrite: false, metaDirty: false, removedOffgridKillIDs: ["LUC-1:v1"] }).success, true);
  const pruned = flush();
  assert.equal(GROUP + SEP + "LUC-1:v1" in pruned, false);
  assert.equal(GROUP + SEP + added.killRef in pruned, true);
  assert.equal(JSON.parse(pruned["livingUniverseStorageV2"]).offgridKillCount, 1);
  assert.deepEqual(stateStore.readState().offgridKills, { [added.killRef]: added });
});

test("a world saved before this collection loads whole with no rows, and its first save adds the count", () => {
  clearUniverse();
  const old = universeRows(readOldLayout());
  installRows(database, old);
  flush();
  const loaded = stateStore.readState();
  assert.equal(stateStore.getPersistenceStatus().source, "v2");
  assert.deepEqual(loaded.offgridKills, {});
  assert.equal(stateStore.writeState(loaded, { fullRewrite: false, metaDirty: true, dirtyActorIDs: [], dirtyFlightIDs: [] }).success, true);
  const rows = universeRows(flush());
  assert.equal(JSON.parse(rows["livingUniverseStorageV2"]).offgridKillCount, 0);
});

test("adding and pruning rows is ONE journal batch, so a crash leaves the old world or the new one", (t) => {
  clearUniverse();
  const base = universeState({ [row("v1").killRef]: row("v1") });
  assert.equal(stateStore.writeState(base, { fullRewrite: true }).success, true);
  const old = universeRows(flush());
  const operations = [];
  tapJournal(t, (table, upserts, deletes) => operations.push({ table, upserts: upserts.map(([key]) => key), deletes: [...deletes] }));
  const next = universeState({ [row("v2", 4_000_000).killRef]: row("v2", 4_000_000), [row("v3", 5_000_000).killRef]: row("v3", 5_000_000) });
  // v1 is pruned, v2 and v3 are new, all in one save.
  assert.equal(stateStore.writeState(next, { fullRewrite: false, metaDirty: false,
    dirtyOffgridKillIDs: ["LUC-1:v2", "LUC-1:v3"], removedOffgridKillIDs: ["LUC-1:v1"] }).success, true);
  assert.equal(operations.length, 0, "the save itself journals nothing: rows are in the cache until the flush");
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  assert.equal(operations.length, 1, `one flush, one journal batch (got ${operations.length})`);
  assert.ok(operations[0].upserts.includes(GROUP + SEP + "LUC-1:v2") && operations[0].upserts.includes(GROUP + SEP + "LUC-1:v3"));
  assert.ok(operations[0].upserts.includes("livingUniverseStorageV2"), "the manifest with the new count travels in the same batch");
  assert.deepEqual(operations[0].deletes, [GROUP + SEP + "LUC-1:v1"]);
  const converted = universeRows(flush());
  // The two images a reader can ever see: before the batch and after it.
  assert.deepEqual(Object.keys(loadImage(old).state.offgridKills), ["LUC-1:v1"]);
  assert.deepEqual(Object.keys(loadImage(converted).state.offgridKills).sort(), ["LUC-1:v2", "LUC-1:v3"]);
  // A row missing against the manifest's count is never loaded as a world that lost it.
  const fewer = { ...converted };
  delete fewer[GROUP + SEP + "LUC-1:v3"];
  assert.notEqual(loadImage(fewer).source, "v2");
});
