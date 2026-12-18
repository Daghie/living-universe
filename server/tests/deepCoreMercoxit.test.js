"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkReferenceData(), skip = linked.available ? false : linked.reason;

// Owner order 23 + item 34 (b30.4): LU faction AI miners mine Mercoxit only with a deep-core
// module; the entry tier (Venture) cannot, the three upper tiers carry one Modulated Deep Core Strip
// Miner II. Players, hired crews and player-corp pilots are unchanged (item 26). Design:
// internal-docs/reviewers/deep-ores/DESIGN-b30.3-deep-ores-mercoxit-20261122.md, ADDENDUM b30.4 (B8 rows).

const config = require("../src/config");
const id = name => require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName(name);
const GATE_FILE = require("path").join(__dirname, "../src/_secondary/deepCoreOreGate.js");
const gateModule = () => {
  assert.ok(require("fs").existsSync(GATE_FILE), "no deep-core ore gate (_secondary/deepCoreOreGate.js)");
  return require(GATE_FILE);
};
const gate = () => gateModule().getDeepCoreOreGate();
const MERCOXIT = 11396, VELDSPAR = 1230;
const MDCSM = "Modulated Deep Core Strip Miner II";

function withSwitch(t, value) {
  const before = config.livingEconomyDeepCoreMercoxitEnabled;
  t.after(() => { config.livingEconomyDeepCoreMercoxitEnabled = before; });
  config.livingEconomyDeepCoreMercoxitEnabled = value;
}

test("B8-1 only deep-core modules may mine Mercoxit; every mining module and drone may mine other ore", { skip }, () => {
  const g = gate();
  assert.equal(g.canMine(id(MDCSM), MERCOXIT), true);
  assert.equal(g.canMine(id("Modulated Deep Core Miner II"), MERCOXIT), true);
  assert.equal(g.canMine(id("Deep Core Mining Laser I"), MERCOXIT), true);
  for (const name of ["Strip Miner I", "Modulated Strip Miner II", "Miner I", "Miner II", "Mining Drone I", "Mining Drone II"]) {
    assert.equal(g.canMine(id(name), MERCOXIT), false, `${name} must not mine Mercoxit`);
    for (const ore of [VELDSPAR, id("Arkonor"), id("Bistot"), id("Spodumain")]) {
      assert.equal(g.canMine(id(name), ore), true, `${name} mines ore ${ore}`);
    }
  }
  assert.equal(g.canMine(id(MDCSM), VELDSPAR), true);
});

test("B8-1 the switch default is on; off lets every module mine Mercoxit (pre-b30.4)", { skip }, (t) => {
  assert.equal(require("../src/config/subsystemGates").isEnabled(gateModule().GATE), true);
  withSwitch(t, false);
  assert.equal(gate().mayMine(id("Strip Miner I"), MERCOXIT), true);
  assert.equal(gate().hullMayMine([id("Miner I")], MERCOXIT), true);
  config.livingEconomyDeepCoreMercoxitEnabled = true;
  assert.equal(gate().mayMine(id("Strip Miner I"), MERCOXIT), false);
});

