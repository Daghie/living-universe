"use strict";

// Frozen owner-choice B, 3 Nov 2026. The fixtures are the reviewed CSVs, copied
// verbatim from internal-docs/reviewers/fits/drones-for-gun-hulls/.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;
const governance = "../src/space/npc/governance/";

function csv(name) {
  const [header, ...lines] = fs.readFileSync(path.join(__dirname, "fixtures/gunHullDrones", name), "utf8")
    .trim().split(/\r?\n/).map(line => line.split(","));
  return lines.map(row => Object.fromEntries(header.map((key, i) => [key, row[i]])));
}
const changed = csv("FITS-drones-for-gun-hulls-20261103.csv");
const excluded = csv("EXCLUDED-noncombat-20261103.csv");

test("U1: all 175 frozen gun/missile fits carry their full racial defence flight; exclusions stay empty", { skip }, t => {
  const { itemTypeIDByName, STRICT_VALIDATION_OPTIONS } = require(governance + "doctrineAuthoring");
  const { validateDoctrine } = require(governance + "npcDoctrineGovernance");
  const { getShipBaseAttributeValue } = require("../src/services/fitting/liveFittingState");
  const catalogs = new Map(require(governance + "npcCatalogRegistry").listAllDoctrines()
    .map(c => [c.key, new Map(c.doctrines.map(d => [d.doctrineID, d]))]));
  assert.equal(changed.length, 175);
  assert.equal(excluded.length, 20);
  const failures = [];
  const rows = [];
  for (const row of changed) {
    const doctrine = catalogs.get(row.catalog)?.get(row.doctrineID);
    assert.ok(doctrine, `${row.catalog}/${row.doctrineID} exists`);
    assert.equal(doctrine.shipTypeID, itemTypeIDByName(row.hull));
    const [, name, quantityText] = /^(.*) x(\d+)$/.exec(row.drones);
    const quantity = Number(quantityText);
    const expected = [{ typeID: itemTypeIDByName(name), quantity }];
    const actual = (doctrine.droneBay || []).map(({ typeID, quantity }) => ({ typeID, quantity }));
    const validation = validateDoctrine(doctrine, STRICT_VALIDATION_OPTIONS);
    assert.equal(validation.success, true, `${row.doctrineID}: ${validation.errorMsg}`);
    const data = validation.data;
    const droneSize = /^(Vespa|Valkyrie|Hammerhead|Infiltrator) /.test(name) ? 10 : 5;
    const capacity = getShipBaseAttributeValue(doctrine.shipTypeID, "droneCapacity");
    const bandwidth = getShipBaseAttributeValue(doctrine.shipTypeID, "droneBandwidth");
    assert.ok(quantity * droneSize <= capacity, `${row.doctrineID} bay capacity`);
    assert.ok(quantity * droneSize <= bandwidth, `${row.doctrineID} launch bandwidth`);
    const dronesSkill = doctrine.pilotSkills.find(s => s.typeID === itemTypeIDByName("Drones"));
    const ready = JSON.stringify(actual) === JSON.stringify(expected) &&
      data.defenseFlights.some(f => f.droneTypeID === expected[0].typeID && f.launchCount === quantity) &&
      Number(dronesSkill?.level || 0) >= quantity;
    if (!ready) failures.push(row.doctrineID);
    rows.push({ ...row, expected, actual, defenseFlights: doctrine.defenseFlights,
      dronesSkillLevel: dronesSkill?.level || 0 });
  }
  for (const row of excluded) {
    const doctrine = catalogs.get(row.catalog)?.get(row.doctrineID);
    assert.ok(doctrine, `${row.doctrineID} exists`);
    assert.deepEqual(doctrine.droneBay || [], [], `${row.doctrineID} stays non-combat`);
  }
  t.diagnostic(`U1_EVIDENCE ${JSON.stringify({ checked: changed.length, exclusions: excluded.length,
    notReady: failures.length, rows })}`);
  assert.deepEqual(failures, [], `${failures.length}/175 frozen fits lack their specified flight/skills`);
});

