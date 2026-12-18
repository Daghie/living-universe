"use strict";

// The Imperial Procession: an Avatar and its escort, parading around Amarr.
//
// This catalog exists only to make seven hulls addressable by profile ID. It
// declares no spawn group and no pool, so nothing in the population plan can
// reach it -- the rows put no hull in space on their own, the same arrangement
// packageDoctrineCatalog.js uses and for the same reason. The procession is
// spawned explicitly, by profile ID, from _secondary/imperialProcession.js.
//
// Three facts about these hulls are deliberate and load-bearing:
//
//   Unpiloted. They are spawned through spawnNpcBatchInSystem, which is
//   unpiloted by construction, so they carry no character, no portrait and no
//   Local presence. That is the easter egg's whole premise and it is a property
//   of the spawn path rather than of anything declared here. See the
//   pilotCharacterID note in nativeNpcService.js.
//
//   Unarmed. The fits are tank only. A procession that never shoots does not
//   need a gun, and leaving the highs empty means there is no turret, launcher,
//   ammunition or charge-selector decision to get wrong -- the class of mistake
//   SHIP-DOCTRINES.md opens by warning about. The locking a player sees on grid
//   is driven by the runtime through scene.finalizeTargetLock, which involves no
//   weapon at all.
//
//   Worthless. Zero bounty and nothing recoverable. These are killable on
//   purpose, but a capital hull that cannot fight back would otherwise be an
//   ISK faucet, so there is nothing to farm and nothing to salvage.

const path = require("path");

const {
  defineDoctrine,
} = require(path.join(__dirname, "./doctrineAuthoring"));

const IMPERIAL_PROCESSION_DOCTRINE_REVISION = 1;
const IMPERIAL_PROCESSION_VALIDATION_PROFILE = "imperial_procession_strict_v1";

// Imperial Navy, so the hulls read as Amarr Empire rather than as rats.
const AMARR = Object.freeze({
  factionID: 500003,
  corporationID: 1000084,
});

const NPC_TABLE = Object.freeze({
  PROFILES: "npcProfiles",
  LOADOUTS: "npcLoadouts",
  BEHAVIOR_PROFILES: "npcBehaviorProfiles",
});

// One behaviour profile for all seven hulls, and every knob on it points the
// same way: do nothing. The procession's movement, formation and locking are
// driven frame by frame from imperialProcession.js, so anything the stock
// behaviour loop decided for itself would be a second author fighting the
// first. autoAggro false is the one that matters -- these hulls lock players
// and must never shoot them.
const PROCESSION_BEHAVIOR_PROFILE_ID = "imperial_procession_passive";

const PROCESSION_BEHAVIOR_PROFILE = Object.freeze({
  behaviorProfileID: PROCESSION_BEHAVIOR_PROFILE_ID,
  name: "Imperial Procession Escort",
  thinkIntervalMs: 2000,
  autoAggro: false,
  autoAggroTargetClasses: [],
  targetPreference: "none",
  movementMode: "hold",
  aggressionRangeMeters: 0,
  leashRangeMeters: 0,
  returnToHomeWhenIdle: false,
});

// Tank only, and the bands are what the validator accepted rather than what
// looked right: a capital hull carrying this little is far under `elite`, which
// is the band that refuses least.
const HULLS = Object.freeze([
  Object.freeze({
    key: "flagship",
    hull: "Avatar",
    profileID: "imperial_procession_flagship",
    doctrineID: "imperial_procession_flagship_v1",
    loadoutID: "imperial_procession_flagship_loadout",
    presentationName: "Imperial Flagship",
    modules: Object.freeze([
      "Damage Control II",
      "Capital Armor Repairer II",
      "EM Armor Hardener II",
      "Thermal Armor Hardener II",
    ]),
  }),
  Object.freeze({
    key: "guard",
    hull: "Aeon",
    profileID: "imperial_procession_guard",
    doctrineID: "imperial_procession_guard_v1",
    loadoutID: "imperial_procession_guard_loadout",
    presentationName: "Imperial Guard",
    modules: Object.freeze([
      "Damage Control II",
      "Capital Armor Repairer II",
      "EM Armor Hardener II",
    ]),
  }),
  Object.freeze({
    key: "escort",
    hull: "Revelation Navy Issue",
    profileID: "imperial_procession_escort",
    doctrineID: "imperial_procession_escort_v1",
    loadoutID: "imperial_procession_escort_loadout",
    presentationName: "Imperial Escort",
    modules: Object.freeze([
      "Damage Control II",
      "Capital Armor Repairer II",
      "EM Armor Hardener II",
    ]),
  }),
]);

// Built on first read rather than at require time, for the reason
// allianceWarDoctrineCatalog.js gives: npcCatalogRegistry is on npcData's
// require path, and each fit below resolves item names and runs full strict
// validation. Requiring this module must not pay for that.
let builtDoctrines = null;

