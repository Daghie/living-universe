"use strict";

// Owner, 8 October 2026 (#296): "Pirate factions need to have theirs as well".
// Genesis puts authored blueprint originals into all nine factions' hands once.
//
// The "once" is the part worth a test. Genesis runs on every boot of the living
// economy, so a second run that granted again would double the library every
// time the server restarted. Exactly-once is itemStore's receipt ledger keyed
// per corporation, and the case below is the one that proves it: run it twice,
// assert the second run minted nothing and the item count did not move.
//
// These cases grant real items into real stations, so they need the static
// universe. World lane; they skip in the fast one.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");

const HYASYODA = 1000005;
const HYASYODA_HQ_STATION_ID = 60000430;

let modules = null;
function load() {
  if (!modules) {
    modules = {
      genesis: require(path.join(
        repoRoot,
        "server/src/space/npc/ambientTraffic/livingEconomyBlueprintGenesis",
      )),
      authority: require(path.join(
        repoRoot,
        "server/src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority",
      )),
      industry: require(path.join(
        repoRoot,
        "server/src/services/industry/industryRuntimeState",
      )),
      holdings: require(path.join(
        repoRoot,
        "server/src/space/npc/ambientTraffic/livingEconomyBlueprintHoldings",
      )),
    };
  }
  return modules;
}

function ownedBlueprints(industry, ownerID) {
  const result = industry.listBlueprintInstancesByOwner(ownerID, null, null);
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.blueprints)) return result.blueprints;
  return [];
}

test("genesis grants empire and pirate originals", { skip }, () => {
  const { genesis, authority } = load();
  const result = genesis.runGenesis({ force: true });

  assert.equal(result.failures, 0, "a corporation failed genesis");
  assert.equal(result.success, true);
  assert.equal(
    result.granted,
    authority.listCorporations().reduce((sum, c) => sum + c.blueprints.length, 0),
    "granted count does not match the library",
  );
  assert.equal(result.corporations.length, 13);
});

// The case the item asked for by name: a second run grants nothing.
test("a second genesis run grants nothing", { skip }, () => {
  const { genesis, industry } = load();
  genesis.runGenesis({ force: true });
  const before = ownedBlueprints(industry, HYASYODA).length;

  const second = genesis.runGenesis({ force: true });

  assert.equal(second.granted, 0, "the second run minted new originals");
  assert.ok(second.duplicates > 0, "the second run did not recognise its receipts");
  assert.equal(second.failures, 0);
  assert.equal(
    ownedBlueprints(industry, HYASYODA).length,
    before,
    "the corporation's blueprint count moved on a repeat run",
  );
});

// The whole point of going through industryRuntimeState rather than a private
// table beside it: the service the client's blueprint window already talks to
// answers for an NPC corporation.
test("the blueprint service answers for an NPC corporation", { skip }, () => {
  const { genesis, authority, industry, holdings } = load();
  genesis.runGenesis({ force: true });

  const held = ownedBlueprints(industry, HYASYODA);
  const expected = authority
    .listCorporations()
    .find((row) => row.corporationID === HYASYODA);

  assert.equal(held.length, expected.blueprints.length);
  assert.ok(held.length > 0);

  for (const blueprint of held) {
    assert.equal(blueprint.ownerID, HYASYODA, "an original has the wrong owner");
    assert.equal(blueprint.original, true, "genesis granted a copy");
    // Serviceable, not perfect: the standing the living economy's invented
    // originals already carried, so the economy adopting a real one does not
    // change what production costs. The research lane still takes these to
    // ME8/TE16 -- on the real record, now that something works from it.
    assert.equal(blueprint.materialEfficiency, holdings.SERVICEABLE_MATERIAL_EFFICIENCY);
    assert.equal(blueprint.timeEfficiency, holdings.SERVICEABLE_TIME_EFFICIENCY);
    // -1 runs is what an original reports.
    assert.equal(blueprint.runs, -1);
  }

  // Headquarters custody only.
  const atHeadquarters = held.every((blueprint) => (
    Number(blueprint.inventoryLocationID) === HYASYODA_HQ_STATION_ID ||
    Number(blueprint.locationID) === HYASYODA_HQ_STATION_ID
  ));
  assert.ok(atHeadquarters, "an original is not in the corporation's headquarters");
});

