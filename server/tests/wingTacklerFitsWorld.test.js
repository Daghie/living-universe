"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// Owner, 28 Oct 2026 (fights-tackle Q2): the wing's tackler swaps its Warp
// Disruptor for a Warp Scrambler I (and carries a web where one fits); every
// other ship of the wing keeps its fit. A ladder wing is copies of one rung, so
// exactly one pilot per police/pirate wing flies the rung's `_tackler` variant.

let plan = null;
function population() {
  return plan ||= require("../src/space/npc/ambientTraffic/livingUniverseRuntime")
    .createLivingUniverseRuntime().plan.buildPopulationPlan(1000, 1_800_000_000_000);
}

test("every police and pirate ladder rung has a legal tackler variant with a scram", { skip }, () => {
  const catalog = require("../src/space/npc/governance/packageDoctrineCatalog");
  const all = catalog.getPackageDoctrines();
  const variants = catalog.getPackageTacklerVariants();
  assert.equal(all.some(d => d.tacklerOf), false, "the import's own list is untouched");
  const fallbacks = require("../src/space/npc/governance/doctrineFallbacks");
  assert.equal(variants.length, 36, "16 police anti-pirate-response + 20 pirate roamer rungs");
  const names = d => d.modules.flatMap(m => Array(m.quantity).fill(m.name));
  for (const variant of variants) {
    const rung = all.find(d => d.doctrineID === variant.tacklerOf);
    assert.ok(rung, variant.doctrineID);
    assert.equal(variant.shipTypeID, rung.shipTypeID, "same hull");
    assert.equal(fallbacks.resolveFallbackDoctrineID(variant.doctrineID),
      fallbacks.resolveFallbackDoctrineID(rung.doctrineID), "falls back with its rung");
    assert.ok(names(variant).includes("Warp Scrambler I"), `${variant.doctrineID} carries a scram`);
    assert.equal(names(variant).some(n => /Warp Disruptor/.test(n)), false, `${variant.doctrineID}: disruptor swapped`);
    assert.equal(names(variant).some(n => /Webifier/.test(n)), names(rung).some(n => /Webifier/.test(n)) ||
      names(variant).some(n => /Webifier/.test(n)), "a web is never lost");
    const rest = names(variant).filter(n => !/Warp Scrambler|Webifier/.test(n)).sort();
    const rungRest = names(rung).filter(n => !/Warp (Disruptor|Scrambler)|Webifier/.test(n)).sort();
    assert.deepEqual(rest, rungRest, `${variant.doctrineID}: prop, tank and guns untouched`);
  }
  const webs = variants.filter(v => names(v).some(n => /Webifier/.test(n))).length;
  assert.ok(webs >= 31, `most tacklers point and web (${webs}/36)`);
});

test("exactly one pilot per laddered police or pirate wing flies the tackler fit", { skip }, () => {
  const { flights, actors } = population();
  const ladder = require("../src/space/npc/governance/skillTierHullLadder");
  const types = require("../src/services/inventory/itemTypeRegistry");
  let wings = 0;
  for (const flight of Object.values(flights)) {
    const crew = (flight.actorIDs || []).map(id => actors[id]).filter(a => a && ladder.isLadderRole(a.role));
    if (!crew.length || flight.pirateRole === "scout") continue;
    const laddered = crew.filter(a => /^package_(police|pirate)_.*_(anti_pirate_response|roamer)_[a-z]+(_tackler)?$/.test(a.doctrineID));
    if (!laddered.length) continue;
    wings += 1;
    const tacklers = laddered.filter(a => a.doctrineID.endsWith("_tackler"));
    assert.equal(tacklers.length, 1, `${flight.flightID}: ${laddered.map(a => a.doctrineID)}`);
    const mass = a => Number(types.resolveItemByTypeID(a.shipTypeID)?.mass) || 0;
    for (const other of laddered.filter(a => a !== tacklers[0])) {
      assert.ok(mass(other) >= mass(tacklers[0]), `${flight.flightID}: the tackler is the smallest hull`);
    }
  }
  assert.ok(wings > 10, `laddered wings in the plan: ${wings}`);
});

