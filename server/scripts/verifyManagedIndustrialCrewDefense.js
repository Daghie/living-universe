"use strict";

const assert = require("assert");
const path = require("path");

const miningOperations = require(path.join(
  __dirname,
  "../src/services/mining/miningNpcOperations",
));
const npcService = require(path.join(
  __dirname,
  "../src/space/npc",
));
const {
  buildIndustrialMiningCrewRoster,
  CREW_TYPE_ID,
  resolveIndustrialMiningCrewPackage,
} = require(path.join(
  __dirname,
  "../src/services/industrialHirelings/industrialMiningCrewCatalog",
));
const {
  buildNpcDefinition,
} = require(path.join(
  __dirname,
  "../src/space/npc/npcData",
));
const {
  validateDoctrine,
  validateGovernedNpcDefinition,
} = require(path.join(
  __dirname,
  "../src/space/npc/governance/npcDoctrineGovernance",
));
const {
  TRAFFIC_DOCTRINES,
} = require(path.join(
  __dirname,
  "../src/space/npc/governance/trafficDoctrineCatalog",
));
const {
  resolveItemByTypeID,
} = require(path.join(
  __dirname,
  "../src/services/inventory/itemTypeRegistry",
));
const {
  PROFILE_IDS,
} = require(path.join(
  __dirname,
  "../src/space/npc/governance/industrialCrewDoctrineCatalog",
));

const testing = miningOperations._testing;
const originalGetControllerByEntityID =
  npcService.getControllerByEntityID;

function pristineCrewEntity(itemID, position) {
  return {
    itemID,
    typeID: 22544,
    kind: "ship",
    nativeNpc: true,
    mode: "STOP",
    bubbleID: 1,
    position,
    conditionState: {
      shieldCharge: 1,
      armorDamage: 0,
      damage: 0,
    },
  };
}

function defenseController() {
  return {
    definitionSnapshot: {
      loadout: {
        droneBay: [
          {
            droneTypeID: 2454,
            quantity: 5,
          },
        ],
        defenseFlights: [
          {
            droneTypeID: 2454,
            launchCount: 5,
            targetSizeClasses: ["frigate"],
          },
        ],
      },
    },
  };
}

function createFleet(scene, options) {
  return testing.createMiningFleetRecord({
    scene,
    source: "industrial_mining_crew",
    operatorKind: "industrial_hireling",
    operatorID: options.operatorID,
    createdByCharacterID: options.ownerCharacterID,
    cargoOwnerID: options.ownerCharacterID,
    systemID: scene.systemID,
    targetShipID: options.siteID,
    minerEntityIDs: options.entityIDs,
    miningWorkerEntityIDs: options.entityIDs,
    state: "mining",
    threatDoctrine: options.threatDoctrine,
  });
}

// Every crew hull is spawned under strict fit validation, so a doctrine the
// governor rejects is a hull that can never materialize. The escort fits
// shipped without the charge selectors strict mode demands, which grounded
// every escort wing; check the whole catalog rather than the three escorts.
function verifyEveryCrewDoctrinePassesGovernance() {
  const profileIDs = Object.values(PROFILE_IDS);
  assert.equal(profileIDs.length > 0, true);
  for (const profileID of profileIDs) {
    const definition = buildNpcDefinition(profileID);
    assert.ok(definition, `no NPC definition for ${profileID}`);
    const validation = validateGovernedNpcDefinition(definition);
    assert.equal(
      validation.success,
      true,
      `${profileID} failed governance: ${
        validation.errorMsg
      } ${JSON.stringify(validation.data || {})}`,
    );
    assert.equal(validation.data.governed, true);
  }
}

// The crew escort fits share their weapons with the ambient convoy escorts, so
// the same wrong type ID lands in both catalogs. Not strictly this script's
// subject, but nothing else validates the traffic doctrines at all.
function verifyEveryTrafficDoctrinePassesGovernance() {
  assert.equal(TRAFFIC_DOCTRINES.length > 0, true);
  for (const trafficDoctrine of TRAFFIC_DOCTRINES) {
    const validation = validateDoctrine(trafficDoctrine, {});
    assert.equal(
      validation.success,
      true,
      `${trafficDoctrine.doctrineID} failed governance: ${
        validation.errorMsg
      } ${JSON.stringify(validation.data || {})}`,
    );
  }
}

