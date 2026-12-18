"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { collectGasSites } = require("../../server/src/_secondary/luMonitor/server").__testing;
const { Bridge } = require("./bridge");

test("Monitor gas read is system-scoped and reports absent service separately from an empty system", () => {
  let calls = 0;
  const rows = [{ instanceID: 1, name: "Barren Perimeter Reservoir", lifecycleState: "completed",
    respawnAtMs: 86401000, clouds: [{ cloudID: 7, typeID: 30370, remainingQuantity: 0 }] }];
  const seams = { gasSites: { inspectGasSites(id) { calls++; assert.equal(id, 30000142); return rows; } } };
  const result = collectGasSites(seams, "30000142");
  assert.equal(result.available, true); assert.equal(result.ok, true); assert.deepEqual(result.sites, rows);
  assert.match(result.note, /without probes/); assert.match(result.note, /24 hours/);
  assert.match(result.note, /another system/); assert.equal(calls, 1);
  assert.equal(collectGasSites(seams, "bad").available, false); assert.equal(calls, 1);
  assert.equal(collectGasSites({}, 30000142).available, false);
  assert.equal(collectGasSites({ gasSites: { inspectGasSites: () => [] } }, 30000142).available, true);
});

test("panel bridge forwards exactly one read with the selected system and propagates unavailable answers", async () => {
  const bridge = new Bridge("/unused/scratch-handshake.json");
  const calls = [];
  bridge._request = async (...args) => { calls.push(args); return { online: false, available: false, error: "offline" }; };
  assert.equal((await bridge.gasSites(30000142)).online, false);
  assert.deepEqual(calls, [["GET", "/gas-sites?system=30000142"]]);
});

test("Atlas site list: one world-wide read, gas and ice each optional, unvisited gas groups named", async () => {
  const { collectResourceSites } = require("../../server/src/_secondary/luMonitor/server").__testing;
  const calls = [];
  const seams = {
    worldData: { getSolarSystemByID: id => ({ 30000001: { solarSystemName: "Tanoo" }, 30000005: { solarSystemName: "Sasta" },
      30000009: { solarSystemName: "Unvisited" } })[id] || null },
    gasSites: { listGasSites() { calls.push("gas"); return [{ instanceID: 98, systemID: 30000005, name: "Boisterous Nebula",
      valueBand: "highsec", defendersPresent: false, lifecycleState: "active",
      clouds: [{ name: "Vermillion Cytoserocin", remainingQuantity: 1974, originalQuantity: 2000 }] }]; } },
    dungeonUniverse: { listGasPlacementGroups() { calls.push("groups"); return [
      { band: "highsec", members: [30000001, 30000002, 30000005], hostSystemIDs: [30000005] },
      { band: "nullsec", members: [30000009, 30000010], hostSystemIDs: [] }]; } },
    iceAuthority: { listIceSystemAuthorityRows() { calls.push("ice"); return [{ solarSystemID: 30000001, solarSystemName: "Tanoo",
      securityBand: "highsec", iceTypeNames: ["Blue Ice"], slotCount: 3 }]; } },
    dungeonRuntime: { listInstancesByFamily(family, options) { calls.push(family); assert.equal(options, undefined, "summaries only");
      return [{ solarSystemID: 30000001, siteOrigin: "generatedMining", lifecycleState: "active", timers: { expiresAtMs: 9e15 } },
        { solarSystemID: 30000001, siteOrigin: "universe_dungeon", lifecycleState: "active" }]; } },
  };
  const result = collectResourceSites(seams, 1000);
  assert.equal(result.available, true);
  assert.deepEqual(calls.sort(), ["gas", "groups", "ice", "ice"]);
  const sasta = result.gas.find(row => row.systemID === 30000005);
  assert.equal(sasta.systemName, "Sasta"); assert.equal(sasta.remaining, 1974); assert.equal(sasta.original, 2000);
  assert.deepEqual(sasta.types, ["Vermillion Cytoserocin"]); assert.equal(sasta.defended, false); assert.equal(sasta.band, "highsec");
  const waiting = result.gas.find(row => row.state === "not_spawned");
  assert.equal(waiting.systemID, 30000009, "an unvisited group's site appears in its lowest-ID system");
  assert.equal(waiting.systemName, "Unvisited");
  assert.equal(result.gas.filter(row => row.state === "not_spawned").length, 1, "a hosted group is not also waiting");
  assert.equal(result.ice[0].active, 1, "only generated ice belts count"); assert.deepEqual(result.ice[0].types, ["Blue Ice"]);
  assert.deepEqual(result.counts, { curseSystems: 0, curseSites: 0, curseSitesLive: 0,
    gasLive: 1, gasRespawning: 0, gasNotSpawned: 1, iceSystems: 1, iceSystemsActive: 1 });
  assert.equal(result.curseAvailable, false, "no living universe: no Curse ledger, and that is said");
  const iceOnly = collectResourceSites({ ...seams, gasSites: null }, 1000);
  assert.equal(iceOnly.available, true); assert.equal(iceOnly.gasAvailable, false); assert.equal(iceOnly.gas.length, 0);
  assert.equal(collectResourceSites({}, 1000).available, false);

  const bridge = new Bridge("/unused/scratch-handshake.json");
  const asked = [];
  bridge._request = async (...args) => { asked.push(args); return { online: false }; };
  await bridge.resourceSites();
  assert.deepEqual(asked, [["GET", "/resource-sites"]]);
});

test("Atlas site list: Curse ore sites per system from the slot ledger, with the 24-hour renewal", () => {
  const { collectResourceSites } = require("../../server/src/_secondary/luMonitor/server").__testing;
  const HOUR = 3_600_000, now = 100 * HOUR;
  const slots = [
    { systemID: 30001000, instanceID: 1, remainingQuantity: 500, originalQuantity: 800, depletedAtOnlineMs: null, firstMinedAt: now - 2 * HOUR },
    { systemID: 30001000, instanceID: 2, remainingQuantity: 900, originalQuantity: 900, depletedAtOnlineMs: null, firstMinedAt: null },
    { systemID: 30001000, instanceID: 3, remainingQuantity: 0, originalQuantity: 700, depletedAtOnlineMs: now - HOUR, firstMinedAt: now - 20 * HOUR },
    { systemID: 30001001, instanceID: null, remainingQuantity: 0, originalQuantity: 0, depletedAtOnlineMs: null, firstMinedAt: null }];
  const seams = { worldData: { getSolarSystemByID: id => ({ 30001000: { solarSystemName: "K-MGJ7" } })[id] || null },
    iceAuthority: { listIceSystemAuthorityRows: () => [] }, dungeonRuntime: { listInstancesByFamily: () => [] },
    livingUniverse: { inspect: { listCurseMiningSlots: () => slots } } };
  const result = collectResourceSites(seams, now);
  assert.equal(result.curseAvailable, true);
  const [kmg, pending] = result.curse;
  assert.deepEqual({ ...kmg }, { kind: "curse", systemID: 30001000, systemName: "K-MGJ7", band: "Curse", siteName: null, types: [],
    sites: 3, live: 2, minedOut: 1, remaining: 1400, original: 1700, nextRenewAtMs: now + 4 * HOUR, state: "active" },
    "the slot first mined 20 hours ago renews first, 24 real hours after that first mining");
  assert.equal(pending.state, "not_spawned", "a slot whose site is not built yet is neither live nor mined out");
  assert.deepEqual([result.counts.curseSystems, result.counts.curseSites, result.counts.curseSitesLive], [2, 4, 2]);
});
