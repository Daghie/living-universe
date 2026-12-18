"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;
const file = "../src/space/npc/governance/loreFleet/amarrLoreDoctrines";
const catalog = reference.available ? require(file) : null;
const { STRICT_VALIDATION_OPTIONS, derivePilotSkills, itemTypeIDByName, itemNameByTypeID } =
  require("../src/space/npc/governance/doctrineAuthoring");
const { validateDoctrine, classifyModuleType, collectRequiredSkillClosure } =
  require("../src/space/npc/governance/npcDoctrineGovernance");
const { getTypeAttributeValue } = require("../src/services/fitting/liveFittingState");

const ALL = ["Amarr Empire", "Blood Raider Covenant", "Sansha's Nation"];
const EMPIRE = [ALL[0]], BLOOD = [ALL[1]], SANSHA = [ALL[2]], PIRATES = ALL.slice(1);
// Pinned from the owner-approved MATRIX-draft.csv, 29 Oct 2026.
// SHA-256 f36223b75157dbfcb189e2f6f8ab77becb6614091fbeb4985833c3c7ea43e054.
// These are 101 faction rows / 52 distinct non-ORE cells. The shared 16 ORE
// cells belong to the Gallente/ORE worker and are tested with that catalog.
const EXPECTED = [
  [ALL, "tackler", "one per wing", "entry", "Executioner"],
  [ALL, "tackler", "one per wing", "competent", "Imperial Navy Slicer"],
  [ALL, "tackler", "one per wing", "experienced", "Malediction"],
  [ALL, "tackler", "one per wing", "specialist", "Crusader"],
  [ALL, "escort", "", "entry", "Punisher"],
  [ALL, "escort", "", "competent", "Coercer"],
  [ALL, "escort", "", "experienced", "Omen"],
  [ALL, "escort", "", "specialist", "Omen Navy Issue"],
  [ALL, "combat", "", "entry", "Coercer"],
  [ALL, "combat", "", "competent", "Omen"],
  [ALL, "combat", "", "experienced", "Harbinger"],
  [ALL, "combat", "", "specialist", "Harbinger Navy Issue"],
  [EMPIRE, "police", "anti_pirate_response", "entry", "Punisher"],
  [EMPIRE, "police", "anti_pirate_response", "competent", "Omen"],
  [EMPIRE, "police", "anti_pirate_response", "experienced", "Harbinger"],
  [ALL, "police", "anti_pirate_response", "specialist", "Zealot"],
  [EMPIRE, "police", "ratter_security_patrol", "entry", "Imperial Navy Slicer"],
  [EMPIRE, "police", "ratter_security_patrol", "competent", "Omen Navy Issue"],
  [ALL, "police", "ratter_security_patrol", "experienced", "Harbinger Navy Issue"],
  [EMPIRE, "police", "ratter_security_patrol", "specialist", "Apocalypse"],
  [ALL, "police", "heavy_response", "entry", "Harbinger"],
  [ALL, "police", "heavy_response", "competent", "Apocalypse"],
  [EMPIRE, "police", "heavy_response", "experienced", "Apocalypse Navy Issue"],
  [ALL, "police", "heavy_response", "specialist", "Paladin"],
  [ALL, "police", "escort (logistics)", "entry", "Inquisitor"],
  [ALL, "police", "escort (logistics)", "competent", "Augoror"],
  [ALL, "police", "escort (logistics)", "experienced", "Deacon"],
  [ALL, "police", "escort (logistics)", "specialist", "Guardian"],
  [ALL, "salvager", "", "competent", "Coercer"],
  [ALL, "market_operator", "", "competent", "Bestower"],
  [ALL, "manufacturer", "", "any", "Magnate"],
  [BLOOD, "police", "anti_pirate_response", "entry", "Cruor"],
  [PIRATES, "police", "anti_pirate_response", "competent", "Coercer Navy Issue"],
  [BLOOD, "police", "anti_pirate_response", "experienced", "Ashimmu"],
  [BLOOD, "police", "ratter_security_patrol", "entry", "Cruor"],
  [BLOOD, "police", "ratter_security_patrol", "competent", "Ashimmu"],
  [BLOOD, "police", "ratter_security_patrol", "specialist", "Bhaalgorn"],
  [BLOOD, "police", "heavy_response", "experienced", "Bhaalgorn"],
  [BLOOD, "highsec_pirate", "all raider subprofiles", "entry", "Cruor"],
  [BLOOD, "highsec_pirate", "all raider subprofiles", "competent", "Coercer Navy Issue"],
  [BLOOD, "highsec_pirate", "all raider subprofiles", "experienced", "Ashimmu"],
  [BLOOD, "highsec_pirate", "all raider subprofiles", "specialist", "Bhaalgorn"],
  [SANSHA, "police", "anti_pirate_response", "entry", "Immolator"],
  [SANSHA, "police", "anti_pirate_response", "experienced", "Phantasm"],
  [SANSHA, "police", "ratter_security_patrol", "entry", "Succubus"],
  [SANSHA, "police", "ratter_security_patrol", "competent", "Phantasm"],
  [SANSHA, "police", "ratter_security_patrol", "specialist", "Nightmare"],
  [SANSHA, "police", "heavy_response", "experienced", "Nightmare"],
  [SANSHA, "highsec_pirate", "all raider subprofiles", "entry", "Succubus"],
  [SANSHA, "highsec_pirate", "all raider subprofiles", "competent", "Dragoon Navy Issue"],
  [SANSHA, "highsec_pirate", "all raider subprofiles", "experienced", "Phantasm"],
  [SANSHA, "highsec_pirate", "all raider subprofiles", "specialist", "Nightmare"],
];
const cells = catalog ? catalog.getAmarrLoreCells() : [];
const doctrines = catalog ? catalog.getAmarrLoreDoctrines() : [];
const byID = new Map(doctrines.map(d => [d.doctrineID, d]));
const key = c => [c.role, c.subprofile, c.tier, c.hull].join("|");
const typesIn = d => [d.shipTypeID, ...d.modules.map(m => m.typeID),
  ...d.charges.map(c => c.typeID), ...d.droneBay.map(b => b.typeID)];

