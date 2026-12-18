"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData(), skip = linked.available ? false : linked.reason;
// The crystal rule reads the client type lists: copy the small read-only table into scratch
// before its first read (as moonBeltWorld.test.js).
if (linked.available) {
  const fs = require("fs"), path = require("path");
  fs.cpSync(path.join(__dirname, "../../_local/gameStore/data/clientTypeLists"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "clientTypeLists"), { recursive: true });
}

// Owner finding F2b (bundle 19): an LU miner loads the crystal of its fit's grade that mines the
// ore it works, or none (internal-docs/reviewers/mining/SPEC-F2-crystal-matches-ore-20261103.md).

const id = name => require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName(name);
const typeName = typeID => require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID)?.name || "none";
const choice = () => require("../src/_secondary/miningCrystalForOre").getMiningCrystalForOre();
// One ore per asteroid ore group, and a moon ore.
const ORES = { Simple: "Veldspar", Coherent: "Kernite", Variegated: "Gneiss", Complex: "Bistot",
  Abyssal: "Bezdnacine", Mercoxit: "Mercoxit", Moon: "Zeolites" };

test("F2b U1 a Simple Type A II fit loads the Type A II crystal of each ore's group", { skip }, t => {
  const module = id("Modulated Strip Miner II"), fit = id("Simple Asteroid Mining Crystal Type A II");
  const picks = Object.fromEntries(Object.entries(ORES).map(([group, ore]) => [group, typeName(choice().crystalForOre(module, fit, id(ore)))]));
  t.diagnostic(JSON.stringify(picks));
  assert.deepEqual(picks, {
    Simple: "Simple Asteroid Mining Crystal Type A II",
    Coherent: "Coherent Asteroid Mining Crystal Type A II",
    Variegated: "Variegated Asteroid Mining Crystal Type A II",
    Complex: "Complex Asteroid Mining Crystal Type A II",
    Abyssal: "Abyssal Asteroid Mining Crystal Type A II",
    // A Modulated Strip Miner II takes no Mercoxit crystal: it runs with none, as a player's would.
    Mercoxit: "none",
    Moon: "Ubiquitous Moon Mining Crystal Type A II",
  });
  // The grade follows the fit: a Type B I fit loads Type B I.
  assert.equal(typeName(choice().crystalForOre(module, id("Simple Asteroid Mining Crystal Type B I"), id("Kernite"))),
    "Coherent Asteroid Mining Crystal Type B I");
  // Not ore at all: no crystal mines it.
  assert.equal(choice().crystalForOre(module, fit, id("Clear Icicle")), 0);
  // A charge that is no crystal is left alone.
  assert.equal(choice().crystalForOre(module, 0, id("Kernite")), 0);
});

// Every LU doctrine with a mining crystal, from the catalog so a new fit is covered.
function crystalDoctrines() {
  const data = require("../src/space/npc/npcData");
  const catalogID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog").getLivingProfileID;
  const rows = [], seen = new Set(), others = [];
  for (const catalog of require("../src/space/npc/governance/npcCatalogRegistry").listAllDoctrines()) {
    for (const doctrine of catalog.doctrines) {
      if (seen.has(doctrine.doctrineID) || !["miner", "mining_support"].includes(doctrine.role)) continue;
      seen.add(doctrine.doctrineID);
      const profile = data.getNpcProfile(catalogID(doctrine.doctrineID));
      const loadout = profile && data.getNpcLoadout(profile.loadoutID);
      if (!loadout) continue;
      const row = { doctrineID: doctrine.doctrineID, hull: doctrine.hullName, tier: doctrine.skillTier,
        shipTypeID: profile.shipTypeID, loadout };
      ((loadout.charges || []).some(charge => choice().isCrystal(charge.typeID)) ? rows : others).push(row);
    }
  }
  return { crystal: rows, others };
}

function offGrid() {
  return require("../src/services/mining/miningOffGridCycle").createMiningOffGridCycleService({
    buildMiningModuleSnapshot: require("../src/services/mining/miningDogma").buildMiningModuleSnapshot,
    resolveItemByTypeID: typeID => require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID),
    crystalForOre: choice(),
  });
}

