"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

// Owner-approved MATRIX-draft.csv, 29 October: all 58 unique assigned cells.
const EXPECTED_CELLS = [
  "miner|ore (yield)|entry|Venture|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "miner|ore (yield)|competent|Retriever|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "miner|ore (yield)|experienced|Covetor|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "miner|ore (yield)|specialist|Hulk|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "miner|lowsec (tank)|entry|Venture|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "miner|lowsec (tank)|competent|Procurer|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "miner|lowsec (tank)|experienced|Covetor|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "miner|lowsec (tank)|specialist|Skiff|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "miner|ice|competent|Retriever|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "miner|ice|experienced|Covetor|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "miner|ice|specialist|Mackinaw|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "mining_support||competent|Porpoise|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "mining_support||experienced|Porpoise|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "mining_support||specialist|Orca|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "tackler|one per wing|entry|Atron|Gallente Federation;Serpentis",
  "tackler|one per wing|competent|Federation Navy Comet|Gallente Federation;Serpentis",
  "tackler|one per wing|experienced|Ares|Gallente Federation;Serpentis",
  "tackler|one per wing|specialist|Taranis|Gallente Federation;Serpentis",
  "escort||entry|Incursus|Gallente Federation;Serpentis",
  "escort||competent|Catalyst|Gallente Federation;Serpentis",
  "escort||experienced|Thorax|Gallente Federation;Serpentis",
  "escort||specialist|Vexor Navy Issue|Gallente Federation;Serpentis",
  "combat||entry|Catalyst|Gallente Federation;Serpentis",
  "combat||competent|Thorax|Gallente Federation;Serpentis",
  "combat||experienced|Brutix|Gallente Federation;Serpentis",
  "combat||specialist|Brutix Navy Issue|Gallente Federation;Serpentis",
  "police|anti_pirate_response|entry|Incursus|Gallente Federation",
  "police|anti_pirate_response|competent|Thorax|Gallente Federation",
  "police|anti_pirate_response|experienced|Brutix|Gallente Federation",
  "police|anti_pirate_response|specialist|Deimos|Gallente Federation;Serpentis",
  "police|ratter_security_patrol|entry|Federation Navy Comet|Gallente Federation",
  "police|ratter_security_patrol|competent|Vexor Navy Issue|Gallente Federation",
  "police|ratter_security_patrol|experienced|Brutix Navy Issue|Gallente Federation;Serpentis",
  "police|ratter_security_patrol|specialist|Megathron|Gallente Federation",
  "police|heavy_response|entry|Brutix|Gallente Federation;Serpentis",
  "police|heavy_response|competent|Megathron|Gallente Federation;Serpentis",
  "police|heavy_response|experienced|Megathron Navy Issue|Gallente Federation",
  "police|heavy_response|specialist|Kronos|Gallente Federation;Serpentis",
  "police|escort (logistics)|entry|Navitas|Gallente Federation;Serpentis",
  "police|escort (logistics)|competent|Exequror|Gallente Federation;Serpentis",
  "police|escort (logistics)|experienced|Thalia|Gallente Federation;Serpentis",
  "police|escort (logistics)|specialist|Oneiros|Gallente Federation;Serpentis",
  "salvager||competent|Catalyst|Gallente Federation;Serpentis",
  "market_operator||competent|Iteron Mark V|Gallente Federation;Serpentis",
  "manufacturer||any|Imicus|Gallente Federation;Serpentis",
  "police|anti_pirate_response|entry|Daredevil|Serpentis",
  "police|anti_pirate_response|competent|Catalyst Navy Issue|Serpentis",
  "police|anti_pirate_response|experienced|Vigilant|Serpentis",
  "police|ratter_security_patrol|entry|Daredevil|Serpentis",
  "police|ratter_security_patrol|competent|Vigilant|Serpentis",
  "police|ratter_security_patrol|specialist|Vindicator|Serpentis",
  "police|heavy_response|experienced|Vindicator|Serpentis",
  "highsec_pirate|all raider subprofiles|entry|Daredevil|Serpentis",
  "highsec_pirate|all raider subprofiles|competent|Catalyst Navy Issue|Serpentis",
  "highsec_pirate|all raider subprofiles|experienced|Vigilant|Serpentis",
  "highsec_pirate|all raider subprofiles|specialist|Vindicator|Serpentis",
  "miner|ice|entry|Venture|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis",
  "mining_support||entry|Porpoise|Amarr Empire;Angel Cartel;Blood Raider Covenant;Caldari State;Gallente Federation;Guristas Pirates;Minmatar Republic;Sansha's Nation;Serpentis"
];