test("exactly one doctrine covers each approved Amarr, Blood and Sansha cell", { skip }, () => {
  assert.equal(cells.length, 52);
  assert.equal(doctrines.length, 52);
  assert.equal(byID.size, 52);
  assert.deepEqual(cells.map(c => [key(c), [...c.factions].sort()]).sort(),
    EXPECTED.map(([factions, role, subprofile, tier, hull]) =>
      [key({ role, subprofile, tier, hull }), [...factions].sort()]).sort());
});

for (const [factions, role, subprofile, tier, hull] of EXPECTED) {
  test([role, subprofile, tier, hull].filter(Boolean).join(" / "), { skip }, () => {
    const cell = cells.find(c => key(c) === key({ role, subprofile, tier, hull }));
    assert.ok(cell, [role, subprofile, tier, hull].join(" / "));
    const doctrine = byID.get(cell.doctrineID);
    assert.ok(doctrine, cell.doctrineID);
    assert.equal(doctrine.hullName, hull);
    assert.equal(doctrine.role, role === "tackler" ? "escort" : role);
    assert.equal(doctrine.skillTier || "any", tier);
    assert.deepEqual(cell.factions, factions);
    const validation = validateDoctrine(doctrine, STRICT_VALIDATION_OPTIONS);
    assert.equal(validation.success, true, JSON.stringify(validation));
    const info = validation.data;
    assert.equal(info.specialGradeModuleCount, 0, "no faction/deadspace/officer modules");
    assert.ok(info.resourceState.cpuLoad <= info.resourceState.cpuOutput);
    assert.ok(info.resourceState.powerLoad <= info.resourceState.powerOutput);
    assert.ok(info.droneBayVolumeM3 <= info.droneCapacityM3);
    const count = doctrine.modules.reduce((n, item) => n + item.quantity, 0);
    if (tier === "entry") {
      assert.equal(info.techTwoModuleCount, 0);
      assert.ok(Math.max(...collectRequiredSkillClosure(typesIn(doctrine).slice(1)).values()) <= 4,
        "entry module/charge/drone requirements stay below V; hull prerequisites and common support are separate");
    }
    if (tier === "competent") assert.ok(info.techTwoModuleCount <= 2);
    if (tier === "experienced") assert.ok(info.techTwoModuleCount > count / 2);
    if (tier === "specialist") {
      const bastion = doctrine.modules.filter(m => m.name === "Bastion Module I")
        .reduce((n, m) => n + m.quantity, 0);
      assert.equal(info.techTwoModuleCount, count - bastion);
      if (hull === "Paladin") assert.equal(bastion, 1);
    }
    for (const item of [...doctrine.modules, ...doctrine.charges, ...doctrine.droneBay]) {
      const grade = classifyModuleType(item.typeID);
      assert.equal(grade.specialGrade, null, item.name);
      if (!doctrine.modules.includes(item)) {
        assert.equal(grade.techTwo, ["experienced", "specialist"].includes(tier), item.name);
      }
    }
    if (role === "tackler") {
      for (const family of [/Warp Scrambler/, /1MN Afterburner/, /Small Armor Repairer/, /Damage Control/]) {
        assert.ok(doctrine.modules.some(m => family.test(m.name)), String(family));
      }
      // Owner exception: on the two-mid Slicer/Crusader, keep AB/scram/tank
      // and drop the web after any non-defensive extras have been removed.
      const mids = getTypeAttributeValue(doctrine.shipTypeID, "medSlots");
      assert.equal(doctrine.modules.some(m => /Stasis Webifier/.test(m.name)), mids >= 3);
      assert.equal(doctrine.doctrineID.endsWith("_tackler"), true);
      assert.equal(doctrine.fleetRole, "tackle");
      assert.equal(doctrine.engagementRangeMeters, 5000);
    }
    if (subprofile === "escort (logistics)") {
      assert.equal(doctrine.subprofile, "escort");
      assert.equal(doctrine.fleetRole, "logi");
      assert.ok(doctrine.modules.some(m => /Remote Armor Repairer/.test(m.name)));
    }
    if (role === "salvager") {
      assert.ok(doctrine.modules.some(m => /^Salvager/.test(m.name)));
    }
    if (role === "highsec_pirate") assert.equal(doctrine.subprofile, "roamer");
    if (!cell.reused) {
      assert.match(doctrine.doctrineID, /^lore_amarr_[a-z0-9_]+_v1(?:_tackler)?$/);
      assert.deepEqual(doctrine.pilotSkills, derivePilotSkills(typesIn(doctrine), {
        withDroneSkills: doctrine.droneBay.length > 0,
      }));
      const bands = ["civilian", "standard", "veteran", "elite", "named"];
      for (const band of bands.slice(0, bands.indexOf(doctrine.equipmentBand))) {
        assert.equal(validateDoctrine({ ...doctrine, equipmentBand: band }, STRICT_VALIDATION_OPTIONS).success,
          false, "a lower band already loads: " + band);
      }
    }
  });
}

