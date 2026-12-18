"use strict";

// LANE A2 (item 87 P1) - the NPC profile/loadout rows a corp flight's hull
// spawns from, and the fitted shape the actor carries.
//
// livingMissionHullState.spawn asks the npc service for
// profileQuery: actor.profileID (livingMissionHullState.js:101). The corp actor
// shape (corpHulls.corpActorShape, C2) names that profile
// "player_corp_member_<characterID>" - one per member, because the member's own
// hull type (and later its fit) is what flies. No such stock row exists, so a
// materialized corp hull would fail PROFILE_NOT_FOUND and no member would ever
// appear in space (owner Q3/Q9). This module publishes those rows through the
// same runtime npc row source the on-grid haul hulls use
// (playerCorpHaulWiring.buildHaulHulls): npcProfiles + npcLoadouts, rebuilt
// when the member's active hull changes.
//
// fittedShipOf(member) -> { shipTypeID, modules, skills, profileID } is the
// identity.fittedShipOf the flight runtime takes (BC6 fitted fields; the
// profileID is the row above). The physical fitting is not read yet (the item
// store fit is not wired): the hull type alone gives the right align/warp and
// a hull that renders; modules stay empty (unarmed, as the haul picture was).
//
// FROZEN SHAPE (composition root / wiring seam):
//   createCorpFlightHullRows({ registry, typeName?, memberName?, log?, now? })
//     -> { profileFor(member) -> profileID, fittedShipOf(member) -> fitted,
//          publish() -> { success, rows }, rows(), clear() }
//   Without a registry the builder still answers fittedShipOf with the same
//   profileID and keeps the rows for inspection (tests).

const PROFILE_PREFIX = "player_corp_member_";
const ROW_SOURCE_KEY = "playerCorpFlightHulls";

// Item 87 fixR8 (X5): the native spawn validator (npcHardwareCatalog.
// validateNpcHardwareDefinition) refuses a profile whose hardware family it
// cannot resolve (NPC_NATIVE_HARDWARE_FAMILY_UNSUPPORTED), and a row with no
// faction, no miningRole and no hardwareFamily resolves to none - so no corp
// hull ever spawned. Each row names its family from the member's career:
//  - miningOps: the catalog's family for hulls driven by the mining runtime
//    rather than the combat AI ("authored miner/hauler hulls", unarmed, no
//    weapon allow-list). Miners, and the hauling careers (industrialist, the
//    legacy hauler, logistics: haul/salvage runs).
//  - governedDoctrine: the catalog's family for a player hull whose fit is
//    guaranteed by doctrine governance (these rows carry the governance block,
//    strict fit validation, and no modules). Combat (incl. mission) and
//    explorer pilots: claiming miningOps for them would make a combat hull an
//    ore ship, which the catalog's own comment calls a lie.
// Nothing else reads the field (it only selects the validator's branch).
const MINING_OPS_CAREERS = new Set(["miner", "industrialist", "hauler", "logistics"]);
function hardwareFamilyOf(member) {
  return MINING_OPS_CAREERS.has(String((member && member.careerRole) || "")) ? "miningOps" : "governedDoctrine";
}