function catalogs() {
  return [
    require("../src/space/npc/governance/loreFleet/gallenteLoreDoctrines"),
    require("../src/space/npc/governance/loreFleet/oreLoreDoctrines"),
  ];
}

function cellKey(cell) {
  return [cell.role, cell.subprofile, cell.tier, cell.hull, [...cell.factions].sort().join(";")].join("|");
}

test("Gallente, Serpentis and shared ORE lore cells load strictly validated fits", { skip }, () => {
  const gallente = require("../src/space/npc/governance/loreFleet/gallenteLoreDoctrines");
  const ore = require("../src/space/npc/governance/loreFleet/oreLoreDoctrines");
  const { validateDoctrine } = require("../src/space/npc/governance/npcDoctrineGovernance");
  const { STRICT_VALIDATION_OPTIONS } = require("../src/space/npc/governance/doctrineAuthoring");
  assert.equal(gallente.CELLS.length, 42);
  assert.equal(ore.CELLS.length, 16);
  assert.equal(ore.STOPPED_CELLS.length, 0);
  for (const catalog of [gallente, ore]) {
    for (const cell of catalog.CELLS) {
      const fit = catalog.getDoctrine(cell.doctrineID);
      assert.ok(fit, cell.doctrineID);
      const validation = validateDoctrine(fit, STRICT_VALIDATION_OPTIONS);
      assert.equal(validation.success, true, `${fit.doctrineID}: ${validation.errorMsg}`);
    }
  }
});

test("the approved matrix has one active result per assigned cell", { skip }, () => {
  const actual = catalogs().flatMap(catalog => [...catalog.CELLS, ...catalog.STOPPED_CELLS]);
  assert.deepEqual(actual.map(cellKey).sort(), [...EXPECTED_CELLS].sort());
  const activeIDs = catalogs().flatMap(catalog => catalog.CELLS.map(cell => cell.doctrineID));
  assert.equal(new Set(activeIDs).size, 58, "distinct role/subprofile/tier/hull cells retain their identities");
  for (const catalog of catalogs()) assert.equal(catalog.getDoctrines().length, catalog.CELLS.length);
  assert.equal(actual.reduce((count, cell) => count + cell.factions.length, 0), 210);
  const reused = catalogs().flatMap(catalog => catalog.CELLS.filter(cell => cell.reused));
  assert.deepEqual(reused.map(cell => cell.doctrineID), ["manufacturer_research_imicus_v1"]);
  const policy = require("../src/_secondary/manufacturerTransport/policy");
  const { defineDoctrine } = require("../src/space/npc/governance/doctrineAuthoring");
  const original = policy.buildDoctrines(defineDoctrine).find(fit => fit.doctrineID === policy.doctrineID("Imicus"));
  assert.deepEqual(catalogs()[0].getDoctrine(original.doctrineID), original, "reuse the existing tierless manufacturer policy without copying its fit");
});

