"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;
const file = "../src/space/npc/governance/loreFleet/caldariLoreDoctrines";
const catalog = reference.available ? require(file) : null;
const { STRICT_VALIDATION_OPTIONS, derivePilotSkills, itemTypeIDByName, itemNameByTypeID } = require("../src/space/npc/governance/doctrineAuthoring");
const { validateDoctrine, classifyModuleType, collectRequiredSkillClosure } = require("../src/space/npc/governance/npcDoctrineGovernance");
const factory = new Set(require("../src/space/npc/ambientTraffic/factionProductionGoods.json").map(item => item.typeID));

// Pinned directly from the approved MATRIX-draft.csv on 29 Oct 2026. ORE's 16
// shared cells are owned by the Gallente/ORE worker. No external path is needed
// at test time, so this coverage also runs in CI with the reference-data guard.
// Matrix SHA-256: f36223b75157dbfcb189e2f6f8ab77becb6614091fbeb4985833c3c7ea43e054
const EXPECTED = [
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "tackler",
    "one per wing",
    "entry",
    "Condor"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "tackler",
    "one per wing",
    "competent",
    "Caldari Navy Hookbill"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "tackler",
    "one per wing",
    "experienced",
    "Crow"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "tackler",
    "one per wing",
    "specialist",
    "Raptor"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "escort",
    "",
    "entry",
    "Kestrel"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "escort",
    "",
    "competent",
    "Corax"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "escort",
    "",
    "experienced",
    "Caracal"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "escort",
    "",
    "specialist",
    "Caracal Navy Issue"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "combat",
    "",
    "entry",
    "Corax"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "combat",
    "",
    "competent",
    "Caracal"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "combat",
    "",
    "experienced",
    "Drake"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "combat",
    "",
    "specialist",
    "Drake Navy Issue"
  ],
  [
    [
      "Caldari State"
    ],
    "police",
    "anti_pirate_response",
    "entry",
    "Kestrel"
  ],
  [
    [
      "Caldari State"
    ],
    "police",
    "anti_pirate_response",
    "competent",
    "Caracal"
  ],
  [
    [
      "Caldari State"
    ],
    "police",
    "anti_pirate_response",
    "experienced",
    "Drake"
  ],
  [
    [
      "Caldari State"
    ],
    "police",
    "anti_pirate_response",
    "specialist",
    "Cerberus"
  ],
  [
    [
      "Caldari State"
    ],
    "police",
    "ratter_security_patrol",
    "entry",
    "Caldari Navy Hookbill"
  ],
  [
    [
      "Caldari State"
    ],
    "police",
    "ratter_security_patrol",
    "competent",
    "Caracal Navy Issue"
  ],
  [
    [
      "Caldari State"
    ],
    "police",
    "ratter_security_patrol",
    "experienced",
    "Drake Navy Issue"
  ],
  [
    [
      "Caldari State"
    ],
    "police",
    "ratter_security_patrol",
    "specialist",
    "Raven"
  ],
  [
    [
      "Caldari State"
    ],
    "police",
    "heavy_response",
    "entry",
    "Drake"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "police",
    "heavy_response",
    "competent",
    "Raven"
  ],
  [
    [
      "Caldari State"
    ],
    "police",
    "heavy_response",
    "experienced",
    "Raven Navy Issue"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "police",
    "heavy_response",
    "specialist",
    "Golem"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "police",
    "escort (logistics)",
    "entry",
    "Bantam"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "police",
    "escort (logistics)",
    "competent",
    "Osprey"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "police",
    "escort (logistics)",
    "experienced",
    "Kirin"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "police",
    "escort (logistics)",
    "specialist",
    "Basilisk"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "salvager",
    "",
    "competent",
    "Cormorant"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "market_operator",
    "",
    "competent",
    "Tayra"
  ],
  [
    [
      "Caldari State",
      "Guristas Pirates"
    ],
    "manufacturer",
    "",
    "any",
    "Heron"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "police",
    "anti_pirate_response",
    "entry",
    "Taipan"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "police",
    "anti_pirate_response",
    "competent",
    "Mamba"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "police",
    "anti_pirate_response",
    "experienced",
    "Gila"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "police",
    "anti_pirate_response",
    "specialist",
    "Alligator"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "police",
    "ratter_security_patrol",
    "entry",
    "Worm"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "police",
    "ratter_security_patrol",
    "competent",
    "Gila"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "police",
    "ratter_security_patrol",
    "experienced",
    "Alligator"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "police",
    "ratter_security_patrol",
    "specialist",
    "Rattlesnake"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "police",
    "heavy_response",
    "entry",
    "Alligator"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "police",
    "heavy_response",
    "experienced",
    "Rattlesnake"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "highsec_pirate",
    "all raider subprofiles",
    "entry",
    "Worm"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "highsec_pirate",
    "all raider subprofiles",
    "competent",
    "Mamba"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "highsec_pirate",
    "all raider subprofiles",
    "experienced",
    "Gila"
  ],
  [
    [
      "Guristas Pirates"
    ],
    "highsec_pirate",
    "all raider subprofiles",
    "specialist",
    "Rattlesnake"
  ]
];
const cells = catalog ? catalog.getCaldariLoreCells() : [];
const doctrines = catalog ? catalog.getCaldariLoreDoctrines() : [];
const byID = new Map(doctrines.map(doctrine => [doctrine.doctrineID, doctrine]));
const key = cell => [cell.role, cell.subprofile, cell.tier, cell.hull].join("|");
const typesIn = doctrine => [doctrine.shipTypeID, ...doctrine.modules.map(m => m.typeID),
  ...doctrine.charges.map(c => c.typeID), ...doctrine.droneBay.map(d => d.typeID)];

