const NPC_TABLE = Object.freeze({
  PROFILES: "npcProfiles",
  LOADOUTS: "npcLoadouts",
  LOOT_TABLES: "npcLootTables",
  SPAWN_GROUPS: "npcSpawnGroups",
});

// The doctrine catalogs reach the item registry and the fitting engine, which
// reach the game store. Every table below is only read while generating rows,
// so they load on first read and callers that just want LIVING_UNIVERSE_GROUPS
// pay nothing.
let governanceTables = null;

function doctrines() {
  if (governanceTables) return governanceTables;
  const traffic = require("../governance/trafficDoctrineCatalog");
  const regional = require("../governance/regionalTrafficDoctrineCatalog");
  const mining = require("../governance/multiRoleMiningDoctrineCatalog");
  governanceTables = {
    CARGO_PROFILES: traffic.CARGO_PROFILES,
    TRAFFIC_LOOT_TABLES: traffic.TRAFFIC_LOOT_TABLES,
    REGIONAL_SPAWN_GROUP_DEFINITIONS: regional.REGIONAL_SPAWN_GROUP_DEFINITIONS,
    ALL_TRAFFIC_DOCTRINES: Object.freeze([
      ...traffic.TRAFFIC_DOCTRINES,
      ...regional.REGIONAL_TRAFFIC_DOCTRINES,
      ...mining.getMultiRoleMiningDoctrines(),
      ...require("../governance/loreFleetLadder").getAuthoredDoctrines().filter(doctrine =>
        !traffic.TRAFFIC_DOCTRINES.some(existing => existing.doctrineID === doctrine.doctrineID)),
    ]),
  };
  return governanceTables;
}

// The one accessor for a doctrine's band. roleTaxonomy requires nothing, so this
// is not the lazy load above -- and reading the band through it is what keeps
// the second spelling, `wealthBand`, from having to be remembered here.
const { resolveDoctrineEquipmentBand } = require("../governance/roleTaxonomy");
const factionPlacement = require("./livingFactionPlacementPolicy");

const PASSIVE_BEHAVIOR_PROFILE_ID = "npc_passive_idle";
const CALDARI_STATE_FACTION_ID = 500001;
const CALDARI_NAVY_CORPORATION_ID = 1000035;

const AMBIENT_TRAFFIC_HAULER_LOADOUT_ID = "ambient_caldari_convoy_hauler_governed_v1";
const AMBIENT_TRAFFIC_ESCORT_LOADOUT_ID = "ambient_caldari_convoy_escort_governed_v1";
const AMBIENT_TRAFFIC_HAULER_PROFILE_ID = "ambient_caldari_state_hauler";
const AMBIENT_TRAFFIC_ESCORT_PROFILE_ID = "ambient_caldari_convoy_escort";
const AMBIENT_TRAFFIC_SPAWN_GROUP_ID = "ambient_caldari_logistics_convoy";
// The two hulls the convoy flies, and the only hand-typed type IDs left below
// `npc/`. They stay numbers, which is the opposite of the rule the governance
// directory keeps, and the reason is that these are not ships.
//
// 10826 is "Hauler" and 10999 is "Convoy Escort": CCP's own convoy entities,
// category 11, groups Convoy and Convoy Drone, both `published: false`.
// `doctrineAuthoring.itemTypeIDByName` refuses an unpublished row with "not
// something to fly", which is exactly right for a doctrine fit and exactly
// wrong for an ambient prop with no fitting on it -- see `hardwareFamily:
// "sdeEntityNpc"` below. Authoring these by name would mean weakening the rule
// that keeps unpublished placeholder hulls out of every real fit in the tree.
//
// So the guarantee comes from the other direction: AMBIENT_TRAFFIC_TYPE_NAMES
// pins each number to the item it must resolve to, and
// `ambientTrafficTypes.test.js` fails if the SDE ever disagrees.
const AMBIENT_TRAFFIC_HAULER_TYPE_ID = 10826;
const AMBIENT_TRAFFIC_ESCORT_TYPE_ID = 10999;