test("tier grades, unchanged skill derivation and the lowest legal band apply to every fit", { skip }, () => {
  const { derivePilotSkills } = require("../src/space/npc/governance/doctrineAuthoring");
  const { validateDoctrine, classifyModuleType, collectRequiredSkillClosure } = require("../src/space/npc/governance/npcDoctrineGovernance");
  const { STRICT_VALIDATION_OPTIONS } = require("../src/space/npc/governance/doctrineAuthoring");
  const { TIERS } = require("../src/space/npc/governance/roleTaxonomy");
  for (const catalog of catalogs()) for (const cell of catalog.CELLS) {
    const fit = catalog.getDoctrine(cell.doctrineID), id = fit.doctrineID;
    assert.equal(fit.skillTier, cell.tier === "any" ? undefined : cell.tier, id);
    const gradeTier = cell.tier === "any" ? "entry" : cell.tier;
    const result = validateDoctrine(fit, STRICT_VALIDATION_OPTIONS).data;
    const modules = fit.modules.map(module => ({ module, grade: classifyModuleType(module.typeID) }));
    const items = [...fit.modules, ...fit.charges, ...fit.droneBay];
    for (const item of items) assert.equal(classifyModuleType(item.typeID).specialGrade, null, `${id}: ${item.name}`);
    if (gradeTier === "entry" || gradeTier === "competent") {
      assert.ok(result.techTwoModuleCount <= (gradeTier === "entry" ? 0 : 2), id);
      for (const item of [...fit.charges, ...fit.droneBay]) assert.equal(classifyModuleType(item.typeID).techTwo, false, `${id}: ${item.name}`);
    } else {
      assert.ok(result.techTwoModuleCount > result.moduleCount / 2, id);
      for (const item of [...fit.charges, ...fit.droneBay]) {
        if (item.name !== "Mining Laser Optimization Charge") assert.equal(classifyModuleType(item.typeID).techTwo, true, `${id}: ${item.name}`);
      }
      if (fit.skillTier === "specialist") for (const { module, grade } of modules) {
        if (module.name !== "Bastion Module I") assert.equal(grade.techTwo, true, `${id}: ${module.name}`);
      }
    }
    if (gradeTier === "entry") {
      for (const [typeID, level] of collectRequiredSkillClosure(fit.modules.map(module => module.typeID))) {
        assert.ok(level <= 4, `${id}: module-required skill ${typeID} reaches ${level}`);
      }
      if (!cell.hullPrerequisiteException) for (const skill of result.requiredPilotSkills) {
        assert.ok(skill.level <= 4, `${id}: a required skill reaches ${skill.level}`);
      }
    }
    assert.deepEqual(fit.pilotSkills, derivePilotSkills([fit.shipTypeID, ...items.map(item => item.typeID)], {
      withDroneSkills: fit.droneBay.length > 0,
    }), `${id}: preserve normal support floors and fit requirements`);
    for (const name of ["CPU Management", "Power Grid Management", "Weapon Upgrades", "Advanced Weapon Upgrades"]) {
      assert.equal(fit.pilotSkills.find(skill => skill.name === name)?.level, 5, `${id}: ${name}`);
    }
    // Reused fits retain their original band. The brief's lowest-band rule
    // applies to newly authored fits, whose complete lower-band checks remain.
    for (const equipmentBand of cell.reused ? [] : TIERS.slice(0, TIERS.indexOf(fit.equipmentBand))) {
      assert.equal(validateDoctrine({ ...fit, equipmentBand }, STRICT_VALIDATION_OPTIONS).success, false, `${id}: ${equipmentBand} is a lower legal band`);
    }
  }
});

test("tacklers, logistics, miners and support carry working kits and correctly sized weapons", { skip }, () => {
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const { getTypeAttributeValue } = require("../src/services/fitting/liveFittingState");
  for (const catalog of catalogs()) for (const cell of catalog.CELLS) {
    const fit = catalog.getDoctrine(cell.doctrineID), names = fit.modules.map(module => module.name);
    const has = expression => names.some(name => expression.test(name));
    const hull = registry.resolveItemByTypeID(fit.shipTypeID);
    assert.equal(hull.name, cell.hull, fit.doctrineID);
    if (cell.role === "tackler") {
      assert.equal(fit.role, "escort");
      assert.equal(fit.fleetRole, "tackle");
      assert.ok(fit.doctrineID.endsWith("_tackler"));
      for (const kit of [/Warp Scrambler/, /Stasis Webifier/, /Afterburner/, /Damage Control/]) assert.ok(has(kit), fit.doctrineID);
    } else assert.equal(fit.role, cell.role, fit.doctrineID);
    if (cell.role === "police" && cell.subprofile === "escort (logistics)") {
      assert.equal(fit.subprofile, "escort");
      assert.equal(fit.fleetRole, "logi");
      assert.ok(has(/Remote Armor Repairer/), fit.doctrineID);
    }
    if (cell.role === "miner") {
      const ice = cell.subprofile === "ice" && cell.iceAvailableFromTier !== "competent";
      assert.ok(has(ice ? /Ice Harvester I{1,2}$/ : /Miner I{1,2}$/), fit.doctrineID);
      assert.equal(fit.miningProfile.resourceFamily, ice ? "ice" : "ore");
    }
    if (cell.role === "mining_support") for (const kit of [/Mining Foreman Burst/, /Tractor Beam/]) assert.ok(has(kit), fit.doctrineID);
    if (cell.role === "salvager") for (const kit of [/Salvager/, /Tractor Beam/]) assert.ok(has(kit), fit.doctrineID);
    if (cell.hull === "Kronos") assert.ok(has(/Bastion Module I/), fit.doctrineID);
    const weaponSize = /Battleship|Marauder/.test(hull.groupName) ? 3
      : /Cruiser|Battlecruiser|Heavy Assault/.test(hull.groupName) ? 2 : 1;
    for (const module of fit.modules) if (registry.resolveItemByTypeID(module.typeID).groupName === "Hybrid Weapon") {
      assert.equal(getTypeAttributeValue(module.typeID, "chargeSize"), weaponSize, `${fit.doctrineID}: ${module.name}`);
    }
    if (["Daredevil", "Vigilant", "Vindicator"].includes(cell.hull)) {
      const shipClass = cell.hull === "Daredevil" ? "Frigate" : cell.hull === "Vigilant" ? "Cruiser" : "Battleship";
      for (const race of ["Gallente", "Minmatar"]) assert.ok(fit.pilotSkills.some(skill => skill.name === `${race} ${shipClass}`), fit.doctrineID);
    }
  }
});