// Every LU faction ore-miner fit on a barge or exhumer carries a deep-core module; Ventures none.
function factionOreMinerFits() {
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const fits = new Map();
  const add = fit => { if (fit && fit.role === "miner" && fit.miningProfile?.resourceFamily === "ore") fits.set(fit.doctrineID, fit); };
  for (const cell of lore.listCells().concat(lore.getAlternateCells())) add(lore.getDoctrine(cell.doctrineID));
  for (const fit of require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog").getMultiRoleMiningDoctrines()) add(fit);
  // Not the older Jita traffic fits (trafficDoctrineCatalog): their modules come from the real-fit
  // library authority, so they are left as they are and cannot mine Mercoxit (ADDENDUM b30.4 B3).
  return [...fits.values()];
}

test("B8-2 barge/exhumer ore fits carry one deep-core strip miner and stay legal; Venture fits carry none", { skip }, () => {
  const governance = require("../src/space/npc/governance/npcDoctrineGovernance");
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const fits = factionOreMinerFits();
  assert.ok(fits.length >= 15, `only ${fits.length} faction ore-miner fits found`);
  const rows = [];
  for (const fit of fits) {
    const groupID = Number(registry.resolveItemByTypeID(fit.shipTypeID)?.groupID);
    // By name, so the row reads the fits alone; B8-1 proves these are the modules that mine Mercoxit.
    const deepCore = fit.modules.filter(module => /Deep Core/.test(module.name));
    const count = deepCore.reduce((sum, module) => sum + (module.quantity || 1), 0);
    rows.push(`${fit.doctrineID}:${fit.hullName}:${count}`);
    if ([463, 543].includes(groupID)) {
      assert.equal(count, 1, `${fit.doctrineID} (${fit.hullName}) carries ${count} deep-core modules`);
      assert.equal(deepCore[0].name, MDCSM);
    } else {
      assert.equal(fit.hullName, "Venture", `${fit.doctrineID} flies an unexpected hull`);
      assert.equal(count, 0, `${fit.doctrineID} (Venture) must not mine Mercoxit`);
    }
    const verdict = governance.validateDoctrine(fit);
    assert.equal(verdict.success, true, `${fit.doctrineID}: ${verdict.errorMsg}`);
    if (fit.skillTier === "competent") {
      assert.equal(verdict.data.techTwoModuleCount, 1, `${fit.doctrineID} competent carries one T2 module`);
    }
    if (count > 0) {
      assert.ok(fit.pilotSkills.some(skill => skill.name === "Deep Core Mining" && skill.level >= 2),
        `${fit.doctrineID} pilot lacks Deep Core Mining`);
    }
  }
  assert.ok(rows.some(row => /competent/.test(row) && /Retriever|Procurer/.test(row)), rows.join(" "));
});

test("B8-6 Modulated Deep Core Strip Miner II is a faction good built by real invention, not the mineral shortcut", { skip }, () => {
  const goods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");
  const row = goods.find(good => good.typeID === 24305);
  assert.ok(row, "no production good for Modulated Deep Core Strip Miner II");
  assert.equal(row.name, MDCSM);
  assert.equal(row.factionRecipe.kind, "advanced");
  assert.equal(row.category, "mining_module");
  const industrySource = require("fs").readFileSync(require.resolve("../src/space/npc/ambientTraffic/livingEconomyIndustry"), "utf8");
  const foundation = industrySource.slice(industrySource.indexOf("FOUNDATION_ASSEMBLY_PRODUCT_TYPE_IDS = new Set(["),
    industrySource.indexOf("]);", industrySource.indexOf("FOUNDATION_ASSEMBLY_PRODUCT_TYPE_IDS = new Set([")));
  assert.equal(/\b24305\b/.test(foundation), false, "24305 must not take the mineral-basket shortcut");
  const definitions = require("../../_local/gameStore/data/industryBlueprints/data.json").blueprintDefinitions;
  const index = require("../src/_secondary/exoticMaterials/factionInvention").createInventionIndex({ definitions });
  const recipe = index.get(24305);
  assert.ok(recipe, "no invention recipe for 24305");
  assert.equal(recipe.sourceProductTypeID, id("Strip Miner I"), "invented from the Strip Miner I blueprint the factions hold");
  assert.deepEqual(recipe.datacores.map(core => core.typeID).sort(), [20413, 20424]);
  const authority = require("../src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority");
  for (const corporation of authority.listCorporations()) {
    assert.ok(corporation.blueprints.some(blueprint => blueprint.blueprintName === "Strip Miner I Blueprint"),
      `${corporation.corporationName} holds no Strip Miner I Blueprint`);
  }
  const stock = require("../src/_secondary/loreFleetStockTargets.json").items;
  assert.ok(stock.some(item => item.typeID === 24305 && item.targetQuantity > 0), "no lore stock target for the module");
});

// ---- on grid: the mining fleet tick over a hand-built scene (as crewShipOrdersTick.test.js) ----
const ops = require("../src/services/mining/miningNpcOperations");
const SYSTEM_ID = 30000140, NOW = 100000;

function onGrid(t, { modules, rocks, source = "livingUniverse" }) {
  const calls = [];
  const ship = {
    itemID: 101, kind: "ship", nativeNpc: true, typeID: 17478, systemID: SYSTEM_ID, bubbleID: 1, radius: 0,
    mode: "STOP", position: { x: 0, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 },
    fittedItems: modules.map((name, index) => ({ itemID: 1010 + index, typeID: id(name), effectID: 1,
      flagID: 27 + index, moduleState: { online: true } })),
    activeModuleEffects: new Map(), targets: [],
  };
  const rockEntities = rocks.map(([itemID, x]) => ({ itemID, kind: "asteroid", typeID: VELDSPAR, systemID: SYSTEM_ID,
    bubbleID: 1, radius: 100, position: { x, y: 0, z: 0 } }));
  const byID = new Map([ship, ...rockEntities].map(entity => [entity.itemID, entity]));
  const states = new Map(rocks.map(([itemID, , yieldTypeID]) => [itemID,
    { entityID: itemID, remainingQuantity: 5000, yieldKind: "ore", yieldTypeID }]));
  const scene = {
    systemID: SYSTEM_ID, staticEntities: rockEntities, dynamicEntities: new Map([[ship.itemID, ship]]),
    _miningRuntimeState: { byEntityID: states, persistedByEntityID: {} },
    getEntityByID: entityID => byID.get(entityID) || null,
    getDynamicEntities: () => [ship],
    getCurrentSimTimeMs: () => NOW,
    getBubbleScopedStaticEntitiesForPosition: () => rockEntities,
    getTargetsForEntity: entity => entity.targets,
    finalizeTargetLock: (entity, target) => { entity.targets = [target.itemID]; return { success: true }; },
    gotoDynamicEntityPoint: () => true, stopShipEntity: () => true, followShipEntity: () => true, orbitShipEntity: () => true,
    activateGenericModule: (session, moduleItem, effectName, options) => {
      calls.push(["activate", moduleItem.typeID, options.targetID]);
      byID.get(session.entityID).activeModuleEffects.set(moduleItem.itemID, { moduleID: moduleItem.itemID, targetID: options.targetID });
      return { success: true };
    },
    deactivateGenericModule: (session, moduleID) => {
      calls.push(["deactivate", moduleID]);
      byID.get(session.entityID).activeModuleEffects.delete(moduleID);
      return { success: true };
    },
  };
  const hooks = {
    buildNpcPseudoSession: entity => ({ entityID: entity.itemID }),
    findMiningEffectRecordForModule: () => ({ name: "miningLaser" }),
    buildEntityMiningSnapshot: () => ({ family: "ore", maxRangeMeters: 20000 }),
    getSurfaceDistance: (a, b) => Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z),
  };
  const fleet = ops._testing.createMiningFleetRecord({ scene, systemID: SYSTEM_ID, operatorKind: "test", operatorID: "deep-core",
    minerEntityIDs: [ship.itemID], originAnchor: { position: { x: 0, y: 0, z: 5000000 } } });
  t.after(() => ops._testing.miningFleetStateByID.delete(fleet.fleetID));
  fleet.source = source;
  fleet.state = "mining";
  fleet.nextThinkAtMs = 0;
  ops._testing.tickMiningFleet(scene, fleet, NOW + 5000, hooks);
  return { fleet, calls, assigned: fleet.assignedAsteroidIDsByMinerID[ship.itemID] };
}

test("B8-3 an LU hull without a deep-core module passes a nearer Mercoxit rock for ordinary ore", { skip }, (t) => {
  const run = onGrid(t, { modules: ["Strip Miner I", "Strip Miner I"], rocks: [[201, 2000, MERCOXIT], [202, 9000, VELDSPAR]] });
  assert.equal(run.assigned, 202, "the Strip Miner I hull took the Mercoxit rock");
  assert.ok(run.calls.every(call => call[0] !== "activate" || call[2] === 202));
});

