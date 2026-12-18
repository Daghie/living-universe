"use strict";
require("./helpers/testEnv")({ livingUniverse: true, livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const { finishPendingSave } = require("./helpers/finishPending");

test("fresh startup preserves lore fits; a legacy-plan fixture gets exact premium genesis and issued fits; reload adds none", {
  skip: world.available ? false : world.reason,
}, async t => {
  const root = "../src/space/npc/ambientTraffic/";
  const packages = require("../src/space/npc/governance/packageDoctrineCatalog").getPackageDoctrines();
  const { itemTypeIDByName, STRICT_VALIDATION_OPTIONS } = require("../src/space/npc/governance/doctrineAuthoring");
  const { validateDoctrine } = require("../src/space/npc/governance/npcDoctrineGovernance");
  const passes = require(root + "livingUniversePopulationPasses");
  const create = passes.createPopulationPasses;
  const selected = new Map();
  const intended = [
    { factionID: 500001, raceID: 1, heritage: "caldari", hull: "Cerberus" },
    { factionID: 500002, raceID: 2, heritage: "minmatar", hull: "Vagabond" },
    { factionID: 500003, raceID: 4, heritage: "amarr", hull: "Zealot" },
    { factionID: 500004, raceID: 8, heritage: "gallente", hull: "Deimos" },
  ];
  let calls = 0;
  t.mock.method(passes, "createPopulationPasses", options => {
    const instance = create(options), apply = instance.applyPremiumStarters;
    instance.applyPremiumStarters = (state, policy) => {
      calls++;
      // Default new worlds keep the reviewed lore cells, including their T2
      // hulls. Prove the premium pass cannot replace any of that actual plan.
      assert.equal(state.loreFleetRevision, 1);
      assert.ok(Object.values(state.actors).some(actor => actor.loreFleetRevision === 1));
      const loreBefore = JSON.stringify(state);
      assert.deepEqual(apply(state, policy), { moves: [], factions: [] });
      assert.equal(JSON.stringify(state), loreBefore, "premium starters preserve the entire lore plan");
      // Keep the legacy grant/issue/reload contract below. Supply the runtime
      // an explicit real legacy plan through this test seam, before stock is
      // seeded; production startup still selects lore only for fresh installs.
      const legacyPlan = runtime.plan.buildPopulationPlan(config.livingUniversePopulationSize, now, { loreFleetRevision: 0 });
      assert.equal(Object.hasOwn(legacyPlan, "loreFleetRevision"), false);
      delete state.loreFleetRevision;
      Object.assign(state, legacyPlan);
      // Give the actual startup one eligible specialist per empire. At the
      // default population the natural roster can contain none; this fixture
      // proves the grant path with real packages, validation and stock ledgers.
      // New T2 ore barges count toward the same faction cap. This grant-path
      // fixture supplies ordinary miners explicitly, then runs the real ladder.
      for (const actor of Object.values(state.actors)) if (actor.role === "miner") actor.skillTier = "entry";
      instance.applyTierHullLadder(state);
      for (const row of intended) {
        const actor = Object.values(state.actors).find(a => a.factionID === row.factionID && a.role === "police");
        assert.ok(actor);
        const ordinary = packages.find(d => d.role === "police" && d.heritage === row.heritage &&
          d.subprofile === "anti_pirate_response" && d.skillTier === "competent");
        assert.ok(ordinary);
        Object.assign(actor, { role: "police", raceID: row.raceID, skillTier: "specialist" });
        require("../src/space/npc/governance/actorLoadout").assignDoctrine(actor, ordinary,
          { profileID: ordinary.doctrineID });
        selected.set(actor.actorID, row);
      }
      for (const row of intended) {
        const roster = Object.values(state.actors).filter(a => policy.factionOf(a) === row.factionID);
        const premiumCount = roster.filter(a => policy.premiumIDs.has(Number(a.primaryShipTypeID || a.shipTypeID))).length;
        assert.ok(require("../src/_secondary/exoticMaterials/premiumCap").premiumCap(roster.length) > premiumCount,
          "fixture must provide room for the selected elite within the unchanged faction cap");
      }
      return apply(state, policy);
    };
    return instance;
  });
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  const config = { ...require("../src/config"), livingUniverseEnabled: true,
    livingUniverseCorporationStockEnabled: true, livingUniversePopulationSize: 1000,
    livingConflictEnabled: false, xEveEnabled: false };
  const make = () => require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ config,
    corporationStockLedger: ledger, chatRuntime: { syncSyntheticLocalMembers() {} },
    log: { info() {}, warn() {}, error() {}, debug() {} } });
  const runtime = make(), now = 1_800_000_000_000;
  // A fresh 1000-pilot start-up seeds its mining baselines and saves them through the persistence
  // worker; the boot polls that wait (livingBootStart.js:117), so the fixture does too. Same retry
  // set as tests/fixtures/livingGenesisSlicedRun.js:123-130; the assertions are unchanged.
  const opened = await finishPendingSave(() => runtime.pass.open(now), {
    pendingErrors: ["LIVING_UNIVERSE_STARTUP_POPULATION_PENDING", "LIVING_UNIVERSE_STARTUP_SAVE_PENDING",
      "LIVING_UNIVERSE_STARTUP_RETURNS_PENDING", "LIVING_UNIVERSE_STARTUP_MINING_PENDING"],
    accept: result => Boolean(result && result.livingState),
    tables: ["npcRuntimeState", "miningRuntimeState"],
  });
  const state = opened.livingState;
  assert.equal(runtime.inspect.isReady(), true);
  assert.equal(calls, 1); assert.equal(selected.size, 4);
  const resolveFit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"));
  for (const [actorID, expected] of selected) {
    const actor = state.actors[actorID], doctrine = packages.find(d => d.doctrineID === actor.doctrineID);
    assert.equal(Object.hasOwn(actor, "loreFleetRevision"), false, "this grant assertion uses a legacy fixture");
    assert.equal(actor.premiumStarter, true);
    assert.equal(actor.shipTypeID, itemTypeIDByName(expected.hull), expected.hull);
    assert.equal(doctrine.hullName, expected.hull);
    assert.equal(validateDoctrine(doctrine, STRICT_VALIDATION_OPTIONS).success, true);
    const fit = resolveFit(actor); assert.ok(fit);
    const grant = ledger.deployments.getIssue(actor.corporationID, "pilot-genesis:" + actorID);
    const issue = ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
    assert.ok(grant); assert.ok(issue);
    assert.equal(grant.shipTypeID, actor.shipTypeID); assert.equal(issue.shipTypeID, actor.shipTypeID);
    const copies = grant.items.find(i => i.typeID === actor.shipTypeID).quantity;
    assert.deepEqual(grant.items, fit.items.map(i => ({ ...i, quantity: i.quantity * copies })));
    assert.deepEqual(issue.items, fit.items);
  }
  const resumed = make().pass.open(now + 1).livingState;
  assert.equal(calls, 1, "the saved world never applies the fresh-only pass");
  for (const actorID of selected.keys()) {
    assert.equal(resumed.actors[actorID].doctrineID, state.actors[actorID].doctrineID);
    assert.equal(resumed.actors[actorID].stockReservationID, state.actors[actorID].stockReservationID);
  }
});