test("laser size matches every combat hull and crystals deal EM/thermal damage", { skip }, () => {
  const large = new Set(["Apocalypse", "Apocalypse Navy Issue", "Paladin", "Bhaalgorn", "Nightmare"]);
  const medium = new Set(["Omen", "Omen Navy Issue", "Harbinger", "Harbinger Navy Issue", "Zealot", "Ashimmu", "Phantasm"]);
  for (const cell of cells.filter(c => !["salvager", "market_operator", "manufacturer"].includes(c.role)
    && c.subprofile !== "escort (logistics)")) {
    const doctrine = byID.get(cell.doctrineID);
    const lasers = doctrine.modules.filter(m => /Pulse Laser|Beam Laser/.test(m.name));
    assert.ok(lasers.length, cell.doctrineID + " needs lasers");
    const wanted = large.has(cell.hull) ? 3 : medium.has(cell.hull) ? 2 : 1;
    for (const laser of lasers) assert.equal(getTypeAttributeValue(laser.typeID, "chargeSize"), wanted, laser.name);
    for (const charge of doctrine.charges.filter(c => !/Charge$/.test(c.name))) {
      assert.equal(getTypeAttributeValue(charge.typeID, "chargeSize"), wanted, charge.name);
      assert.ok(getTypeAttributeValue(charge.typeID, "emDamage") > 0, charge.name);
      assert.ok(getTypeAttributeValue(charge.typeID, "thermalDamage") > 0, charge.name);
      assert.equal(getTypeAttributeValue(charge.typeID, "kineticDamage") || 0, 0, charge.name);
      assert.equal(getTypeAttributeValue(charge.typeID, "explosiveDamage") || 0, 0, charge.name);
    }
  }
});