test("B8-3 an LU hull with only Mercoxit in reach and no deep-core module takes no rock", { skip }, (t) => {
  const run = onGrid(t, { modules: ["Strip Miner I", "Strip Miner I"], rocks: [[201, 2000, MERCOXIT]] });
  assert.equal(run.assigned, undefined);
  assert.equal(run.calls.some(call => call[0] === "activate"), false);
});

test("B8-3 a competent hull on Mercoxit cycles only its deep-core strip miner", { skip }, (t) => {
  const run = onGrid(t, { modules: [MDCSM, "Strip Miner I"], rocks: [[201, 2000, MERCOXIT]] });
  assert.equal(run.assigned, 201);
  assert.deepEqual(run.calls.filter(call => call[0] === "activate"), [["activate", id(MDCSM), 201]]);
});

test("B8-3 on ordinary ore both modules of a competent hull cycle", { skip }, (t) => {
  const run = onGrid(t, { modules: [MDCSM, "Strip Miner I"], rocks: [[202, 2000, VELDSPAR]] });
  assert.deepEqual(run.calls.filter(call => call[0] === "activate").map(call => call[1]).sort(),
    [id(MDCSM), id("Strip Miner I")].sort());
});

test("B8-3 a fleet that is not an LU faction fleet keeps the stock rule (players, hired crews)", { skip }, (t) => {
  const run = onGrid(t, { source: "industrialHireling", modules: ["Strip Miner I", "Strip Miner I"],
    rocks: [[201, 2000, MERCOXIT], [202, 9000, VELDSPAR]] });
  assert.equal(run.assigned, 201);
});

test("B8-7 switch off: an LU Strip Miner I hull takes Mercoxit as before b30.4", { skip }, (t) => {
  withSwitch(t, false);
  const run = onGrid(t, { modules: ["Strip Miner I", "Strip Miner I"], rocks: [[201, 2000, MERCOXIT], [202, 9000, VELDSPAR]] });
  assert.equal(run.assigned, 201);
});

// ---- off grid: the cycle service the Living Universe builds for its faction pilots ----
function offGridRun(t, { gated, moduleName, oreTypeID = MERCOXIT }) {
  const { createMiningOffGridCycleService } = require("../src/services/mining/miningOffGridCycle");
  const service = createMiningOffGridCycleService({
    buildMiningModuleSnapshot: () => null,
    ...(gated ? { oreGate: (moduleTypeID, ore) => gate().mayMine(moduleTypeID, ore) } : {}),
  });
  return service.runOffGridMiningCycles({
    snapshots: [{ family: "ore", moduleID: 1, moduleTypeID: id(moduleName), miningAmountM3: 100, durationMs: 60_000, chargeTypeID: 0 }],
    mineables: [{ entityID: 501, beltID: 1, yieldTypeID: oreTypeID, yieldKind: "ore", unitVolume: 40, remainingQuantity: 1000 }],
    capacityM3: 100000, elapsedMs: 600_000,
  });
}
const mined = run => Object.values(run.transferredByTypeID).reduce((sum, quantity) => sum + quantity, 0);

test("B8-4 off grid: a faction Strip Miner I mines no Mercoxit; a deep-core strip miner does", { skip }, (t) => {
  assert.equal(mined(offGridRun(t, { gated: true, moduleName: "Strip Miner I" })), 0);
  assert.ok(mined(offGridRun(t, { gated: true, moduleName: MDCSM })) > 0);
  assert.ok(mined(offGridRun(t, { gated: true, moduleName: "Strip Miner I", oreTypeID: VELDSPAR })) > 0);
});

test("B8-4 off grid: missions keep the ungated service; a player corporation's own service passes the gate", { skip }, (t) => {
  // Missions build their own service without a gate, so their Strip Miner I still mines Mercoxit.
  assert.ok(mined(offGridRun(t, { gated: false, moduleName: "Strip Miner I" })) > 0);
  // r2 section 4: the corp's buildIdleMining service is no longer ungated.
  const source = require("fs").readFileSync(require("path").join(__dirname,
    "../src/_secondary/playerCorporations/wiring.js"), "utf8");
  assert.match(source, /oreGate:[^]*deepCoreOreGate[^]*mayMine/, "the corp service passes the deep-core gate");
  assert.match(source, /crystalForOre:[^]*miningCrystalForOre/, "and the same-grade crystal chooser");
});

