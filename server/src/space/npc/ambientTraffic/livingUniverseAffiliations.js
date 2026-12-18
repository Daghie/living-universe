"use strict";

const path = require("path");

const database = () => require(path.join(__dirname, "../../../gameStore"));
const empireEmployers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));
const { deterministicUnit } = require(path.join(__dirname, "./livingDeterminism"));

const FACTIONS = Object.freeze({
  CALDARI_STATE: Object.freeze({ factionID: 500001, factionName: "Caldari State", raceID: 1 }),
  MINMATAR_REPUBLIC: Object.freeze({ factionID: 500002, factionName: "Minmatar Republic", raceID: 2 }),
  AMARR_EMPIRE: Object.freeze({ factionID: 500003, factionName: "Amarr Empire", raceID: 4 }),
  GALLENTE_FEDERATION: Object.freeze({ factionID: 500004, factionName: "Gallente Federation", raceID: 8 }),
  GURISTAS_PIRATES: Object.freeze({ factionID: 500010, factionName: "Guristas Pirates", raceID: 1 }),
  ANGEL_CARTEL: Object.freeze({ factionID: 500011, factionName: "Angel Cartel", raceID: 2 }),
  BLOOD_RAIDER_COVENANT: Object.freeze({ factionID: 500012, factionName: "Blood Raider Covenant", raceID: 4 }),
  SANSHAS_NATION: Object.freeze({ factionID: 500019, factionName: "Sansha's Nation", raceID: 4 }),
  SERPENTIS: Object.freeze({ factionID: 500020, factionName: "Serpentis", raceID: 8 }),
  ORE: Object.freeze({ factionID: 500014, factionName: "ORE", raceID: 8 }),
});

function corporation(corporationID, corporationName, faction) {
  return Object.freeze({
    corporationID,
    corporationName,
    factionID: faction.factionID,
    factionName: faction.factionName,
    raceID: faction.raceID,
  });
}

