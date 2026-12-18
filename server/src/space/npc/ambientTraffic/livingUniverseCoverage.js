"use strict";

// Employer and role candidates for territorial placement. A candidate is deployed
// only when a legal base and a suitable local route exist. There is no coverage guarantee.

const path = require("path");

const {
  CORPORATIONS,
  FACTIONS,
  PIRATE_CORPORATION_BY_KEY,
} = require(path.join(__dirname, "./livingUniverseAffiliations"));
const { loadDescriptors } = require(path.join(__dirname, "./flightFamilies/descriptors"));
const empireEmployers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));
const factionPlacement = require(path.join(__dirname, "./livingFactionPlacementPolicy"));

const EMPIRE_FACTION_IDS = Object.freeze([
  FACTIONS.CALDARI_STATE.factionID,
  FACTIONS.MINMATAR_REPUBLIC.factionID,
  FACTIONS.AMARR_EMPIRE.factionID,
  FACTIONS.GALLENTE_FEDERATION.factionID,
]);

const PIRATE_FACTION_IDS = Object.freeze([
  FACTIONS.GURISTAS_PIRATES.factionID,
  FACTIONS.ANGEL_CARTEL.factionID,
  FACTIONS.BLOOD_RAIDER_COVENANT.factionID,
  FACTIONS.SANSHAS_NATION.factionID,
  FACTIONS.SERPENTIS.factionID,
]);

const COVERED_FACTION_IDS = Object.freeze([...EMPIRE_FACTION_IDS, ...PIRATE_FACTION_IDS]);

// What "every role" means per corporation class. An empire corporation's
// military presence is a patrol and an escorted convoy; a pirate corporation's
// is a gang and an escorted convoy. A patrol wearing Guristas colours would
// hunt its own faction's gangs, and an empire gang has no doctrine to fly.
const EMPIRE_COVERAGE_FAMILIES = Object.freeze(["hauler", "convoy", "police", "miner", "salvage"]);
const PIRATE_COVERAGE_FAMILIES = Object.freeze(["hauler", "convoy", "miner", "pirate", "salvage"]);

const PIRATE_KEY_BY_CORPORATION_ID = Object.freeze(Object.fromEntries(
  Object.entries(PIRATE_CORPORATION_BY_KEY).flatMap(([key, corporationID]) =>
    (factionPlacement.PIRATE_EMPLOYERS[CORPORATIONS[corporationID].factionID] || [corporationID])
      .map(id => [id, key])),
));

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

const coveredCorporationsCache = new Map();

// Every corporation the floor covers, in a fixed order: faction first, in the
// order above, then corporation ID. The order is load-bearing the way
// emitOrder is on a family descriptor -- it fixes which flight number each
// coverage flight gets, and therefore which actor numbers.
function listCoveredCorporations(legacy = false) {
  if (coveredCorporationsCache.has(legacy)) return coveredCorporationsCache.get(legacy);
  if (!legacy) {
    const rows = factionPlacement.listCoveredCorporationIDs().map((corporationID) => {
      const corporation = empireEmployers.getEmployer(corporationID) || CORPORATIONS[corporationID];
      const faction = factionPlacement.ACTIVE_FACTION_IDS.includes(Number(corporation && corporation.factionID))
        ? corporation
        : null;
      if (!faction) throw new Error(`Faction placement policy names unknown corporation ${corporationID}`);
      const pirateFactionKey = PIRATE_KEY_BY_CORPORATION_ID[corporationID] || null;
      return Object.freeze({
        corporationID,
        corporationName: corporation.corporationName,
        factionID: corporation.factionID,
        factionName: corporation.factionName,
        raceID: corporation.raceID,
        specialty: corporation.specialty || null,
        reserve: corporation.reserve === true,
        pirateFactionKey,
        families: Object.freeze(factionPlacement.corporationFamilies(corporationID)),
        allocationPolicyRevision: factionPlacement.ALLOCATION_POLICY_REVISION,
      });
    });
    coveredCorporationsCache.set(legacy, Object.freeze(rows));
    return coveredCorporationsCache.get(legacy);
  }
  const rows = [];
  for (const factionID of COVERED_FACTION_IDS) {
    const members = (!legacy && EMPIRE_FACTION_IDS.includes(factionID)
      ? empireEmployers.EMPLOYERS : Object.values(CORPORATIONS))
      .filter((corporation) => corporation.factionID === factionID)
      .sort((left, right) => left.corporationID - right.corporationID);
    for (const corporation of members) {
      const pirateFactionKey = PIRATE_KEY_BY_CORPORATION_ID[corporation.corporationID] || null;
      rows.push(Object.freeze({
        corporationID: corporation.corporationID,
        corporationName: corporation.corporationName,
        factionID: corporation.factionID,
        factionName: corporation.factionName,
        raceID: corporation.raceID,
        specialty: corporation.specialty || null,
        reserve: corporation.reserve === true,
        pirateFactionKey,
        families: corporation.families || (pirateFactionKey ? PIRATE_COVERAGE_FAMILIES : EMPIRE_COVERAGE_FAMILIES),
      }));
    }
  }
  coveredCorporationsCache.set(legacy, Object.freeze(rows));
  return coveredCorporationsCache.get(legacy);
}