test("pirate hull pilots derive both racial ship skill lines", { skip }, () => {
  const classes = { Cruor: ["Minmatar", "Frigate"], Ashimmu: ["Minmatar", "Cruiser"],
    Bhaalgorn: ["Minmatar", "Battleship"], Succubus: ["Caldari", "Frigate"],
    Phantasm: ["Caldari", "Cruiser"], Nightmare: ["Caldari", "Battleship"] };
  for (const doctrine of doctrines.filter(d => classes[d.hullName])) {
    const [otherRace, shipClass] = classes[doctrine.hullName];
    for (const race of ["Amarr", otherRace]) {
      assert.ok(doctrine.pilotSkills.some(s => s.name === race + " " + shipClass), doctrine.doctrineID);
    }
  }
  // The owner explicitly exempts pirate corvettes: SDE requires no race line.
  const immolator = doctrines.find(d => d.hullName === "Immolator");
  assert.ok(immolator);
  const required = [...collectRequiredSkillClosure([itemTypeIDByName("Immolator")]).keys()].map(itemNameByTypeID);
  assert.ok(!required.some(name => /^(Amarr|Caldari) Frigate$/.test(name)));
  assert.ok(!immolator.pilotSkills.some(s => /^(Amarr|Caldari) Frigate$/.test(s.name)));
});

test("qualified entry roamers and manufacturer transport are reused unchanged", { skip }, () => {
  const ids = ["package_pirate_blood_roamer_entry", "package_pirate_sansha_roamer_entry"];
  assert.deepEqual(cells.filter(c => c.reused).map(c => c.doctrineID).sort(),
    [...ids, "manufacturer_research_magnate_v1"].sort());
  const originals = require("../src/space/npc/governance/packageDoctrineCatalog").getPackageDoctrines();
  for (const id of ids) assert.equal(byID.get(id), originals.find(d => d.doctrineID === id));
  const doctrine = byID.get("manufacturer_research_magnate_v1");
  assert.equal(doctrine.skillTier, undefined);
  assert.deepEqual(doctrine.modules.map(m => [m.name, m.quantity]),
    [["Expanded Cargohold I", 4], ["Small Cargohold Optimization I", 3]]);
});

test("each item has an SDE blueprint and T2 has a T1 invention source", { skip }, () => {
  const { readStaticTable } = require("../src/services/_shared/referenceData");
  const blueprints = readStaticTable("industryBlueprints").blueprintDefinitions;
  assert.ok(blueprints.length > 0, "blueprint reference data is required");
  const manufacturing = new Map(), invention = new Map();
  for (const bp of blueprints) {
    for (const product of bp.activities?.manufacturing?.products || []) manufacturing.set(product.typeID, bp);
    for (const product of bp.activities?.invention?.products || []) invention.set(product.typeID, bp);
  }
  for (const doctrine of doctrines) {
    for (const item of [...doctrine.modules, ...doctrine.charges, ...doctrine.droneBay]) {
      const bp = manufacturing.get(item.typeID);
      assert.ok(bp, item.name + " has no manufacturing blueprint");
      if (classifyModuleType(item.typeID).techTwo) {
        const source = invention.get(bp.blueprintTypeID);
        assert.ok(source?.activities?.manufacturing?.products?.length > 0,
          item.name + " has no T1 invention source");
      }
    }
  }
});

test("every Amarr, Blood Raider and Sansha primary and alternate fit item has a factory catalog good", { skip }, () => {
  const factory = new Set(require("../src/space/npc/ambientTraffic/factionProductionGoods.json").map(item => item.typeID));
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const primaries = doctrines;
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

test("fits stay hand-authored and independent of real-fit adoption", () => {
  const source = fs.readFileSync(require.resolve(file), "utf8");
  assert.doesNotMatch(source, /realFitLibrary|real-fit-library-v1|resolveRealFit|adoptRealFit/);
  assert.doesNotMatch(source, /pilotSkills\s*:|\b(?:shipTypeID|typeID)\s*:/);
  assert.ok(!Object.keys(require.cache).some(name => /[\\/]realFitLibrary\.js$|real-fit-library-v1\.json$/.test(name)));
  assert.doesNotMatch(source, /getGeneratedRows|npcCatalogRegistry|skillTierHullLadder/);
});