test("every Gallente, Serpentis and ORE primary and alternate fit item has a factory catalog good", { skip }, () => {
  const factory = new Set(require("../src/space/npc/ambientTraffic/factionProductionGoods.json").map(item => item.typeID));
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const primaries = catalogs().flatMap(catalog => catalog.getDoctrines());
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

test("every fitted module, charge and drone has an SDE blueprint and T2 invention source", {
  skip: skip || require("./helpers/referenceData").requireTables(["industryBlueprints"]),
}, () => {
  const { readStaticTable } = require("../src/services/_shared/referenceData");
  const { classifyModuleType } = require("../src/space/npc/governance/npcDoctrineGovernance");
  const definitions = readStaticTable("industryBlueprints").blueprintDefinitions;
  const byProduct = new Map(), invented = new Set();
  for (const bp of definitions) {
    if (bp.activities?.manufacturing) {
      if (!byProduct.has(bp.productTypeID)) byProduct.set(bp.productTypeID, []);
      byProduct.get(bp.productTypeID).push(bp);
    }
    for (const product of bp.activities?.invention?.products || []) if (bp.activities?.manufacturing) invented.add(product.typeID);
  }
  const missing = [];
  for (const catalog of catalogs()) for (const fit of catalog.getDoctrines()) {
    for (const item of [...fit.modules, ...fit.charges, ...fit.droneBay]) {
      const blueprints = byProduct.get(item.typeID) || [];
      if (!blueprints.length || classifyModuleType(item.typeID).techTwo && !blueprints.some(bp => invented.has(bp.blueprintTypeID))) {
        missing.push(`${fit.doctrineID}: ${item.name}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test("entry ORE cells preserve the approved hull with the explicit ice fallback and hull prerequisite exception", { skip }, () => {
  const { defineDoctrine, derivePilotSkills, itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const ore = catalogs()[1];
  assert.deepEqual(ore.STOPPED_CELLS, []);
  const iceCell = ore.CELLS.find(cell => cell.subprofile === "ice" && cell.tier === "entry");
  const iceFit = ore.getDoctrine(iceCell.doctrineID);
  assert.equal(iceCell.hull, "Venture");
  assert.equal(iceCell.operationalNote, "ice from competent up");
  assert.equal(iceCell.iceAvailableFromTier, "competent");
  assert.equal(iceFit.miningProfile.resourceFamily, "ore");
  assert.ok(iceFit.modules.some(module => module.name === "Miner I"));
  assert.ok(!iceFit.modules.some(module => /Ice Harvester/.test(module.name)));
  const support = ore.CELLS.find(cell => cell.role === "mining_support" && cell.tier === "entry");
  assert.equal(support.hull, "Porpoise");
  assert.equal(support.hullPrerequisiteException, true);
  assert.equal(ore.getDoctrine(support.doctrineID).pilotSkills.find(skill => skill.name === "Mining Foreman").level, 5);
  assert.throws(() => defineDoctrine({ doctrineID: "lore_probe_venture_ice", role: "miner", skillTier: "entry",
    equipmentBand: "elite", hull: "Venture", modules: ["Ice Harvester I"] }), /NPC_DOCTRINE_SHIP_RESTRICTION_FAILED/);
  assert.equal(derivePilotSkills([itemTypeIDByName("Porpoise")]).find(skill => skill.name === "Mining Foreman").level, 5);
});

test("the lore catalogs never load the real-fit library", { skip }, () => {
  const visited = new Set();
  function visit(module) {
    if (!module || visited.has(module.id)) return;
    visited.add(module.id);
    assert.doesNotMatch(module.id, /realFitLibrary|real-fit-library-v1/);
    for (const child of module.children) visit(child);
  }
  for (const name of ["gallente", "ore"]) {
    const id = require.resolve(`../src/space/npc/governance/loreFleet/${name}LoreDoctrines`);
    require(id);
    visit(require.cache[id]);
  }
});
