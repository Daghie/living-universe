"use strict";

// An NPC's drop identity: what the dying NPC is, for its loot, resolved once per
// roll. The grade rule (npcLootGrade.js), loot-table choice (npcLootTableChoice.js),
// tags (npcTagLootSources.js), officer modules (npcOfficerModules.js) and blueprint
// sources (npcBlueprintLootSources.js) read it, and none of them reads the NPC
// itself. Its fields are a closed set (IDENTITY_FIELDS): a new fact about the NPC
// is one more field here, read from the NPC once.
//
// The NPC is its native entity record (`npc`), with the runtime ship entity
// (`entity`) and the NPC's profile (by profileID) to fill what the record does not
// carry. The hull is the type the NPC flies (the record's typeID, the profile's
// shipTypeID), never the type it shows (the entity's slimTypeID, the profile's
// presentationTypeID): a few NPCs show as another type than the hull they fly.

const path = require("path");

const { createRng, random: sharedRandom } = require(path.join(__dirname, "../../common/random"));
const {
  classifyNpcHull,
  getItemType,
  isCommanderGroup,
  isOfficerGroup,
  npcGroupClass,
  npcTransportKind,
  resolveNpcPirate,
} = require("./npcClassification");
const { npcLootGradeOf } = require("./npcLootGrade");
const { getHullWeapons } = require("./npcWeaponFit");

// Every field, in order:
//   hullTypeID    the type of the hull flown; 0 when the roll names no NPC
//   name          the NPC's own name (its record's, else its profile's, else its hull's)
//   hullClass     frigate | destroyer | cruiser | battlecruiser | battleship | capital | null
//   sizeBand      small | medium | large | capital | null
//   groupClass    ungraded | officer | overseer | deadspace | null (npcClassification.npcGroupClass)
//   commander     a belt commander ("Asteroid <Pirate> Commander <Hull>")
//   officerName   the officer's SDE type name, for an officer hull; else null
//   pirate        guristas | angel | blood | sansha | serpentis | null
//   grade         { npcClass, pirate } (npcLootGrade.js), or null with no hull
//   securityClass highsec | lowsec | nullsec | wormhole | null (no known system)
//   incursionActor the NPC is bound to an incursion operation: its loot is the
//                 incursion's (npcLootTableChoice.js)
//   dedSite       the DED complex the NPC belongs to (dedSiteFacts.js):
//                 { rating, pirate, finalStructureTypeID }, or null outside a
//                 DED-rated site; pirate is the site's, null for a rogue drone site
//   transport     { kind, sizeBounty } for a hauler or transport, else null: kind is
//                 hauler | transport (npcClassification.npcTransportKind), sizeBounty
//                 the bounty its cargo is sized by (resolveTransport)
//   weaponFamilies the families of the weapons the NPC uses (npcWeaponFit.js):
//                 energy | hybrid | projectile | precursor | vorton | missile,
//                 and mining for a miner; sorted and frozen, empty when unarmed
//   tank          shield | armor | null: the layer the NPC tanks on (npcWeaponFit.js)
//   random       the roll's random source: every draw of the roll comes from it
const IDENTITY_FIELDS = Object.freeze([
  "hullTypeID",
  "name",
  "hullClass",
  "sizeBand",
  "groupClass",
  "commander",
  "officerName",
  "pirate",
  "grade",
  "securityClass",
  "incursionActor",
  "dedSite",
  "transport",
  "weaponFamilies",
  "tank",
  "random",
]);

// EveJS's own mining fleet (miningNpcCatalog.js) flies player hulls, which carry
// no gfxTurretID; its profiles name the role instead.
const MINER_ROLE = "miner";
const WORMHOLE_SYSTEM_ID_MIN = 31_000_000;
const WORMHOLE_SYSTEM_ID_MAX = 31_999_999;

// A getter that requires the module, relative to this file, on first use.
function lazyRequire(relativePath) {
  let cached = null;
  return () => {
    if (!cached) {
      cached = require(path.join(__dirname, relativePath));
    }
    return cached;
  };
}

const getNpcData = lazyRequire("npcData");
const getWorldData = lazyRequire("../worldData");
const getDedSiteFacts = lazyRequire("../../services/dungeon/dedSiteFacts");

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function text(value) {
  return String(value || "").trim();
}

function resolveProfile(profileID) {
  const id = text(profileID);
  return id ? getNpcData().getNpcProfile(id) || null : null;
}