// A cruiser carrying frigate weapons is legal and quietly useless, which is
// exactly what the escort catalog shipped. Pin the hull/weapon pairing so the
// next edit cannot silently downgrade a wing.
function verifyEscortWeaponsMatchTheirHullClass() {
  const expectedWeaponNames = new Map([
    [PROFILE_IDS.MERLIN, /^125mm Railgun I{1,2}$/],
    [PROFILE_IDS.CARACAL, /^Heavy Missile Launcher II$/],
    [PROFILE_IDS.MOA, /^200mm Railgun II$/],
  ]);
  const expectedChargeNames = new Map([
    [PROFILE_IDS.MERLIN, "Antimatter Charge S"],
    [PROFILE_IDS.CARACAL, "Scourge Heavy Missile"],
    [PROFILE_IDS.MOA, "Antimatter Charge M"],
  ]);
  for (const [profileID, weaponPattern] of expectedWeaponNames) {
    const definition = buildNpcDefinition(profileID);
    assert.ok(definition, `no NPC definition for ${profileID}`);
    const weaponNames = definition.loadout.modules
      .map((entry) => resolveItemByTypeID(entry.typeID))
      .filter((item) => item && weaponPattern.test(item.name));
    assert.equal(
      weaponNames.length > 0,
      true,
      `${profileID} carries no weapon matching ${weaponPattern}`,
    );
    for (const chargeEntry of definition.loadout.charges) {
      const charge = resolveItemByTypeID(chargeEntry.typeID);
      assert.equal(
        charge && charge.name,
        expectedChargeNames.get(profileID),
        `${profileID} loads the wrong ammunition`,
      );
    }
  }
}

// An escort wing is combat hulls only. The roster gate used to demand a miner
// from every managed crew, which rejected every /hireling order ... follow.
function verifyEscortRosterNeedsNoMiner() {
  const escortRoster = buildIndustrialMiningCrewRoster(
    CREW_TYPE_ID.CRUISER_ESCORT,
    { contractID: "escort-roster-gate", contractSerial: 1 },
  );
  assert.equal(
    escortRoster.some((member) => member.role === "miner"),
    false,
  );

  const accepted = testing.normalizeManagedIndustrialCrewRoster(
    escortRoster,
    { fleetKind: "escort" },
  );
  assert.equal(accepted.success, true);
  assert.equal(
    accepted.data.roster.every(
      (member) => member.role === "combat",
    ),
    true,
  );

  // The mining gate is unchanged: the same roster is not a mining crew.
  const rejectedAsMining =
    testing.normalizeManagedIndustrialCrewRoster(escortRoster);
  assert.equal(rejectedAsMining.success, false);
  assert.equal(
    rejectedAsMining.errorMsg,
    "MANAGED_INDUSTRIAL_CREW_MINER_REQUIRED",
  );

  // And an escort wing with no combat hull is still refused.
  const minerRoster = buildIndustrialMiningCrewRoster(
    CREW_TYPE_ID.VENTURE,
    { contractID: "escort-roster-gate-miners", contractSerial: 2 },
  );
  const rejectedAsEscort =
    testing.normalizeManagedIndustrialCrewRoster(minerRoster, {
      fleetKind: "escort",
    });
  assert.equal(rejectedAsEscort.success, false);
  assert.equal(
    rejectedAsEscort.errorMsg,
    "MANAGED_INDUSTRIAL_CREW_COMBAT_REQUIRED",
  );
}