test("B8-4 the faction off-grid service passes the gate", { skip }, () => {
  const source = require("fs").readFileSync(require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime"), "utf8");
  const start = source.indexOf("miningOffGridCycleService = createMiningOffGridCycleService({");
  assert.ok(start > 0);
  assert.match(source.slice(start, source.indexOf("});", start)), /oreGate:[^]*deepCoreOreGate/);
});

// ---- mission claim: a wing that cannot mine the ore is refused, so the next miner is asked ----
test("B8-5 a Mercoxit order goes past an entry wing and to a competent wing", { skip }, (t) => {
  const runtimeModule = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const runtime = runtimeModule.createLivingUniverseRuntime();
  const install = (doctrineID) => {
    const actor = { actorID: "deep-core-actor", flightID: "deep-core-flight", role: "miner",
      profileID: catalog.getLoreProfileID(doctrineID), currentSystemID: 30000140, liveEntityID: 0, doctrineID,
      // a real actor carries its hull; the gate reads the resolved fit of that hull
      shipTypeID: require("../src/space/npc/npcData").getNpcProfile(catalog.getLoreProfileID(doctrineID)).shipTypeID };
    const flight = { flightID: "deep-core-flight", family: "miner", actorIDs: [actor.actorID], routeID: "mining_maurasi",
      currentSystemID: 30000140, currentNodeIndex: 0, direction: 1, phase: "docked", materialized: false, missionID: null,
      miningManifest: null, nextTransitionAtMs: 10_000_000 };
    runtime._testing.setRuntimeStateForTest({ schemaVersion: 1, actors: { [actor.actorID]: actor },
      flights: { [flight.flightID]: flight }, encounters: {}, createdAtMs: 1, metrics: { completedTrips: 0 } }, 1);
    return flight;
  };
  const entry = install("lore_ore_miner_ore_miner_entry_venture_v1");
  assert.equal(runtime.missions.claimMinerFlightForMission(entry.flightID, "merc-1", MERCOXIT).errorMsg,
    "MINER_FIT_CANNOT_MINE_ORE");
  assert.equal(runtime.missions.claimMinerFlightForMission(entry.flightID, "veld-1", VELDSPAR).success, true);
  const competent = install("lore_ore_miner_ore_miner_competent_retriever_v1");
  assert.equal(runtime.missions.claimMinerFlightForMission(competent.flightID, "merc-2", MERCOXIT).success, true);
  withSwitch(t, false);
  const again = install("lore_ore_miner_ore_miner_entry_venture_v1");
  assert.equal(runtime.missions.claimMinerFlightForMission(again.flightID, "merc-3", MERCOXIT).success, true);
});

// ---- R15 N2: the gate changes nothing but Mercoxit ----
test("N2 census: over every asteroid, moon, ice and gas type and every LU mining module and drone, only Mercoxit x non-deep-core is refused", { skip }, (t) => {
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const fits = [];
  for (const cell of lore.listCells().concat(lore.getAlternateCells())) fits.push(lore.getDoctrine(cell.doctrineID));
  fits.push(...require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog").getMultiRoleMiningDoctrines());
  fits.push(...require("../src/space/npc/governance/trafficDoctrineCatalog").getTrafficDoctrines());
  fits.push(...require("../src/space/npc/governance/industrialCrewDoctrineCatalog").getIndustrialCrewDoctrines());
  const gear = new Map();
  for (const fit of fits.filter(Boolean)) {
    for (const item of [...(fit.modules || []), ...(fit.droneBay || [])]) {
      const type = registry.resolveItemByTypeID(item.typeID);
      if (!type) continue;
      const kind = [465].includes(type.groupID) || /Upgrade|Survey|Burst|Optimization/.test(type.name) ? null
        : /Ice Harvest/.test(type.name) ? "ice"
          : /Gas Cloud|Gas Harvest/.test(type.name) ? "gas"
            : /(?:^| )(?:Miner|Strip Miner|Mining Laser) |Miner (?:I|II)$|Mining Drone|Excavator/.test(type.name) &&
              !/Upgrade|Survey|Burst|Optimization/.test(type.name) ? "ore" : null;
      if (kind) gear.set(type.typeID, { name: type.name, kind });
    }
  }
  const rocks = registry.listItemTypes().filter(type => type && type.published !== false &&
    (Number(type.categoryID) === 25 || Number(type.groupID) === 711));
  const rockKind = type => Number(type.groupID) === 465 ? "ice" : Number(type.groupID) === 711 ? "gas" : "ore";
  const refused = [];
  let pairs = 0;
  for (const rock of rocks) {
    for (const [moduleTypeID, module] of gear) {
      if (module.kind !== rockKind(rock)) continue;
      pairs += 1;
      if (!gate().canMine(moduleTypeID, rock.typeID)) refused.push(`${module.name} x ${rock.name}`);
    }
  }
  // The SDE decides which rocks need Deep Core Mining (Mercoxit and its grades, and any relative such as
  // Zuthrine); the census proves the gate refuses exactly those rocks, and only to non-deep-core modules.
  const deepSkill = id("Deep Core Mining");
  const isDeepRock = name => rocks.some(rock => rock.name === name && gate().requiredSkills(rock.typeID).includes(deepSkill));
  const unexpected = refused.filter(pair => !isDeepRock(pair.split(" x ")[1]) || /Deep Core/.test(pair.split(" x ")[0]));
  const deepRocks = rocks.filter(rock => gate().requiredSkills(rock.typeID).includes(deepSkill));
  const mercoxitGrades = rocks.filter(rock => /Mercoxit/.test(rock.name)).length;
  t.diagnostic(JSON.stringify({ modulesAndDrones: gear.size, rockTypes: rocks.length, pairs, refused: refused.length,
    kinds: [...gear.values()].reduce((all, m) => ({ ...all, [m.kind]: (all[m.kind] || 0) + 1 }), {}),
    deepCoreRocksNotNamedMercoxit: deepRocks.filter(rock => !/Mercoxit/.test(rock.name)).map(rock => rock.name) }));
  assert.ok(gear.size >= 10 && rocks.length >= 50 && pairs > 500, "census too small to mean anything");
  assert.deepEqual(unexpected, [], "the gate refuses something other than a Deep Core Mining rock to a non-deep-core module");
  const nonDeepOre = [...gear.values()].filter(m => m.kind === "ore" && !/Deep Core/.test(m.name)).length;
  assert.equal(refused.length, deepRocks.length * nonDeepOre, "every Deep Core Mining rock is refused to every non-deep-core ore module");
  assert.ok(mercoxitGrades >= 3 && deepRocks.length >= mercoxitGrades, "every Mercoxit grade needs Deep Core Mining");
});

// ---- R15 N3: the exact fits by item name, CPU/PG inside the hull, derived skills ----
const DC = "Modulated Deep Core Strip Miner II";
const FIT_TABLE = {
  lore_ore_miner_ore_miner_entry_venture_v1: { mining: { "Miner I": 2 } },
  lore_ore_miner_lowsec_entry_venture_v1: { mining: { "Miner I": 2 } },
  lore_ore_miner_ore_miner_competent_retriever_v1: { mining: { [DC]: 1, "Strip Miner I": 1 }, cpu: "293.0/325", pg: "47.0/103.75", band: "veteran" },
  lore_ore_miner_lowsec_competent_procurer_v1: { mining: { [DC]: 1, "Strip Miner I": 1 }, cpu: "275.1/387.5", pg: "47.0/118.13", band: "veteran" },
  lore_ore_miner_ore_miner_experienced_covetor_v1: { mining: { [DC]: 1, "Modulated Strip Miner II": 1 }, cpu: "281.0/330", pg: "50.5/87.5" },
  lore_ore_miner_ore_miner_specialist_hulk_v1: { mining: { [DC]: 1, "Modulated Strip Miner II": 1 }, cpu: "361.2/387.5", pg: "62.5/137.5" },
  lore_ore_miner_lowsec_experienced_covetor_v1: { mining: { [DC]: 1, "Modulated Strip Miner II": 1 }, cpu: "297.5/300", pg: "49.5/92.75" },
  lore_ore_miner_lowsec_specialist_skiff_v1: { mining: { [DC]: 1, "Modulated Strip Miner II": 1 }, cpu: "345.8/387.5", pg: "160.0/233.2" },
  lu_miner_entry_ore_v1: { mining: { "Miner I": 2 } },
  lu_miner_competent_ore_v1: { mining: { [DC]: 1, "Strip Miner I": 1 }, cpu: "240.6/325", pg: "66.0/103.75" },
  lu_miner_experienced_ore_v1: { mining: { [DC]: 1, "Modulated Strip Miner II": 1 }, cpu: "312.0/387.5", pg: "72.0/220" },
  lu_miner_specialist_ore_v2: { mining: { [DC]: 1, "Modulated Strip Miner II": 1 }, cpu: "312.0/387.5", pg: "72.0/137.5" },
  lu_miner_specialist_ore_v1: { mining: { [DC]: 1, "Modulated Strip Miner II": 1 }, cpu: "312.0/387.5", pg: "72.0/137.5" },
};
// Jita traffic barge/exhumer ore fits take their modules from the real-fit library authority
// (trafficDoctrineCatalog resolveRealFitModules); they are not changed and cannot mine Mercoxit.
const JITA_EXCEPTIONS = ["jita_miner_elite_retriever_v1", "jita_miner_corporate_retriever_v2",
  "jita_miner_lowsec_skiff_v2", "jita_miner_elite_hulk_v2"];
const miningByName = fit => Object.fromEntries(fit.modules
  .filter(module => /(?:^| )(?:Miner|Strip Miner)(?: |$)|Miner (?:I|II)$/.test(module.name))
  .map(module => [module.name, module.quantity || 1]));

test("N3 every changed fit flies the exact named mining modules, fits CPU/PG and derives the deep-core skills", { skip }, () => {
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const mr = require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog").getMultiRoleMiningDoctrines();
  const governance = require("../src/space/npc/governance/npcDoctrineGovernance");
  const byID = id => lore.getDoctrine(id) || mr.find(fit => fit.doctrineID === id);
  for (const [doctrineID, want] of Object.entries(FIT_TABLE)) {
    const fit = byID(doctrineID);
    assert.ok(fit, doctrineID);
    assert.deepEqual(miningByName(fit), want.mining, `${doctrineID} mining modules`);
    const verdict = governance.validateDoctrine(fit);
    assert.equal(verdict.success, true, `${doctrineID}: ${verdict.errorMsg}`);
    const r = verdict.data.resourceState;
    if (want.cpu) assert.equal(`${r.cpuLoad.toFixed(1)}/${r.cpuOutput}`, want.cpu, `${doctrineID} CPU`);
    if (want.pg) assert.equal(`${r.powerLoad.toFixed(1)}/${r.powerOutput}`, want.pg, `${doctrineID} PG`);
    if (want.band) assert.equal(fit.equipmentBand, want.band, `${doctrineID} band`);
    const skill = name => fit.pilotSkills.find(entry => entry.name === name)?.level || 0;
    if (want.mining[DC]) {
      assert.deepEqual([skill("Mining"), skill("Astrogeology"), skill("Deep Core Mining")], [5, 5, 4], `${doctrineID} skills`);
    } else {
      assert.equal(skill("Deep Core Mining"), 0, `${doctrineID}: entry pilots do not train Deep Core Mining`);
    }
  }
  // The ore alternates of the ice primaries follow the same names.
  for (const cell of lore.getAlternateCells().filter(cell => cell.resourceFamily === "ore" && cell.role === "miner")) {
    const fit = lore.getDoctrine(cell.doctrineID);
    const want = cell.tier === "entry" ? { "Strip Miner I": 2 }
      : cell.tier === "competent" ? { [DC]: 1, "Strip Miner I": 1 } : { [DC]: 1, "Modulated Strip Miner II": 1 };
    if (fit.hullName === "Venture") continue;
    assert.deepEqual(miningByName(fit), want, cell.doctrineID);
  }
  const traffic = require("../src/space/npc/governance/trafficDoctrineCatalog").getTrafficDoctrines();
  for (const doctrineID of JITA_EXCEPTIONS) {
    const fit = traffic.find(entry => entry.doctrineID === doctrineID);
    assert.ok(fit, `${doctrineID} still exists (else drop it from the exception list)`);
    assert.equal(Object.keys(miningByName(fit)).some(name => /Deep Core/.test(name)), false, doctrineID);
  }
  const unlisted = traffic.filter(fit => fit.role === "miner" && fit.miningProfile?.resourceFamily === "ore" &&
    fit.hullName !== "Venture" && !JITA_EXCEPTIONS.includes(fit.doctrineID)).map(fit => fit.doctrineID);
  assert.deepEqual(unlisted, [], "a barge/exhumer traffic ore fit that is neither changed nor a listed exception");
});

// N1 (blocker): a miner issued with the pre-b30.4 mining modules must still depart after the doctrine
// changes (no grounding at the first boot); only mining modules/crystals may differ.
test("N1 a hull issued with the old mining fit may depart when the doctrine now wants a deep-core module", { skip }, () => {
  const root = "../src/space/npc/ambientTraffic/";
  const hull = id("Retriever"), stripI = id("Strip Miner I"), dcm = id(MDCSM);
  const crystal = id("Simple Asteroid Mining Crystal Type A I"), tank = id("Damage Control I");
  const oldItems = [{ typeID: hull, quantity: 1 }, { typeID: stripI, quantity: 2 }, { typeID: tank, quantity: 1 }];
  const newItems = [{ typeID: hull, quantity: 1 }, { typeID: dcm, quantity: 1 }, { typeID: stripI, quantity: 1 },
    { typeID: crystal, quantity: 1 }, { typeID: tank, quantity: 1 }];
  const rows = new Map();
  const stock = require(root + "livingDeploymentStock").createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { rows.set(key, structuredClone(row)); return true; }, now: () => 100,
  });
  const actor = { actorID: "old-miner", corporationID: 42, factionID: 500011, homeStationID: 10,
    doctrineID: "d", role: "miner", skillTier: "competent", shipTypeID: hull, fitItems: oldItems };
  const supply = require(root + "livingDeploymentSupply").createDeploymentSupply({
    getLedger: () => ({ deployments: stock }), resolveFit: pilot => ({ items: pilot.fitItems }),
    getSkillTier: () => "competent", markActorDirty() {}, requestSupply() {},
  });
  stock.credit({ corporationID: 42, stationID: 10, token: "old-fit", items: oldItems });
  assert.equal(supply.draw(actor, hull, { nowMs: 100 }), "drawn");
  assert.equal(supply.canDepart([actor]), true, "issued with the old fit, old fit resolved");
  actor.fitItems = newItems;
  assert.equal(supply.canDepart([actor]), true, "grace: old mining fit departs after the doctrine moved to deep-core");
  actor.fitItems = [...newItems.filter(i => i.typeID !== tank), { typeID: id("Damage Control II"), quantity: 1 }];
  assert.equal(supply.canDepart([actor]), false, "a difference outside mining modules still grounds the hull");
  actor.fitItems = [{ typeID: hull, quantity: 1 }, { typeID: tank, quantity: 1 }];
  assert.equal(supply.canDepart([actor]), false, "a fit without any mining module is not the old mining fit");
  // Every mining module the fits use, old and new, is classified as mining (R18 R1).
  const groupOf = typeID => require("../src/modApi").itemTypeRegistry.resolveItemByTypeID(typeID)?.groupID;
  const { MINING_GROUP_IDS } = require("../src/_secondary/deploymentLegacyMiningFit");
  for (const name of [MDCSM, "Strip Miner I", "Modulated Strip Miner II", "Miner I"]) {
    assert.ok(MINING_GROUP_IDS.has(Number(groupOf(id(name)))), `${name} group ${groupOf(id(name))} is a mining group`);
  }
  // Top tier: issued 2x Modulated Strip Miner II, doctrine now MDCSM II + MSM II.
  const msm = id("Modulated Strip Miner II"), crystalII = id("Simple Asteroid Mining Crystal Type A II");
  const topHull = id("Hulk");
  const topOld = [{ typeID: topHull, quantity: 1 }, { typeID: msm, quantity: 2 }, { typeID: crystalII, quantity: 1 },
    { typeID: tank, quantity: 1 }];
  const topNew = [{ typeID: topHull, quantity: 1 }, { typeID: dcm, quantity: 1 }, { typeID: msm, quantity: 1 },
    { typeID: crystalII, quantity: 1 }, { typeID: tank, quantity: 1 }];
  const top = { ...actor, actorID: "old-top", shipTypeID: topHull, fitItems: topOld };
  stock.credit({ corporationID: 42, stationID: 10, token: "old-top", items: topOld });
  assert.equal(supply.draw(top, topHull, { nowMs: 100 }), "drawn");
  top.fitItems = topNew;
  assert.equal(supply.canDepart([top]), true, "top tier: old 2x Modulated Strip Miner II departs under the new doctrine");
});

