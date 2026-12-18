"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;
const sourcePath = path.join(__dirname, "../src/space/npc/governance/loreFleet/minmatarLoreDoctrines.js");

// Approved MATRIX-draft.csv, 29 October 2026: both factions' 66 non-ORE
// rows reduce to these 45 unique cells. The 16 ORE cells belong to the
// Gallente/ORE worker and are intentionally not authored in this catalog.
const EXPECTED_CELLS = [
  "tackler|one per wing|entry|Slasher",
  "tackler|one per wing|competent|Republic Fleet Firetail",
  "tackler|one per wing|experienced|Stiletto",
  "tackler|one per wing|specialist|Claw",
  "escort||entry|Rifter",
  "escort||competent|Thrasher",
  "escort||experienced|Rupture",
  "escort||specialist|Stabber Fleet Issue",
  "combat||entry|Thrasher",
  "combat||competent|Rupture",
  "combat||experienced|Hurricane",
  "combat||specialist|Hurricane Fleet Issue",
  "police|anti_pirate_response|entry|Rifter",
  "police|anti_pirate_response|competent|Rupture",
  "police|anti_pirate_response|experienced|Hurricane",
  "police|anti_pirate_response|specialist|Vagabond",
  "police|ratter_security_patrol|entry|Republic Fleet Firetail",
  "police|ratter_security_patrol|competent|Stabber Fleet Issue",
  "police|ratter_security_patrol|experienced|Hurricane Fleet Issue",
  "police|ratter_security_patrol|specialist|Typhoon",
  "police|heavy_response|entry|Hurricane",
  "police|heavy_response|competent|Typhoon",
  "police|heavy_response|experienced|Typhoon Fleet Issue",
  "police|heavy_response|specialist|Vargur",
  "police|escort (logistics)|entry|Burst",
  "police|escort (logistics)|competent|Scythe",
  "police|escort (logistics)|experienced|Scalpel",
  "police|escort (logistics)|specialist|Scimitar",
  "salvager||competent|Thrasher",
  "market_operator||competent|Mammoth",
  "manufacturer||any|Probe",
  "police|anti_pirate_response|entry|Echo",
  "police|anti_pirate_response|competent|Mekubal",
  "police|anti_pirate_response|experienced|Cynabal",
  "police|anti_pirate_response|specialist|Khizriel",
  "police|ratter_security_patrol|entry|Dramiel",
  "police|ratter_security_patrol|competent|Cynabal",
  "police|ratter_security_patrol|experienced|Khizriel",
  "police|ratter_security_patrol|specialist|Machariel",
  "police|heavy_response|entry|Khizriel",
  "police|heavy_response|experienced|Machariel",
  "highsec_pirate|all raider subprofiles|entry|Dramiel",
  "highsec_pirate|all raider subprofiles|competent|Mekubal",
  "highsec_pirate|all raider subprofiles|experienced|Cynabal",
  "highsec_pirate|all raider subprofiles|specialist|Machariel",
];

let catalog;
function load() {
  if (catalog) return catalog;
  const original = Module._load;
  Module._load = function (request, ...args) {
    assert.doesNotMatch(String(request), /realFitLibrary|real-fit-library-v1/,
      "lore fits must never adopt community fits, including through dependencies");
    return original.call(this, request, ...args);
  };
  try { catalog = require(sourcePath); } finally { Module._load = original; }
  return catalog;
}
function key(cell) { return [cell.role, cell.subprofile, cell.tier, cell.hull].join("|"); }
function byID() { return new Map(load().MINMATAR_LORE_DOCTRINES.map(d => [d.doctrineID, d])); }
function validation(doctrine) {
  return require("../src/space/npc/governance/npcDoctrineGovernance").validateDoctrine(doctrine,
    require("../src/space/npc/governance/doctrineAuthoring").STRICT_VALIDATION_OPTIONS);
}

