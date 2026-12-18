"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const { SKILL_TIERS } = require("../src/space/npc/governance/roleTaxonomy");
const { allocateTierTargets } = require("../src/space/npc/governance/pilotTierDistribution");

const PIRATES = [
  { factionID: 500010, name: "Guristas", required: ["Worm"] },
  { factionID: 500011, name: "Angel", required: ["Khizriel", "Machariel"] },
  { factionID: 500012, name: "Blood", required: ["Cruor"] },
  { factionID: 500019, name: "Sansha", required: ["Succubus"] },
  { factionID: 500020, name: "Serpentis", required: ["Vindicator"] },
];

let fixture;
function genesis() {
  if (!fixture) {
    const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
    const runtime = createLivingUniverseRuntime({ livingEconomyRuntime: {
      shouldHoldReplacementFlight: () => false,
      getAllocationRetirementBlockers: () => [],
    } });
    const state = runtime.plan.buildPopulationPlan(5000, 1_700_000_000_000);
    runtime._testing.setRuntimeStateForTest(state);
    fixture = { runtime, state };
  }
  return fixture;
}

test("genesis gives every pirate faction all four raider rungs with real profile rows", { skip }, () => {
  const { state } = genesis();
  const npcData = require("../src/space/npc/npcData");
  const ladder = require("../src/space/npc/governance/skillTierHullLadder");
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const tacklerVariants = require("../src/space/npc/governance/packageDoctrineCatalog").getPackageTacklerVariants();
  // At most one tackler pilot per wing, so the looser rung check below cannot
  // hide a wing that flies nothing but tackler fits.
  const tacklersByWing = new Map();
  const failures = [];
  for (const { factionID, name, required } of PIRATES) {
    const pilots = Object.values(state.actors).filter((actor) => (
      actor.role === "highsec_pirate" && Number(actor.factionID) === factionID
    ));
    assert.ok(pilots.length >= 40, `${name}: enough raiders for all four tiers`);
    const counts = Object.fromEntries(SKILL_TIERS.map((tier) => [tier, 0]));
    const hulls = new Set();
    for (const actor of pilots) {
      counts[actor.skillTier] += 1;
      hulls.add(Number(actor.shipTypeID));
      const rung = ladder.resolveLadderDoctrineForActor(actor, actor.skillTier);
      assert.ok(rung, `${actor.actorID}: has a ladder doctrine`);
      // Owner, 28 Oct 2026 (wing tacklers): one pilot per wing flies its rung's
      // tackler variant -- the same hull and tier -- instead of the rung itself.
      const tackler = tacklerVariants.find((variant) => variant.tacklerOf === rung.doctrineID);
      const doctrine = tackler && actor.doctrineID === tackler.doctrineID ? tackler : rung;
      if (doctrine === tackler) tacklersByWing.set(actor.flightID, (tacklersByWing.get(actor.flightID) || 0) + 1);
      assert.equal(actor.doctrineID, doctrine.doctrineID, `${actor.actorID}: ladder was applied`);
      assert.equal(Number(actor.shipTypeID), Number(doctrine.shipTypeID));
      const profile = npcData.getNpcProfile(actor.profileID);
      assert.ok(profile, `${actor.actorID}: ladder profile exists`);
      assert.equal(Number(profile.shipTypeID), Number(doctrine.shipTypeID));
      assert.equal(npcData.getNpcLoadout(profile.loadoutID).governance.doctrineID, doctrine.doctrineID,
        `${actor.actorID}: the actual profile flies this doctrine`);
    }
    for (const [flightID, count] of tacklersByWing) {
      assert.ok(count <= 1, `${flightID}: ${count} tackler pilots in one wing`);
    }
    assert.ok([...tacklersByWing.values()].some(count => count === 1), `${name}: some wing has its tackler`);
    tacklersByWing.clear();
    // Collect all faction rows before failing, so a base run shows the whole
    // missing-rung pattern rather than just the first faction's shortfall.
    console.log("PIRATE_TIER_CENSUS " + JSON.stringify({ factionID, name, count: pilots.length, counts }));
    if (SKILL_TIERS.some((tier) => counts[tier] !== allocateTierTargets(pilots.length)[tier])) {
      failures.push(`${name}: ${JSON.stringify(counts)} != ${JSON.stringify(allocateTierTargets(pilots.length))}`);
    }
    for (const hull of required) {
      if (!hulls.has(itemTypeIDByName(hull, "pirate tier genesis"))) failures.push(`${name}: missing ${hull}`);
    }
  }
  assert.deepEqual(failures, [], "each faction flies its complete raider ladder");
});

test("genesis grants production usage for all six restored hulls to their own faction", { skip }, () => {
  const { runtime, state } = genesis();
  const usage = runtime.inspect.getPilotProductionUsage();
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const failures = [];
  assert.equal(usage.state, "available");
  assert.equal(usage.contributors, Object.keys(state.actors).length);
  for (const { factionID, name, required } of PIRATES) {
    for (const hull of required) {
      const typeID = itemTypeIDByName(hull, "pirate tier production usage");
      const flown = Object.values(state.actors).filter((actor) => (
        Number(actor.factionID) === factionID && Number(actor.shipTypeID) === typeID
      )).length;
      const has = usage.has(factionID, typeID);
      console.log("PIRATE_HULL_USAGE " + JSON.stringify({ factionID, name, hull, typeID, flown, has }));
      if (!flown || !has || usage.assignedHulls(factionID, typeID) !== flown ||
          !usage.assignedFit(factionID, typeID).some((item) => Number(item.typeID) === typeID)) {
        failures.push(`${name}: ${hull} needs a flown hull and validated production manifest`);
      }
    }
  }
  assert.deepEqual(failures, [], "all six hulls are eligible for their faction's copy supply");
});