// M1: the gate fails open on a module it does not know; only a known module can refuse.
test("M1 an unknown module (id 0 or no skill data) is not judged; a known one still refuses Mercoxit", { skip }, (t) => {
  withSwitch(t, true);
  const g = gate();
  for (const ore of [MERCOXIT, VELDSPAR]) {
    assert.equal(g.mayMine(0, ore), true, `module 0 on ${ore}`);
    assert.equal(g.mayMine(999999999, ore), true, `unknown type on ${ore}`);
  }
  assert.equal(g.mayMine(id("Strip Miner I"), MERCOXIT), false);
  assert.equal(g.mayMine(id("Strip Miner I"), VELDSPAR), true);
  assert.equal(g.hullMayMine([0], MERCOXIT), true);
  // Non-mining items (any skill data, or none) do not make a Strip-Miner-I hull mine Mercoxit.
  assert.equal(g.hullMayMine([id("Strip Miner I"), id("1MN Afterburner I"), id("Hobgoblin I"), 0], MERCOXIT), false);
  assert.equal(g.hullMayMine([id(MDCSM), id("Strip Miner I"), id("1MN Afterburner I")], MERCOXIT), true);
});

// M2 (coord decision; r2): five deep-core strip miners per faction, once; a second boot grants nothing.
test("M2 five Modulated Deep Core Strip Miner II per faction at first boot; a restart and a second boot grant nothing", { skip }, () => {
  const { memoryLedger, factions } = require("./helpers/startingSalvage");
  const ledger = memoryLedger();
  const typeID = id(MDCSM);
  const owner = factions[0];
  const other = factions.find(row => row.factionID !== owner.factionID);
  const mk = (row, name, station) => ({ actorID: name, role: "miner", corporationID: row.corporationID, homeStationID: station });
  const actors = [mk(owner, "a1", 60012571), mk(owner, "a2", 60012568), mk(other, "b1", 60000004),
    { ...mk(owner, "hauler", 1), role: "hauler" }];
  const run = pool => require("../src/_secondary/factionStartingDeepCore").createFactionStartingDeepCore({
    resources: pool, resolveFit: () => ({ items: [{ typeID, quantity: 1 }] }), moduleTypeID: () => typeID,
    getEmployer: corpID => require("../src/space/npc/ambientTraffic/factionProductionOwners").getEmployer(corpID),
    seedBlueprints: null, resolveBpoStation: () => null,
  }).initialize(actors, 1000);
  assert.equal(run(ledger.pool).deepCoreGranted, 2);
  assert.equal(ledger.pool.available(owner.factionID, typeID), 5, "five modules for the faction");
  assert.equal(ledger.pool.available(owner.factionID, typeID, 60012568), 5, "at the lowest miner base");
  assert.equal(ledger.pool.available(other.factionID, typeID), 5);
  assert.equal(run(ledger.pool).deepCoreGranted, 0, "second boot grants nothing");
  assert.equal(ledger.pool.available(owner.factionID, typeID), 5);
  assert.equal(run(ledger.restart()).deepCoreGranted, 0, "after a restart the marker holds");
});

