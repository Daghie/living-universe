"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const skip = reference.requireTables(["itemTypes", "typeDogma", "industryBlueprints"]);
const world = reference.linkWorldData();
const policy = require("../src/_secondary/manufacturerTransport/policy");
const authoring = require("../src/space/npc/governance/doctrineAuthoring");
const governance = require("../src/space/npc/governance/npcDoctrineGovernance");
const goods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");

test("#275: four name-authored cargo frigates, every low and three rigs, legal for all nine factions", { skip }, () => {
  const doctrines = require("../src/space/npc/governance/trafficDoctrineCatalog").getTrafficDoctrines();
  const moduleID = authoring.itemTypeIDByName(policy.MODULE);
  const rigID = authoring.itemTypeIDByName(policy.RIG);
  let factions = 0;
  for (const spec of policy.HULLS) {
    const fit = doctrines.find(row => row.doctrineID === policy.doctrineID(spec.hull));
    assert.ok(fit);
    assert.equal(fit.shipTypeID, authoring.itemTypeIDByName(spec.hull));
    assert.equal(fit.modules.length, 2);
    assert.equal(fit.modules.find(row => row.typeID === moduleID).quantity, spec.lows);
    assert.equal(fit.modules.find(row => row.typeID === rigID).quantity, 3);
    for (const factionID of spec.factions) {
      factions++;
      assert.equal(policy.hullForFaction(factionID), spec.hull);
      const validation = governance.validateDoctrine(fit, { strictFitValidation: true });
      assert.equal(validation.success, true, `${factionID}/${spec.hull}: ${JSON.stringify(validation)}`);
    }
  }
  assert.equal(factions, 9);
});

test("the game computes each actual hold with the approved modules and rig stack", { skip: world.available ? skip : world.reason }, t => {
  const fitted = require("../src/space/npc/governance/fittedShipProfile");
  const doctrines = require("../src/space/npc/governance/trafficDoctrineCatalog").getTrafficDoctrines();
  const capacities = [];
  for (const spec of policy.HULLS) {
    const fit = doctrines.find(row => row.doctrineID === policy.doctrineID(spec.hull));
    const profile = fitted.resolveFittedProfile({ shipTypeID: fit.shipTypeID, modules: fit.modules, pilotSkills: fit.pilotSkills });
    assert.equal(profile.source, "fitted", profile.fallbackReason);
    assert.ok(profile.cargoCapacityM3 > 400);
    capacities.push({ hull: spec.hull, m3: profile.cargoCapacityM3 });
  }
  assert.equal(capacities[1].m3, capacities[2].m3);
  assert.ok(capacities[0].m3 < capacities[1].m3 && capacities[1].m3 < capacities[3].m3);
  t.diagnostic(JSON.stringify({ fittedHolds: capacities }));
});

test("all nine factions keep receipted permanent T1 rights once, including salvage-built cargo rigs", { skip }, () => {
  const exotic = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
  const state = {};
  assert.equal(exotic.manufacturerBuildRights.grant(state, 100), 9);
  const saved = structuredClone(state);
  assert.equal(exotic.manufacturerBuildRights.grant(state, 200), 0);
  assert.deepEqual(state, saved);
  const restarted = JSON.parse(JSON.stringify(saved));
  assert.equal(exotic.manufacturerBuildRights.grant(restarted, 300), 0);
  for (const spec of policy.HULLS) for (const factionID of spec.factions) {
    const receipt = state.manufacturerTransportBuildRights[factionID];
    assert.deepEqual(receipt.products.map(row => row.name), [spec.hull, policy.MODULE, policy.RIG]);
    for (const product of receipt.products) {
      const good = goods.find(row => row.typeID === product.typeID);
      assert.ok(good?.factionRecipe);
      assert.equal(exotic.industry.factionHoldsT1Original(product.typeID), true);
      assert.equal(good.factionRecipe.kind, "materials");
    }
  }
  const rig = goods.find(row => row.name === policy.RIG);
  assert.deepEqual(rig.factionRecipe.materials.map(row => [row.typeName, row.quantityPerRun]), [
    ["Fried Interface Circuit", 6], ["Alloyed Tritanium Bar", 4], ["Tripped Power Circuit", 3],
  ]);
});

test("new-world population passes put all 90 Manufacturers in their faction's cargo frigate without rewriting issued custody", { skip }, () => {
  const { createPopulationPasses } = require("../src/space/npc/ambientTraffic/livingUniversePopulationPasses");
  const passes = createPopulationPasses({ resolveProfileID: id => `profile_${id}` });
  const actors = {};
  for (const spec of policy.HULLS) for (const factionID of spec.factions) {
    for (let n = 0; n < 10; n++) {
      const actorID = `manufacturer_${factionID}_${n}`;
      actors[actorID] = { actorID, factionID, role: "manufacturer", shipTypeID: 648,
        doctrineID: "jita_manufacturer_standard_badger_v1", profileID: "old_badger",
        skillTier: ["entry", "competent", "experienced", "specialist"][n % 4] };
    }
  }
  const issued = { ...actors.manufacturer_500001_0, actorID: "issued", stockDrawn: true };
  const grounded = { ...actors.manufacturer_500001_0, actorID: "grounded", stockDrawn: false };
  actors.issued = issued;
  actors.grounded = grounded;
  const beforeIssued = structuredClone(issued), beforeGrounded = structuredClone(grounded);
  // Owner, 6 Oct 2026 (#275): Manufacturers fly the approved frigate at every
  // skill tier. Existing custody changes through the receipted exchange instead.
  assert.equal(passes.applyTierHullLadder({ actors }).length, 90);
  for (const actor of Object.values(actors).filter(row => !["issued", "grounded"].includes(row.actorID))) {
    const hull = policy.hullForFaction(actor.factionID);
    assert.equal(actor.doctrineID, policy.doctrineID(hull));
    assert.equal(actor.shipTypeID, authoring.itemTypeIDByName(hull));
    assert.equal(actor.profileID, `profile_${policy.doctrineID(hull)}`);
  }
  assert.deepEqual(issued, beforeIssued);
  assert.deepEqual(grounded, beforeGrounded);
  assert.equal(passes.applyTierHullLadder({ actors }).length, 0);
});