const AMBIENT_TRAFFIC_TYPES = Object.freeze({
  AMBIENT_TRAFFIC_HAULER_TYPE_ID,
  AMBIENT_TRAFFIC_ESCORT_TYPE_ID,
});

// The identifiers are named for the convoy role rather than for the hull, so
// every one of them needs an entry here; `checkTypeConstantNames` still pins
// the exact name, so this says "this constant is that item", not "stop
// checking".
const AMBIENT_TRAFFIC_TYPE_NAMES = Object.freeze({
  AMBIENT_TRAFFIC_HAULER_TYPE_ID: "Hauler",
  AMBIENT_TRAFFIC_ESCORT_TYPE_ID: "Convoy Escort",
});
const LIVING_PROFILE_PREFIX = "living_jita_";
const LIVING_LOADOUT_PREFIX = "living_jita_loadout_";
const ROLE_PACK_SIZES = factionPlacement.ROLE_PACK_SIZES;

const LIVING_UNIVERSE_GROUPS = Object.freeze({
  salvageStandard: "living_salvage_fleet",
  shuttle: "living_jita_shuttle_civilian",
  haulerCivilian: "living_jita_hauler_civilian",
  haulerStandard: "living_jita_hauler_standard",
  haulerBulk: "living_jita_hauler_bulk",
  haulerSecure: "living_jita_hauler_secure",
  haulerTrunk: "living_jita_hauler_trunk",
  convoyStandard: "living_jita_convoy_standard",
  convoyVeteran: "living_jita_convoy_veteran",
  convoySecure: "living_jita_convoy_secure_frontier",
  // The four rungs of the ore ladder, greenest first. `minerVeteran` (a second
  // wing of Ventures) and `minerCorporate` (an Orca over three Retrievers) are
  // gone: the ladder has one rung per hull class and an Orca is what tier four
  // brings, so both of them described a rung that no longer exists.
  minerStandard: "living_jita_miner_wing_standard",
  minerBarge: "living_jita_miner_wing_barge",
  minerExhumer: "living_jita_miner_wing_exhumer",
  minerElite: "living_jita_miner_wing_elite",
  minerLowsec: "living_jita_miner_wing_lowsec",
  minerIce: "living_jita_miner_wing_ice",
  policeRookie: "living_jita_police_patrol_rookie",
  policeStandard: "living_jita_police_patrol_standard",
  policeElite: "living_jita_police_patrol_elite",
  policeCommand: "living_jita_police_patrol_command",
  pirateStandard: "living_jita_pirate_gang_standard",
  pirateVeteran: "living_jita_pirate_gang_veteran",
  pirateElite: "living_jita_pirate_gang_elite",
  pirateCommand: "living_jita_pirate_gang_command",
  // Faction/role coverage packs. They are deliberately attached to the
  // existing family containers, so the population share arithmetic does not
  // grow a new family just to satisfy a role floor.
  coverageIndustryNetwork: "living_coverage_industry_network",
  coverageIndustryProduction: "living_coverage_industry_production",
  coverageMiningWing: "living_coverage_mining_wing",
  coverageMiningPirateWing: "living_coverage_mining_pirate_wing",
  coverageSalvageWing: "living_coverage_salvage_wing",
  coverageEscortWing: "living_coverage_escort_wing",
  coveragePoliceWing: "living_coverage_police_wing",
  coverageCombatWing: "living_coverage_combat_wing",
  coverageRaiderWing: "living_coverage_raider_wing",
  ...Object.fromEntries([
    "shuttle", "hauler", "courier", "market_operator", "manufacturer",
    "escort", "police", "miner", "mining_support", "highsec_pirate",
    "combat", "salvager",
  ].flatMap(role => (ROLE_PACK_SIZES[role] || [1]).map(size => [
    `rolePack_${role}_${size}`, `living_role_${role}_${size}`,
  ]))),
});

