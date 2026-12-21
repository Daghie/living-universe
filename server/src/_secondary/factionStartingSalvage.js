"use strict";

// Owner, 8 October 2026 (#275): all 60 published salvage types, 5,000
// each per faction, half at each Manufacturer workplace. This allowance is
// finite and independent of the retired opening-material and passive lanes.
const CONTRACT = "faction-starting-salvage/1";
const AUTHORITY = "faction-manufacturer-salvage";
const QUANTITY = 5000;
const GROUPS = Object.freeze({ "Salvaged Materials": 41, "Ancient Salvage": 19 });

function resolveSalvageTypes(types) {
  const rows = [];
  for (const [groupName, count] of Object.entries(GROUPS)) {
    const members = types.filter(type => type.published && type.groupName === groupName);
    if (members.length !== count) throw Error(`STARTING_SALVAGE_GROUP_COUNT:${groupName}:${members.length}:${count}`);
    rows.push(...members.map(type => ({ typeID: Number(type.typeID), itemName: type.name, groupName })));
  }
  if (new Set(rows.map(row => row.typeID)).size !== 60 || rows.some(row =>
    !Number.isSafeInteger(row.typeID) || row.typeID <= 0 || !row.itemName)) throw Error("STARTING_SALVAGE_TYPES_INVALID");
  return rows.sort((a, b) => a.typeID - b.typeID);
}

function splitQuantity(quantity, bases) {
  // Provisional for an altered world: distribute across every workplace;
  // smaller station IDs receive any indivisible remainder. One gets it all.
  return bases.map((base, index) => ({ ...base,
    quantity: Math.floor(quantity / bases.length) + (index < quantity % bases.length ? 1 : 0) }));
}

function manufacturerWorkplaces(actors, { owners, world, selectedFactories }) {
  const factions = new Map();
  for (const actor of actors) {
    if (actor.role !== "manufacturer" || actor.retirementOperationID) continue;
    const employer = owners.getEmployer(actor.corporationID);
    if (!employer) continue;
    if (!factions.has(employer.factionID)) factions.set(employer.factionID, { employer, pilots: 0, bases: new Map() });
    const faction = factions.get(employer.factionID);
    faction.pilots++;
    const stationID = Number(actor.manufacturerWorkplaceStationID || actor.homeStationID);
    const station = world.getStationByID(stationID);
    if (!station) {
      // 101 FA-2: a station dropped by a data update must not stop every world's start. Name it, skip it.
      require("../utils/logger").warn(`[LivingEconomy] Starting salvage: workplace station ${stationID} of faction ` +
        `${employer.factionID} (pilot ${actor.actorID}) is not in world data; skipped.`);
      continue;
    }
    const base = faction.bases.get(stationID);
    faction.bases.set(stationID, { stationID, stationName: station.stationName,
      corporationID: Math.min(base?.corporationID || employer.corporationID, employer.corporationID) });
  }
  for (const [factionID, faction] of factions) {
    // Pirate workplace assignment happens at the first workforce sync. Its
    // already selected second factory is the other intended workplace at
    // genesis too; do not put that half at the ship's unchanged clone home.
    if (!faction.employer.pirate || faction.pilots < 2) continue;
    for (const base of selectedFactories()) {
      if (base.factionID !== factionID || !base.pirateFacility) continue;
      faction.bases.set(base.stationID, { stationID: base.stationID,
        stationName: base.stationName, corporationID: base.corporationID });
    }
  }
  return [...factions].map(([factionID, faction]) => ({ factionID,
    bases: [...faction.bases.values()].sort((a, b) => a.stationID - b.stationID) }));
}

function createFactionStartingSalvage({ resources, listTypes, workplaces }) {
  function initialize(actors, nowMs, mode) {
    const pending = workplaces(actors).filter(row => !resources.getStartingSalvage(row.factionID));
    if (!pending.length) return { salvageGranted: 0, salvageFactions: 0 };
    let types;
    try { types = resolveSalvageTypes(listTypes()); } catch (error) {
      // 101 FA-2: a changed published item list must not stop the world start; no marker is written, so a
      // later start grants once the list is right again.
      require("../utils/logger").warn(`[LivingEconomy] Starting salvage grant skipped: ${error.message}`);
      return { salvageGranted: 0, salvageFactions: 0 };
    }
    let salvageGranted = 0, salvageFactions = 0;
    for (const { factionID, bases: allBases } of pending) {
      // A workplace that exists in world data but is no longer a base of the faction would throw in the
      // custody move and roll back the whole start (101 FA-1 sibling): skip it with a named warn.
      const bases = allBases.filter(base => {
        if (typeof resources.canTransportAt !== "function" || resources.canTransportAt(base.corporationID, base.stationID)) return true;
        require("../utils/logger").warn(`[LivingEconomy] Starting salvage: workplace station ${base.stationID} of faction ` +
          `${factionID} is not an authorized base; skipped.`);
        return false;
      });
      if (!bases.length) {
        require("../utils/logger").warn(`[LivingEconomy] Starting salvage: faction ${factionID} has no workplace ` +
          `station left in world data; its grant is retried at the next start.`);
        continue;
      }
      // Provisional retention: ordinary local faction stock can answer normal
      // factory-input freight requests. This grant adds no keep target or sale.
      const result = resources.startingSalvageOnce({ contract: CONTRACT, authority: AUTHORITY,
        factionID, atMs: nowMs, mode, quantityPerType: QUANTITY,
        types: types.map(type => ({ ...type, quantity: QUANTITY })), bases: splitQuantity(QUANTITY, bases) });
      if (!result.replayed) { salvageGranted += types.length * QUANTITY; salvageFactions++; }
    }
    return { salvageGranted, salvageFactions };
  }
  return { initialize };
}

module.exports = { createFactionStartingSalvage, manufacturerWorkplaces, resolveSalvageTypes,
  splitQuantity, CONTRACT, AUTHORITY, QUANTITY, GROUPS };
