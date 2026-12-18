"use strict";

// Custom corporation IDs use the client's server-resolved information path.
// IDs in its NPC range demand a client-side npcCorporations.fsdbinary record.
// These employers remain NPC-controlled in every server authority decision.

const { employerLogo } = require("./corporationHeraldry");

const REVISION = 1;
const EMPIRES = Object.freeze([
  { factionID: 500001, factionName: "Caldari State", name: "Caldari", raceID: 1, ticker: "C", commissionerID: 3004069, registeredStationID: 60003754 },
  { factionID: 500002, factionName: "Minmatar Republic", name: "Minmatar", raceID: 2, ticker: "M", commissionerID: 3004453, registeredStationID: 60004744 },
  { factionID: 500003, factionName: "Amarr Empire", name: "Amarr", raceID: 4, ticker: "A", commissionerID: 3003881, registeredStationID: 60008368 },
  { factionID: 500004, factionName: "Gallente Federation", name: "Gallente", raceID: 8, ticker: "G", commissionerID: 3009898, registeredStationID: 60011734 },
].map(Object.freeze));
const SPECIALTIES = Object.freeze([
  { key: "mining", name: "Mining Company", ticker: "MIN", families: ["miner", "salvage"] },
  { key: "industry", name: "Industrial Company", ticker: "IND", families: ["hauler", "convoy"], workers: ["manufacturer", "researcher"] },
  { key: "defence", name: "Defence Navy", ticker: "DEF", families: ["defence", "police"], reserve: true },
  { key: "escort", name: "Escort Corps", ticker: "ESC", families: ["escort", "convoy"], reserve: true },
  { key: "patrol", name: "Patrol Corps", ticker: "PAT", families: ["police", "pirate"] },
].map(row => Object.freeze({ ...row, families: Object.freeze(row.families), workers: Object.freeze(row.workers || []) })));
const EMPLOYERS = Object.freeze(EMPIRES.flatMap((empire, empireIndex) => SPECIALTIES.map((specialty, index) => Object.freeze({
  corporationID: 98190101 + empireIndex * 100 + index,
  corporationName: `${empire.name} ${specialty.name}`,
  tickerName: `X${empire.ticker}${specialty.ticker}`,
  factionID: empire.factionID, factionName: empire.factionName, raceID: empire.raceID,
  commissionerID: empire.commissionerID, registeredStationID: empire.registeredStationID,
  specialty: specialty.key, families: specialty.families, workers: specialty.workers,
  reserve: specialty.reserve === true,
  employerKey: `empire:${empire.factionID}:${specialty.key}`,
}))));
const BY_ID = new Map(EMPLOYERS.map(row => [row.corporationID, row]));
function getEmployer(corporationID) { return BY_ID.get(Number(corporationID)) || null; }
function forSpecialty(factionID, specialty) {
  return EMPLOYERS.find(row => row.factionID === Number(factionID) && row.specialty === specialty) || null;
}
function forFamily(factionID, family) {
  return EMPLOYERS.find(row => row.factionID === Number(factionID) && row.families.includes(family)) || null;
}

function nextAvailableCorporationID(table) {
  let id = table._meta.nextCustomCorporationID;
  while (table.records[String(id)] || getEmployer(id)) id++;
  return id;
}

// Preflight the entire roster before changing the table. Stock records and
// player corporations are never adopted by name or overwritten on a collision.
function seedCorporations(table, buildRecord) {
  const existing = Object.values(table.records);
  for (const employer of EMPLOYERS) {
    const own = table.records[String(employer.corporationID)];
    if (own && (own.employerKey !== employer.employerKey || own.isNPC !== true ||
        Number(own.factionID) !== employer.factionID)) {
      throw new Error(`Empire employer ID collision: ${employer.corporationID}`);
    }
    const normalize = value => String(value || "").trim().toLowerCase();
    const collision = existing.find(row => Number(row.corporationID) !== employer.corporationID &&
      (row.employerKey === employer.employerKey ||
        normalize(row.corporationName) === normalize(employer.corporationName) ||
        normalize(row.tickerName) === normalize(employer.tickerName)));
    if (collision) throw new Error(`Empire employer name, ticker or key collision: ${employer.employerKey}`);
  }
  let changed = false;
  for (const employer of EMPLOYERS) {
    const key = String(employer.corporationID);
    const previous = table.records[key];
    const record = { ...(previous || buildRecord({ _key: employer.corporationID,
      name: employer.corporationName, tickerName: employer.tickerName,
      factionID: employer.factionID, raceID: employer.raceID })),
      corporationName: employer.corporationName, tickerName: employer.tickerName,
      employerKey: employer.employerKey, specialty: employer.specialty,
      factionID: employer.factionID, raceID: employer.raceID,
      isNPC: true, hasPlayerPersonnelManager: false, allianceID: null,
      ceoID: employer.commissionerID, creatorID: employer.commissionerID,
      stationID: employer.registeredStationID,
      // Restated in full so the seeder overwrites whatever a record already
      // holds -- these all carried the stock 419 skull, and one pass filled
      // them from SDE iconIDs 1447+, which the client does not use for logos.
      ...employerLogo(employer.factionID, employer.specialty),
      // Faction membership is not militia enlistment.
      warFactionID: null,
      description: `${employer.factionName} ${employer.specialty} employer. The empire's navy commissioner chairs this company. Its registered office is administrative; operating bases are assigned separately. Operates hosted bases; does not own its host stations.`,
    };
    if (JSON.stringify(record) !== JSON.stringify(previous)) {
      table.records[key] = record;
      changed = true;
    }
  }
  return changed;
}
module.exports = { REVISION, EMPIRES, SPECIALTIES, EMPLOYERS, getEmployer, forSpecialty, forFamily, seedCorporations, nextAvailableCorporationID };
