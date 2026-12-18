"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const referenceData = require("./helpers/referenceData");
referenceData.linkReferenceData();
const referenceSkip = referenceData.requireTables(["itemTypes", "industryBlueprints", "reprocessingStatic"]);
// #348: the regeneration row also runs the generator, which reads the raw SDE.
const generatorSkip = referenceSkip || referenceData.requireSde();
const test = require("node:test"), assert = require("node:assert/strict");
const Module = require("node:module"), fs = require("node:fs");
const database = require("../src/gameStore");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const exotic = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const authoring = require("../src/space/npc/governance/doctrineAuthoring");
const matrix = require("./fixtures/factionLoreHullMatrix.json");
const bills = require("../src/_secondary/factionHullBills.json");
const pirateBills = require("../src/_secondary/pirateAdvancedBills.json");
const { planFaction } = require("../../tools/build-faction-blueprint-lists");
const copyPolicy = require("../src/_secondary/factionShipBlueprintCopies");
const copyAdapter = require("../src/space/npc/ambientTraffic/livingFactionShipBlueprintCopies");

test.after(() => database._closeSqliteForTests());
const resolve = name => {
  const typeID = authoring.itemTypeIDByName(name, "faction lore hull production");
  const good = catalog.getGood(typeID);
  assert.ok(good, `${name}: catalog hull`);
  assert.equal(good.name, name);
  assert.equal(good.category, catalog.CATEGORY.SHIP);
  return good;
};

test("all 115 approved matrix hulls have a usable factory recipe", { skip: referenceSkip }, () => {
  assert.equal(matrix.hulls.length, 115);
  assert.equal(matrix.hulls.filter(row => row.added).length, 50);
  for (const row of matrix.hulls) {
    const good = resolve(row.name);
    assert.ok(good.factionRecipe, `${row.name}: authored recipe`);
    for (const factionName of row.factions) {
      const employer = owners.EMPLOYERS.find(owner => owner.factionName === factionName);
      assert.ok(employer, factionName);
      const recipe = industry.getRecipe(good, employer.corporationID);
      assert.ok(recipe && !recipe.exoticBlocked, `${factionName}: ${row.name}`);
      assert.equal(recipe.productQuantityPerRun, 1);
      assert.ok(recipe.timePerRunSeconds > 0);
      assert.ok(recipe.materials.length > 0, `${row.name}: paid inputs`);
      for (const input of recipe.materials) {
        assert.ok(Number.isSafeInteger(input.quantityPerRun) && input.quantityPerRun > 0, row.name);
        assert.ok(catalog.getGood(input.typeID), `${row.name}: input ${input.typeID}`);
      }
      if (row.added || row.lineage.startsWith("pirate:")) {
        assert.equal(good.factionRecipe.kind === "advanced", row.lineage === "empire-T2", row.name);
        assert.equal(recipe.permanentAccess, row.lineage !== "empire-T2", row.name);
        assert.equal(recipe.finiteRuns === true, row.lineage === "empire-T2", row.name);
      }
    }
  }
});

test("every faction can plan the original or T1 invention source for each matrix hull",
  { skip: referenceSkip }, () => {
    const definitions = database.read("industryBlueprints", "/").data.blueprintDefinitions;
    const byProduct = new Map(definitions.map(definition => [definition.productTypeID, definition]));
    const factions = [...new Set(matrix.hulls.flatMap(row => row.factions))];
    assert.equal(factions.length, 9);
    for (const faction of factions) {
      const rows = matrix.hulls.filter(row => row.factions.includes(faction));
      const goods = rows.map(row => resolve(row.name));
      const deps = {
        definitionByProduct: typeID => byProduct.get(typeID),
        inventionSource: typeID => exotic.getIndex().get(typeID),
        advanced: typeID => catalog.getGood(typeID)?.factionRecipe?.kind === "advanced",
        pirateHull: typeID => catalog.isPirateFactionHull(typeID),
      };
      const plan = planFaction({ types: new Set(goods.map(good => good.typeID)) }, deps);
      assert.deepEqual(plan.unresolved, [], `${faction}: original library has no gaps`);
      for (const good of goods) {
        const source = deps.inventionSource(good.typeID);
        const blueprintTypeID = source?.sourceBlueprintTypeID || byProduct.get(good.typeID)?.blueprintTypeID;
        assert.ok(plan.originals.has(blueprintTypeID), `${faction}: ${good.name}`);
        if (source) {
          assert.equal(source.supported, true, good.name);
          assert.equal(source.requiresSourceCopy, true, good.name);
          assert.ok(catalog.getGood(source.sourceProductTypeID), `${good.name}: T1 source hull`);
          assert.equal(plan.originals.has(source.inventedBlueprintTypeID), false, `${good.name}: no T2 original`);
        }
      }
    }
  });