test("Minmatar lore catalog loads all approved cells under strict validation", { skip }, () => {
  const { MINMATAR_LORE_CELLS: cells, MINMATAR_LORE_DOCTRINES: doctrines } = load();
  assert.deepEqual(cells.map(key).sort(), [...EXPECTED_CELLS].sort());
  assert.equal(doctrines.length, 45);
  assert.equal(new Set(doctrines.map(d => d.doctrineID)).size, 45);
  const lookup = byID();
  for (const cell of cells) {
    const doctrine = lookup.get(cell.doctrineID);
    assert.ok(doctrine, key(cell));
    assert.equal(doctrine.hullName, cell.hull, key(cell));
    assert.equal(doctrine.role, cell.role === "tackler" ? "escort" : cell.role, key(cell));
    if (cell.role === "police") assert.equal(doctrine.subprofile,
      cell.subprofile === "escort (logistics)" ? "escort" : cell.subprofile, key(cell));
    assert.deepEqual([...cell.factions].sort(), cell.hull === "Echo" || cell.hull === "Mekubal" ||
      ["Cynabal", "Khizriel", "Dramiel", "Machariel"].includes(cell.hull)
      ? ["Angel Cartel"] : cell.role === "police" && cell.subprofile !== "escort (logistics)" &&
        !(cell.hull === "Vargur" || cell.hull === "Typhoon" && cell.tier === "competent")
        ? ["Minmatar Republic"] : ["Angel Cartel", "Minmatar Republic"]);
    if (cell.tier === "any") {
      assert.equal(cell.role, "manufacturer");
      assert.equal(cell.reused, true);
      assert.equal(doctrine.skillTier, undefined);
    } else assert.equal(doctrine.skillTier, cell.tier, key(cell));
    const result = validation(doctrine);
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(result.data.resourceState.cpuLoad <= result.data.resourceState.cpuOutput + 1e-6);
    assert.ok(result.data.resourceState.powerLoad <= result.data.resourceState.powerOutput + 1e-6);
  }
});

test("module, charge and drone grades follow the owner's four tier rules", { skip }, () => {
  const { classifyModuleType } = require("../src/space/npc/governance/npcDoctrineGovernance");
  const lookup = byID();
  for (const cell of load().MINMATAR_LORE_CELLS) {
    const d = lookup.get(cell.doctrineID), v = validation(d).data;
    assert.equal(v.specialGradeModuleCount, 0, d.doctrineID);
    const count = d.modules.reduce((n, m) => n + (m.quantity || 1), 0);
    if (cell.tier === "entry") {
      assert.equal(v.techTwoModuleCount, 0, d.doctrineID);
      const { collectRequiredSkillClosure } = require("../src/space/npc/governance/npcDoctrineGovernance");
      const required = collectRequiredSkillClosure([d.shipTypeID,
        ...d.modules.map(m => m.typeID), ...d.charges.map(c => c.typeID),
        ...d.droneBay.map(drone => drone.typeID)]);
      assert.ok([...required.values()].every(level => level <= 4), d.doctrineID);
    }
    if (cell.tier === "competent") assert.ok(v.techTwoModuleCount <= 2, d.doctrineID);
    if (cell.tier === "experienced") assert.ok(v.techTwoModuleCount > count / 2, d.doctrineID);
    if (cell.tier === "specialist") {
      // Bastion has no T2 version; every other specialist module must be T2.
      const exceptions = d.modules.filter(m => !classifyModuleType(m.typeID).techTwo);
      for (const m of exceptions) assert.equal(classifyModuleType(m.typeID).name, "Bastion Module I", d.doctrineID);
      assert.equal(v.techTwoModuleCount, count - exceptions.reduce((n, m) => n + (m.quantity || 1), 0), d.doctrineID);
    }
    for (const item of [...d.charges, ...d.droneBay]) {
      const grade = classifyModuleType(item.typeID);
      assert.equal(grade.specialGrade, null, d.doctrineID);
      assert.equal(grade.techTwo, ["experienced", "specialist"].includes(cell.tier), d.doctrineID);
    }
  }
});

test("weapons have the hull's size and every weapon has selected ammunition", { skip }, () => {
  const { resolveItemByTypeID } = require("../src/services/inventory/itemTypeRegistry");
  const { getTypeAttributeValue, typeHasEffectName } = require("../src/services/fitting/liveFittingState");
  for (const d of load().MINMATAR_LORE_DOCTRINES) {
    const size = ["Typhoon", "Typhoon Fleet Issue", "Vargur", "Machariel"].includes(d.hullName) ? 3 :
      ["Rupture", "Stabber Fleet Issue", "Hurricane", "Hurricane Fleet Issue", "Vagabond", "Cynabal", "Khizriel"].includes(d.hullName) ? 2 : 1;
    for (const m of d.modules) {
      if (!typeHasEffectName(m.typeID, "turretFitted") && !typeHasEffectName(m.typeID, "useMissiles")) continue;
      const module = resolveItemByTypeID(m.typeID);
      if (typeHasEffectName(m.typeID, "turretFitted"))
        assert.equal(getTypeAttributeValue(m.typeID, "chargeSize"), size, d.doctrineID + " " + module.name);
      else {
        assert.equal(size, 3, d.doctrineID);
        assert.match(module.name, /Cruise Missile Launcher/, d.doctrineID);
      }
      assert.ok(d.charges.some(c => c.moduleTypeIDs?.includes(m.typeID) ||
        c.moduleFlagIDs?.some(flag => m.flagIDs?.includes(flag))), d.doctrineID + " " + module.name);
    }
  }
});

