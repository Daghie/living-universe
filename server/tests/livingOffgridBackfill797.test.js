"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");

// PR 797: backfillOffgridKills rebuilds the off-grid rows of conflict losses that happened BEFORE the recorder's first row.
// Idempotent, "conflict" losses only, strictly older than the oldest existing row.

function fixture() {
  const writes = [], infos = [];
  const config = { ...require("../src/config"), livingUniverseCorporationStockEnabled: true };
  const api = createLivingUniverseRuntime({ config,
    log: { info: line => infos.push(String(line)), warn() {}, debug() {}, error() {} },
    spaceRuntime: { scenes: new Map() },
    npcData: { getNpcProfile: () => ({ profileID: "fixture", shipTypeID: 50, loadoutID: "fit", combatStrength: 1 }),
      getNpcLoadout: () => ({ modules: [{ typeID: 3001, quantity: 1, flagIDs: [27] }], charges: [], droneBay: [] }) },
    livingStateStore: { writeState: (_state, batch) => { writes.push(batch); return { success: true }; }, flushDurably: () => ({ success: true }) },
    worldData: { ...require("../src/space/worldData"), getSolarSystemByID: () => ({ security: 0.8 }), getStaticSceneForSystem: () => [], getStargatesForSystem: () => [] },
  });
  const victim = world.actor("a", { role: "hauler", shipTypeID: 50, profileID: "fixture", pilot: { characterID: 2_120_000_042, characterName: "Victim" } });
  const att = world.actor("att", { role: "highsec_pirate", shipTypeID: 51, pilot: { characterID: 2_120_000_101, characterName: "Raider" } });
  const loss = (encounterID, lostAtMs, extra = {}) => ({ encounterID, actorID: "a", cause: "conflict", lostAtMs, pilotCharacterID: 2_120_000_042,
    pilotName: "Victim", role: "hauler", shipTypeID: 50, shipName: "Hull", systemID: 3, ...extra });
  const encounters = Object.fromEntries(["old1", "old2", "same", "bad", "edge", "new"].map(id => [id, { encounterID: id, kind: "pirate_interdiction",
    targetSystemID: 3, attackerActorIDs: ["att"], defenderActorIDs: ["a"], victimActorIDs: ["a"] }]));
  const existing = { killRef: "kept:a", source: "offgrid", atMs: 5000, victim: { actorID: "a" }, fit: { items: [], charges: [], drones: [] }, attackers: [] };
  const { state } = world.installUniverse({ runtime: api, actors: [victim, att], flights: [], encounters,
    offgridKills: { "kept:a": existing },
    shipLossLog: [
      loss("old1", 1000),                         // older than the oldest row, a conflict: rebuilt
      loss("old2", 2000),                         // the same: rebuilt
      loss("new", 9000),                          // NEWER than the oldest row: it has a real killmail, never doubled
      loss("edge", 5000),                         // equal to the oldest row: not older, skipped
      loss("bad", 1500, { cause: "piracy" }),     // not a conflict loss: skipped
      loss("same", 3000),                         // its row exists already ...
    ] });
  state.offgridKills["same:a"] = { killRef: "same:a", source: "offgrid", atMs: 6000, victim: { actorID: "a" }, fit: { items: [], charges: [], drones: [] }, attackers: [] };
  return { api, state, infos };
}

test("backfill adds only conflict losses older than the oldest row, once; a second boot adds nothing", () => {
  const f = fixture();
  assert.equal(f.api._testing.backfillOffgridKillsForTest(10_000), 2, "old1 and old2 only");
  assert.deepEqual(Object.keys(f.state.offgridKills).sort(), ["kept:a", "old1:a", "old2:a", "same:a"]);
  const row = f.state.offgridKills["old1:a"];
  assert.equal(row.atMs, 1000, "dated at the loss, not at the backfill");
  assert.equal(row.backfilled, true);
  assert.equal(row.victim.characterID, 2_120_000_042);
  assert.deepEqual(row.fit.items, [{ typeID: 3001, flag: 27, quantity: 1 }], "fit from the hull's profile loadout");
  assert.equal(row.attackerCount, 1);
  const before = JSON.stringify(f.state.offgridKills);
  assert.equal(f.api._testing.backfillOffgridKillsForTest(10_000), 0, "idempotent: nothing more to add");
  assert.equal(JSON.stringify(f.state.offgridKills), before, "rows unchanged by the second run");
});