function getCoveredCorporation(corporationID) {
  const numeric = toPositiveInt(corporationID, 0);
  return listCoveredCorporations().find((row) => row.corporationID === numeric) ||
    listCoveredCorporations(true).find((row) => row.corporationID === numeric) || null;
}

function isCoveredFactionID(factionID) {
  return COVERED_FACTION_IDS.includes(toPositiveInt(factionID, 0));
}

function familyDescriptorsInEmitOrder() {
  return loadDescriptors().sort((left, right) => left.emitOrder - right.emitOrder);
}

const coverageFlightsCache = new Map();

// One flight per corporation per family, emitted family by family in the
// families' own emit order and corporation by corporation within a family.
// `coverageIndex` and `coverageTotal` are the flight's place within its family's
// coverage set, which is what spreads the coverage flights across the family's
// equipment bands the way `familyIndex` does for the share flights.
function buildCoverageFlights(legacy = false) {
  if (coverageFlightsCache.has(legacy)) return coverageFlightsCache.get(legacy);
  if (!legacy) {
    const rows = factionPlacement.listCoverageRows();
    const flights = rows.map((row, index) => {
      const corporation = getCoveredCorporation(row.corporationID);
      return Object.freeze({
        family: row.family,
        size: row.size,
        corporationID: row.corporationID,
        factionID: row.factionID,
        pirateFactionKey: corporation && corporation.pirateFactionKey || null,
        coverageIndex: index,
        coverageTotal: rows.length,
        coverageKey: row.key,
        coverageGroup: row.coverageGroup,
        coverageRole: row.roles[0],
        coverageRoles: row.roles,
        roleSequence: row.roleSequence,
        territoryFamily: factionPlacement.rolePolicy(row.factionID, row.roles[0]).territoryFamily,
        pirateMiningWings: row.pirateMiningWings,
        pirateMiningEscort: row.pirateMiningEscort,
        coverageReason: row.reason,
        allocationPolicyRevision: factionPlacement.ALLOCATION_POLICY_REVISION,
      });
    });
    coverageFlightsCache.set(legacy, Object.freeze(flights));
    return coverageFlightsCache.get(legacy);
  }
  const corporations = listCoveredCorporations(legacy);
  const flights = [];
  for (const family of familyDescriptorsInEmitOrder()) {
    if (family.populationEnabled === false) continue;
    const covered = corporations.filter((corporation) => corporation.families.includes(family.key));
    covered.forEach((corporation, index) => {
      flights.push(Object.freeze({
        family: family.key,
        size: family.shipsPerFlight,
        corporationID: corporation.corporationID,
        factionID: corporation.factionID,
        pirateFactionKey: corporation.pirateFactionKey,
        coverageIndex: index,
        coverageTotal: covered.length,
      }));
    });
  }
  coverageFlightsCache.set(legacy, Object.freeze(flights));
  return coverageFlightsCache.get(legacy);
}

function coverageFloorShips(legacy = false) {
  return buildCoverageFlights(legacy).reduce((total, flight) => total + flight.size, 0);
}

// The floor is all or nothing; see the header.
function coverageApplies(target, legacy = false) {
  return toPositiveInt(target, 0) >= coverageFloorShips(legacy);
}

function auditCoverage(state) {
  if (!require(path.join(__dirname, "livingTerritories")).forState(state).present) {
    return { corporations: 0, cells: [],
      missing: [{ reason: "Population has no corporate territories" }], complete: false };
  }
  return require(path.join(__dirname, "livingTerritorialPopulation")).auditTerritorialCoverage(state);
}

function isCoverageSatisfied(state) {
  return auditCoverage(state).complete;
}

module.exports = {
  COVERED_FACTION_IDS,
  PIRATE_FACTION_IDS,
  EMPIRE_COVERAGE_FAMILIES,
  PIRATE_COVERAGE_FAMILIES,
  auditCoverage,
  buildCoverageFlights,
  coverageApplies,
  coverageFloorShips,
  getCoveredCorporation,
  isCoveredFactionID,
  isCoverageSatisfied,
  listCoveredCorporations,
};