// A crew whose employer is on the grid holds the site. The proactive threat
// scan is what used to send a barge crew home the instant a belt rat came
// into range, which made "/hireling order <n> mine" useless in any belt that
// had rats in it -- the crew warped to the owner and warped straight back out.
function verifyGuardedCrewHoldsTheSite() {
  testing.clearState();
  const ownerCharacterID = 140000042;
  const entities = new Map();
  const scene = {
    systemID: 30000141,
    getEntityByID(entityID) {
      return entities.get(Number(entityID)) || null;
    },
    getDynamicEntities() {
      return [...entities.values()];
    },
  };

  const crewEntityIDs = [81_001, 81_002, 81_003];
  for (const [index, entityID] of crewEntityIDs.entries()) {
    entities.set(
      entityID,
      pristineCrewEntity(entityID, {
        x: index * 250,
        y: 0,
        z: 0,
      }),
    );
  }

  // Bounty and hull class the barge crew's doctrine refuses outright, so the
  // only question this case asks is whether the crew flees on sight.
  const beltRat = {
    itemID: 99_101,
    typeID: 23320,
    groupID: 562,
    categoryID: 11,
    itemName: "Guristas Abolisher",
    kind: "ship",
    nativeNpc: true,
    mode: "STOP",
    bubbleID: 1,
    bounty: 117_500,
    radius: 60,
    position: { x: 4_000, y: 0, z: 0 },
    conditionState: {
      shieldCharge: 1,
      armorDamage: 0,
      damage: 0,
    },
  };
  entities.set(beltRat.itemID, beltRat);

  // "/hireling order <n> mine" anchors the crew on the ship the employer is
  // flying, so the site ID and the owner's hull are the same entity.
  const ownerShip = {
    itemID: 9988400002000,
    typeID: 17476,
    kind: "ship",
    nativeNpc: false,
    mode: "STOP",
    bubbleID: 1,
    ownerID: ownerCharacterID,
    radius: 100,
    position: { x: 1_500, y: 0, z: 0 },
  };

  const bargePackage =
    resolveIndustrialMiningCrewPackage("barge_crew");
  const fleet = createFleet(scene, {
    operatorID: "industrial-hireling-guard",
    ownerCharacterID,
    siteID: ownerShip.itemID,
    entityIDs: crewEntityIDs,
    threatDoctrine: bargePackage.threatDoctrine,
  });

  // Employer absent: the scan still finds the rat, and nothing guards.
  assert.equal(
    testing.resolveManagedCrewGuardian(scene, fleet),
    null,
  );
  const unguardedThreat =
    testing.scanManagedIndustrialFleetThreat(
      scene,
      fleet,
      1_000,
    );
  assert.ok(unguardedThreat);
  assert.equal(unguardedThreat.entityID, beltRat.itemID);

  // Employer on the grid: guarded, by their own hull.
  entities.set(ownerShip.itemID, ownerShip);
  const ownerGuardian =
    testing.resolveManagedCrewGuardian(scene, fleet);
  assert.ok(ownerGuardian);
  assert.equal(ownerGuardian.kind, "owner");
  assert.equal(
    ownerGuardian.entity.itemID,
    ownerShip.itemID,
  );

  // A crew that only ever saw this rat comes back once it is covered.
  fleet.state = "aggressed";
  fleet.lastAggressorID = beltRat.itemID;
  fleet.lastAggressionProactive = true;
  fleet.retreatSitePosition = { x: 0, y: 0, z: 0 };
  assert.equal(
    testing.isManagedRetreatThreatStillPresent(
      scene,
      fleet,
      20_000,
    ),
    null,
  );

  // A crew that was actually shot stays away, guarded or not.
  fleet.lastAggressionProactive = false;
  const shotAtThreat =
    testing.isManagedRetreatThreatStillPresent(
      scene,
      fleet,
      40_000,
    );
  assert.ok(shotAtThreat);
  assert.equal(shotAtThreat.reason, "LAST_AGGRESSOR_PRESENT");

  // An escort wing the same employer hired guards the crew just as well.
  entities.delete(ownerShip.itemID);
  assert.equal(
    testing.resolveManagedCrewGuardian(scene, fleet),
    null,
  );
  const escortEntityIDs = [82_001, 82_002];
  for (const [index, entityID] of escortEntityIDs.entries()) {
    entities.set(
      entityID,
      pristineCrewEntity(entityID, {
        x: 1_000 + index * 250,
        y: 0,
        z: 0,
      }),
    );
  }
  const escortFleet = testing.createMiningFleetRecord({
    scene,
    source: "industrial_combat_crew",
    operatorKind: "industrial_hireling",
    operatorID: "industrial-hireling-guard-escort",
    createdByCharacterID: ownerCharacterID,
    cargoOwnerID: ownerCharacterID,
    systemID: scene.systemID,
    targetShipID: ownerShip.itemID,
    minerEntityIDs: escortEntityIDs,
    combatEntityIDs: escortEntityIDs,
    fleetKind: "escort",
    state: "escorting",
  });
  assert.equal(escortFleet.fleetKind, "escort");
  const escortGuardian =
    testing.resolveManagedCrewGuardian(scene, fleet);
  assert.ok(escortGuardian);
  assert.equal(escortGuardian.kind, "escort");
  assert.equal(
    escortEntityIDs.includes(escortGuardian.entity.itemID),
    true,
  );

  // A wing belonging to somebody else is not cover.
  escortFleet.createdByCharacterID = 140000043;
  escortFleet.cargoOwnerID = 140000043;
  assert.equal(
    testing.resolveManagedCrewGuardian(scene, fleet),
    null,
  );

  testing.clearState();
}