// These gaps require phase-6 catalog entries + bills (T2 also invention). All
// remaining modules, charges and drones already have factory production.
const PHASE6_ITEMS = [
  "Bastion Module I", "Large Remote Capacitor Transmitter II", "Large Remote Shield Booster II",
  "Light Ion Blaster II", "Medium Cargohold Optimization I", "Rocket Launcher II", "Salvager II", "Scourge Rage Rocket",
  "Small Capacitor Control Circuit II", "Small Remote Shield Booster II", "Void S",
];

test("the Caldari lore catalog loads exactly the 45 approved non-ORE cells", { skip }, () => {
  assert.equal(cells.length, 45);
  assert.equal(doctrines.length, 45);
  assert.equal(byID.size, doctrines.length);
  const actual = cells.map(cell => [key(cell), [...cell.factions].sort()]).sort();
  const expected = EXPECTED.map(([factions, role, subprofile, tier, hull]) =>
    [key({ role, subprofile, tier, hull }), [...factions].sort()]).sort();
  assert.deepEqual(actual, expected);
});

for (const [factions, role, subprofile, tier, hull] of EXPECTED) {
  test([role, subprofile, tier, hull].filter(Boolean).join(" / "), { skip }, () => {
    const cell = cells.find(entry => key(entry) === key({ role, subprofile, tier, hull }));
    const doctrine = byID.get(cell.doctrineID);
    assert.ok(doctrine, cell.doctrineID);
    assert.equal(doctrine.hullName, hull);
    assert.equal(doctrine.role, role === "tackler" ? "escort" : role);
    assert.equal(doctrine.skillTier || "any", tier);
    assert.deepEqual(cell.factions, factions);
    const validation = validateDoctrine(doctrine, STRICT_VALIDATION_OPTIONS);
    assert.equal(validation.success, true, JSON.stringify(validation));
    const info = validation.data;
    assert.equal(info.specialGradeModuleCount, 0, "no faction/deadspace/officer equipment");
    assert.ok(info.resourceState.cpuLoad <= info.resourceState.cpuOutput);
    assert.ok(info.resourceState.powerLoad <= info.resourceState.powerOutput);
    assert.ok(info.droneBayVolumeM3 <= info.droneCapacityM3);
    const total = doctrine.modules.reduce((n, item) => n + item.quantity, 0);
    if (tier === "entry") {
      assert.equal(info.techTwoModuleCount, 0);
      // Common support V is supplied globally; required fit skills must stay
      // below V on entry ships, including both pirate hull skill lines.
      assert.ok(Math.max(...collectRequiredSkillClosure(typesIn(doctrine)).values()) <= 4);
      assert.ok(doctrine.defenseFlights.every(flight => flight.launchCount <= 4));
    }
    if (tier === "competent") assert.ok(info.techTwoModuleCount <= 2);
    if (tier === "experienced") assert.ok(info.techTwoModuleCount > total / 2);
    if (tier === "specialist") {
      const noT2 = doctrine.modules.filter(item => item.name === "Bastion Module I")
        .reduce((n, item) => n + item.quantity, 0);
      assert.equal(info.techTwoModuleCount, total - noT2);
      if (hull === "Golem") assert.equal(noT2, 1, "Marauder keeps its Bastion module");
    }
    for (const item of [...doctrine.modules, ...doctrine.charges, ...doctrine.droneBay]) {
      const grade = classifyModuleType(item.typeID);
      assert.equal(grade.specialGrade, null, grade.name);
      if (["entry", "competent"].includes(tier)) {
        if (!doctrine.modules.includes(item)) assert.equal(grade.techTwo, false, grade.name);
      } else if (tier === "specialist" && item.name !== "Bastion Module I") {
        assert.equal(grade.techTwo, true, grade.name);
      }
    }
    if (role === "tackler") {
      for (const family of [/Warp Scrambler/, /Stasis Webifier/, /1MN Afterburner/, /Shield (Extender|Booster)/]) {
        assert.ok(doctrine.modules.some(item => family.test(item.name)), String(family));
      }
      assert.equal(doctrine.fleetRole, "tackle");
      assert.equal(doctrine.engagementRangeMeters, 5000);
    }
    if (subprofile === "escort (logistics)") {
      assert.equal(doctrine.subprofile, "escort");
      assert.equal(doctrine.fleetRole, "logi");
      assert.ok(doctrine.modules.some(item => /Remote Shield Booster/.test(item.name)));
    }
    if (role === "salvager" || role === "highsec_pirate") {
      assert.ok(doctrine.modules.some(item => /^Salvager/.test(item.name)));
    }
    if (!cell.reused) {
      assert.match(doctrine.doctrineID, /^lore_caldari_[a-z0-9_]+_v1(?:_tackler)?$/);
      assert.equal(doctrine.doctrineID.endsWith("_tackler"), role === "tackler");
      assert.deepEqual(doctrine.pilotSkills, derivePilotSkills(typesIn(doctrine), {
        withDroneSkills: doctrine.droneBay.length > 0,
      }));
      const bands = ["civilian", "standard", "veteran", "elite", "named"];
      for (const band of bands.slice(0, bands.indexOf(doctrine.equipmentBand))) {
        assert.equal(validateDoctrine({ ...doctrine, equipmentBand: band }, STRICT_VALIDATION_OPTIONS).success,
          false, "lower equipment band unexpectedly loads: " + band);
      }
    }
  });
}

