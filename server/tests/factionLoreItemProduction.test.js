"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const skip = reference.requireTables(["itemTypes", "industryBlueprints", "reprocessingStatic"]);
// #348: the generator row also reads the raw SDE.
const generatorSkip = skip || reference.requireSde();
const database = require("../src/gameStore");
const registry = require("../src/services/inventory/itemTypeRegistry");
const root = "../src/space/npc/ambientTraffic/";
const catalog = require(root + "livingEconomyCatalog");
const industry = require(root + "livingEconomyIndustry");
const exotic = require(root + "livingExoticMaterials");
const owners = require(root + "factionProductionOwners");
const bills = require("../src/_secondary/pirateAdvancedBills.json");
const { planFaction } = require("../../tools/build-faction-blueprint-lists");

// All 194 distinct items from the four accepted phase-4 fit CSVs (29 Oct 2026).
// This independent list must keep detecting missing production entries when fits land.
const FIT_ITEMS = [
  ["100MN Afterburner I","T1"],
  ["100MN Afterburner II","T2"],
  ["10MN Afterburner I","T1"],
  ["10MN Afterburner II","T2"],
  ["150mm Light AutoCannon I","T1"],
  ["1600mm Steel Plates II","T2"],
  ["1MN Afterburner I","T1"],
  ["1MN Afterburner II","T2"],
  ["200mm AutoCannon I","T1"],
  ["200mm AutoCannon II","T2"],
  ["220mm Vulcan AutoCannon I","T1"],
  ["220mm Vulcan AutoCannon II","T2"],
  ["425mm AutoCannon I","T1"],
  ["425mm AutoCannon II","T2"],
  ["800mm Repeating Cannon II","T2"],
  ["Antimatter Charge L","T1"],
  ["Antimatter Charge M","T1"],
  ["Antimatter Charge S","T1"],
  ["Ballistic Control System I","T1"],
  ["Ballistic Control System II","T2"],
  ["Bastion Module I","T1"],
  ["Cap Recharger I","T1"],
  ["Cap Recharger II","T2"],
  ["Capacitor Power Relay I","T1"],
  ["Capacitor Power Relay II","T2"],
  ["Co-Processor II","T2"],
  ["Conflagration L","T2"],
  ["Conflagration M","T2"],
  ["Cruise Missile Launcher I","T1"],
  ["Cruise Missile Launcher II","T2"],
  ["Damage Control I","T1"],
  ["Damage Control II","T2"],
  ["Drone Damage Amplifier I","T1"],
  ["Drone Damage Amplifier II","T2"],
  ["Dual Light Pulse Laser I","T1"],
  ["Dual Light Pulse Laser II","T2"],
  ["EM Shield Amplifier I","T1"],
  ["EM Shield Amplifier II","T2"],
  ["Expanded Cargohold I","T1"],
  ["Expanded Cargohold II","T2"],
  ["Fusion M","T1"],
  ["Fusion S","T1"],
  ["Gatling Pulse Laser I","T1"],
  ["Gyrostabilizer I","T1"],
  ["Gyrostabilizer II","T2"],
  ["Hail L","T2"],
  ["Hail M","T2"],
  ["Hail S","T2"],
  ["Hammerhead I","T1"],
  ["Hammerhead II","T2"],
  ["Heat Sink I","T1"],
  ["Heat Sink II","T2"],
  ["Heavy Energy Nosferatu II","T2"],
  ["Heavy Missile Launcher I","T1"],
  ["Heavy Missile Launcher II","T2"],
  ["Heavy Neutron Blaster I","T1"],
  ["Heavy Neutron Blaster II","T2"],
  ["Heavy Pulse Laser I","T1"],
  ["Heavy Pulse Laser II","T2"],
  ["Hobgoblin I","T1"],
  ["Hobgoblin II","T2"],
  ["Hornet I","T1"],
  ["Ice Harvester I","T1"],
  ["Ice Harvester II","T2"],
  ["Ice Harvester Upgrade I","T1"],
  ["Ice Harvester Upgrade II","T2"],
  ["Inertial Stabilizers I","T1"],
  ["Large Armor Repairer I","T1"],
  ["Large Armor Repairer II","T2"],
  ["Large Cap Battery I","T1"],
  ["Large Cap Battery II","T2"],
  ["Large Capacitor Control Circuit I","T1"],
  ["Large Core Defense Field Extender I","T1"],
  ["Large Core Defense Field Extender II","T2"],
  ["Large Remote Armor Repairer II","T2"],
  ["Large Remote Capacitor Transmitter II","T2"],
  ["Large Remote Shield Booster II","T2"],
  ["Large Shield Extender I","T1"],
  ["Large Shield Extender II","T2"],
  ["Large Trimark Armor Pump I","T1"],
  ["Large Trimark Armor Pump II","T2"],
  ["Light Armor Maintenance Bot I","T1"],
  ["Light Armor Maintenance Bot II","T2"],
  ["Light Electron Blaster I","T1"],
  ["Light Ion Blaster I","T1"],
  ["Light Ion Blaster II","T2"],
  ["Light Missile Launcher I","T1"],
  ["Light Neutron Blaster I","T1"],
  ["Magnetic Field Stabilizer I","T1"],
  ["Magnetic Field Stabilizer II","T2"],
  ["Medium Ancillary Current Router II","T2"],
  ["Medium Armor Repairer I","T1"],
  ["Medium Armor Repairer II","T2"],
  ["Medium Cap Battery I","T1"],
  ["Medium Cap Battery II","T2"],
  ["Medium Capacitor Control Circuit I","T1"],
  ["Medium Capacitor Control Circuit II","T2"],
  ["Medium Cargohold Optimization I","T1"],
  ["Medium Core Defense Field Extender I","T1"],
  ["Medium Core Defense Field Extender II","T2"],
  ["Medium Energy Neutralizer II","T2"],
  ["Medium Energy Nosferatu I","T1"],
  ["Medium Energy Nosferatu II","T2"],
  ["Medium Remote Armor Repairer I","T1"],
  ["Medium Remote Capacitor Transmitter I","T1"],
  ["Medium Remote Shield Booster I","T1"],
  ["Medium Shield Booster II","T2"],
  ["Medium Shield Extender I","T1"],
  ["Medium Shield Extender II","T2"],
  ["Medium Trimark Armor Pump I","T1"],
  ["Medium Trimark Armor Pump II","T2"],
  ["Mega Pulse Laser I","T1"],
  ["Mega Pulse Laser II","T2"],
  ["Miner I","T1"],
  ["Mining Drone I","T1"],
  ["Mining Drone II","T2"],
  ["Mining Foreman Burst I","T1"],
  ["Mining Foreman Burst II","T2"],
  ["Mining Laser Optimization Charge","T1"],
  ["Mining Laser Upgrade I","T1"],
  ["Mining Laser Upgrade II","T2"],
  ["Mining Survey Chipset II","T2"],
  ["Modulated Strip Miner II","T2"],
  ["Multifrequency L","T1"],
  ["Multifrequency M","T1"],
  ["Multifrequency S","T1"],
  ["Multispectrum Coating I","T1"],
  ["Multispectrum Coating II","T2"],
  ["Multispectrum Energized Membrane I","T1"],
  ["Multispectrum Energized Membrane II","T2"],
  ["Multispectrum Shield Hardener I","T1"],
  ["Multispectrum Shield Hardener II","T2"],
  ["Nanofiber Internal Structure I","T1"],
  ["Nanofiber Internal Structure II","T2"],
  ["Neutron Blaster Cannon I","T1"],
  ["Neutron Blaster Cannon II","T2"],
  ["Nova Cruise Missile","T1"],
  ["Nova Fury Cruise Missile","T2"],
  ["Ogre I","T1"],
  ["Ogre II","T2"],
  ["Overdrive Injector System I","T1"],
  ["Overdrive Injector System II","T2"],
  ["Power Diagnostic System I","T1"],
  ["Power Diagnostic System II","T2"],
  ["Reactor Control Unit II","T2"],
  ["Rocket Launcher II","T2"],
  ["Salvager I","T1"],
  ["Salvager II","T2"],
  ["Scorch S","T2"],
  ["Scourge Cruise Missile","T1"],
  ["Scourge Fury Cruise Missile","T2"],
  ["Scourge Fury Heavy Missile","T2"],
  ["Scourge Heavy Missile","T1"],
  ["Scourge Light Missile","T1"],
  ["Scourge Rage Rocket","T2"],
  ["Shield Boost Amplifier II","T2"],
  ["Simple Asteroid Mining Crystal Type A II","T2"],
  ["Small Armor Repairer I","T1"],
  ["Small Armor Repairer II","T2"],
  ["Small Capacitor Control Circuit I","T1"],
  ["Small Capacitor Control Circuit II","T2"],
  ["Small Cargohold Optimization I","T1"],
  ["Small Core Defense Field Extender I","T1"],
  ["Small Energy Neutralizer I","T1"],
  ["Small Energy Nosferatu I","T1"],
  ["Small Focused Pulse Laser I","T1"],
  ["Small Remote Armor Repairer I","T1"],
  ["Small Remote Armor Repairer II","T2"],
  ["Small Remote Shield Booster I","T1"],
  ["Small Remote Shield Booster II","T2"],
  ["Small Salvage Tackle I","T1"],
  ["Small Shield Booster I","T1"],
  ["Small Shield Extender I","T1"],
  ["Small Shield Extender II","T2"],
  ["Small Tractor Beam I","T1"],
  ["Small Tractor Beam II","T2"],
  ["Small Trimark Armor Pump I","T1"],
  ["Small Trimark Armor Pump II","T2"],
  ["Stasis Webifier I","T1"],
  ["Stasis Webifier II","T2"],
  ["Strip Miner I","T1"],
  ["Thermal Shield Amplifier I","T1"],
  ["Tracking Computer II","T2"],
  ["Tracking Enhancer I","T1"],
  ["Tracking Enhancer II","T2"],
  ["Void L","T2"],
  ["Void M","T2"],
  ["Void S","T2"],
  ["Warp Disruptor I","T1"],
  ["Warp Disruptor II","T2"],
  ["Warp Scrambler I","T1"],
  ["Warp Scrambler II","T2"],
  ["Warrior I","T1"],
  ["Warrior II","T2"],
];