function resolveSecurityClass(systemID) {
  const id = toPositiveInt(systemID, 0);
  if (id <= 0) {
    return null;
  }
  if (id >= WORMHOLE_SYSTEM_ID_MIN && id <= WORMHOLE_SYSTEM_ID_MAX) {
    return "wormhole";
  }
  const system = getWorldData().getSolarSystemByID(id);
  const security = Number(system && (system.securityStatus ?? system.security));
  if (!system || !Number.isFinite(security)) {
    return null;
  }
  return security <= 0 ? "nullsec" : security < 0.45 ? "lowsec" : "highsec";
}

// A transport with no bounty of its own (most mission and civilian ones) is sized
// as the belt hauler its hull matches: a freighter hull as a belt "Hauler"
// (250k), any other as a pirate transport cruiser (25k). The profile's bounty is
// read, not the live one, which falls back to a hull-size default for every NPC.
const FREIGHTER_CARGO_CAPACITY_M3 = 100_000;
const FREIGHTER_SIZE_BOUNTY = 250_000;
const TRANSPORT_SIZE_BOUNTY = 25_000;

function resolveTransport(hullType, name, profile) {
  const kind = npcTransportKind(hullType && hullType.groupName, name, hullType && hullType.name);
  if (!kind) {
    return null;
  }
  const bounty = toPositiveInt(profile.bounty, 0);
  const sizeBounty = bounty > 0 ? bounty
    : Number(hullType.capacity) >= FREIGHTER_CARGO_CAPACITY_M3 ? FREIGHTER_SIZE_BOUNTY
      : TRANSPORT_SIZE_BOUNTY;
  return Object.freeze({ kind, sizeBounty });
}

function resolveWeapons(hullTypeID, profile) {
  const hull = getHullWeapons(hullTypeID);
  if (text(profile.miningRole) !== MINER_ROLE || hull.weaponFamilies.includes("mining")) {
    return hull;
  }
  return { ...hull, weaponFamilies: Object.freeze([...hull.weaponFamilies, "mining"].sort()) };
}

function resolveRandom(random, seed) {
  if (typeof random === "function") {
    return random;
  }
  return seed !== undefined && seed !== null ? createRng(seed) : sharedRandom;
}

// { npc, entity, systemID, random, seed } -> the frozen drop identity.
// Every input is optional: with no NPC at all (a table rolled outside a kill) the
// identity names no hull, and the rules read that as "no NPC". The roll draws
// from `random`, else from a generator for `seed`, else from the shared source.
function resolveNpcDropIdentity({
  npc = null,
  entity = null,
  systemID = 0,
  random = null,
  seed = null,
} = {}) {
  const record = npc || {};
  const ship = entity || {};
  const profile = resolveProfile(record.profileID || ship.profileID) || {};
  const hullTypeID = toPositiveInt(record.typeID,
    toPositiveInt(ship.typeID, toPositiveInt(profile.shipTypeID, 0)));
  const hullType = getItemType(hullTypeID);
  const groupName = hullType && hullType.groupName;
  const name = text(record.itemName) || text(ship.itemName) || text(profile.name) ||
    text(hullType && hullType.name);
  const { hullClass, sizeBand } = classifyNpcHull(hullTypeID);
  const pirate = resolveNpcPirate({
    hullTypeID,
    factionID: toPositiveInt(record.factionID, toPositiveInt(profile.factionID, 0)),
    name,
  });
  const { weaponFamilies, tank } = resolveWeapons(hullTypeID, profile);
  return Object.freeze({
    hullTypeID,
    name,
    hullClass,
    sizeBand,
    groupClass: npcGroupClass(groupName),
    commander: isCommanderGroup(groupName),
    officerName: isOfficerGroup(groupName) ? text(hullType.name) : null,
    pirate,
    grade: npcLootGradeOf(hullTypeID, pirate),
    securityClass: resolveSecurityClass(systemID || record.systemID || ship.systemID),
    incursionActor: Boolean(text(record.incursionOperationID) || text(ship.incursionOperationID)),
    dedSite: getDedSiteFacts().resolveDedSite(record.dungeonSiteInstanceID || ship.dungeonSiteInstanceID),
    transport: resolveTransport(hullType, name, profile),
    weaponFamilies,
    tank,
    random: resolveRandom(random, seed),
  });
}

module.exports = {
  IDENTITY_FIELDS,
  resolveNpcDropIdentity,
};
