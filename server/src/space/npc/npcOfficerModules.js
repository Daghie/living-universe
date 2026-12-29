"use strict";

// Officers' own named modules. Every officer NPC has modules that carry its name,
// and only that officer drops them (a design decision): an officer wreck holds
// exactly one of its own named modules in half of all wrecks, picked uniformly,
// sized to the officer's hull where a module of that size exists.
// Defined in code rather than in the loot tables so it reaches installed servers
// with a code update.
//
// The join is by name, read from the SDE, not by faction, so officers without a
// factionID (Asine, Gara, Makra, Nija, Ryhad, Usaras) drop their own too. A named
// module is "<owner>'s ..." or "<owner>' ..." (Tobias', Usaras'), where the owner
// is the officer's first name ("Tobias' Modified Gyrostabilizer" for Tobias
// Kruzhor) or its full name ("Unit W-634's Modified Damage Control"). A first name
// that two officers share joins neither of them (the four rogue drone units are
// all "Unit ..."). Only a possessive joins: "Gara Kort's Raven" is not Gara
// Minsk's.

const {
  listItemTypes,
  listOfficerTypes,
} = require("./npcClassification");
const { SIZE_BANDS, getItemSizeBand } = require("./npcItemSizeBand");

const OFFICER_MODULE_CHANCE = 0.5;
const MODULE_CATEGORY_ID = 7;
const POSSESSIVE_OWNER_PATTERN = /^(.+?)(?:'s|')\s/;

let cachedIndex = null;

function buildIndex() {
  const officers = listOfficerTypes();
  const firstNameCounts = new Map();
  for (const officer of officers) {
    const first = officer.name.split(/\s+/)[0];
    firstNameCounts.set(first, (firstNameCounts.get(first) || 0) + 1);
  }
  const officerByOwnerName = new Map();
  const modulesByOfficer = new Map();
  for (const officer of officers) {
    officerByOwnerName.set(officer.name, officer.name);
    const first = officer.name.split(/\s+/)[0];
    if (firstNameCounts.get(first) === 1) {
      officerByOwnerName.set(first, officer.name);
    }
    modulesByOfficer.set(officer.name, []);
  }
  const officerByModuleTypeID = new Map();
  for (const itemType of listItemTypes()) {
    if (!itemType || itemType.published === false || Number(itemType.categoryID) !== MODULE_CATEGORY_ID) {
      continue;
    }
    const owner = POSSESSIVE_OWNER_PATTERN.exec(String(itemType.name || ""));
    const officerName = owner && officerByOwnerName.get(owner[1]);
    if (officerName) {
      modulesByOfficer.get(officerName).push(itemType);
      officerByModuleTypeID.set(Number(itemType.typeID), officerName);
    }
  }
  return { modulesByOfficer, officerByModuleTypeID };
}

function getIndex() {
  if (!cachedIndex) {
    cachedIndex = buildIndex();
  }
  return cachedIndex;
}

// officer name -> its named module item types, for every officer NPC in the SDE
// (an officer with no named modules maps to an empty list).
function listOfficerModules() {
  return getIndex().modulesByOfficer;
}

// The name of the officer whose named module this item is, or null.
function officerOfModule(itemType) {
  return getIndex().officerByModuleTypeID.get(Number(itemType && itemType.typeID)) || null;
}

// The officer-module drop for an NPC's drop identity (npcDropIdentity.js), or null
// when it flies no officer hull or its officer has no named modules:
// { sourceID, typeIDs, chance }, one of typeIDs to drop with that chance.
function getNpcOfficerModuleSource(identity) {
  const officerName = identity && identity.officerName;
  const modules = officerName ? listOfficerModules().get(officerName) || [] : [];
  if (modules.length === 0) {
    return null;
  }
  // A module sized for another hull is left out; one-size modules (gyrostabilizers,
  // webifiers, drone upgrades: no band, or any) fit every hull.
  const { sizeBand } = identity;
  const sized = sizeBand
    ? modules.filter((itemType) => {
      const itemBand = getItemSizeBand(itemType);
      return !SIZE_BANDS.includes(itemBand) || itemBand === sizeBand;
    })
    : [];
  return {
    sourceID: "officer-module",
    typeIDs: (sized.length > 0 ? sized : modules).map((itemType) => Number(itemType.typeID)),
    chance: OFFICER_MODULE_CHANCE,
  };
}

module.exports = {
  getNpcOfficerModuleSource,
  listOfficerModules,
  officerOfModule,
};