test("missiles and hybrids use the hull's weapon size and kinetic or hybrid charges", { skip }, () => {
  const large = new Set(["Raven", "Raven Navy Issue", "Golem", "Rattlesnake"]);
  const medium = new Set(["Caracal", "Caracal Navy Issue", "Drake", "Drake Navy Issue", "Cerberus", "Gila", "Alligator"]);
  for (const cell of cells.filter(cell => !["salvager", "market_operator", "manufacturer"].includes(cell.role)
    && cell.subprofile !== "escort (logistics)")) {
    const doctrine = byID.get(cell.doctrineID);
    const wanted = large.has(cell.hull) ? /Cruise Missile Launcher/ : medium.has(cell.hull)
      ? /Heavy Missile Launcher/ : /Light Missile Launcher|Rocket Launcher|Light Ion Blaster/;
    const weapons = doctrine.modules.filter(item => /Launcher|Blaster|Railgun/.test(item.name));
    assert.ok(weapons.length, cell.doctrineID);
    for (const weapon of weapons) assert.match(weapon.name, wanted, cell.doctrineID);
    for (const charge of doctrine.charges) {
      assert.match(charge.name, /^Scourge |^Void S$/, cell.doctrineID);
    }
  }
});

test("every Guristas hull derives both racial ship skill lines", { skip }, () => {
  // Owner corvette exception: Taipan needs no race skill in the SDE.
  const classes = { Worm: "Frigate", Mamba: "Destroyer", Gila: "Cruiser",
    Alligator: "Battlecruiser", Rattlesnake: "Battleship" };
  for (const doctrine of doctrines.filter(doctrine => classes[doctrine.hullName])) {
    for (const race of ["Caldari", "Gallente"]) {
      assert.ok(doctrine.pilotSkills.some(skill => skill.name === race + " " + classes[doctrine.hullName]),
        doctrine.doctrineID + " needs " + race + " " + classes[doctrine.hullName]);
    }
  }
});