// R18 R2: a saved pilot keeps its old civilian band; the real resolver must still resolve the veteran-band doctrine.
test("N1 the real fit resolver resolves a competent doctrine for a pilot saved with the civilian band", { skip }, () => {
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const doctrine = lore.getDoctrine("lore_ore_miner_ore_miner_competent_retriever_v1");
  assert.equal(doctrine.equipmentBand, "veteran");
  const npcData = { getNpcProfile: () => ({ shipTypeID: id("Retriever"), loadoutID: "l" }),
    getNpcLoadout: () => ({ ...doctrine, governance: doctrine }) };
  const resolve = require("../src/space/npc/ambientTraffic/livingDeploymentFits")
    .createDeploymentFitResolver(npcData, null, { readRevision: null });
  const actor = { profileID: "p", shipTypeID: id("Retriever"), doctrineID: doctrine.doctrineID, role: doctrine.role,
    equipmentBand: "civilian", pilotSkills: doctrine.pilotSkills };
  const fit = resolve(actor);
  assert.ok(fit, "civilian-band actor with the veteran-band doctrine resolves a fit");
  assert.ok(fit.items.some(item => item.typeID === id(MDCSM)), "the fit carries the deep-core module");
});

// Q1 (coord decision): the deep-core module is built from the same bill as the Modulated Strip Miner II.
test("Q1 good 24305 funded minerals are within 10 % of Modulated Strip Miner II (17912)", () => {
  const goods = JSON.parse(require("fs").readFileSync(require("path").join(__dirname,
    "../src/space/npc/ambientTraffic/factionProductionGoods.json"), "utf8"));
  const row = typeID => goods.find(good => good.typeID === typeID);
  const like = row(17912), deep = row(24305);
  assert.ok(like && deep, "both goods exist");
  assert.equal(deep.factionRecipe.kind, "advanced");
  assert.equal(deep.factionRecipe.fundedMaterials.length, like.factionRecipe.fundedMaterials.length);
  for (const want of like.factionRecipe.fundedMaterials) {
    const got = deep.factionRecipe.fundedMaterials.find(mat => mat.typeID === want.typeID);
    assert.ok(got, `mineral ${want.typeName} present`);
    assert.ok(Math.abs(got.quantityPerRun - want.quantityPerRun) <= 0.1 * want.quantityPerRun,
      `${want.typeName}: ${got.quantityPerRun} vs ${want.quantityPerRun}`);
  }
});

