"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const registry = require("../src/services/corporation/empireEmployers");
const affiliation = require("../src/space/npc/ambientTraffic/livingUniverseAffiliations");
const empirePopulation = require("../src/space/npc/ambientTraffic/livingEmpirePopulation");
const population = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");

test("each empire has five persistent NPC employers with disjoint specialties", () => {
  assert.equal(registry.EMPLOYERS.length, 20);
  for (const field of ["corporationID", "corporationName", "tickerName", "employerKey"]) {
    assert.equal(new Set(registry.EMPLOYERS.map(row => row[field])).size, 20, field);
  }
  for (const empire of registry.EMPIRES) {
    const rows = registry.EMPLOYERS.filter(row => row.factionID === empire.factionID);
    assert.deepEqual(rows.map(row => row.specialty), ["mining", "industry", "defence", "escort", "patrol"]);
    for (const row of rows) for (const family of row.families) {
      const actor = affiliation.resolveAffiliation({ family, corporationID: row.corporationID });
      assert.equal(actor.corporationName, row.corporationName);
      assert.equal(actor.factionID, row.factionID);
      assert.equal(actor.raceID, empire.raceID);
    }
    assert.throws(() => affiliation.resolveAffiliation({ family: "hauler", corporationID: rows[0].corporationID }), /cannot perform/);
    assert.throws(() => affiliation.resolveAffiliation({ family: "shuttle", system: { factionID: empire.factionID } }), /No specialized/);
    for (const family of ["hauler", "convoy", "miner", "police", "defence", "escort"]) {
      const actor = affiliation.resolveAffiliation({ family, system: { factionID: empire.factionID } });
      assert.equal(actor.corporationID, registry.forFamily(empire.factionID, family).corporationID);
    }
  }
});

test("player corporation allocation skips reserved employer IDs", () => {
  const first = registry.EMPLOYERS[0].corporationID;
  const table = { _meta: { nextCustomCorporationID: first }, records: { [first + 5]: {} } };
  assert.equal(registry.nextAvailableCorporationID(table), first + 6);
});

test("custom NPC employers do not make NPC structures player kill-log victims", () => {
  const { isOwnerKillLogVictim } = require("../src/services/killmail/killmailPreparationTasks");
  for (const employer of registry.EMPLOYERS) {
    assert.equal(isOwnerKillLogVictim({ victimCorporationID: employer.corporationID }), false);
  }
  assert.equal(isOwnerKillLogVictim({ victimCorporationID: 98000000 }), true);
  assert.equal(isOwnerKillLogVictim({ victimCorporationID: 1000002 }), false);
});

test("roster seeding survives renamed rows and rejects collisions before any write", () => {
  const table = { records: { 7: { corporationID: 7, corporationName: "Player corporation", tickerName: "PLAY", isNPC: false } } };
  const originalPlayer = JSON.stringify(table.records[7]);
  const build = raw => ({ corporationID: raw._key, createdAt: "first-boot" });
  assert.equal(registry.seedCorporations(table, build), true);
  assert.equal(registry.seedCorporations(table, build), false);
  const first = registry.EMPLOYERS[0];
  table.records[first.corporationID].corporationName = "Old display name";
  assert.equal(registry.seedCorporations(table, build), true);
  assert.equal(Object.keys(table.records).length, 21);
  assert.equal(table.records[first.corporationID].createdAt, "first-boot");
  assert.equal(JSON.stringify(table.records[7]), originalPlayer);
  for (const collision of [
    { corporationID: first.corporationID, isNPC: false },
    { corporationID: 8, corporationName: first.corporationName.toUpperCase() },
    { corporationID: 8, tickerName: first.tickerName.toLowerCase() },
    { corporationID: 8, employerKey: first.employerKey },
  ]) {
    const bad = { records: { [collision.corporationID]: collision } };
    const before = JSON.stringify(bad);
    assert.throws(() => registry.seedCorporations(bad, build), /collision/);
    assert.equal(JSON.stringify(bad), before);
  }
});

