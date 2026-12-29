"use strict";

// The facts of a DED complex that its loot needs: its DED rating and its final
// structure. Retail's DED complexes end in a "Deadspace Overseer's Structure" or
// "Deadspace Overseer's Sentry" (EVE University site pages put the site's pirate
// ship copy on it). The final structure is the one in the site's deepest room;
// a site whose layout has none returns null for it.

const path = require("path");

const FINAL_STRUCTURE_GROUP_IDS = Object.freeze(new Set([
  494, // Deadspace Overseer's Structure
  495, // Deadspace Overseer's Sentry
]));
const MIN_RATING = 1;
const MAX_RATING = 10;
const factsByTemplate = new WeakMap();
// The DED pack's faction keys -> the pirate names the loot rules use.
const PIRATE_BY_FACTION_KEY = Object.freeze({
  angels: "angel", blood: "blood", guristas: "guristas", sanshas: "sansha", serpentis: "serpentis",
});

function toPositiveInt(value) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : 0;
}

function dedRatingOf(template) {
  const rating = toPositiveInt(template && template.dedRating);
  return rating >= MIN_RATING && rating <= MAX_RATING ? rating : null;
}

// The template's layout -> the type of its final structure, or null.
function findDedFinalStructure(template) {
  const props = Array.isArray(template?.populationHints?.environmentProps)
    ? template.populationHints.environmentProps : [];
  const roomOrder = new Map((Array.isArray(template?.rooms) ? template.rooms : [])
    .map((room, index) => [String(room && (room.roomKey || room.key) || ""), index]));
  let final = null;
  props.forEach((prop, index) => {
    if (!prop || !FINAL_STRUCTURE_GROUP_IDS.has(toPositiveInt(prop.groupID)) || !toPositiveInt(prop.typeID)) return;
    const room = roomOrder.has(String(prop.roomKey || "")) ? roomOrder.get(String(prop.roomKey)) : -1;
    if (!final || room > final.room || (room === final.room && index > final.index)) {
      final = { typeID: toPositiveInt(prop.typeID), room, index };
    }
  });
  return final ? final.typeID : null;
}

// The size band of a DED complex's loot, by its rating: EVE University's Faction
// modules page lists the small deadspace families (Pithi, Gistii, ...) at 1/10-3/10,
// the medium (Pithum, Gistum, ...) at 4/10-6/10 and the large (Pith, Gist, ...) at
// 7/10-10/10. The page does not call the figures DED ratings; reading them so is
// emulator policy.
function sizeBandOfDedRating(rating) {
  return rating <= 3 ? "small" : rating <= 6 ? "medium" : "large";
}

// The DED complex a dungeon instance runs -> { rating, pirate, finalStructureTypeID },
// or null when the instance is unknown or its site is not DED-rated. `pirate` is
// the site's pirate faction, null for a rogue drone site.
function resolveDedSite(instanceID) {
  const id = toPositiveInt(instanceID);
  if (!id) return null;
  try {
    const instance = require(path.join(__dirname, "dungeonRuntime")).getInstanceReadOnly(id);
    const template = instance && instance.templateID
      ? require(path.join(__dirname, "dungeonAuthority")).getTemplateByIDReadOnly(instance.templateID) : null;
    if (!template) return null;
    // The read-only view is cached per template, so each site is read once.
    if (!factsByTemplate.has(template)) {
      const rating = dedRatingOf(template);
      factsByTemplate.set(template, rating
        ? Object.freeze({ rating, pirate: PIRATE_BY_FACTION_KEY[template.factionKey] || null,
          finalStructureTypeID: findDedFinalStructure(template) }) : null);
    }
    return factsByTemplate.get(template);
  } catch (_error) {
    // A loot roll must not fail because the site it belonged to is gone.
    return null;
  }
}

module.exports = {
  resolveDedSite,
  sizeBandOfDedRating,
};
