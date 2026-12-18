"use strict";

// Faction liveries on NPC-flown ORE hulls.
//
// The SDE ships one industrial livery per empire and per major pirate faction,
// each covering the same thirteen ORE hulls, and the slim item has carried a
// `skinMaterialSetID` field all along -- nothing on the NPC side ever set it.
// These cases pin the resolution rule: the livery follows the corporation the
// hull actually flies for after spawn-time identity overrides, so an ORE mining
// profile crewed by Amarr Mining Company wears Amarr paint, while a hull still
// flying for ORE itself keeps stock colours because ORE has no livery.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

// The last case spawns a real hull into a real scene, because the resolver being
// right and the spawn path carrying its answer are two different claims -- the
// field has to survive both the initial ship spec and the presentation re-stamp
// that runs when a stored NPC re-materializes.
const world = require("./helpers/referenceData").linkWorldData();
const skipWorld = world.available ? false : world.reason;

const OTOSELA = 30000196;

const repoRoot = path.join(__dirname, "..", "..");
const database = require(path.join(repoRoot, "server/src/gameStore"));
const {
  resolveShipByName,
} = require(path.join(repoRoot, "server/src/services/chat/shipTypeRegistry"));
const {
  resolveNpcProfile,
} = require(path.join(repoRoot, "server/src/space/npc/npcData"));
const {
  FACTIONS,
} = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseAffiliations",
));
const livery = require(path.join(repoRoot, "server/src/space/npc/npcShipLivery"));

// A corporation ID outside every seeded range, so the scratch store's record is
// unambiguously this test's.
const TEST_AMARR_MINING_CORPORATION_ID = 98990001;
const TEST_ORE_CORPORATION_ID = 98990002;

function typeIDForName(name) {
  const resolution = resolveShipByName(name);
  assert.ok(
    resolution.success && resolution.match,
    `no ship type named ${name}: ${resolution.errorMsg}`,
  );
  return Number(resolution.match.typeID);
}

// The mining fleet's Venture profile, so the presentation type under test is the
// one the controller actually spawns rather than a number typed here.
function miningVentureProfile() {
  const resolution = resolveNpcProfile("ore_mining_venture");
  assert.ok(resolution.success && resolution.data, "the ORE mining Venture profile exists");
  return resolution.data;
}

function seedCorporation(corporationID, factionID) {
  assert.equal(
    database.write("corporations", `/records/${corporationID}`, {
      corporationID,
      corporationName: `Livery Test ${corporationID}`,
      factionID,
    }).success,
    true,
  );
  livery._testing.resetCachesForTests();
}

test("an ORE hull takes the livery of the faction its corporation answers to", { skip }, () => {
  const venture = typeIDForName("Venture");
  const amarr = livery.resolveLiveryMaterialSetID(
    FACTIONS.AMARR_EMPIRE.factionID,
    [venture],
  );
  const caldari = livery.resolveLiveryMaterialSetID(
    FACTIONS.CALDARI_STATE.factionID,
    [venture],
  );

  assert.ok(amarr > 0, "the Amarr industrial livery covers the Venture");
  assert.ok(caldari > 0, "the Caldari industrial livery covers the Venture");
  assert.notEqual(amarr, caldari, "two empires must not share one paint job");
});

test("one livery covers the whole ORE line, not just the Venture", { skip }, () => {
  const amarr = livery.resolveLiveryMaterialSetID(FACTIONS.AMARR_EMPIRE.factionID, [
    typeIDForName("Venture"),
  ]);
  for (const hullName of ["Retriever", "Covetor", "Skiff", "Hulk", "Orca", "Rorqual"]) {
    assert.equal(
      livery.resolveLiveryMaterialSetID(FACTIONS.AMARR_EMPIRE.factionID, [
        typeIDForName(hullName),
      ]),
      amarr,
      `${hullName} wears the same Amarr industrial livery as the Venture`,
    );
  }
});

