"use strict";

// The corporations' real blueprint originals, put to work.
//
// Genesis grants 1,445 originals as real inventory items with real blueprint
// state, and the ownership rule consults them before the economy builds. Until
// this module existed nothing *used* them: the living economy invented a
// station-local original out of nothing every time it needed one, so the real
// ones were an authority and an inventory that no job ever touched.
//
// This is the bridge. When the producing station's corporation genuinely holds
// the original of a design, the economy adopts that item instead of inventing
// one -- it reads its efficiency from the real blueprint state, marks it
// installed while a research or copy job runs, and writes finished research
// back. The client's own blueprint window then shows an NPC corporation's
// blueprint researching and being copied, because it is the same record.
//
// What it deliberately does not do is bind *manufacturing* to the original.
// A corporation holds one original of a design and produces at up to 33
// stations; binding the factory floor to it would cut 2,349 of 43,794
// concurrent production lines. EVE's own answer is the one the economy already
// implements -- the original is copied, and factories run the copies -- so the
// original is what the copies come from, which is where the scarcity belongs.

const path = require("path");

const config = require(path.join(__dirname, "../../../config"));
const gates = require(path.join(__dirname, "../../../config/subsystemGates"));
const log = require(path.join(__dirname, "../../../utils/logger"));
const authority = require(path.join(__dirname, "./livingEconomyBlueprintAuthority"));
const employers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));
const productionOwners = require(path.join(__dirname, "./factionProductionOwners"));
const {
  BLUEPRINT_CATEGORY_ID,
} = require(path.join(__dirname, "../../../services/industry/industryConstants"));
const {
  getBlueprintByItemID,
  getBlueprintState,
  updateBlueprintState,
} = require(path.join(__dirname, "../../../services/industry/industryRuntimeState"));
const {
  findItemById,
  listOwnedItems,
} = require(path.join(__dirname, "../../../services/inventory/itemStore"));

// The standing an established corporation's library starts at, and the same
// figures the invented originals carried, so adopting a real one changes what
// the blueprint *is* without changing what the economy gets from it. The
// research lane still grinds both from here to ME8/TE16.
const SERVICEABLE_MATERIAL_EFFICIENCY = 6;
const SERVICEABLE_TIME_EFFICIENCY = 10;

// Real industry job IDs are allocated upward from 970,000,000,000,000. A
// living-economy job is not in that table and must never look as though it is,
// so its lock token comes from a band below the floor that the real allocator
// cannot reach without ten trillion player jobs. The token is what makes the
// original read as installed in the client; the job behind it is the economy's,
// and getJobByID finding nothing is why the blueprint still reports its own
// hangar as its location rather than a facility it was never moved to.
const LOCK_TOKEN_BASE = 960_000_000_000_000;
const LOCK_TOKEN_PATTERN = /^LEI-(\d+)$/;

// corporationID -> Map(blueprintTypeID -> itemID). Built on first ask and only
// for corporations the authority describes, so the walk is bounded to 13
// owners rather than the 168 that own producing stations.
let holdingsByCorporationID = null;

const metrics = {
  originalsAdopted: 0,
  adoptionMisses: 0,
  locksTaken: 0,
  locksReleased: 0,
  researchWrittenBack: 0,
  efficiencyFloorsRaised: 0,
  writeFailures: 0,
};

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function isEnabled() {
  return gates.isEnabled("livingEconomy.blueprintOriginals", config);
}

function ensureIndex() {
  if (!holdingsByCorporationID) {
    holdingsByCorporationID = new Map();
  }
  return holdingsByCorporationID;
}

// A corporation's originals, indexed once. Copies are excluded on singleton:
// an original is singleton 1, and a stack of copies is not something the
// corporation may research or copy from.
function indexCorporation(corporationID) {
  const index = new Map();
  for (const item of listOwnedItems(corporationID, {
    categoryID: BLUEPRINT_CATEGORY_ID,
  })) {
    if (toPositiveInt(item && item.singleton, 0) !== 1) continue;
    const itemID = toPositiveInt(item && item.itemID, 0);
    const typeID = toPositiveInt(item && item.typeID, 0);
    if (itemID <= 0 || typeID <= 0) continue;
    const state = getBlueprintState(itemID, item);
    if (!state || state.original !== true) continue;
    // Two items of one blueprint type is not something genesis creates, but a
    // world that has been edited could carry it. Keep the lower item ID so the
    // choice is stable across boots rather than dependent on listing order.
    const existing = index.get(typeID);
    if (existing && existing <= itemID) continue;
    index.set(typeID, itemID);
  }
  return index;
}