// Each authorable role needs a flight that can be packed to an exact faction
// quota. These governed, fitted doctrines are the single-row source for the
// role groups below. Combat roles expose only their complete formation size;
// mixed mining and salvage wings continue to use their authored compositions.
// The wing tackler fit of a fighting role pack (see the role pack groups below).
const ROLE_PACK_TACKLERS = Object.freeze({
  escort: "jita_escort_standard_merlin_tackle_v1",
  combat: "jita_combat_standard_merlin_tackle_v1",
});

const ROLE_PACK_DOCTRINES = Object.freeze({
  shuttle: "jita_shuttle_civilian_empty_v1",
  hauler: "jita_hauler_civilian_badger_v1",
  courier: "jita_courier_standard_badger_v1",
  market_operator: "jita_market_operator_standard_tayra_v1",
  manufacturer: "jita_manufacturer_standard_badger_v1",
  escort: "jita_escort_standard_merlin_v1",
  police: "jita_police_rookie_cormorant_v1",
  miner: "jita_miner_standard_venture_v1",
  mining_support: "jita_mining_support_porpoise_v2",
  highsec_pirate: "jita_pirate_standard_kestrel_v4",
  combat: "jita_combat_standard_merlin_v1",
  salvager: "jita_salvager_cormorant_v1",
});

function getLivingProfileID(doctrineID) {
  return `${LIVING_PROFILE_PREFIX}${String(doctrineID || "").trim()}`;
}

// The two reviewed pirate entry reuses keep their already-published package
// profile addresses. Adding living_ aliases would change legacy plan bytes
// because the runtime's first profile per doctrine would pick those aliases.
function getLoreProfileID(doctrineID) {
  const id = String(doctrineID || "").trim();
  return ["package_pirate_blood_roamer_entry", "package_pirate_sansha_roamer_entry"].includes(id)
    ? id : getLivingProfileID(id);
}

function getLivingLoadoutID(doctrineID) {
  return `${LIVING_LOADOUT_PREFIX}${String(doctrineID || "").trim()}`;
}

function buildLivingCargo(doctrine, role) {
  const cargo = role === "hauler"
    ? (doctrines().CARGO_PROFILES.hauler || []).map((entry, index) => ({
        typeID: entry.typeID,
        quantity: Math.max(
          1,
          Math.trunc((Number(entry.minQuantity || 1) + Number(entry.maxQuantity || 1)) / 2),
        ),
        singleton: false,
        cargoPurpose: index === 0 ? "primary_manifest" : "trade_manifest",
      }))
    : [];
  for (const entry of Array.isArray(doctrine && doctrine.droneBay) ? doctrine.droneBay : []) {
    cargo.push({
      typeID: entry.typeID,
      quantity: Math.max(1, Math.trunc(Number(entry.quantity) || 1)),
      singleton: false,
      flagID: 87,
      cargoPurpose: "drone_bay",
    });
  }
  return cargo;
}