test("every blueprint type granted is one the corporation claims", { skip }, () => {
  const { genesis, authority, industry } = load();
  genesis.runGenesis({ force: true });

  for (const corporation of authority.listCorporations()) {
    const claimed = new Set(corporation.blueprints.map((row) => row.blueprintTypeID));
    const held = ownedBlueprints(industry, corporation.corporationID);
    // The owner's 8 October decision replaces the former pirate-zero rule.
    assert.equal(
      held.length,
      claimed.size,
      `${corporation.corporationName} holds ${held.length} of ${claimed.size} originals`,
    );
    for (const blueprint of held) {
      assert.ok(
        claimed.has(Number(blueprint.typeID)),
        `${corporation.corporationName} holds unclaimed blueprint ${blueprint.typeID}`,
      );
    }
  }
});

// The library was measured against build 3396210 when it was imported. If a
// regenerated world ever disagrees, this is where it surfaces -- rather than as
// a corporation quietly holding a blueprint for something that does not exist.
test("every blueprint the library names exists in this world", { skip }, () => {
  const { authority } = load();
  const { resolveItemByTypeID } = require(path.join(
    repoRoot,
    "server/src/services/inventory/itemTypeRegistry",
  ));

  const missing = [];
  for (const corporation of authority.listCorporations()) {
    for (const blueprint of corporation.blueprints) {
      const row = resolveItemByTypeID(blueprint.blueprintTypeID);
      if (!row) {
        missing.push(`${blueprint.blueprintName} (${blueprint.blueprintTypeID})`);
      }
    }
  }
  assert.deepEqual(missing, [], `blueprints absent from this world: ${missing.length}`);
});

// #296: a fresh world is built from the regenerated lists (tools/build-faction-blueprint-lists.js).
test("a fresh world holds all nine factions' listed originals", { skip }, () => {
  const { genesis, authority, industry } = load();
  const ambient = path.join(repoRoot, "server/src/space/npc/ambientTraffic");
  const owners = require(path.join(ambient, "factionProductionOwners"));
  const { itemTypeIDByName } = require(path.join(repoRoot, "server/src/space/npc/governance/doctrineAuthoring"));
  const result = genesis.runGenesis({ force: true });
  assert.equal(result.failures, 0);
  const corporations = authority.listCorporations();
  // Earlier cases in this file already ran genesis, so a repeat run counts the originals as already granted.
  assert.equal(result.granted + result.duplicates, corporations.reduce((sum, row) => sum + row.blueprints.length, 0));
  for (const corporation of corporations.filter(row => row.factionName === "Caldari State")) {
    const held = ownedBlueprints(industry, corporation.corporationID);
    for (const name of ["Bantam", "Heron", "Small Cargohold Optimization I"]) {
      const typeID = itemTypeIDByName(name, "test");
      const entry = corporation.blueprints.find(blueprint => blueprint.productTypeID === typeID);
      assert.ok(entry, `${corporation.corporationName} lists ${name}`);
      assert.ok(held.some(blueprint => blueprint.typeID === entry.blueprintTypeID && blueprint.original === true),
        `${corporation.corporationName} holds a real original of ${name}`);
    }
  }
  const worldData = require("../src/space/worldData");
  const pirates = corporations.filter(row => owners.getEmployer(row.corporationID)?.pirate);
  assert.equal(pirates.length, 5);
  for (const corporation of pirates) {
    const held = ownedBlueprints(industry, corporation.corporationID);
    assert.equal(held.length, corporation.blueprints.length);
    for (const blueprint of held) {
      assert.equal(blueprint.ownerID, corporation.corporationID);
      assert.equal(blueprint.original, true);
      const station = worldData.getStationByID(blueprint.inventoryLocationID || blueprint.locationID);
      assert.ok(station, "the original has an existing station");
      assert.equal(Number(station.corporationID || station.ownerID), corporation.corporationID);
    }
  }
});

test("a missing or foreign pirate HQ uses an existing owned station, or reports no destination", () => {
  const { genesis } = load();
  const corporation = { corporationID: 99, headquarters: { stationID: 10 } };
  const worldData = { getStationByID: () => ({ stationID: 10, corporationID: 88 }),
    getStationsForOwner: () => [{ stationID: 30, corporationID: 99 }, { stationID: 20, corporationID: 99 }] };
  assert.equal(genesis.pirateStation(corporation, worldData).stationID, 20);
  assert.equal(genesis.pirateStation(corporation, { ...worldData, getStationByID: () => null }).stationID, 20);
  assert.equal(genesis.pirateStation(corporation, { ...worldData, getStationsForOwner: () => [] }), null);
});