function getCorporationHoldings(corporationID) {
  const numericCorporationID = toPositiveInt(corporationID, 0);
  if (numericCorporationID <= 0) return null;
  if (!authority.isLibraryCorporation(numericCorporationID)) return null;
  const cache = ensureIndex();
  let holdings = cache.get(numericCorporationID);
  if (!holdings) {
    holdings = indexCorporation(numericCorporationID);
    cache.set(numericCorporationID, holdings);
  }
  return holdings;
}

// The real original this corporation holds for a design, or null. Consulting
// the authority first keeps the miss path free of inventory work for the 155
// corporations the library says nothing about.
function findOriginal(corporationID, blueprintTypeID, productTypeID) {
  if (!isEnabled()) return null;
  const employer = employers.getEmployer(corporationID);
  if (employer) {
    if (employer.specialty !== "industry") return null;
    for (const custodian of authority.factionCustodians(employer.factionID)) {
      const original = findOriginal(custodian.corporationID, blueprintTypeID, productTypeID);
      if (original) return { ...original, factionID: employer.factionID };
    }
    return null;
  }
  const numericCorporationID = toPositiveInt(corporationID, 0);
  const numericBlueprintTypeID = toPositiveInt(blueprintTypeID, 0);
  if (numericCorporationID <= 0 || numericBlueprintTypeID <= 0) return null;
  if (
    toPositiveInt(productTypeID, 0) > 0 &&
    !authority.corporationHoldsOriginalFor(numericCorporationID, productTypeID)
  ) {
    return null;
  }
  const holdings = getCorporationHoldings(numericCorporationID);
  if (!holdings) return null;
  const itemID = toPositiveInt(holdings.get(numericBlueprintTypeID), 0);
  if (itemID <= 0) {
    metrics.adoptionMisses += 1;
    return null;
  }
  const state = getBlueprintState(itemID);
  if (!state || state.original !== true) {
    // The item went away underneath the index -- a chat command deleting it, a
    // world edit. Drop the whole corporation so the next ask rebuilds rather
    // than handing out the same dead item ID forever.
    ensureIndex().delete(numericCorporationID);
    metrics.adoptionMisses += 1;
    return null;
  }
  const item = findItemById(itemID);
  const instance = getBlueprintByItemID(itemID);
  if (
    !item || !instance ||
    toPositiveInt(item.ownerID, 0) !== numericCorporationID ||
    toPositiveInt(instance.ownerID, 0) !== numericCorporationID ||
    toPositiveInt(instance.facilityID, 0) <= 0
  ) {
    ensureIndex().delete(numericCorporationID);
    metrics.adoptionMisses += 1;
    return null;
  }
  return {
    itemID,
    typeID: toPositiveInt(state.typeID, numericBlueprintTypeID),
    ownerID: numericCorporationID,
    locationID: toPositiveInt(item.locationID, 0),
    flagID: Math.max(0, Math.trunc(Number(item.flagID) || 0)),
    facilityID: toPositiveInt(instance.facilityID, 0),
    solarSystemID: toPositiveInt(instance.solarSystemID, 0),
    locationTypeID: toPositiveInt(instance.locationTypeID, 0),
    materialEfficiency: Math.max(0, Math.trunc(Number(state.materialEfficiency) || 0)),
    timeEfficiency: Math.max(0, Math.trunc(Number(state.timeEfficiency) || 0)),
    original: true,
    runsRemaining: -1,
    jobID: toPositiveInt(state.jobID, 0),
  };
}

// Owner, 3 Nov 2026 (Monitor owned blueprints): every original a library
// corporation holds, for LU Monitor's Blueprints list. The Monitor listed only
// the economy's working list, where an original appears after its first job,
// so a faction's untouched library (the Guristas Gila, Mamba, Rattlesnake)
// looked missing. Read-only: the same cached index findOriginal uses, no lock,
// no state write, and no gate (an item is owned whether or not it is worked).
function libraryEntry(corporationID) {
  return authority.listCorporations().find(row =>
    toPositiveInt(row && row.corporationID, 0) === corporationID) || null;
}