function buildLivingDoctrineRows() {
  const profiles = [];
  const loadouts = [];
  for (const doctrine of doctrines().ALL_TRAFFIC_DOCTRINES) {
    const role = String(doctrine.role || "traffic");
    const pirate = role === "highsec_pirate";
    const police = role === "police";
    const miner = role === "miner";
    const industrial = miner || role === "mining_support";
    const corporationID = Number(doctrine.corporationID) ||
      (pirate ? 1000127 : (industrial ? 1000129 : CALDARI_NAVY_CORPORATION_ID));
    const factionID = Number(doctrine.factionID) ||
      (pirate ? 500010 : (industrial ? 500014 : CALDARI_STATE_FACTION_ID));
    const lootTableID = doctrine.recoveryPolicy && doctrine.recoveryPolicy.bonusLootTableID
      ? doctrine.recoveryPolicy.bonusLootTableID
      : null;
    const profileID = getLivingProfileID(doctrine.doctrineID);
    const loadoutID = getLivingLoadoutID(doctrine.doctrineID);
    const equipmentBand = resolveDoctrineEquipmentBand(doctrine);
    profiles.push({
      profileID,
      name: `Living Universe ${role} (${equipmentBand})`,
      description:
        "Governed player-hull NPC used by the persistent regional living-universe population.",
      aliases: [doctrine.doctrineID, `living ${role} ${equipmentBand}`],
      entityType: "npc",
      shipTypeID: doctrine.shipTypeID,
      presentationTypeID: doctrine.shipTypeID,
      corporationID,
      allianceID: 0,
      factionID,
      raceID: Number(doctrine.raceID) || undefined,
      behaviorProfileID: pirate ? "npc_brawler" : PASSIVE_BEHAVIOR_PROFILE_ID,
      loadoutID,
      lootTableID,
      shipNameTemplate: String(doctrine.shipNameTemplate || "").trim() || (police
        ? "Caldari Navy Patrol"
        : pirate
          ? "Guristas Roamer"
          : industrial
            ? "Independent Mining Vessel"
            : role === "salvager"
              ? "Corporate Wreck Recovery"
              : role === "hauler"
              ? "Independent Freight Vessel"
              : role === "escort"
                ? "Corporate Escort"
                : "Independent Capsuleer Traffic"),
      securityStatus: pirate ? Number(doctrine.securityStatus || -2) : 0,
      bounty: pirate ? Math.max(1, Number(doctrine.bounty) || 75_000) : 0,
      spawnDistanceMeters: 20_000,
      preferredTargetMode: pirate ? "nearestPlayer" : "none",
      hardwareFamily: "sdeEntityNpc",
      hostileResponseThreshold: pirate ? 10 : -5,
      friendlyResponseThreshold: 5,
      miningRole: miner ? "miner" : undefined,
      livingUniverseTraffic: true,
    });
    loadouts.push({
      loadoutID,
      name: `Living Universe ${doctrine.doctrineID}`,
      modules: doctrine.modules || [],
      charges: doctrine.charges || [],
      cargo: buildLivingCargo(doctrine, role),
      ...(industrial ? { droneBay: doctrine.droneBay || [], defenseFlights: doctrine.defenseFlights || [] } : {}),
      governance: {
        enabled: true,
        doctrineID: doctrine.doctrineID,
        doctrineRevision: doctrine.doctrineRevision,
        ...(String(doctrine.doctrineID).startsWith("lore_") ? {
          ...(doctrine.fleetRole ? { fleetRole: doctrine.fleetRole } : {}),
          ...(doctrine.engagementRangeMeters > 0 ? { engagementRangeMeters: doctrine.engagementRangeMeters } : {}),
        } : {}),
        role,
        ...(doctrine.skillTier ? { skillTier: doctrine.skillTier } : {}),
        ...(doctrine.subprofile ? { subprofile: doctrine.subprofile } : {}),
        equipmentBand,
        ...(doctrine.logisticsProfile ? { logisticsProfile: doctrine.logisticsProfile } : {}),
        ...(doctrine.miningProfile ? { miningProfile: doctrine.miningProfile } : {}),
        ...(doctrine.miningSupportProfile
          ? { miningSupportProfile: doctrine.miningSupportProfile }
          : {}),
        ...(Array.isArray(doctrine.pilotSkills) && doctrine.pilotSkills.length > 0
          ? { pilotSkills: doctrine.pilotSkills }
          : {}),
        ...(Array.isArray(doctrine.droneBay) && doctrine.droneBay.length > 0
          ? { droneBay: doctrine.droneBay }
          : {}),
        ...(doctrine.survivabilityProfile
          ? { survivabilityProfile: doctrine.survivabilityProfile }
          : {}),
        ...(doctrine.recoveryPolicy || {}),
      },
    });
  }
  return { profiles, loadouts };
}