test("pirate mining crews get their own liveries", { skip }, () => {
  const venture = typeIDForName("Venture");
  for (const faction of [
    FACTIONS.ANGEL_CARTEL,
    FACTIONS.BLOOD_RAIDER_COVENANT,
    FACTIONS.GURISTAS_PIRATES,
    FACTIONS.SANSHAS_NATION,
  ]) {
    assert.ok(
      livery.resolveLiveryMaterialSetID(faction.factionID, [venture]) > 0,
      `${faction.factionName} has an industrial livery`,
    );
  }
});

test("hulls with no livery for that faction keep stock paint", { skip }, () => {
  // ORE and Serpentis have no industrial livery in the SDE, and no livery covers
  // a combat hull.
  assert.equal(
    livery.resolveLiveryMaterialSetID(FACTIONS.ORE.factionID, [typeIDForName("Venture")]),
    null,
  );
  assert.equal(
    livery.resolveLiveryMaterialSetID(FACTIONS.SERPENTIS.factionID, [
      typeIDForName("Venture"),
    ]),
    null,
  );
  assert.equal(
    livery.resolveLiveryMaterialSetID(FACTIONS.AMARR_EMPIRE.factionID, [
      typeIDForName("Rifter"),
    ]),
    null,
  );
});

test("a stored NPC record resolves its livery through its corporation", { skip }, () => {
  seedCorporation(TEST_AMARR_MINING_CORPORATION_ID, FACTIONS.AMARR_EMPIRE.factionID);
  seedCorporation(TEST_ORE_CORPORATION_ID, FACTIONS.ORE.factionID);

  // What the mining fleet controller actually stores: the real hull type plus
  // the diamond NPC presentation type the client renders.
  const profile = miningVentureProfile();
  const venture = Number(profile.shipTypeID);
  const diamondVenture = Number(profile.presentationTypeID);
  assert.notEqual(venture, diamondVenture, "the mining Venture presents as a diamond NPC type");

  assert.equal(
    livery.resolveNativeNpcLiveryMaterialSetID({
      typeID: venture,
      slimTypeID: diamondVenture,
      corporationID: TEST_AMARR_MINING_CORPORATION_ID,
    }),
    livery.resolveLiveryMaterialSetID(FACTIONS.AMARR_EMPIRE.factionID, [venture]),
  );
  assert.equal(
    livery.resolveNativeNpcLiveryMaterialSetID({
      typeID: venture,
      slimTypeID: diamondVenture,
      corporationID: TEST_ORE_CORPORATION_ID,
    }),
    null,
    "an ORE-corp miner keeps stock paint",
  );
  assert.equal(
    livery.resolveNativeNpcLiveryMaterialSetID({
      typeID: venture,
      slimTypeID: diamondVenture,
      corporationID: 0,
    }),
    null,
    "a hull with no corporation has no faction to take paint from",
  );
});

test("a spawned mining hull carries its livery on the wire", { skip: skipWorld }, () => {
  seedCorporation(TEST_AMARR_MINING_CORPORATION_ID, FACTIONS.AMARR_EMPIRE.factionID);
  const runtime = require(path.join(repoRoot, "server/src/space/runtime"));
  const npcService = require(path.join(repoRoot, "server/src/space/npc/npcService"));
  runtime.ensureScene(OTOSELA);

  const spawn = npcService.spawnNpcBatchInSystem(OTOSELA, {
    profileQuery: "ore_mining_venture",
    amount: 1,
    preferPools: false,
    transient: true,
    broadcast: false,
    skipInitialBehaviorTick: true,
    corporationIDOverride: TEST_AMARR_MINING_CORPORATION_ID,
    anchorDescriptor: {
      kind: "coordinates",
      position: { x: 0, y: 0, z: 0 },
      direction: { x: 1, y: 0, z: 0 },
      name: "Livery test origin",
    },
  });
  assert.equal(spawn.success, true, spawn.errorMsg);
  const entity = spawn.data.spawned[0].entity;

  assert.equal(
    entity.skinMaterialSetID,
    livery.resolveLiveryMaterialSetID(FACTIONS.AMARR_EMPIRE.factionID, [
      miningVentureProfile().shipTypeID,
    ]),
    "an Amarr-crewed mining Venture spawns wearing the Amarr industrial livery",
  );
});