function listOwnedOriginals(corporationID) {
  const numericCorporationID = toPositiveInt(corporationID, 0);
  const holdings = getCorporationHoldings(numericCorporationID);
  if (!holdings || holdings.size === 0) return [];
  const library = libraryEntry(numericCorporationID);
  const names = new Map((library && library.blueprints || []).map(row =>
    [toPositiveInt(row.blueprintTypeID, 0), row]));
  const headquarters = library && library.headquarters || {};
  const rows = [];
  for (const [typeID, itemID] of holdings) {
    const item = findItemById(itemID);
    const state = item ? getBlueprintState(itemID, item) : null;
    if (!item || !state || state.original !== true ||
      toPositiveInt(item.ownerID, 0) !== numericCorporationID) {
      // Gone underneath the index; the next ask rebuilds it, as findOriginal does.
      ensureIndex().delete(numericCorporationID);
      continue;
    }
    const named = names.get(typeID) || {};
    const stationID = toPositiveInt(item.locationID, 0);
    rows.push({
      blueprintItemID: itemID,
      blueprintTypeID: typeID,
      blueprintName: String(named.blueprintName || item.itemName || `Blueprint ${typeID}`),
      productTypeID: toPositiveInt(named.productTypeID, 0),
      productTypeName: String(named.productName || ""),
      corporationID: numericCorporationID,
      corporationName: String(library && library.corporationName || ""),
      stationID,
      stationName: stationID > 0 && stationID === toPositiveInt(headquarters.stationID, 0)
        ? String(headquarters.stationName || "")
        : "",
      materialEfficiency: Math.max(0, Math.trunc(Number(state.materialEfficiency) || 0)),
      timeEfficiency: Math.max(0, Math.trunc(Number(state.timeEfficiency) || 0)),
      original: true,
      // pirate_exception_bpo: a pirate faction hull factories build only from
      // research copies, so its original never goes on a line (LU Industry).
      authorityClass: String(named.authorityClass || ""),
      jobID: toPositiveInt(state.jobID, 0),
    });
  }
  return rows.sort((left, right) => left.blueprintTypeID - right.blueprintTypeID);
}

// The library corporations behind one faction: an empire's custodians, or the
// pirate corporation of that faction.
function libraryCorporationsForFaction(factionID) {
  const numericFactionID = toPositiveInt(factionID, 0);
  if (numericFactionID <= 0) return [];
  const custodians = authority.factionCustodians(numericFactionID);
  if (custodians.length) return custodians.map(row => toPositiveInt(row.corporationID, 0));
  return authority.listCorporations()
    .map(row => toPositiveInt(row.corporationID, 0))
    .filter(corporationID => {
      const owner = productionOwners.getEmployer(corporationID);
      return owner && owner.pirate === true && toPositiveInt(owner.factionID, 0) === numericFactionID;
    });
}

function listFactionOwnedOriginals(factionID) {
  return libraryCorporationsForFaction(factionID).flatMap(listOwnedOriginals);
}

// A world seeded before the originals were put to work carries them
// unresearched, and dropping the economy onto ME0 blueprints would make those
// 223 designs materially more expensive overnight. Raising an adopted original
// to the standing the invented ones already had keeps the swap invisible in the
// economy's output, and costs one state write per original, once.
function raiseToServiceableFloor(original) {
  if (
    original.materialEfficiency >= SERVICEABLE_MATERIAL_EFFICIENCY &&
    original.timeEfficiency >= SERVICEABLE_TIME_EFFICIENCY
  ) {
    return original;
  }
  const materialEfficiency = Math.max(
    original.materialEfficiency,
    SERVICEABLE_MATERIAL_EFFICIENCY,
  );
  const timeEfficiency = Math.max(
    original.timeEfficiency,
    SERVICEABLE_TIME_EFFICIENCY,
  );
  const result = updateBlueprintState(original.itemID, (current) => ({
    ...current,
    materialEfficiency,
    timeEfficiency,
  }));
  if (!result || result.success !== true) {
    metrics.writeFailures += 1;
    return original;
  }
  metrics.efficiencyFloorsRaised += 1;
  return { ...original, materialEfficiency, timeEfficiency };
}

// The economy's own job IDs are `LEI-00000123` strings; blueprint state holds a
// number. Deriving the token from the job number keeps the two readable against
// each other in a log without the number ever colliding with a real job.
function lockTokenForJobID(jobID) {
  const match = LOCK_TOKEN_PATTERN.exec(String(jobID || "").trim());
  if (!match) return 0;
  const number = toPositiveInt(match[1], 0);
  return number > 0 ? LOCK_TOKEN_BASE + number : 0;
}

function isLivingEconomyLockToken(jobID) {
  const numeric = toPositiveInt(jobID, 0);
  return numeric > LOCK_TOKEN_BASE && numeric < 970_000_000_000_000;
}

// Marks the original installed. Refuses when somebody else already holds it,
// which is the whole point of there being only one -- two copy jobs cannot cut
// from the same blueprint at once.
function lock(itemID, jobID) {
  const token = lockTokenForJobID(jobID);
  if (token <= 0) return false;
  const state = getBlueprintState(itemID);
  if (!state) return false;
  const heldBy = toPositiveInt(state.jobID, 0);
  if (heldBy > 0 && heldBy !== token) return false;
  if (heldBy === token) return true;
  const result = updateBlueprintState(itemID, (current) => ({
    ...current,
    jobID: token,
  }));
  if (!result || result.success !== true) {
    metrics.writeFailures += 1;
    return false;
  }
  metrics.locksTaken += 1;
  return true;
}