function buildDoctrines() {
  return HULLS.map((entry) => ({
    ...entry,
    doctrine: defineDoctrine({
      doctrineID: entry.doctrineID,
      doctrineRevision: IMPERIAL_PROCESSION_DOCTRINE_REVISION,
      validationProfile: IMPERIAL_PROCESSION_VALIDATION_PROFILE,
      equipmentBand: "elite",
      role: "escort",
      hull: entry.hull,
      modules: [...entry.modules],
    }),
  }));
}

function getBuiltEntries() {
  if (!builtDoctrines) {
    builtDoctrines = Object.freeze(buildDoctrines());
  }
  return builtDoctrines;
}

function getImperialProcessionDoctrines() {
  return getBuiltEntries().map((entry) => entry.doctrine);
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function buildProfileRow(entry) {
  const { doctrine } = entry;
  return {
    profileID: entry.profileID,
    name: entry.presentationName,
    description:
      "Imperial Procession showpiece: an unpiloted Amarr Empire capital that " +
      "parades around Amarr and locks what it passes, but never fires.",
    aliases: [],
    entityType: "npc",
    shipTypeID: doctrine.shipTypeID,
    presentationTypeID: doctrine.shipTypeID,
    presentationName: entry.presentationName,
    corporationID: AMARR.corporationID,
    allianceID: 0,
    factionID: AMARR.factionID,
    // The fit is guaranteed by the doctrine validation above, so there is no
    // faction weapon allow-list to match -- and nothing to match it against,
    // because these hulls carry no weapon.
    hardwareFamily: "governedDoctrine",
    behaviorProfileID: PROCESSION_BEHAVIOR_PROFILE_ID,
    loadoutID: entry.loadoutID,
    lootTableID: "parity_diamond_entities_pending_loot",
    shipNameTemplate: entry.presentationName,
    securityStatus: 0,
    // Zero, and it is the reason the procession can be killable at all.
    //
    // `bountyAuthored` is not decoration. Without it a zero reads as "unset" and
    // npcPresentation prices the hull off its class -- which paid 1,500,000 ISK
    // per capital, on seven hulls that cannot shoot back, on a respawning timer.
    // The unit test asserting `bounty === 0` on this row passed the whole time;
    // it took spawning one to find it.
    bounty: 0,
    bountyAuthored: true,
    spawnDistanceMeters: 0,
    preferredTargetMode: "invoker",
    hostileResponseThreshold: -5,
    friendlyResponseThreshold: 5,
    capitalNpc: true,
    capitalClassID: null,
  };
}

function buildLoadoutRow(entry) {
  const { doctrine } = entry;
  return {
    loadoutID: entry.loadoutID,
    name: entry.presentationName,
    modules: cloneValue(doctrine.modules),
    charges: [],
    droneBay: [],
    defenseFlights: [],
    governance: {
      enabled: true,
      doctrineID: doctrine.doctrineID,
      doctrineRevision: IMPERIAL_PROCESSION_DOCTRINE_REVISION,
      role: doctrine.role,
      equipmentBand: doctrine.equipmentBand,
      validationProfile: IMPERIAL_PROCESSION_VALIDATION_PROFILE,
      strictFitValidation: true,
      procurementPolicy: "empire_issued",
      recoverabilityPolicyID: "imperial_procession_v1",
      // Nothing survives a showpiece. See the header.
      fittedModuleDropChance: 0,
      fittedModuleDropChances: { techOne: 0, techTwo: 0, specialGrade: 0 },
      cargoSurvivalChance: 0,
      pilotSkills: cloneValue(doctrine.pilotSkills),
    },
  };
}

function getImperialProcessionGeneratedRows(tableName) {
  if (tableName === NPC_TABLE.PROFILES) {
    return getBuiltEntries().map(buildProfileRow);
  }
  if (tableName === NPC_TABLE.LOADOUTS) {
    return getBuiltEntries().map(buildLoadoutRow);
  }
  if (tableName === NPC_TABLE.BEHAVIOR_PROFILES) {
    return [cloneValue(PROCESSION_BEHAVIOR_PROFILE)];
  }
  return [];
}

// What the runtime spawns, and how many of each. The order is the order the
// formation slots are dealt in, so it is the flagship first.
const PROCESSION_ROSTER = Object.freeze([
  Object.freeze({ profileID: "imperial_procession_flagship", amount: 1 }),
  Object.freeze({ profileID: "imperial_procession_guard", amount: 2 }),
  Object.freeze({ profileID: "imperial_procession_escort", amount: 4 }),
]);

module.exports = {
  AMARR,
  HULLS,
  PROCESSION_BEHAVIOR_PROFILE_ID,
  PROCESSION_ROSTER,
  getImperialProcessionDoctrines,
  getImperialProcessionGeneratedRows,
};