function buildLivingSpawnGroups() {
  const byDoctrineID = new Map(
    doctrines().ALL_TRAFFIC_DOCTRINES.map((doctrine) => [doctrine.doctrineID, getLivingProfileID(doctrine.doctrineID)]),
  );
  const entry = (doctrineID, count = 1) => ({
    profileID: byDoctrineID.get(doctrineID),
    count,
  });
  const group = (spawnGroupID, name, entries) => ({
    spawnGroupID,
    name,
    description: "Persistent Jita-area living-universe flight using governed player-ship fittings.",
    aliases: [spawnGroupID.replace(/_/g, " ")],
    entityType: "npc",
    entries,
  });
  return [
    group(LIVING_UNIVERSE_GROUPS.salvageStandard, "Salvage Fleet", [entry("jita_salvager_cormorant_v1"), entry("jita_escort_standard_merlin_v1"), entry("jita_escort_standard_merlin_tackle_v1")]),
    group(LIVING_UNIVERSE_GROUPS.shuttle, "Independent Shuttle", [
      entry("jita_shuttle_civilian_empty_v1"),
    ]),
    // Freight flies as freighters only. Escorts are no longer part of the
    // formation: they are reserved per shipment against cargo value and route
    // risk, so the hulls that used to ride along as permanent guards are
    // freighters here instead.
    group(LIVING_UNIVERSE_GROUPS.haulerCivilian, "Badger Freight Wing", [
      entry("jita_hauler_civilian_badger_v1", 3),
    ]),
    group(LIVING_UNIVERSE_GROUPS.haulerStandard, "Tayra Freight Wing", [
      entry("jita_hauler_standard_tayra_v1", 3),
    ]),
    group(LIVING_UNIVERSE_GROUPS.haulerBulk, "Bulk Tayra Freight Wing", [
      entry("jita_hauler_bulk_tayra_v2", 3),
    ]),
    group(LIVING_UNIVERSE_GROUPS.haulerSecure, "Low-Security Bustard Freight Wing", [
      entry("jita_hauler_secure_bustard_v3", 3),
    ]),
    group(LIVING_UNIVERSE_GROUPS.haulerTrunk, "Regional Charon Trunk Freight Wing", [
      entry("jita_hauler_trunk_charon_v2", 3),
    ]),
    group(LIVING_UNIVERSE_GROUPS.convoyStandard, "Standard Freight Wing", [
      entry("jita_hauler_civilian_badger_v1", 3),
    ]),
    group(LIVING_UNIVERSE_GROUPS.convoyVeteran, "Veteran Freight Wing", [
      entry("jita_hauler_standard_tayra_v1", 3),
    ]),
    group(LIVING_UNIVERSE_GROUPS.convoySecure, "Frontier Secure Freight Wing", [
      entry("jita_hauler_secure_convoy_bustard_v4", 3),
    ]),
    group(LIVING_UNIVERSE_GROUPS.minerStandard, "Venture Mining Wing", [
      entry("jita_miner_standard_venture_v1", 4),
    ]),
    group(LIVING_UNIVERSE_GROUPS.minerBarge, "Mining Barge Wing", [
      entry("jita_miner_corporate_retriever_v2", 4),
    ]),
    group(LIVING_UNIVERSE_GROUPS.minerExhumer, "Exhumer Mining Wing", [
      entry("jita_miner_elite_hulk_v2", 4),
    ]),
    group(LIVING_UNIVERSE_GROUPS.minerElite, "Boosted Exhumer Mining Wing", [
      entry("jita_mining_support_orca_v2"),
      entry("jita_miner_elite_hulk_v2", 3),
    ]),
    group(LIVING_UNIVERSE_GROUPS.minerLowsec, "Low-Security Mining Wing", [
      entry("jita_mining_support_porpoise_v2"),
      entry("jita_miner_lowsec_skiff_v2", 3),
    ]),
    group(LIVING_UNIVERSE_GROUPS.minerIce, "Corporate Ice Mining Wing", [
      entry("jita_mining_support_orca_v2"),
      entry("jita_ice_miner_mackinaw_v2", 3),
    ]),
    group(LIVING_UNIVERSE_GROUPS.policeRookie, "Caldari Navy Rookie Patrol", [
      entry("jita_police_rookie_cormorant_v1"),
      entry("jita_police_rookie_kestrel_v1"),
      entry("jita_police_rookie_merlin_v1"),
    ]),
    group(LIVING_UNIVERSE_GROUPS.policeStandard, "Caldari Navy Patrol", [
      entry("jita_police_standard_caracal_v1"),
      entry("jita_police_standard_moa_drone_v4"),
      entry("jita_police_standard_osprey_v4"),
    ]),
    group(LIVING_UNIVERSE_GROUPS.policeElite, "Caldari Navy Veteran Patrol", [
      entry("jita_police_elite_ferox_v4"),
      entry("jita_police_elite_caracal_v1"),
      entry("jita_police_standard_moa_drone_v4"),
    ]),
    group(LIVING_UNIVERSE_GROUPS.policeCommand, "Caldari Navy Command Patrol", [
      entry("jita_police_command_rokh_v4"),
      entry("jita_police_elite_ferox_v4"),
      entry("jita_police_standard_osprey_v4"),
    ]),
    group(LIVING_UNIVERSE_GROUPS.pirateStandard, "Guristas Roaming Gang", [
      entry("jita_pirate_standard_kestrel_v4"),
      entry("jita_pirate_standard_merlin_v4"),
      entry("jita_pirate_standard_cormorant_v1", 2),
    ]),
    group(LIVING_UNIVERSE_GROUPS.pirateVeteran, "Guristas Veteran Gang", [
      entry("jita_pirate_elite_caracal_v1"),
      entry("jita_pirate_veteran_moa_drone_v4"),
      entry("jita_pirate_veteran_cormorant_v1", 2),
    ]),
    group(LIVING_UNIVERSE_GROUPS.pirateElite, "Guristas Elite Gang", [
      entry("jita_pirate_elite_drake_v4"),
      entry("jita_pirate_elite_caracal_v1"),
      entry("jita_pirate_veteran_moa_drone_v4"),
      entry("jita_pirate_elite_blackbird_v4"),
    ]),
    group(LIVING_UNIVERSE_GROUPS.pirateCommand, "Guristas Command Gang", [
      entry("jita_pirate_command_raven_v4"),
      entry("jita_pirate_elite_drake_v4"),
      entry("jita_pirate_elite_caracal_v1"),
      entry("jita_pirate_elite_blackbird_v4"),
    ]),
    group(LIVING_UNIVERSE_GROUPS.coverageIndustryNetwork, "Faction Industry Network Coverage", [
      entry("jita_shuttle_civilian_empty_v1"),
      entry("jita_courier_standard_badger_v1"),
      entry("jita_market_operator_standard_tayra_v1"),
    ]),
    group(LIVING_UNIVERSE_GROUPS.coverageIndustryProduction, "Faction Industry Production Coverage", [
      entry("jita_manufacturer_standard_badger_v1"),
      entry("jita_hauler_civilian_badger_v1", 2),
    ]),
    group(LIVING_UNIVERSE_GROUPS.coverageMiningWing, "Faction Mining Coverage Wing", [
      entry("jita_miner_standard_venture_v1"),
      entry("jita_mining_support_porpoise_v2"),
      entry("jita_miner_standard_venture_v1", 2),
    ]),
    group(LIVING_UNIVERSE_GROUPS.coverageMiningPirateWing, "Faction Pirate Mining Coverage Wing", [
      entry("jita_miner_lowsec_skiff_v2"),
      entry("jita_mining_support_porpoise_v2"),
      entry("jita_miner_lowsec_skiff_v2", 2),
    ]),
    group(LIVING_UNIVERSE_GROUPS.coverageSalvageWing, "Faction Salvage Coverage Wing", [
      entry("jita_salvager_cormorant_v1"),
      entry("jita_escort_standard_merlin_v1"),
      entry("jita_escort_standard_merlin_tackle_v1"),
    ]),
    group(LIVING_UNIVERSE_GROUPS.coverageEscortWing, "Faction Escort Coverage Wing", [
      entry("jita_escort_standard_merlin_v1", 2),
      entry("jita_escort_standard_merlin_tackle_v1"),
    ]),
    group(LIVING_UNIVERSE_GROUPS.coveragePoliceWing, "Faction Police Coverage Wing", [
      entry("jita_police_rookie_cormorant_v1"),
      entry("jita_police_rookie_kestrel_v1"),
      entry("jita_police_rookie_merlin_v1"),
    ]),
    group(LIVING_UNIVERSE_GROUPS.coverageCombatWing, "Faction Combat Coverage Wing", [
      entry("jita_combat_standard_merlin_v1", 2),
      entry("jita_combat_standard_merlin_tackle_v1"),
    ]),
    group(LIVING_UNIVERSE_GROUPS.coverageRaiderWing, "Faction Raider Coverage Wing", [
      entry("jita_pirate_standard_kestrel_v4"),
      entry("jita_pirate_standard_merlin_v4"),
      entry("jita_pirate_standard_cormorant_v1", 2),
    ]),
    ...Object.entries(ROLE_PACK_DOCTRINES).flatMap(([role, doctrineID]) => (
      (ROLE_PACK_SIZES[role] || [1]).map(size => group(
        LIVING_UNIVERSE_GROUPS[`rolePack_${role}_${size}`],
        `Living Universe ${role} role pack (${size})`,
        // A fighting pack of more than one hull carries one tackler (owner,
        // 28 Oct 2026): the last hull flies the role's scram-and-web fit.
        ROLE_PACK_TACKLERS[role] && size > 1
          ? [entry(doctrineID, size - 1), entry(ROLE_PACK_TACKLERS[role])]
          : [entry(doctrineID, size)],
      ))
    )),
    ...doctrines().REGIONAL_SPAWN_GROUP_DEFINITIONS.map((definition) => group(
      definition.spawnGroupID,
      definition.name,
      definition.entries.map((regionalEntry) => entry(
        regionalEntry.doctrineID,
        regionalEntry.count,
      )),
    )),
  ];
}