const CORPORATIONS = Object.freeze({
  // Caldari industrial and resource employers.
  1000005: corporation(1000005, "Hyasyoda Corporation", FACTIONS.CALDARI_STATE),
  1000006: corporation(1000006, "Deep Core Mining Inc.", FACTIONS.CALDARI_STATE),
  1000007: corporation(1000007, "Poksu Mineral Group", FACTIONS.CALDARI_STATE),
  1000008: corporation(1000008, "Minedrill", FACTIONS.CALDARI_STATE),
  1000015: corporation(1000015, "Caldari Steel", FACTIONS.CALDARI_STATE),
  1000026: corporation(1000026, "Caldari Constructions", FACTIONS.CALDARI_STATE),

  // Amarr industrial employers.
  1000063: corporation(1000063, "Amarr Constructions", FACTIONS.AMARR_EMPIRE),
  1000064: corporation(1000064, "Carthum Conglomerate", FACTIONS.AMARR_EMPIRE),
  1000065: corporation(1000065, "Imperial Armaments", FACTIONS.AMARR_EMPIRE),
  1000066: corporation(1000066, "Viziam", FACTIONS.AMARR_EMPIRE),
  1000067: corporation(1000067, "Zoar and Sons", FACTIONS.AMARR_EMPIRE),
  // The Amarr and Gallente navies are the empires' security employers, the
  // way Caldari Navy and Republic Fleet are below. They were only ever named in
  // the doctrine catalog's empire definitions, so a police flight minted at an
  // Amarr station fell through to whoever owned the station. Added 2026-09-05
  // with the coverage floor, which hands every corporation here a patrol.
  1000084: corporation(1000084, "Imperial Navy", FACTIONS.AMARR_EMPIRE),

  // Gallente and independent industrial employers.
  1000098: corporation(1000098, "Astral Mining Inc.", FACTIONS.GALLENTE_FEDERATION),
  1000101: corporation(1000101, "CreoDron", FACTIONS.GALLENTE_FEDERATION),
  1000102: corporation(1000102, "Roden Shipyards", FACTIONS.GALLENTE_FEDERATION),
  1000103: corporation(1000103, "Allotek Industries", FACTIONS.GALLENTE_FEDERATION),
  1000108: corporation(1000108, "Chemal Tech", FACTIONS.GALLENTE_FEDERATION),
  1000109: corporation(1000109, "Duvolle Laboratories", FACTIONS.GALLENTE_FEDERATION),
  1000120: corporation(1000120, "Federation Navy", FACTIONS.GALLENTE_FEDERATION),
  1000129: corporation(1000129, "Outer Ring Excavations", FACTIONS.ORE),

  // Caldari trade, distribution, and civilian employers.
  1000002: corporation(1000002, "CBD Corporation", FACTIONS.CALDARI_STATE),
  1000003: corporation(1000003, "Prompt Delivery", FACTIONS.CALDARI_STATE),
  1000004: corporation(1000004, "Ytiri", FACTIONS.CALDARI_STATE),
  1000009: corporation(1000009, "Caldari Provisions", FACTIONS.CALDARI_STATE),
  1000014: corporation(1000014, "Perkone", FACTIONS.CALDARI_STATE),
  1000017: corporation(1000017, "Nugoeihuvi Corporation", FACTIONS.CALDARI_STATE),
  1000023: corporation(1000023, "Expert Distribution", FACTIONS.CALDARI_STATE),
  1000024: corporation(1000024, "CBD Sell Division", FACTIONS.CALDARI_STATE),
  1000033: corporation(1000033, "Caldari Business Tribunal", FACTIONS.CALDARI_STATE),

  // Caldari security employers.
  1000035: corporation(1000035, "Caldari Navy", FACTIONS.CALDARI_STATE),
  1000036: corporation(1000036, "Internal Security", FACTIONS.CALDARI_STATE),
  1000041: corporation(1000041, "Spacelane Patrol", FACTIONS.CALDARI_STATE),
  1000042: corporation(1000042, "Wiyrkomi Peace Corps", FACTIONS.CALDARI_STATE),
  1000043: corporation(1000043, "Corporate Police Force", FACTIONS.CALDARI_STATE),

  // Minmatar employers represented by the Republic station in Tama.
  1000046: corporation(1000046, "Sebiestor Tribe", FACTIONS.MINMATAR_REPUBLIC),
  1000047: corporation(1000047, "Krusual Tribe", FACTIONS.MINMATAR_REPUBLIC),
  1000048: corporation(1000048, "Vherokior Tribe", FACTIONS.MINMATAR_REPUBLIC),
  1000049: corporation(1000049, "Brutor Tribe", FACTIONS.MINMATAR_REPUBLIC),
  1000051: corporation(1000051, "Republic Fleet", FACTIONS.MINMATAR_REPUBLIC),
  1000052: corporation(1000052, "Republic Justice Department", FACTIONS.MINMATAR_REPUBLIC),
  1000053: corporation(1000053, "Urban Management", FACTIONS.MINMATAR_REPUBLIC),
  1000054: corporation(1000054, "Republic Security Services", FACTIONS.MINMATAR_REPUBLIC),
  1000055: corporation(1000055, "Minmatar Mining Corporation", FACTIONS.MINMATAR_REPUBLIC),
  1000056: corporation(1000056, "Core Complexion Inc.", FACTIONS.MINMATAR_REPUBLIC),
  1000057: corporation(1000057, "Boundless Creation", FACTIONS.MINMATAR_REPUBLIC),
  1000058: corporation(1000058, "Eifyr and Co.", FACTIONS.MINMATAR_REPUBLIC),
  1000059: corporation(1000059, "Six Kin Development", FACTIONS.MINMATAR_REPUBLIC),
  1000060: corporation(1000060, "Native Freshfood", FACTIONS.MINMATAR_REPUBLIC),
  1000061: corporation(1000061, "Freedom Extension", FACTIONS.MINMATAR_REPUBLIC),

  // Regional hostile authority.
  1000124: corporation(1000124, "Archangels", FACTIONS.ANGEL_CARTEL),
  1000133: corporation(1000133, "Salvation Angels", FACTIONS.ANGEL_CARTEL),
  1000136: corporation(1000136, "Guardian Angels", FACTIONS.ANGEL_CARTEL),
  1000141: corporation(1000141, "Guristas Production", FACTIONS.GURISTAS_PIRATES),
  1000157: corporation(1000157, "Serpentis Inquest", FACTIONS.SERPENTIS),
  1000161: corporation(1000161, "True Creations", FACTIONS.SANSHAS_NATION),
  1000127: corporation(1000127, "Guristas", FACTIONS.GURISTAS_PIRATES),
  1000138: corporation(1000138, "Dominations", FACTIONS.ANGEL_CARTEL),
  1000134: corporation(1000134, "Blood Raiders", FACTIONS.BLOOD_RAIDER_COVENANT),
  1000162: corporation(1000162, "True Power", FACTIONS.SANSHAS_NATION),
  1000135: corporation(1000135, "Serpentis Corporation", FACTIONS.SERPENTIS),
});