function main() {
  testing.clearState();
  verifyEveryCrewDoctrinePassesGovernance();
  verifyEveryTrafficDoctrinePassesGovernance();
  verifyEscortWeaponsMatchTheirHullClass();
  verifyEscortRosterNeedsNoMiner();
  verifyGuardedCrewHoldsTheSite();

  const entities = new Map();
  const controllers = new Map();
  const scene = {
    systemID: 30000140,
    getEntityByID(entityID) {
      return entities.get(Number(entityID)) || null;
    },
  };
  const direGuristas = {
    itemID: 99_001,
    typeID: 23334,
    groupID: 562,
    categoryID: 11,
    itemName: "Dire Guristas Destructor",
    kind: "ship",
    nativeNpc: true,
    mode: "STOP",
    bubbleID: 1,
    bounty: 36_000,
    radius: 40,
    position: { x: 2_000, y: 0, z: 0 },
    conditionState: {
      shieldCharge: 1,
      armorDamage: 0,
      damage: 0,
    },
  };
  entities.set(direGuristas.itemID, direGuristas);
  controllers.set(direGuristas.itemID, {
    definitionSnapshot: {
      profile: {
        name: "Dire Guristas Destructor",
        profileID: "retail_asteroid_guristas_frigate_23334",
      },
      loadout: {},
    },
  });

  const firstCrewEntityIDs = [71_001, 71_002, 71_003, 71_004];
  const secondCrewEntityIDs = [72_001, 72_002, 72_003, 72_004];
  for (const [index, entityID] of [
    ...firstCrewEntityIDs,
    ...secondCrewEntityIDs,
  ].entries()) {
    entities.set(
      entityID,
      pristineCrewEntity(entityID, {
        x: index * 250,
        y: 0,
        z: 0,
      }),
    );
    controllers.set(entityID, defenseController());
  }

  npcService.getControllerByEntityID = (entityID) =>
    controllers.get(Number(entityID)) || null;

  const orcaPackage =
    resolveIndustrialMiningCrewPackage(
      "orca_extraction_company",
    );
  const rorqualPackage =
    resolveIndustrialMiningCrewPackage(
      "rorqual_industrial_division",
    );
  assert.equal(
    orcaPackage.threatDoctrine.requiredCrewOvermatch,
    2,
  );
  assert.equal(
    orcaPackage.threatDoctrine.maximumThreatBountyISK,
    75_000,
  );
  assert.equal(
    rorqualPackage.threatDoctrine.requiredCrewOvermatch,
    1.75,
  );
  assert.equal(
    rorqualPackage.threatDoctrine.maximumThreatBountyISK,
    120_000,
  );

  const firstFleet = createFleet(scene, {
    operatorID: "industrial-hireling-test-1",
    ownerCharacterID: 140000006,
    siteID: 40008922,
    entityIDs: firstCrewEntityIDs,
    threatDoctrine: orcaPackage.threatDoctrine,
  });
  const singleCrewAssessment =
    testing.assessManagedIndustrialThreat(
      scene,
      firstFleet,
      direGuristas,
    );
  assert.equal(singleCrewAssessment.engage, true);
  assert.equal(
    singleCrewAssessment.reason,
    "KNOWN_NPC_OVERMATCH",
  );
  assert.equal(singleCrewAssessment.requiredOvermatch, 2);
  assert.equal(
    singleCrewAssessment.participatingFleets.length,
    1,
  );

  const secondFleet = createFleet(scene, {
    operatorID: "industrial-hireling-test-2",
    ownerCharacterID: 140000006,
    siteID: 40008922,
    entityIDs: secondCrewEntityIDs,
    threatDoctrine: rorqualPackage.threatDoctrine,
  });
  const combinedAssessment =
    testing.assessManagedIndustrialThreat(
      scene,
      firstFleet,
      direGuristas,
    );
  assert.equal(combinedAssessment.engage, true);
  assert.equal(
    combinedAssessment.participatingFleets.length,
    2,
  );
  assert.equal(
    combinedAssessment.plannedDroneCount,
    40,
  );
  assert.equal(
    combinedAssessment.defensePower,
    singleCrewAssessment.defensePower * 2,
  );
  assert.deepEqual(
    combinedAssessment.participatingFleets.map(
      (fleet) => fleet.fleetID,
    ),
    [firstFleet.fleetID, secondFleet.fleetID],
  );

  const unrelatedFleet = createFleet(scene, {
    operatorID: "industrial-hireling-test-other-owner",
    ownerCharacterID: 140000007,
    siteID: 40008922,
    entityIDs: [],
    threatDoctrine: rorqualPackage.threatDoctrine,
  });
  assert.equal(
    testing.listCoLocatedManagedIndustrialFleets(
      scene,
      firstFleet,
    ).includes(unrelatedFleet),
    false,
  );

  testing.clearState();
  const legacyFleet = createFleet(scene, {
    operatorID: "industrial-hireling-test-legacy",
    ownerCharacterID: 140000006,
    siteID: 40008923,
    entityIDs: firstCrewEntityIDs,
    threatDoctrine: null,
  });
  const legacyAssessment =
    testing.assessManagedIndustrialThreat(
      scene,
      legacyFleet,
      direGuristas,
    );
  assert.equal(legacyAssessment.engage, false);
  assert.equal(
    legacyAssessment.reason,
    "THREAT_BOUNTY_OUT_OF_POLICY",
  );

  console.log(
    "Managed industrial crew defense verification passed.",
  );
}

try {
  main();
} finally {
  npcService.getControllerByEntityID =
    originalGetControllerByEntityID;
  testing.clearState();
}