test("all accepted lore-fit items have a real faction factory recipe", { skip }, () => {
  assert.equal(FIT_ITEMS.length, 194);
  const factions = [...new Map(owners.EMPLOYERS.map(e => [e.factionID, e])).values()];
  assert.equal(factions.length, 9);
  for (const [name, tech] of FIT_ITEMS) {
    const type = registry.resolveItemByName(name, { includeSuggestions: false }).match;
    assert.ok(type?.typeID > 0, name);
    const good = catalog.getGood(type.typeID);
    assert.ok(good?.factionRecipe, name);
    assert.equal(good.name, name);
    assert.equal(good.factionRecipe.kind === "advanced", tech === "T2", name);
    assert.ok(good.priceAnchor > 0, name);
    for (const employer of factions) {
      const recipe = industry.getRecipe(good, employer.corporationID);
      assert.ok(recipe?.productQuantityPerRun > 0, name);
      assert.ok(recipe.timePerRunSeconds > 0, name);
      assert.ok(recipe.materials.length > 0, name);
      for (const material of recipe.materials) {
        assert.ok(Number.isSafeInteger(material.quantityPerRun) && material.quantityPerRun > 0, name);
        assert.ok(catalog.getGood(material.typeID), name + ": " + material.typeID);
      }
      if (tech === "T2") {
        assert.equal(recipe.permanentAccess, false, name);
        assert.equal(recipe.finiteRuns, true, name);
        if (employer.pirate) {
          const saved = bills.entries[good.typeID];
          assert.equal(saved?.status, "ready", name);
          assert.deepEqual(recipe.materials, saved.materials, name);
          assert.ok(saved.billedValueISK <= saved.legacyValueISK, name);
        }
      }
    }
  }
});