const PIRATE_CORPORATION_BY_KEY = Object.freeze({
  guristas: 1000127,
  angels: 1000138,
  blood: 1000134,
  sanshas: 1000162,
  serpentis: 1000135,
});

const ROLE_POOLS = Object.freeze({
  500001: Object.freeze({
    miner: Object.freeze([1000005, 1000006, 1000007, 1000008, 1000015, 1000026]),
    hauler: Object.freeze([1000002, 1000003, 1000004, 1000023, 1000024]),
    shuttle: Object.freeze([1000002, 1000004, 1000009, 1000014, 1000017, 1000023, 1000033]),
    police: Object.freeze([1000035, 1000036, 1000041, 1000042, 1000043]),
  }),
  500002: Object.freeze({
    miner: Object.freeze([1000055, 1000056, 1000057, 1000058, 1000059]),
    hauler: Object.freeze([1000053, 1000059, 1000061]),
    shuttle: Object.freeze([1000046, 1000047, 1000048, 1000049, 1000053, 1000060, 1000061]),
    police: Object.freeze([1000051, 1000052, 1000054]),
  }),
  500003: Object.freeze({
    miner: Object.freeze([1000063, 1000064, 1000065, 1000066, 1000067]),
    police: Object.freeze([1000084]),
  }),
  500004: Object.freeze({
    miner: Object.freeze([1000098, 1000101, 1000102, 1000103, 1000108, 1000109]),
    police: Object.freeze([1000120]),
  }),
  500014: Object.freeze({
    miner: Object.freeze([1000129]),
  }),
});