// Releases only our own lock. A player who installed a real industry job
// against a corporation blueprint holds a real job ID, and the economy walking
// over it would free a blueprint the industry service still believes is busy.
function release(itemID, jobID) {
  const token = lockTokenForJobID(jobID);
  const state = getBlueprintState(itemID);
  if (!state) return false;
  const heldBy = toPositiveInt(state.jobID, 0);
  if (heldBy <= 0) return true;
  if (token > 0 ? heldBy !== token : !isLivingEconomyLockToken(heldBy)) {
    return false;
  }
  const result = updateBlueprintState(itemID, (current) => ({
    ...current,
    jobID: null,
  }));
  if (!result || result.success !== true) {
    metrics.writeFailures += 1;
    return false;
  }
  metrics.locksReleased += 1;
  return true;
}

// Finished research, written back to the item. This is the half that makes the
// originals worth owning: a corporation's blueprint improves over the life of
// the world, and the improvement is on the record the client reads.
function applyResearch(itemID, { materialEfficiency, timeEfficiency } = {}) {
  const result = updateBlueprintState(itemID, (current) => ({
    ...current,
    materialEfficiency: Math.max(
      0,
      Math.trunc(Number(current && current.materialEfficiency) || 0),
      Math.trunc(Number(materialEfficiency) || 0),
    ),
    timeEfficiency: Math.max(
      0,
      Math.trunc(Number(current && current.timeEfficiency) || 0),
      Math.trunc(Number(timeEfficiency) || 0),
    ),
  }));
  if (!result || result.success !== true) {
    metrics.writeFailures += 1;
    return false;
  }
  metrics.researchWrittenBack += 1;
  return true;
}

// Nothing releases a lock across a restart: the economy's job survives in its
// own state and the blueprint's jobID survives in the industry table, but a job
// that was mid-flight when the process died leaves the original marked busy
// forever. Sweeping our own tokens at boot against the jobs the economy still
// believes are live is what frees them.
// `adoptedItemIDs` is the economy's own adopted originals, restored with its
// state. Only those can be carrying one of our tokens, so reconciling from them
// costs a handful of state reads at boot rather than a read per original in the
// whole 1,445-item library.
function reconcileLocks(adoptedItemIDs = [], liveJobIDs = []) {
  if (!isEnabled()) return { released: 0, retained: 0 };
  const liveTokens = new Set();
  for (const jobID of liveJobIDs) {
    const token = lockTokenForJobID(jobID);
    if (token > 0) liveTokens.add(token);
  }
  let released = 0;
  let retained = 0;
  for (const rawItemID of new Set(adoptedItemIDs)) {
    const itemID = toPositiveInt(rawItemID, 0);
    if (itemID <= 0) continue;
    const state = getBlueprintState(itemID);
    const heldBy = toPositiveInt(state && state.jobID, 0);
    if (!isLivingEconomyLockToken(heldBy)) continue;
    if (liveTokens.has(heldBy)) {
      retained += 1;
      continue;
    }
    const result = updateBlueprintState(itemID, (current) => ({
      ...current,
      jobID: null,
    }));
    if (result && result.success === true) {
      released += 1;
    } else {
      metrics.writeFailures += 1;
    }
  }
  if (released > 0) {
    log.info(
      `[LivingEconomy] released ${released} blueprint originals left installed ` +
      `by jobs that did not survive the restart`,
    );
  }
  return { released, retained };
}

function noteAdoption() {
  metrics.originalsAdopted += 1;
}

function getMetrics() {
  return { enabled: isEnabled(), ...metrics };
}

function resetForTests() {
  holdingsByCorporationID = null;
  for (const key of Object.keys(metrics)) {
    metrics[key] = 0;
  }
}

// Genesis grants after this module may already have answered "no holdings" for
// a corporation. Invalidating on grant is cheaper than never caching.
function invalidate(corporationID = null) {
  if (corporationID === null) {
    holdingsByCorporationID = null;
    return;
  }
  ensureIndex().delete(toPositiveInt(corporationID, 0));
}

module.exports = {
  LOCK_TOKEN_BASE,
  SERVICEABLE_MATERIAL_EFFICIENCY,
  SERVICEABLE_TIME_EFFICIENCY,
  applyResearch,
  findOriginal,
  getMetrics,
  invalidate,
  isEnabled,
  isLivingEconomyLockToken,
  libraryCorporationsForFaction,
  listFactionOwnedOriginals,
  listOwnedOriginals,
  lock,
  lockTokenForJobID,
  noteAdoption,
  raiseToServiceableFloor,
  reconcileLocks,
  release,
  resetForTests,
};