function buildProfile({
  profileID,
  name,
  aliases,
  typeID,
  shipNameTemplate,
  spawnDistanceMeters,
  loadoutID,
}) {
  return {
    profileID,
    name,
    description:
      "Passive Caldari civilian traffic used by the virtual ambient-traffic route runtime.",
    aliases,
    entityType: "npc",
    shipTypeID: typeID,
    presentationTypeID: typeID,
    corporationID: CALDARI_NAVY_CORPORATION_ID,
    allianceID: 0,
    factionID: CALDARI_STATE_FACTION_ID,
    behaviorProfileID: PASSIVE_BEHAVIOR_PROFILE_ID,
    loadoutID,
    lootTableID: null,
    shipNameTemplate,
    securityStatus: 0,
    bounty: 0,
    spawnDistanceMeters,
    preferredTargetMode: "none",
    // Civilian convoy hulls are SDE entity ships with no combat fitting. Use
    // the native pass-through hardware family instead of a player-race label;
    // npcHardwareCatalog validates hardware capabilities, not hull ethnicity.
    hardwareFamily: "sdeEntityNpc",
    hostileResponseThreshold: -11,
    friendlyResponseThreshold: -11,
    ambientTraffic: true,
  };
}

function buildGeneratedRows() {
  const livingDoctrineRows = buildLivingDoctrineRows();
  return Object.freeze({
    [NPC_TABLE.PROFILES]: Object.freeze([
      buildProfile({
        profileID: AMBIENT_TRAFFIC_HAULER_PROFILE_ID,
        name: "Caldari State Logistics Hauler",
        aliases: ["state logistics hauler", "ambient hauler", "civilian hauler"],
        typeID: AMBIENT_TRAFFIC_HAULER_TYPE_ID,
        shipNameTemplate: "State Logistics Hauler",
        spawnDistanceMeters: 28_000,
        loadoutID: AMBIENT_TRAFFIC_HAULER_LOADOUT_ID,
      }),
      buildProfile({
        profileID: AMBIENT_TRAFFIC_ESCORT_PROFILE_ID,
        name: "Caldari State Convoy Escort",
        aliases: ["state convoy escort", "ambient escort", "convoy escort"],
        typeID: AMBIENT_TRAFFIC_ESCORT_TYPE_ID,
        shipNameTemplate: "State Convoy Escort",
        spawnDistanceMeters: 24_000,
        loadoutID: AMBIENT_TRAFFIC_ESCORT_LOADOUT_ID,
      }),
      ...livingDoctrineRows.profiles,
    ]),
    [NPC_TABLE.LOADOUTS]: Object.freeze([
      {
        loadoutID: AMBIENT_TRAFFIC_HAULER_LOADOUT_ID,
        name: "Ambient Caldari Convoy Governed Civilian Hauler",
        modules: [],
        charges: [],
        cargo: [],
        governance: {
          enabled: true,
          doctrineID: "ambient_caldari_convoy_hauler_v1",
          doctrineRevision: 1,
          role: "hauler",
          equipmentBand: "civilian",
          procurementPolicy: "corporation_issued",
          recoverabilityPolicyID: "phase3_governed_default",
          fittedModuleDropChance: 0,
          cargoSurvivalChance: 0.5,
        },
      },
      {
        loadoutID: AMBIENT_TRAFFIC_ESCORT_LOADOUT_ID,
        name: "Ambient Caldari Convoy Governed Standard Escort",
        modules: [],
        charges: [],
        cargo: [],
        governance: {
          enabled: true,
          doctrineID: "ambient_caldari_convoy_escort_v1",
          doctrineRevision: 1,
          role: "escort",
          equipmentBand: "standard",
          procurementPolicy: "corporation_issued",
          recoverabilityPolicyID: "phase3_governed_default",
          fittedModuleDropChance: 0,
          cargoSurvivalChance: 0.5,
        },
      },
      ...livingDoctrineRows.loadouts,
    ]),
    [NPC_TABLE.LOOT_TABLES]: doctrines().TRAFFIC_LOOT_TABLES,
    [NPC_TABLE.SPAWN_GROUPS]: Object.freeze([
      {
        spawnGroupID: AMBIENT_TRAFFIC_SPAWN_GROUP_ID,
        name: "Caldari State Logistics Convoy",
        description:
          "One civilian Caldari hauler with two passive escorts for scheduled ambient traffic.",
        aliases: ["ambient convoy", "state logistics convoy", "jita convoy"],
        entityType: "npc",
        entries: [
          {
            profileID: AMBIENT_TRAFFIC_HAULER_PROFILE_ID,
            count: 1,
          },
          {
            profileID: AMBIENT_TRAFFIC_ESCORT_PROFILE_ID,
            count: 2,
          },
        ],
      },
      ...buildLivingSpawnGroups(),
    ]),
  });
}