const INDUSTRIAL_CORPORATION_IDS = Object.freeze([
  ...Object.values(ROLE_POOLS).flatMap((pools) => pools.miner || []),
  ...empireEmployers.EMPLOYERS.filter(row => ["mining", "industry"].includes(row.specialty))
    .map(row => row.corporationID),
]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function getStaticCorporationRecord(corporationID) {
  const result = database().read("corporations", `/records/${String(corporationID)}`);
  return result && result.success && result.data && typeof result.data === "object"
    ? result.data
    : null;
}

function getFactionDefinition(factionID, fallbackRaceID = 1) {
  const numericFactionID = toPositiveInt(factionID, 0);
  const authored = Object.values(FACTIONS).find((entry) => entry.factionID === numericFactionID);
  if (authored) return authored;
  const result = numericFactionID
    ? database().read("factions", `/records/${String(numericFactionID)}`)
    : null;
  const record = result && result.success && result.data && typeof result.data === "object"
    ? result.data
    : null;
  return numericFactionID
    ? {
        factionID: numericFactionID,
        factionName: String(record && (record.name || record.factionName) || `Regional Faction ${numericFactionID}`),
        raceID: toPositiveInt(fallbackRaceID, 1),
      }
    : null;
}

// Authoritative corporation membership for cross-service read models. Custom
// empire employers do not exist in the SDE, while ordinary NPC corporations
// do; both sources are consulted and the answer names which authority supplied
// it. No regional/racial fallback is allowed here: a plausible faction is
// worse than an explicit unknown when stock or legal ownership is being rolled
// up.
function getCorporationAffiliation(corporationID) {
  const numericCorporationID = toPositiveInt(corporationID, 0);
  if (!numericCorporationID) return null;
  const employer = empireEmployers.getEmployer(numericCorporationID);
  if (employer) {
    return {
      corporationID: numericCorporationID,
      corporationName: employer.corporationName,
      factionID: employer.factionID,
      factionName: employer.factionName,
      raceID: employer.raceID,
      source: "empire-employer",
    };
  }
  const authored = CORPORATIONS[numericCorporationID];
  if (authored) return { ...authored, source: "living-universe-affiliations" };
  const record = getStaticCorporationRecord(numericCorporationID);
  const faction = getFactionDefinition(record && record.factionID, record && record.raceID);
  if (!record || !faction) return null;
  return {
    corporationID: numericCorporationID,
    corporationName: String(
      record.corporationName || record.name || `Corporation ${numericCorporationID}`,
    ),
    factionID: faction.factionID,
    factionName: faction.factionName,
    raceID: faction.raceID,
    source: "corporations-table",
  };
}

function getStationOwner(station, fallbackFaction = null) {
  const corporationID = toPositiveInt(station && (station.corporationID || station.ownerID), 0);
  if (!corporationID) return null;
  if (CORPORATIONS[corporationID]) return CORPORATIONS[corporationID];
  const record = getStaticCorporationRecord(corporationID);
  const raceID = toPositiveInt(record && record.raceID, toPositiveInt(station && station.stationRaceID, 0));
  const faction = getFactionDefinition(record && record.factionID, raceID) ||
    fallbackFaction ||
    Object.values(FACTIONS).find((entry) => entry.raceID === raceID) ||
    FACTIONS.CALDARI_STATE;
  return corporation(
    corporationID,
    String(record && record.corporationName || station && station.corporationName || `Regional Corporation ${corporationID}`),
    faction,
  );
}

function getRegionalFaction(station, system) {
  const stationOwner = CORPORATIONS[
    toPositiveInt(station && (station.corporationID || station.ownerID), 0)
  ] || null;
  if (stationOwner) {
    return {
      factionID: stationOwner.factionID,
      factionName: stationOwner.factionName,
      raceID: stationOwner.raceID,
    };
  }
  const corporationID = toPositiveInt(station && (station.corporationID || station.ownerID), 0);
  const corporationRecord = getStaticCorporationRecord(corporationID);
  const corporationFaction = getFactionDefinition(
    corporationRecord && corporationRecord.factionID,
    corporationRecord && corporationRecord.raceID,
  );
  if (corporationFaction) return corporationFaction;
  const systemFactionID = toPositiveInt(system && system.factionID, FACTIONS.CALDARI_STATE.factionID);
  const authoredFaction = Object.values(FACTIONS)
    .find((entry) => entry.factionID === systemFactionID);
  if (authoredFaction) return authoredFaction;
  const raceID = toPositiveInt(station && station.stationRaceID, 0);
  const racialFaction = Object.values(FACTIONS).find((entry) => entry.raceID === raceID);
  if (racialFaction) return racialFaction;
  return {
    factionID: systemFactionID,
    factionName: `Regional Faction ${systemFactionID}`,
    raceID: raceID || 1,
  };
}

function getProfession(family) {
  if (family === "miner") {
    return "miner";
  }
  if (family === "hauler" || family === "convoy") {
    return "hauler";
  }
  if (family === "police") {
    return "police";
  }
  return "shuttle";
}

// A flight family is required. Without this the wrong argument shape answered plausibly for
// every input: getProfession(undefined) falls through to "shuttle", so a caller passing
// {role, factionID, ...} got well-formed corporation rows for all 378 combinations and never
// a throw -- an equivalence harness built on it would be blind across the whole surface.
//
// `corporationID` names the employer outright. The coverage floor in
// buildPopulationPlan uses it: that pass starts from the corporation and finds
// a route for it, the reverse of the draw below, which starts from the route's
// station and finds an employer for it. Only a corporation this table knows can
// be named -- an unknown ID falls through to the draw rather than inventing a
// row, so the caller's mistake shows up as an ordinary flight, not a crash.
function resolveAffiliation({
  family,
  role = "",
  station,
  system,
  seed,
  pirateFactionKey = "guristas",
  corporationID = 0,
}) {
  if (typeof family !== "string" || family.length <= 0) {
    throw new TypeError(
      "resolveAffiliation requires a flight family: " +
      '{ family: "hauler", station, system, seed }',
    );
  }
  const placementPolicy = role
    ? require(path.join(__dirname, "./livingFactionPlacementPolicy"))
    : null;
  const specialized = empireEmployers.getEmployer(corporationID);
  const regionalFaction = getRegionalFaction(station, system);
  const policyAllowsRole = placementPolicy && placementPolicy.isCorporationSuitableForRole(
    corporationID,
    regionalFaction && regionalFaction.factionID,
    role,
  );
  if (specialized && !specialized.families.includes(family) && !policyAllowsRole) {
    throw new Error(`${specialized.employerKey} cannot perform ${family}`);
  }
  const named = specialized || CORPORATIONS[toPositiveInt(corporationID, 0)] || null;
  if (named) {
    return {
      ...named,
      profession: role || (family === "pirate" ? "pirate" : getProfession(family)),
      stationCorporationID: toPositiveInt(station && (station.corporationID || station.ownerID), 0),
    };
  }
  if (family === "pirate") {
    const pirateCorporationID = PIRATE_CORPORATION_BY_KEY[
      String(pirateFactionKey || "").trim().toLowerCase()
    ] || PIRATE_CORPORATION_BY_KEY.guristas;
    return {
      ...CORPORATIONS[pirateCorporationID],
      profession: "pirate",
      stationCorporationID: toPositiveInt(station && (station.corporationID || station.ownerID), 0),
    };
  }
  const faction = regionalFaction;
  const employer = empireEmployers.forFamily(faction.factionID, family);
  if (employer) return { ...employer, profession: employer.specialty,
    stationCorporationID: toPositiveInt(station && (station.corporationID || station.ownerID), 0) };
  if (empireEmployers.EMPIRES.some(row => row.factionID === faction.factionID)) {
    throw new Error(`No specialized empire employer for ${family}`);
  }
  const profession = getProfession(family);
  const stationOwner = getStationOwner(station, faction);
  const pools = ROLE_POOLS[faction.factionID] || null;
  const pool = pools && (pools[profession] || pools.shuttle)
    ? [...(pools[profession] || pools.shuttle)]
    : stationOwner
      ? [stationOwner.corporationID]
      : [...ROLE_POOLS[FACTIONS.CALDARI_STATE.factionID].shuttle];
  if (stationOwner && stationOwner.factionID === faction.factionID && pool.includes(stationOwner.corporationID)) {
    pool.unshift(...pool.splice(pool.indexOf(stationOwner.corporationID), 1));
  }
  const selectedID = pool[Math.min(
    pool.length - 1,
    Math.floor(deterministicUnit(seed, family, station && station.stationID, "corporation") * pool.length),
  )];
  const selected = CORPORATIONS[selectedID] || stationOwner || CORPORATIONS[1000002];
  return {
    ...selected,
    profession,
    stationCorporationID: toPositiveInt(station && (station.corporationID || station.ownerID), 0),
  };
}

module.exports = {
  ensureEmpireEmployers: () => require(path.join(__dirname, "../../../services/corporation/corporationState"))
    .ensureCorporationsInitialized(),
  CORPORATIONS,
  FACTIONS,
  INDUSTRIAL_CORPORATION_IDS,
  PIRATE_CORPORATION_BY_KEY,
  ROLE_POOLS,
  // Public because the coverage floor asks which faction a route's endpoint
  // answers to, and that is exactly this question.
  getRegionalFaction,
  getCorporationAffiliation,
  getStationFactionID: station => {
    const id = Number(station?.corporationID || station?.ownerID);
    return Number(empireEmployers.getEmployer(id)?.factionID || CORPORATIONS[id]?.factionID ||
      getStaticCorporationRecord(id)?.factionID) || 0;
  },
  getRegisteredHQStationID: (corporationID) => getStaticCorporationRecord(corporationID)?.stationID || null,
  resolveAffiliation,
  _testing: {
    getProfession,
    getRegionalFaction,
    getStationOwner,
  },
};