// M4 (R18): the band move civilian -> veteran on the two competent lore doctrines moves no tier,
// role or cell: the band is read by the fit validator and the spawn copy, population and assignment
// use skillTier (pilotTierDistribution.js says so). Partial proof: the doctrine rows themselves.
test("M4 the competent lore miner doctrines keep role, skill tier and cell while the band moves to veteran", { skip }, () => {
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  for (const doctrineID of ["lore_ore_miner_ore_miner_competent_retriever_v1", "lore_ore_miner_lowsec_competent_procurer_v1"]) {
    const doctrine = lore.getDoctrine(doctrineID);
    assert.equal(doctrine.equipmentBand, "veteran", doctrineID);
    assert.equal(doctrine.skillTier, "competent", `${doctrineID} skill tier unchanged`);
    assert.equal(doctrine.role, "miner", `${doctrineID} role unchanged`);
    assert.ok(lore.listCells().some(cell => cell.doctrineID === doctrineID), `${doctrineID} still a population cell`);
  }
});

// N5 (R15): a refused Mercoxit order is quiet and leaves the wing and the order untouched.
test("N5 a refused Mercoxit claim logs no warning, claims nothing and leaves the wing free for another order", { skip }, (t) => {
  withSwitch(t, true);
  const log = require("../src/utils/logger");
  const warns = [];
  for (const level of ["warn", "error"]) t.mock.method(log, level, (...args) => { warns.push(args.join(" ")); });
  const runtimeModule = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const runtime = runtimeModule.createLivingUniverseRuntime();
  const doctrineID = "lore_ore_miner_ore_miner_entry_venture_v1";
  const actor = { actorID: "n5-actor", flightID: "n5-flight", role: "miner", doctrineID,
    profileID: catalog.getLoreProfileID(doctrineID), currentSystemID: 30000140, liveEntityID: 0,
    shipTypeID: require("../src/space/npc/npcData").getNpcProfile(catalog.getLoreProfileID(doctrineID)).shipTypeID };
  const flight = { flightID: "n5-flight", family: "miner", actorIDs: [actor.actorID], routeID: "mining_maurasi",
    currentSystemID: 30000140, currentNodeIndex: 0, direction: 1, phase: "docked", materialized: false, missionID: null,
    miningManifest: null, nextTransitionAtMs: 10_000_000 };
  runtime._testing.setRuntimeStateForTest({ schemaVersion: 1, actors: { [actor.actorID]: actor },
    flights: { [flight.flightID]: flight }, encounters: {}, createdAtMs: 1, metrics: { completedTrips: 0 } }, 1);
  warns.length = 0; // runtime set-up logs its own route-validation lines; only the claims are judged
  for (let pass = 0; pass < 20; pass += 1) {
    assert.equal(runtime.missions.claimMinerFlightForMission(flight.flightID, "n5-merc", MERCOXIT).errorMsg,
      "MINER_FIT_CANNOT_MINE_ORE");
  }
  assert.deepEqual(warns, [], "twenty refusals, no warning or error line");
  assert.equal(flight.missionID, null, "a refused claim does not take the wing");
  assert.equal(runtime.missions.claimMinerFlightForMission(flight.flightID, "n5-veld", VELDSPAR).success, true,
    "the same wing is still offered ordinary ore");
});