let cachedRowsByTableName = null;

function getAmbientTrafficGeneratedRows(tableName) {
  if (!cachedRowsByTableName) {
    cachedRowsByTableName = buildGeneratedRows();
  }
  return cachedRowsByTableName[tableName] || [];
}

module.exports = {
  AMBIENT_TRAFFIC_HAULER_PROFILE_ID,
  AMBIENT_TRAFFIC_ESCORT_PROFILE_ID,
  AMBIENT_TRAFFIC_SPAWN_GROUP_ID,
  AMBIENT_TRAFFIC_HAULER_TYPE_ID,
  AMBIENT_TRAFFIC_ESCORT_TYPE_ID,
  AMBIENT_TRAFFIC_TYPES,
  AMBIENT_TRAFFIC_TYPE_NAMES,
  LIVING_UNIVERSE_GROUPS,
  ROLE_PACK_DOCTRINES,
  ROLE_PACK_TACKLERS,
  getLivingProfileID,
  getLoreProfileID,
  getAmbientTrafficGeneratedRows,
  // Owner, 28 Oct 2026 (fights-tackle-refit): which fit each role's tackler
  // replaces, for the existing-world refit (_secondary/wingTacklerRefit.js).
  roleTacklerPairs: () => Object.entries(ROLE_PACK_TACKLERS)
    .map(([role, doctrineID]) => ({ role, doctrineID, tacklerOf: ROLE_PACK_DOCTRINES[role] })),
};