test("tackle keeps propulsion, scram and tank; logistics repairs other ships", { skip }, () => {
  const { itemNameByTypeID } = require("../src/space/npc/governance/doctrineAuthoring");
  const lookup = byID();
  for (const cell of load().MINMATAR_LORE_CELLS) {
    const d = lookup.get(cell.doctrineID), names = d.modules.map(m => itemNameByTypeID(m.typeID));
    if (cell.role === "tackler") {
      assert.match(d.doctrineID, /_v1_tackler$/);
      assert.equal(d.fleetRole, "tackle");
      assert.ok(names.some(n => /1MN Afterburner/.test(n)), d.doctrineID);
      assert.ok(names.some(n => /Warp Scrambler/.test(n)), d.doctrineID);
      assert.ok(names.some(n => /Shield Extender|Armor Repairer/.test(n)), d.doctrineID);
      if (cell.hull === "Claw") {
        // Only two mids: owner's fallback drops the web, never AB/scram/tank.
        assert.equal(names.some(n => /Stasis Webifier/.test(n)), false);
        assert.equal(names.some(n => /Small Armor Repairer II/.test(n)), true);
      } else assert.ok(names.some(n => /Stasis Webifier/.test(n)), d.doctrineID);
    }
    if (cell.subprofile === "escort (logistics)") {
      assert.equal(d.fleetRole, "logi");
      assert.ok(names.some(n => /Remote Shield Booster/.test(n)), d.doctrineID);
    }
    if (cell.role === "salvager") {
      assert.ok(names.some(n => /Salvager/.test(n)), d.doctrineID);
      assert.ok(names.some(n => /Tractor Beam/.test(n)), d.doctrineID);
    }
  }
});

test("Angel pirate hulls train both racial lines except SDE-exempt corvettes", { skip }, () => {
  const lookup = byID();
  for (const cell of load().MINMATAR_LORE_CELLS.filter(c => ["Echo", "Dramiel", "Mekubal", "Cynabal", "Khizriel", "Machariel"].includes(c.hull))) {
    const skills = new Map(lookup.get(cell.doctrineID).pilotSkills.map(s => [s.name, s.level]));
    if (cell.hull === "Echo") {
      // Pirate corvettes require no racial skill in the SDE (owner Q8 exception).
      const { collectRequiredSkillClosure } = require("../src/space/npc/governance/npcDoctrineGovernance");
      const { itemNameByTypeID } = require("../src/space/npc/governance/doctrineAuthoring");
      assert.deepEqual([...collectRequiredSkillClosure([lookup.get(cell.doctrineID).shipTypeID]).keys()]
        .map(itemNameByTypeID), ["Spaceship Command"]);
      assert.equal(skills.has("Minmatar Frigate"), false);
      assert.equal(skills.has("Gallente Frigate"), false);
      continue;
    }
    const line = cell.hull === "Dramiel" ? "Frigate" : cell.hull === "Mekubal" ? "Destroyer" :
      cell.hull === "Khizriel" ? "Battlecruiser" : cell.hull === "Machariel" ? "Battleship" : "Cruiser";
    for (const race of ["Minmatar", "Gallente"]) assert.ok(skills.get(race + " " + line) >= 1, key(cell));
  }
});

test("authored fits have the lowest legal band and never use real-fit adoption", { skip }, () => {
  const source = fs.readFileSync(sourcePath, "utf8");
  assert.doesNotMatch(source, /realFitLibrary|real-fit-library-v1|resolveRealFit/);
  const { validateDoctrine } = require("../src/space/npc/governance/npcDoctrineGovernance");
  const { STRICT_VALIDATION_OPTIONS } = require("../src/space/npc/governance/doctrineAuthoring");
  const bands = ["civilian", "standard", "veteran", "elite", "named"], lookup = byID();
  for (const cell of load().MINMATAR_LORE_CELLS.filter(c => !c.reused)) {
    const d = lookup.get(cell.doctrineID);
    for (const equipmentBand of bands.slice(0, bands.indexOf(d.equipmentBand)))
      assert.equal(validateDoctrine({ ...d, equipmentBand }, STRICT_VALIDATION_OPTIONS).success, false, d.doctrineID + " " + equipmentBand);
  }
});