// N5 perf: after warm-up the gate answers from caches (no SDE attribute read per call), ON costs about OFF.
test("N5 perf: ordinary-ore checks read no SDE data after warm-up; gate ON vs OFF cost is printed", { skip }, (t) => {
  const { createDeepCoreOreGate } = gateModule();
  let reads = 0, enabled = true;
  const api = require("../src/modApi");
  const gateUnderTest = createDeepCoreOreGate({ isEnabled: () => enabled,
    attribute: (typeID, name) => (reads += 1, api.liveFittingState.getTypeAttributeValue(typeID, name)) });
  const modules = [id("Strip Miner I"), id(MDCSM), id("Modulated Strip Miner II"), id("Miner I")];
  const run = () => { let allowed = 0; for (let i = 0; i < 100000; i += 1) {
    if (gateUnderTest.mayMine(modules[i % 4], VELDSPAR)) allowed += 1;
    if (gateUnderTest.hullMayMine(modules, VELDSPAR)) allowed += 1; } return allowed; };
  run(); // warm-up
  const warm = reads;
  const onStart = process.hrtime.bigint(); const onAllowed = run(); const onMs = Number(process.hrtime.bigint() - onStart) / 1e6;
  assert.equal(reads, warm, "no further attribute reads for ordinary ore once warm");
  enabled = false;
  const offStart = process.hrtime.bigint(); const offAllowed = run(); const offMs = Number(process.hrtime.bigint() - offStart) / 1e6;
  assert.equal(onAllowed, offAllowed, "ordinary ore is allowed identically ON and OFF");
  t.diagnostic(`N5_PERF ${JSON.stringify({ calls: 200000, onMs: +onMs.toFixed(1), offMs: +offMs.toFixed(1), attributeReadsAfterWarmup: 0 })}`);
});

// ---- mutation rows (R15 lanes): the rows above must go red when the behaviour is broken ----
// Each test re-runs a protected scenario with the named mutation applied and asserts that the protected
// expectation no longer holds, i.e. the row that asserts it would fail.
test("MUT-1 gate forced always-true: the on-grid, off-grid and claim rows would fail", { skip }, (t) => {
  const g = gate();
  const onlyMercoxit = () => onGrid(t, { modules: ["Strip Miner I", "Strip Miner I"], rocks: [[201, 2000, MERCOXIT]] });
  assert.equal(onlyMercoxit().assigned, undefined, "unmutated gate: no rock (B8-3 expectation)");
  assert.equal(mined(offGridRun(t, { gated: true, moduleName: "Strip Miner I" })), 0, "unmutated: no Mercoxit off grid");
  t.mock.method(g, "hullMayMine", () => true);
  t.mock.method(g, "mayMine", () => true);
  t.mock.method(g, "isGatedOre", () => false);
  assert.equal(onlyMercoxit().assigned, 201, "mutated gate: the Strip Miner I hull takes Mercoxit, so row B8-3 (no rock) goes red");
  assert.ok(mined(offGridRun(t, { gated: true, moduleName: "Strip Miner I" })) > 0,
    "mutated gate: Mercoxit is mined off grid by a Strip Miner I, so row B8-4 goes red");
  const runtimeModule = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const runtime = runtimeModule.createLivingUniverseRuntime();
  const doctrineID = "lore_ore_miner_ore_miner_entry_venture_v1";
  const actor = { actorID: "mut-actor", flightID: "mut-flight", role: "miner", doctrineID,
    profileID: catalog.getLoreProfileID(doctrineID), currentSystemID: 30000140, liveEntityID: 0,
    shipTypeID: require("../src/space/npc/npcData").getNpcProfile(catalog.getLoreProfileID(doctrineID)).shipTypeID };
  const flight = { flightID: "mut-flight", family: "miner", actorIDs: [actor.actorID], routeID: "mining_maurasi",
    currentSystemID: 30000140, currentNodeIndex: 0, direction: 1, phase: "docked", materialized: false, missionID: null,
    miningManifest: null, nextTransitionAtMs: 10_000_000 };
  runtime._testing.setRuntimeStateForTest({ schemaVersion: 1, actors: { [actor.actorID]: actor },
    flights: { [flight.flightID]: flight }, encounters: {}, createdAtMs: 1, metrics: { completedTrips: 0 } }, 1);
  assert.notEqual(runtime.missions.claimMinerFlightForMission(flight.flightID, "mut-merc", MERCOXIT).errorMsg,
    "MINER_FIT_CANNOT_MINE_ORE", "mutated gate: the entry wing accepts Mercoxit, so row B8-5 goes red");
});

test("MUT-2 gate applied to a non-LU fleet (players, hired crews): the players row would fail", { skip }, (t) => {
  const scene = { modules: ["Strip Miner I", "Strip Miner I"], rocks: [[201, 2000, MERCOXIT], [202, 9000, VELDSPAR]] };
  assert.equal(onGrid(t, { ...scene, source: "industrialHireling" }).assigned, 201,
    "players/hired crews: Mercoxit is still taken (the players row expectation)");
  assert.equal(onGrid(t, { ...scene, source: "livingUniverse" }).assigned, 202,
    "mutation (fleet treated as an LU faction fleet): Mercoxit is passed over, so the players row goes red");
});