test("new navy and pirate originals preserve native ingredient value and physical NET inputs",
  { skip: referenceSkip }, () => {
    assert.equal(Object.keys(bills.entries).length, 41);
    const empty = [];
    for (const [typeID, entry] of Object.entries(bills.entries)) {
      const good = resolve(entry.name);
      assert.equal(good.typeID, Number(typeID));
      assert.equal(good.factionRecipe.kind, "materials");
      assert.deepEqual(good.factionRecipe.materials, entry.materials);
      const value = entry.eveMaterials.reduce((sum, input) => sum + input.quantity * input.unitValueISK, 0);
      assert.equal(value, entry.eveValueISK, good.name);
      const nativeParts = entry.eveMaterials.filter(input => /NET Resonator$/.test(input.name));
      assert.deepEqual(entry.materials.slice(3), nativeParts.map(input => ({
        typeID: input.typeID, typeName: input.name, quantityPerRun: input.quantity,
      })), good.name);
      if (entry.eveMaterials.length) {
        assert.equal(entry.rule, "native-ingredient-value");
        assert.equal(entry.mineralValueISK, entry.eveValueISK - entry.physicalValueISK);
      } else {
        empty.push(good.name);
        assert.equal(entry.rule, "fabrication-fallback-empty-native-bill");
        assert.equal(entry.mineralValueISK, good.priceAnchor * 0.82);
      }
      const minerals = bills.mix.map(input => ({
        typeID: input.typeID,
        typeName: bills.prices[input.typeID].name,
        quantityPerRun: Math.ceil(entry.mineralValueISK * input.share / bills.prices[input.typeID].valueISK),
      }));
      assert.deepEqual(entry.materials.slice(0, 3), minerals, good.name);
      const charged = minerals.reduce((sum, input) => sum + input.quantityPerRun * bills.prices[input.typeID].valueISK, 0);
      assert.ok(charged >= entry.mineralValueISK && charged - entry.mineralValueISK < 4.25 + 21 + 76, good.name);
    }
    assert.deepEqual(empty.sort(), ["Echo", "Immolator", "Taipan"]);
  });

test("all 17 added T2 hulls retain grounded pirate bills and native T1 invention sources",
  { skip: referenceSkip }, () => {
    const rows = matrix.hulls.filter(row => row.added && row.lineage === "empire-T2");
    assert.equal(rows.length, 17);
    const pirate = owners.EMPLOYERS.find(owner => owner.pirate);
    for (const row of rows) {
      const good = resolve(row.name), entry = pirateBills.entries[good.typeID];
      assert.equal(entry.status, "ready", good.name);
      assert.equal(entry.outputPerRun, 1);
      assert.deepEqual(industry.getRecipe(good, pirate.corporationID).materials, entry.materials);
      assert.ok(exotic.getIndex().get(good.typeID)?.supported, good.name);
    }
  });

test("every listed copy hull resolves, including all four matrix Navy battleships",
  { skip: referenceSkip }, () => {
    const names = ["Raven Navy Issue", "Typhoon Fleet Issue", "Apocalypse Navy Issue", "Megathron Navy Issue"];
    const hulls = copyAdapter.hulls();
    assert.equal(hulls.length, copyPolicy.FACTION_HULL_NAMES.length);
    for (const name of copyPolicy.FACTION_HULL_NAMES) assert.ok(hulls.some(good => good.name === name), name);
    for (const name of names) assert.ok(hulls.some(good => good.name === name), name);
  });