test("every accepted T2 item copies a T1 original and has a supported native invention bill", { skip }, () => {
  const definitions = database.read("industryBlueprints", "/").data.blueprintDefinitions;
  const byBlueprint = new Map(definitions.map(d => [d.blueprintTypeID, d]));
  const byProduct = new Map(definitions.filter(d => d.activities?.manufacturing).map(d => [d.productTypeID, d]));
  const index = exotic.getIndex();
  for (const [name, tech] of FIT_ITEMS) {
    if (tech !== "T2") continue;
    const typeID = registry.resolveItemByName(name, { includeSuggestions: false }).match.typeID;
    const source = index.get(typeID);
    assert.equal(source?.kind, "t2-invention", name);
    assert.equal(source.supported, true, name);
    assert.equal(source.requiresSourceCopy, true, name);
    assert.ok(source.baseProbability > 0 && source.baseProbability <= 1, name);
    assert.ok(source.baseRuns > 0, name);
    assert.ok(source.datacores.every(m => exotic.getCatalog().get(m.typeID)?.lane === "datacore"), name);
    const base = catalog.getGood(source.sourceProductTypeID);
    assert.ok(base?.factionRecipe, name + ": T1 source " + source.sourceBlueprintName);
    assert.notEqual(base.factionRecipe.kind, "advanced", name);
    assert.equal(index.get(base.typeID), null, name + ": source must be T1");
    const original = byBlueprint.get(source.sourceBlueprintTypeID);
    assert.equal(original.productTypeID, base.typeID, name);
    assert.ok(original.activities.invention.products.some(p => p.typeID === source.inventedBlueprintTypeID), name);
    const plan = planFaction({ types: new Set([typeID]) }, {
      inventionSource: id => index.get(id), definitionByProduct: id => byProduct.get(id),
      advanced: id => catalog.getGood(id)?.factionRecipe?.kind === "advanced", pirateHull: () => false,
    });
    assert.deepEqual(plan.unresolved, [], name);
    assert.equal(plan.originals.size, 1, name);
    assert.equal([...plan.originals.values()][0].blueprintTypeID, source.sourceBlueprintTypeID, name);
    assert.ok(!plan.originals.has(source.inventedBlueprintTypeID), name + ": never a T2 original");
  }
});