test("public corporation and owner replies resolve every employer after repeated bootstrap", () => {
  // Port 261108.1: stock now publishes a corporation stationID only when it is
  // an NPC station in the static "stations" table, which the empty scratch
  // store lacks. Seed just the four registered employer HQ stations.
  const gameStore = require("../src/gameStore");
  gameStore.ensureTable("stations");
  gameStore.write("stations", "/", { stations: registry.EMPIRES.map(empire => ({ stationID: empire.registeredStationID, solarSystemID: null })) });
  const modulePath = require.resolve("../src/services/corporation/corporationState");
  let corporations = require(modulePath);
  const first = corporations.ensureCorporationsInitialized();
  const timestamps = registry.EMPLOYERS.map(row => first.records[row.corporationID].createdAt);
  delete require.cache[modulePath];
  corporations = require(modulePath);
  const restarted = corporations.ensureCorporationsInitialized();
  const CorpMgrService = require("../src/services/corporation/corpmgrService");
  const manager = new CorpMgrService();
  assert.equal(Object.values(restarted.records).filter(row => row.employerKey).length, 20);
  assert.deepEqual(registry.EMPLOYERS.map(row => restarted.records[row.corporationID].createdAt), timestamps);
  for (const row of registry.EMPLOYERS) {
    const info = corporations.getCorporationPublicInfo(row.corporationID);
    assert.equal(info.corporationName, row.corporationName);
    assert.equal(info.factionID, row.factionID);
    assert.equal(info.isNPC, true);
    assert.equal(info.allianceID, null);
    assert.equal(info.warFactionID, null);
    assert.equal(info.tickerName, row.tickerName);
    assert.ok(info.ceoID > 0);
    assert.ok(info.stationID > 0);
    assert.ok(info.shape1 > 0);
    assert.equal(corporations.isNpcCorporationID(row.corporationID), true);
    assert.equal(corporations.getOwnerLookupRecord(row.corporationID).ownerName, row.corporationName);
    const reply = Object.fromEntries(manager.Handle_GetPublicInfo([row.corporationID], {}).args.entries);
    // Upstream d34fa8246 marshals corporation text as Unicode on the wire.
    assert.deepEqual(reply.corporationName, { type: "wstring", value: row.corporationName });
    assert.equal(reply.factionID, row.factionID);
    assert.equal(reply.warFactionID, null);
    assert.equal(reply.isNPC, true);
  }
});

test("reserve flights stay home without enabling cooperation or allocating extra pilots", () => {
  for (const employer of registry.EMPLOYERS.filter(row => row.reserve)) {
    const actor = { currentSystemID: 2 };
    const flight = { homeCorporationID: employer.corporationID, actorIDs: ["pilot"],
      homeNodeIndex: 2, homeSystemID: 3, phase: "virtual_transit", currentNodeIndex: 0,
      currentSystemID: 2, virtualTravel: {} };
    empirePopulation.placeReserve({ actors: { pilot: actor } }, flight, 1000);
    assert.equal(flight.phase, "docked");
    assert.equal(flight.currentNodeIndex, 2);
    assert.equal(actor.currentSystemID, 3);
    let marked = 0;
    assert.equal(empirePopulation.holdReserve(flight, 100000, () => marked++), true);
    assert.equal(marked, 1);
    assert.equal(flight.nextTransitionAtMs, 160000);
  }
  const templates = [ { family: "police", count: 20, size: 3 },
    { family: "defence", count: 0, size: 3 }, { family: "escort", count: 0, size: 3 } ];
  assert.deepEqual(empirePopulation.templatesFor(templates, false).map(row => row.count), [10, 5, 5]);
  assert.equal(empirePopulation.templatesFor(templates, true), templates);
});

test("old territory policies remain old and obsolete populations cannot trigger a reset", () => {
  const old = { hosting: [], radius: 4 };
  assert.equal(empirePopulation.policyFor(null, null, old), old);
  const saved = { actors: { survivor: { wallet: 9 } }, populationRevision: 17 };
  const before = JSON.stringify(saved);
  let reset = false;
  assert.throws(() => population.prepareStartupPopulation(saved, 18, () => { reset = true; }), /automatic reset refused/);
  assert.equal(reset, false);
  assert.equal(JSON.stringify(saved), before);
});