// The governance block's doctrine role must be one the doctrine catalog declares
// (validateGovernedNpcDefinition: NPC_DOCTRINE_ROLE_NOT_DECLARED refused the old
// "corp_work"): a miner is a "miner", the hauling careers "hauler", the rest "combat".
function governanceRoleOf(member) {
  const career = String((member && member.careerRole) || "");
  if (career === "miner") return "miner";
  return MINING_OPS_CAREERS.has(career) ? "hauler" : "combat";
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createCorpFlightHullRows(deps = {}) {
  const registry = deps.registry && typeof deps.registry.registerRuntimeNpcRowSource === "function" ? deps.registry : null;
  const typeName = typeof deps.typeName === "function" ? deps.typeName : (id) => `Type ${id}`;
  const memberName = typeof deps.memberName === "function" ? deps.memberName : null;
  const log = deps.log || null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const rows = new Map(); // profileID -> { profile, loadout, shipTypeID }
  let published = null;

  function publish() {
    if (!registry) return { success: true, rows: [...rows.values()] };
    const all = [...rows.values()];
    published = registry.registerRuntimeNpcRowSource({
      key: ROW_SOURCE_KEY,
      getRows: (tableName) => (tableName === "npcProfiles"
        ? all.map((row) => row.profile)
        : tableName === "npcLoadouts" ? all.map((row) => row.loadout) : []),
    });
    return published || { success: true, rows: all };
  }

  // The member's active hull type (or the career hull type on a bare row).
  function hullTypeOf(member) {
    const hullID = member && member.activeHullID;
    const hangar = member && Array.isArray(member.hangar) ? member.hangar : [];
    const hull = hullID ? hangar.find((entry) => entry && entry.hullID === hullID) || null : null;
    return toPositiveInt(hull && hull.typeID, 0) || toPositiveInt(member && member.hullTypeID, 0);
  }

  function profileRowID(characterID) {
    return `${PROFILE_PREFIX}${toPositiveInt(characterID, 0)}`;
  }

  // Publishes (or updates) the member's profile row for its current hull and
  // answers the profileID the actor shape names.
  function profileFor(member, { publishNow = true } = {}) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    if (!characterID) return null;
    const profileID = profileRowID(characterID);
    const shipTypeID = hullTypeOf(member);
    if (!shipTypeID) return rows.has(profileID) ? profileID : null;
    const hardwareFamily = hardwareFamilyOf(member);
    const prior = rows.get(profileID);
    if (prior && prior.shipTypeID === shipTypeID && prior.profile.hardwareFamily === hardwareFamily) return profileID;
    const loadoutID = `${profileID}_loadout`;
    const hullName = typeName(shipTypeID) || `Type ${shipTypeID}`;
    const name = memberName ? memberName(member) : String(member && member.pilot && member.pilot.characterName || `Member ${characterID}`);
    rows.set(profileID, {
      shipTypeID,
      profile: {
        profileID,
        name,
        description: "A player corporation member's ship, flying its work on the corp flight engine.",
        aliases: [],
        entityType: "npc",
        hardwareFamily,
        shipTypeID,
        presentationTypeID: shipTypeID,
        presentationName: hullName,
        // C2: identity comes from the actor at spawn (ownerID/corp/alliance/
        // warFaction overrides); the row itself carries no faction.
        corporationID: toPositiveInt(member && member.corporationID, 0),
        allianceID: 0,
        factionID: 0,
        behaviorProfileID: "npc_passive_idle",
        loadoutID,
        lootTableID: "parity_diamond_entities_pending_loot",
        shipNameTemplate: hullName,
        securityStatus: 0,
        bounty: 0,
        bountyAuthored: true,
        spawnDistanceMeters: 10_000,
        preferredTargetMode: "invoker",
        hostileResponseThreshold: -5,
        friendlyResponseThreshold: 5,
        updatedAtMs: now(),
      },
      loadout: {
        loadoutID,
        name: profileID,
        modules: [],
        charges: [],
        droneBay: [],
        defenseFlights: [],
        governance: {
          enabled: true,
          doctrineID: profileID,
          doctrineRevision: 1,
          role: governanceRoleOf(member),
          equipmentBand: "standard",
          validationProfile: "player_corp_member_v1",
          strictFitValidation: true,
          procurementPolicy: "player_corp_member",
          recoverabilityPolicyID: "player_corp_member_v1",
          fittedModuleDropChance: 0,
          cargoSurvivalChance: 0,
          pilotSkills: [],
        },
      },
    });
    if (!publishNow) return profileID;
    const result = publish();
    if (result && result.success === false && log) log.warn(`[PlayerCorpFlights] hull rows not registered: ${result.errorMsg || "unknown"}`);
    return profileID;
  }

  // fixR6 (FINAL-87 X4): every member's row at once, ONE registry write (a start
  // with N members must not re-register an N-row source N times).
  function publishFor(members) {
    let count = 0;
    for (const member of Array.isArray(members) ? members : []) {
      if (profileFor(member, { publishNow: false })) count += 1;
    }
    const result = publish();
    if (result && result.success === false && log) log.warn(`[PlayerCorpFlights] hull rows not registered: ${result.errorMsg || "unknown"}`);
    return { success: !(result && result.success === false), count };
  }

  // The fitted shape the actor carries (BC6 fields + the row's profileID).
  function fittedShipOf(member) {
    const shipTypeID = hullTypeOf(member);
    if (!shipTypeID) return null;
    const profileID = profileFor(member);
    return { shipTypeID, modules: [], skills: null, profileID, npcProfile: profileID };
  }

  function clear() {
    rows.clear();
    published = null;
  }

  return Object.freeze({
    clear,
    fittedShipOf,
    profileFor,
    publish,
    publishFor,
    hasRegistry: () => Boolean(registry),
    rows: () => [...rows.values()].map((row) => ({ profileID: row.profile.profileID, shipTypeID: row.shipTypeID,
      profile: row.profile, loadout: row.loadout })),
  });
}

module.exports = { PROFILE_PREFIX, ROW_SOURCE_KEY, createCorpFlightHullRows };