// Items that the owner's grade and explosive-damage rules require despite
// the bundle-14 factory catalog. Phase 6 must add production for these before
// issuing the new fits; every other item must already be rebuildable.
const PHASE6_ITEMS = new Set([
  "200mm AutoCannon II", "Hail S", "Small Armor Repairer II", "Warrior II",
  "Small Remote Shield Booster II", "Large Remote Shield Booster II",
  "Nova Fury Cruise Missile", "Nova Cruise Missile", "Fusion S", "Fusion M", "Bastion Module I",
]);

test("every Minmatar and Angel primary and alternate fit item has a factory catalog good", { skip }, () => {
  const factory = new Set(require("../src/space/npc/ambientTraffic/factionProductionGoods.json").map(item => item.typeID));
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const primaries = load().MINMATAR_LORE_DOCTRINES;
  const primaryIDs = new Set(primaries.map(doctrine => doctrine.doctrineID));
  const alternates = lore.getAlternateCells().filter(cell => primaryIDs.has(cell.primaryDoctrineID))
    .map(cell => lore.getDoctrine(cell.doctrineID));
  const missing = new Set();
  for (const doctrine of primaries.concat(alternates)) {
    for (const item of [...doctrine.modules, ...doctrine.charges, ...doctrine.droneBay]) {
      if (!factory.has(item.typeID)) missing.add(doctrine.doctrineID + ": " + item.name);
    }
  }
  assert.deepEqual([...missing].sort(), [], "every module, charge and drone must be rebuildable");
});


test("authored pilots use the default requirement and support skill derivation", { skip }, () => {
  const { derivePilotSkills } = require("../src/space/npc/governance/doctrineAuthoring");
  const source = fs.readFileSync(sourcePath, "utf8");
  assert.doesNotMatch(source, /pilotSkills\s*:/);
  const lookup = byID();
  for (const cell of load().MINMATAR_LORE_CELLS.filter(c => !c.reused)) {
    const d = lookup.get(cell.doctrineID);
    assert.deepEqual(d.pilotSkills, derivePilotSkills([d.shipTypeID,
      ...d.modules.map(m => m.typeID), ...d.charges.map(c => c.typeID),
      ...d.droneBay.map(drone => drone.typeID)], { withDroneSkills: d.droneBay.length > 0 }), d.doctrineID);
    const skills = new Map(d.pilotSkills.map(s => [s.name, s.level]));
    assert.equal(skills.get("CPU Management"), 5, d.doctrineID);
    assert.equal(skills.get("Power Grid Management"), 5, d.doctrineID);
    if (d.droneBay.length) assert.equal(skills.get("Drones"), 5, d.doctrineID);
  }
});

test("the Vargur heavy response carries Bastion alongside its T2 fit", { skip }, () => {
  const { itemNameByTypeID } = require("../src/space/npc/governance/doctrineAuthoring");
  const vargur = load().MINMATAR_LORE_DOCTRINES.find(d => d.hullName === "Vargur");
  assert.ok(vargur);
  assert.equal(vargur.modules.filter(m => itemNameByTypeID(m.typeID) === "Bastion Module I")
    .reduce((n, m) => n + (m.quantity || 1), 0), 1);
});

test("every fitted item has an SDE blueprint and T2 has a T1 invention source", {
  skip: skip || require("./helpers/referenceData").requireTables(["industryBlueprints"]),
}, () => {
  const { readStaticTable } = require("../src/services/_shared/referenceData");
  const { classifyModuleType } = require("../src/space/npc/governance/npcDoctrineGovernance");
  const { itemNameByTypeID } = require("../src/space/npc/governance/doctrineAuthoring");
  const definitions = readStaticTable("industryBlueprints").blueprintDefinitions;
  assert.ok(definitions.length > 0);
  const manufacturing = new Map(), invention = new Map();
  for (const definition of definitions) {
    for (const product of definition.activities?.manufacturing?.products || [])
      manufacturing.set(product.typeID, definition);
    for (const product of definition.activities?.invention?.products || [])
      invention.set(product.typeID, definition);
  }
  const missing = new Set();
  for (const d of load().MINMATAR_LORE_DOCTRINES) {
    for (const item of [...d.modules, ...d.charges, ...d.droneBay]) {
      const blueprint = manufacturing.get(item.typeID), name = itemNameByTypeID(item.typeID);
      if (!blueprint) { missing.add(name + ": no manufacturing blueprint"); continue; }
      if (classifyModuleType(item.typeID).techTwo) {
        const source = invention.get(blueprint.blueprintTypeID);
        if (!source?.activities?.manufacturing?.products?.length)
          missing.add(name + ": no T1 invention source");
      }
    }
  }
  assert.deepEqual([...missing].sort(), []);
});