test("Taipan follows the explicit pirate-corvette racial-skill exception", { skip }, () => {
  const doctrine = doctrines.find(doctrine => doctrine.hullName === "Taipan");
  assert.ok(doctrine);
  const required = [...collectRequiredSkillClosure([itemTypeIDByName("Taipan")]).keys()].map(itemNameByTypeID);
  assert.ok(!required.includes("Caldari Frigate"));
  assert.ok(!required.includes("Gallente Frigate"));
  assert.ok(!doctrine.pilotSkills.some(skill => /^(Caldari|Gallente) Frigate$/.test(skill.name)));
});

test("every Caldari and Guristas primary and alternate fit item has a factory catalog good", { skip }, () => {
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

test("reused fits preserve their existing IDs and validated definitions", { skip }, () => {
  const reused = cells.filter(cell => cell.reused);
  assert.deepEqual(reused.map(cell => cell.doctrineID), ["manufacturer_research_heron_v1"]);
  const manufacturer = byID.get("manufacturer_research_heron_v1");
  assert.equal(manufacturer.skillTier, undefined);
  assert.deepEqual(manufacturer.modules.map(item => [item.name, item.quantity]),
    [["Expanded Cargohold I", 2], ["Small Cargohold Optimization I", 3]]);
});


test("every item has an SDE manufacturing blueprint and T2 has a T1 invention source", { skip }, () => {
  const { readStaticTable } = require("../src/services/_shared/referenceData");
  const definitions = readStaticTable("industryBlueprints").blueprintDefinitions;
  assert.ok(definitions.length > 0, "blueprint reference data is required for this audit");
  const manufacturing = new Map();
  const invention = new Map();
  for (const definition of definitions) {
    for (const product of definition.activities?.manufacturing?.products || []) {
      manufacturing.set(product.typeID, definition);
    }
    for (const product of definition.activities?.invention?.products || []) {
      invention.set(product.typeID, definition);
    }
  }
  for (const doctrine of doctrines) {
    for (const item of [...doctrine.modules, ...doctrine.charges, ...doctrine.droneBay]) {
      const blueprint = manufacturing.get(item.typeID);
      assert.ok(blueprint, item.name + " has no manufacturing blueprint");
      if (classifyModuleType(item.typeID).techTwo) {
        const source = invention.get(blueprint.blueprintTypeID);
        assert.ok(source, item.name + " has no T1 invention source");
        assert.ok(source.activities.manufacturing.products.length > 0, item.name);
      }
    }
  }
});

test("authoring remains hand-written and independent of the real-fit library", () => {
  const source = fs.readFileSync(require.resolve(file), "utf8");
  assert.doesNotMatch(source, /realFitLibrary|real-fit-library-v1|resolveRealFit|adoptRealFit/);
  assert.doesNotMatch(source, /pilotSkills\s*:|\b(?:shipTypeID|typeID)\s*:/);
  assert.ok(!Object.keys(require.cache).some(name => /[\\/]realFitLibrary\.js$|real-fit-library-v1\.json$/.test(name)));
  assert.doesNotMatch(source, /getGeneratedRows|npcCatalogRegistry|skillTierHullLadder/);
});