// Package B product policy, including the T1 originals needed by its invention paths.
const ADDED_ITEM_NAMES = [
  "200mm AutoCannon II",
  "Bastion Module I",
  "Co-Processor I",
  "Co-Processor II",
  "Depleted Uranium L",
  "Depleted Uranium M",
  "Depleted Uranium S",
  "Dual Light Pulse Laser II",
  "Fusion M",
  "Fusion S",
  "Hail S",
  "Heavy Energy Nosferatu I",
  "Large Cap Battery I",
  "Large Remote Armor Repairer I",
  "Large Remote Armor Repairer II",
  "Large Remote Capacitor Transmitter I",
  "Large Remote Capacitor Transmitter II",
  "Large Remote Shield Booster I",
  "Large Remote Shield Booster II",
  "Light Armor Maintenance Bot I",
  "Light Armor Maintenance Bot II",
  "Light Ion Blaster I",
  "Light Ion Blaster II",
  "Medium Cargohold Optimization I",
  "Medium Remote Capacitor Transmitter I",
  "Medium Trimark Armor Pump II",
  "Mining Foreman Burst II",
  "Neutron Blaster Cannon I",
  "Nova Cruise Missile",
  "Nova Fury Cruise Missile",
  "Ogre I",
  "Reactor Control Unit I",
  "Rocket Launcher II",
  "Salvager II",
  "Scorch S",
  "Scourge Rage Rocket",
  "Scourge Rocket",
  "Shield Boost Amplifier I",
  "Simple Asteroid Mining Crystal Type A I",
  "Simple Asteroid Mining Crystal Type A II",
  "Small Armor Repairer II",
  "Small Capacitor Control Circuit II",
  "Small Remote Armor Repairer II",
  "Small Remote Shield Booster II",
  "Small Salvage Tackle I",
  "Small Tractor Beam II",
  "Small Trimark Armor Pump II",
  "Ultraviolet S",
  "Void S",
  "Warrior II",
  "Xray L",
  "Xray M",
];

test("the named product generator reproduces all 52 lore item/source entries", { skip: generatorSkip }, () => {
  const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
  const { createRequire } = require("node:module");
  const generator = path.resolve(__dirname, "../../tools/build-faction-production-goods.js");
  const output = path.resolve(__dirname, root, "factionProductionGoods.json");
  const named = require(root + "factionProductionProducts.json");
  const current = new Map(require(root + "factionProductionGoods.json").map(good => [good.name, good]));
  const generatorRequire = createRequire(generator);
  assert.equal(ADDED_ITEM_NAMES.length, 52);
  for (const name of ADDED_ITEM_NAMES) assert.ok(named.includes(name), name + ": product policy");
  let generated = null, writes = 0;
  // Execute the real compiler with read-only static reference inputs. Capture
  // its one output write so this regression cannot rewrite the working tree.
  vm.runInNewContext(fs.readFileSync(generator, "utf8"), {
    __dirname: path.dirname(generator),
    require(id) {
      return id === "node:fs" ? {
        readFileSync: fs.readFileSync,
        writeFileSync(destination, bytes) {
          assert.equal(destination, output);
          generated = JSON.parse(String(bytes));
          writes += 1;
        },
      } : generatorRequire(id);
    },
    console: { log() {} },
  }, { filename: generator, timeout: 120_000 });
  // The vm timeout is a hang guard only (the fast lane has no --test-timeout and a synchronous compiler
  // cannot be interrupted any other way). The compiler takes ~5-12 s depending on host load, so the old
  // 10 s cap was a performance bar by accident and failed at 11.7 s under load (#343). 120 s is >10x the
  // slowest observed run; a runaway compiler still stops, the assertions below are what the case proves.
  assert.equal(writes, 1, "the real compiler produced its catalog");
  const rebuilt = new Map(generated.map(good => [good.typeID, good]));
  for (const name of ADDED_ITEM_NAMES) {
    const expected = current.get(name);
    assert.ok(expected, name + ": registered entry");
    assert.deepEqual(rebuilt.get(expected.typeID), expected, name + ": regeneration retains the whole entry");
  }
});