test("every tackler fit boots with its scram (and web) fitted and online", { skip }, (t) => {
  // LU Fits rule 7: a spawn-time check per changed doctrine.
  const native = require("../src/space/npc/nativeNpcService");
  const registry = require("../src/space/npc/npcRegistry");
  const equipment = require("../src/space/npc/npcEquipment");
  const { isModuleOnline } = require("../src/services/fitting/liveFittingState");
  const catalog = require("../src/space/npc/governance/packageDoctrineCatalog");
  const living = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const worldData = require("../src/space/worldData");
  const anchor = worldData.getStaticSceneForSystem(30002813)
    .find(a => a.kind === "stargate" || a.kind === "station" || a.stationID);
  const fits = [...catalog.getPackageTacklerVariants().map(d => ({ profileQuery: d.doctrineID, doctrine: d })),
    ...["jita_escort_standard_merlin_tackle_v1", "jita_combat_standard_merlin_tackle_v1"]
      .map(id => ({ profileQuery: living.getLivingProfileID(id), doctrine: null }))];
  assert.equal(fits.length, 38);
  for (const { profileQuery, doctrine } of fits) {
    const result = native.spawnNativeNpcEntityInSystem(30002813, { profileQuery, entityType: "npc",
      transient: true, runtimeKind: "nativeAmbient", anchorEntity: anchor, operatorKind: "livingUniverse",
      broadcast: false, skipInitialBehaviorTick: true, distanceFromSurfaceMeters: 1000 });
    assert.equal(result.success, true, `${profileQuery}: ${result.errorMsg}`);
    const entity = result.data.entity;
    try {
      const online = family => equipment.getNpcHostileModules(entity).some(m => m.definition.family === family &&
        (entity.fittedItems || []).some(item => Number(item.itemID) === Number(m.moduleItem.itemID) && isModuleOnline(item)));
      assert.ok(online("warpScrambler"), `${profileQuery}: scram fitted and online`);
      const wantsWeb = !doctrine || doctrine.modules.some(m => /Webifier/.test(m.name));
      if (wantsWeb) assert.ok(online("stasisWebifier"), `${profileQuery}: web fitted and online`);
      assert.equal(equipment.getNpcHostileModules(entity).some(m => m.definition.family === "warpDisruptor"), false,
        `${profileQuery}: no disruptor left`);
    } finally {
      try { native.destroyNativeNpcController(registry.getControllerByEntityID(entity.itemID)); } catch {}
    }
  }
});

test("in a fresh world every guard, escort and raider wing has a hull that carries a scram", { skip }, () => {
  // LU Fights coverage question, 28 Oct 2026: one tackler per wing means no
  // fighting wing may be left without a point -- and per the owner's Q2, a scram.
  const reg = require("../src/space/npc/governance/npcCatalogRegistry");
  const byID = new Map();
  for (const catalog of reg.listAllDoctrines()) {
    for (const d of catalog.doctrines || []) if (!byID.has(d.doctrineID)) byID.set(d.doctrineID, d);
  }
  const { flights, actors } = population();
  const WING = new Set(["police", "defence", "escort", "pirate"]);
  const CREW = new Set(["salvage", "convoy"]), CREW_ROLES = new Set(["escort", "police", "combat"]);
  const bare = [];
  let wings = 0;
  for (const flight of Object.values(flights)) {
    if (!(WING.has(flight.family) || CREW.has(flight.family)) || flight.pirateRole === "scout") continue;
    const crew = (flight.actorIDs || []).map(id => actors[id])
      .filter(a => a && (WING.has(flight.family) || CREW_ROLES.has(a.role)));
    if (!crew.length) continue;
    wings += 1;
    const scram = crew.some(a => (byID.get(a.doctrineID)?.modules || []).some(m => /Warp Scrambler/.test(m.name)));
    if (!scram) bare.push(`${flight.flightID} ${flight.family} ${crew.map(a => a.doctrineID)}`);
  }
  assert.ok(wings > 50, `fighting wings in the plan: ${wings}`);
  assert.deepEqual(bare, [], "wings with no scram hull");
});