test("U2: factions flying changed fits hold their T1 drone sources, including shared lore cells", {
  skip: require("./helpers/referenceData").linkWorldData().available ? false :
    require("./helpers/referenceData").linkWorldData().reason,
}, t => {
  const authority = require("../src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority.json");
  const { itemNameByTypeID } = require(governance + "doctrineAuthoring");
  const lore = require(governance + "loreFleetLadder");
  const changedIDs = new Set(changed.map(row => row.doctrineID));
  const expected = new Map();
  const carried = new Map();
  const add = (factionName, doctrine) => {
    if (!changedIDs.has(doctrine.doctrineID)) return;
    if (!expected.has(factionName)) expected.set(factionName, new Set());
    if (!carried.has(factionName)) carried.set(factionName, new Set());
    for (const drone of doctrine.droneBay || []) {
      const name = itemNameByTypeID(drone.typeID);
      expected.get(factionName).add(name.replace(/ II$/, " I"));
      carried.get(factionName).add(name);
    }
  };
  // Addendum 1 A3 governs the actual pilot users and reviewed empty cells,
  // rather than assuming every catalog fit is flown by its nominal race.
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  const state = api.plan.buildPopulationPlan(5000, 1_700_000_000_000, { loreFleetRevision: 1 });
  let users = 0;
  for (const actor of Object.values(state.actors)) {
    if (!changedIDs.has(actor.doctrineID)) continue;
    users++;
    add(lore.FACTIONS[actor.factionID], actor);
  }
  for (const cell of lore.listCells()) for (const factionName of cell.factions) {
    add(factionName, lore.getDoctrine(cell.doctrineID));
  }
  assert.ok(users > 100);
  assert.ok(expected.get("Blood Raider Covenant")?.has("Acolyte I"), "A3's live Blood drone users are covered");
  const missing = [];
  for (const corporation of authority.corporations) {
    const products = new Set(corporation.blueprints.map(b => b.productName));
    for (const drone of expected.get(corporation.factionName) || []) {
      if (!products.has(drone)) missing.push(`${corporation.corporationID}: ${drone}`);
    }
  }
  assert.deepEqual(missing, [], "affected custodians hold all drone originals");
  t.diagnostic(`GUNHULL_U2_EVIDENCE ${JSON.stringify({ users, factions: Object.fromEntries([...expected]
    .map(([name, sources]) => [name, { carried: [...carried.get(name)].sort(), sources: [...sources].sort() }])) })}`);
});

// b30.4 (order 23): 21 baseline hashes were re-pinned on purpose - the 9 lore ore/low-sec/ice-alternate miner doctrines
// above the entry tier and the 12 multi-role miner doctrines now carry one Modulated Deep Core Strip Miner II (and the
// competent lore miners move civilian -> veteran); see deepCoreMercoxit.test.js (N3 fits by name). Everything else
// stays byte-identical to 4b8cf5f8.
test("U1 scope: every other doctrine is byte-identical to 4b8cf5f8; changed fits only gain drones and skills", { skip }, () => {
  const crypto = require("node:crypto");
  const baseline = require("./fixtures/gunHullDrones/base-doctrines.json");
  const changedIDs = new Set(changed.map(row => row.doctrineID));
  const seen = [];
  for (const catalog of require(governance + "npcCatalogRegistry").listAllDoctrines()) for (const doctrine of catalog.doctrines) {
    const key = `${catalog.key}/${doctrine.doctrineID}`, before = baseline.entries[key];
    assert.ok(before, `${key} existed on the base`);
    seen.push(key);
    const data = structuredClone(doctrine);
    if (changedIDs.has(doctrine.doctrineID)) {
      for (const skill of before.skills) {
        assert.ok(doctrine.pilotSkills.some(s => s.typeID === skill.typeID && s.level >= skill.level),
          `${key} retains ${skill.name} ${skill.level}`);
      }
      delete data.droneBay; delete data.defenseFlights; delete data.pilotSkills;
    }
    assert.equal(crypto.createHash("sha256").update(JSON.stringify(data)).digest("hex"), before.hash, key);
  }
  assert.deepEqual(seen.sort(), Object.keys(baseline.entries).sort());
});