test("F2b U3 every crystal-fit LU doctrine leaves no crystal module unable to mine any ore group", { skip }, t => {
  const { crystal } = crystalDoctrines();
  const service = offGrid(), crystals = choice();
  assert.ok(crystal.length >= 4, `crystal fits: ${crystal.map(row => row.doctrineID)}`);
  const matrix = [];
  for (const row of crystal) {
    const snapshots = service.buildOffGridModuleSnapshots({ shipTypeID: row.shipTypeID, modules: row.loadout.modules,
      charges: row.loadout.charges, resourceFamily: "ore" });
    const crystalModules = snapshots.filter(snapshot => typeof snapshot.crystalForOre === "function");
    assert.ok(crystalModules.length > 0, `${row.doctrineID}: its crystal modules are found`);
    const picks = {};
    for (const [group, ore] of Object.entries(ORES)) {
      const rock = { yieldTypeID: id(ore), yieldKind: "ore", remainingQuantity: 1 };
      for (const snapshot of crystalModules) {
        const loaded = snapshot.crystalForOre(rock.yieldTypeID);
        const charge = Number(loaded.chargeTypeID) || 0;
        assert.ok(charge === 0 || crystals.holdsOre(charge, rock.yieldTypeID),
          `${row.doctrineID} on ${ore}: loaded crystal ${charge} mines it, or none is loaded`);
        assert.ok(service.compatible(snapshot, rock), `${row.doctrineID}: a module can work ${ore}`);
        picks[group] = typeName(charge);
      }
    }
    matrix.push(`${row.hull} ${row.tier} ${row.doctrineID}: ${JSON.stringify(picks)}`);
  }
  t.diagnostic(matrix.join("\n"));
});

test("F2b U3 fits without a crystal (ice and gas included) build the same snapshots as before", { skip }, () => {
  const { others } = crystalDoctrines();
  const service = offGrid();
  assert.ok(others.length > 0);
  for (const row of others) {
    for (const family of ["ore", "ice", "gas"]) {
      const snapshots = service.buildOffGridModuleSnapshots({ shipTypeID: row.shipTypeID, modules: row.loadout.modules,
        charges: row.loadout.charges, resourceFamily: family });
      assert.equal(snapshots.some(snapshot => "crystalForOre" in snapshot), false, `${row.doctrineID} ${family}`);
    }
  }
});

// R6: a hull never idles while rocks of its trip's ores remain. On a belt of Simple then Coherent
// rocks it mines the Simple ones with its fit's crystal and, once they are gone, loads Coherent.
test("F2b R6 off grid a crystal module switches crystal when its ore group runs out and keeps mining", { skip }, () => {
  const { crystal } = crystalDoctrines();
  const row = crystal.find(entry => entry.hull === "Hulk") || crystal[0];
  const service = offGrid();
  const snapshots = service.buildOffGridModuleSnapshots({ shipTypeID: row.shipTypeID, modules: row.loadout.modules,
    charges: row.loadout.charges, resourceFamily: "ore" });
  const veldspar = id("Veldspar"), kernite = id("Kernite");
  const rock = (entityID, yieldTypeID, remainingQuantity) => ({ entityID, beltID: 1, yieldTypeID, yieldKind: "ore",
    unitVolume: Number(require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID(yieldTypeID).volume) || 1,
    remainingQuantity });
  const run = service.runOffGridMiningCycles({ snapshots, mineables: [rock(1, veldspar, 50), rock(2, kernite, 1_000_000)],
    capacityM3: 1_000_000, elapsedMs: 3_600_000, random: () => 0.5, randomInt: () => 50 });
  const byOre = Object.fromEntries(run.allocations.map(row => [row.yieldTypeID, row.transferredQuantity]));
  assert.equal(run.mineables.find(state => state.entityID === 1).remainingQuantity, 0, "the Simple rock is mined out first");
  assert.ok(byOre[kernite] > 0, `then Kernite is mined: ${JSON.stringify(byOre)}`);
  assert.notEqual(run.stopReason, "crystal");
});

test("F2b R6 a fit's Simple crystal still mines Simple rocks first on a mixed belt (Simple trips as today)", { skip }, () => {
  const { crystal } = crystalDoctrines();
  // b30.4: a competent fit is a crystal deep-core miner + a Strip Miner I that takes no crystal and mines any rock first;
  // this row is about crystal lasers, so use a fit whose every mining laser carries the crystal.
  const row = crystal.find(entry => entry.tier !== "competent");
  const service = offGrid();
  const snapshots = service.buildOffGridModuleSnapshots({ shipTypeID: row.shipTypeID, modules: row.loadout.modules,
    charges: row.loadout.charges, resourceFamily: "ore" });
  const veldspar = id("Veldspar"), kernite = id("Kernite");
  const run = service.runOffGridMiningCycles({ snapshots, capacityM3: 1_000_000, elapsedMs: 600_000,
    mineables: [{ entityID: 1, beltID: 1, yieldTypeID: kernite, yieldKind: "ore", unitVolume: 1.2, remainingQuantity: 1_000_000 },
      { entityID: 2, beltID: 1, yieldTypeID: veldspar, yieldKind: "ore", unitVolume: 0.1, remainingQuantity: 1_000_000 }],
    random: () => 0.5, randomInt: () => 50 });
  assert.deepEqual(run.allocations.map(row => row.yieldTypeID), [veldspar]);
});
