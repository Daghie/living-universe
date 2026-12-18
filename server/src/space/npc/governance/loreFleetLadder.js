"use strict";

// The reviewed matrix is the authority. Index the catalogs' cell metadata once;
// no race guesses, package-first search or real-fit adoption chooses a lore hull.
// This immutable index owns at most the 443 faction cells and 200 reviewed fits
// for the lifetime of the loaded catalogs. It retains no actor or world rows.
const FACTIONS = Object.freeze({
  500001: "Caldari State", 500002: "Minmatar Republic", 500003: "Amarr Empire",
  500004: "Gallente Federation", 500010: "Guristas Pirates", 500011: "Angel Cartel",
  500012: "Blood Raider Covenant", 500019: "Sansha's Nation", 500020: "Serpentis",
});
const TIERS = Object.freeze(["entry", "competent", "experienced", "specialist"]);
const REVISION = 1;
let index = null;

function subprofileFor(role, value) {
  const subprofile = String(value || "").trim();
  if (role === "tackler") return !subprofile || subprofile === "one per wing" ? "one per wing" : subprofile;
  if (role === "police") return subprofile === "escort (logistics)" ? "escort" : subprofile || "anti_pirate_response";
  if (role === "miner") return ({ "ore (yield)": "ore_miner", "lowsec (tank)": "lowsec", ice: "ice_miner" })[subprofile] || subprofile || "ore_miner";
  if (role === "highsec_pirate") return "roamer"; // The matrix explicitly covers all raider subprofiles.
  return subprofile === "default" ? "" : subprofile;
}
function key(faction, role, subprofile, tier) {
  return [faction, role, subprofileFor(role, subprofile), tier].join("|");
}
function buildIndex() {
  if (index) return index;
  const caldari = require("./loreFleet/caldariLoreDoctrines");
  const minmatar = require("./loreFleet/minmatarLoreDoctrines");
  const amarr = require("./loreFleet/amarrLoreDoctrines");
  const gallente = require("./loreFleet/gallenteLoreDoctrines");
  const ore = require("./loreFleet/oreLoreDoctrines");
  const catalogs = [
    [caldari.getCaldariLoreCells(), caldari.getCaldariLoreDoctrines()],
    [minmatar.MINMATAR_LORE_CELLS, minmatar.MINMATAR_LORE_DOCTRINES],
    [amarr.getAmarrLoreCells(), amarr.getAmarrLoreDoctrines()],
    [gallente.CELLS, gallente.getDoctrines()], [ore.CELLS, ore.getDoctrines()],
  ];
  const cells = [], byCell = new Map(), byID = new Map(), authored = new Set();
  for (const [metadata, doctrines] of catalogs) {
    for (const doctrine of doctrines) {
      if (byID.has(doctrine.doctrineID)) throw new Error("LORE_DOCTRINE_DUPLICATE: " + doctrine.doctrineID);
      byID.set(doctrine.doctrineID, doctrine);
    }
    for (const cell of metadata) {
      if (!byID.has(cell.doctrineID)) throw new Error("LORE_CELL_DOCTRINE_MISSING: " + cell.doctrineID);
      if (!cell.reused) authored.add(cell.doctrineID);
      for (const faction of cell.factions) {
        const cellKey = key(faction, cell.role, cell.subprofile, cell.tier);
        if (byCell.has(cellKey)) throw new Error("LORE_CELL_DUPLICATE: " + cellKey);
        const row = Object.freeze({ ...cell, faction, factionID: Number(Object.keys(FACTIONS).find(id => FACTIONS[id] === faction)),
          subprofile: subprofileFor(cell.role, cell.subprofile) });
        byCell.set(cellKey, row);
        cells.push(row);
      }
    }
  }
  index = { cells: Object.freeze(cells), byCell, byID, authored };
  return index;
}
function resolveCell({ faction, factionID, role, subprofile = "", tier } = {}) {
  const name = faction || FACTIONS[Number(factionID)];
  if (!name || ![...TIERS, "any"].includes(tier)) return null;
  return buildIndex().byCell.get(key(name, role, subprofile, tier)) ||
    buildIndex().byCell.get(key(name, role, subprofile, "any")) || null;
}
function listCells() { return buildIndex().cells.slice(); }
function getDoctrine(id) { return buildIndex().byID.get(String(id || "")) || alternateCatalog().byID.get(String(id || "")) || null; }
function getDoctrines() { return [...buildIndex().byID.values()]; }
// Reuses already belong to their original catalogs. Registering them twice
// would hide duplicate identities from the snapshot and fitting sweep.
function getAuthoredDoctrines() {
  const catalog = buildIndex();
  return [...catalog.authored].map(id => catalog.byID.get(id)).concat(getAlternateDoctrines());
}
function actorCell(actor, tier) {
  if (!actor) return null;
  const role = actor.loreFleetRole || actor.role;
  const subprofile = role === "tackler" ? "one per wing" : actor.loreFleetSubprofile ?? actor.subprofile;
  return resolveCell({ factionID: actor.factionID, role, subprofile, tier: tier || actor.skillTier });
}
function resolveDoctrineForActor(actor, tier) {
  const cell = actorCell(actor, tier);
  return cell ? getDoctrine(cell.doctrineID) : null;
}
function lowerDoctrineForActor(actor) {
  if (!actor || actor.loreFleetRevision !== REVISION) return null;
  // Use the currently flown rung, while keeping the earned tier untouched.
  // A second stock refusal can descend again without overwriting the primary.
  const current = buildIndex().byID.get(actor.doctrineID) || alternateCatalog().primaryByAlternateID.get(actor.doctrineID);
  if (!current) return null;
  const role = actor.loreFleetRole || actor.role;
  const subprofile = role === "tackler" ? "one per wing" : actor.loreFleetSubprofile ?? actor.subprofile;
  const currentCell = resolveCell({ factionID: actor.factionID, role, subprofile, tier: current.skillTier });
  const rank = currentCell?.doctrineID === current.doctrineID ? TIERS.indexOf(current.skillTier) : -1;
  return rank > 0 ? resolveDoctrineForActor(actor, TIERS[rank - 1]) : null;
}
// At most 16 immutable ORE line/tier sets and 29 alternate fits. Their owner,
// lifetime and invalidation match the reviewed catalog index, never a world.
let alternates = null;
function alternateCatalog() {
  return alternates ||= require("./loreFleet/miningAlternates").build({ cells: listCells(),
    getDoctrine: id => buildIndex().byID.get(id) });
}
function getAlternateDoctrines() { return [...alternateCatalog().byID.values()]; }
function getAlternateCells() { return alternateCatalog().cells.slice(); }
function getAlternateFitAdjustments() { return alternateCatalog().adjustments.slice(); }
function getSpawnDoctrines() { return getDoctrines().concat(getAlternateDoctrines()); }
function getMiningFits(actor, tier = actor?.skillTier) {
  if (!actor || !loreActor(actor) || actor.role !== "miner") return null;
  const current = actor.primaryDoctrineID && getDoctrine(actor.doctrineID);
  const fittedTier = current?.skillTier || tier;
  return alternateCatalog().sets.get(["miner",subprofileFor("miner",actor.loreFleetSubprofile ?? actor.subprofile),fittedTier].join("|")) || null;
}
function getMiningSupportFits(actor) {
  if (!actor || !loreActor(actor) || actor.role !== "mining_support") return null;
  const current = actor.primaryDoctrineID && getDoctrine(actor.doctrineID);
  return alternateCatalog().sets.get(["mining_support","",current?.skillTier || actor.skillTier].join("|")) || null;
}
function active(state) { return state?.loreFleetRevision === REVISION; }
function loreActor(actor) { return actor?.loreFleetRevision === REVISION; }

module.exports = { REVISION, TIERS, FACTIONS, active, loreActor, subprofileFor, listCells,
  resolveCell, getDoctrine, getDoctrines, getAuthoredDoctrines, resolveDoctrineForActor, lowerDoctrineForActor,
  getAlternateDoctrines, getAlternateCells, getAlternateFitAdjustments, getSpawnDoctrines, getMiningFits, getMiningSupportFits };