test("an unresolved listed copy hull logs once without stopping world startup",
  { skip: referenceSkip }, () => {
    const missingName = "Raven Navy Issue", missingID = resolve(missingName).typeID;
    const filename = require.resolve("../src/space/npc/ambientTraffic/livingFactionShipBlueprintCopies");
    for (const failure of ["missing-good", "wrong-category", "missing-recipe", "unknown-name"]) {
      const errors = [], loaded = new Module(filename, module);
      loaded.filename = filename;
      const nativeRequire = loaded.require.bind(loaded);
      loaded.require = id => {
        if (id === "../../../utils/logger") return { error: message => errors.push(message) };
        if (id === "../governance/doctrineAuthoring") return {
          ...authoring, itemTypeIDByName: (name, context) => {
            if (failure === "unknown-name" && name === missingName) throw Error("TYPE_NOT_FOUND");
            return authoring.itemTypeIDByName(name, context);
          },
        };
        if (id === "./livingEconomyCatalog") return { ...catalog, getGood: typeID => {
          const good = catalog.getGood(typeID);
          if (typeID !== missingID) return good;
          return failure === "wrong-category" ? { ...good, category: "ammo" } :
            failure === "missing-recipe" ? { ...good, factionRecipe: null } : null;
        } };
        return nativeRequire(id);
      };
      loaded._compile(fs.readFileSync(filename, "utf8"), filename);
      let hulls;
      assert.doesNotThrow(() => { hulls = loaded.exports.hulls(); }, failure);
      assert.equal(hulls.length, copyPolicy.FACTION_HULL_NAMES.length - 1, failure);
      assert.equal(hulls.some(good => good.typeID === missingID), false, failure);
      assert.equal(errors.length, 1, failure);
      assert.match(errors[0], /FACTION_SHIP_COPY_HULL_RECIPE_MISSING:Raven Navy Issue/, failure);
      assert.strictEqual(loaded.exports.hulls(), hulls);
      assert.equal(errors.length, 1, `${failure}: cached resolution must not flood the log`);
    }
  });

test("production catalog regeneration preserves all 50 added hulls and their exact recipes",
  { skip: generatorSkip }, () => {
    const path = require("node:path");
    const policy = require("../src/space/npc/ambientTraffic/factionProductionProducts.json");
    const authoredGoods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");
    const additions = matrix.hulls.filter(row => row.added);
    assert.equal(additions.length, 50);
    for (const row of additions) assert.ok(policy.includes(row.name), `${row.name}: named product policy`);
    const filename = require.resolve("../../tools/build-faction-production-goods");
    const output = path.resolve(__dirname, "../src/space/npc/ambientTraffic/factionProductionGoods.json");
    const loaded = new Module(filename, module);
    loaded.filename = filename;
    loaded.paths = Module._nodeModulePaths(path.dirname(filename));
    const nativeRequire = loaded.require.bind(loaded);
    let generated = null, writes = 0;
    loaded.require = id => id === "node:fs" ? { ...fs, writeFileSync: (file, content) => {
      assert.equal(file, output, "generator writes only its intended catalog");
      generated = JSON.parse(content);
      writes++;
    } } : nativeRequire(id);
    // Execute the real generator; intercept its write so repository data stays untouched.
    loaded._compile(fs.readFileSync(filename, "utf8"), filename);
    assert.equal(writes, 1);
    for (const row of additions) {
      const good = resolve(row.name), fresh = generated.find(entry => entry.typeID === good.typeID);
      assert.ok(fresh, row.name);
      assert.deepEqual(fresh, authoredGoods.find(entry => entry.typeID === good.typeID),
        `${row.name}: regeneration must keep stock, price and paid recipe`);
    }
  });
