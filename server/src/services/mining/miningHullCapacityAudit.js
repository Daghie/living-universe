"use strict";

// Which mining hulls have no answer to "how big is your hold".
//
// `resolveNpcAvailableVolumeM3` gives an NPC cycle a real ceiling from the
// hull's own dogma. One case is deliberately left uncapped: a hull whose
// capacity resolves to zero -- no `generalMiningHoldCapacity`, no
// `cargoCapacity`, no fleet hangar, no registry `capacity` -- falls back to an
// infinite hold and mines the way every NPC did before the ceiling landed.
//
// Clamping that unknown to zero would stop the miner dead, which is worse than
// the old behaviour, and picking a number would be a number somebody typed. So
// the fix is to catch the gap where it is made rather than where it bites: this
// sweep names every mining-capable doctrine in the registry whose hull cannot
// answer, and `miningHullCapacityAudit.test.js` fails when the list is not
// empty. A hull with no resolvable capacity becomes an authoring error at the
// point the doctrine is written, instead of a silent overfill in flight.
//
// It resolves capacity through the same chain the cycle does --
// `getNpcCargoCapacityM3ForTypeID` with a zero fallback -- so a sweep that
// passes is evidence about the runtime and not about a parallel implementation.

const path = require("path");

const fittedShipProfile = require(path.join(
  __dirname,
  "../../space/npc/governance/fittedShipProfile",
));
const miningDogma = require(path.join(__dirname, "./miningDogma"));

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

// Mining-capable means "would ever run a mining cycle", which is a question
// about the fit and not about the doctrine's declared role. A doctrine can
// carry `role: "miner"` and a `miningProfile`, and those are taken at their
// word, but the test that decides it is the same one the cycle uses: does a
// fitted module publish a mining amount.
function isMiningCapableDoctrine(doctrine, fittedItems) {
  if (String(doctrine && doctrine.role || "") === "miner") {
    return true;
  }
  if (doctrine && doctrine.miningProfile) {
    return true;
  }
  for (const moduleItem of Array.isArray(fittedItems) ? fittedItems : []) {
    try {
      if (miningDogma.isMiningEffectRecord(null, moduleItem)) {
        return true;
      }
    } catch (error) {
      // A module the dogma layer cannot read is not evidence of mining.
    }
  }
  return false;
}

function buildFittedItemsForDoctrine(doctrine) {
  const shipItem = {
    itemID: -1,
    typeID: toPositiveInt(doctrine && doctrine.shipTypeID, 0),
    quantity: 1,
    stacksize: 1,
    singleton: 1,
  };
  try {
    return {
      shipItem,
      fittedItems: fittedShipProfile.buildFittedItems(
        shipItem,
        (doctrine && doctrine.modules) || [],
      ),
      error: null,
    };
  } catch (error) {
    return { shipItem, fittedItems: [], error: String((error && error.message) || error) };
  }
}

/**
 * Sweep the doctrine registry for mining hulls with no resolvable capacity.
 *
 * `options.doctrines` overrides the registry, which is what lets a test hand in
 * one deliberately broken hull and prove the sweep would catch it.
 */
function auditMiningHullCapacities(options = {}) {
  const miningNpcOperations = require(path.join(__dirname, "./miningNpcOperations"));
  const doctrines = Array.isArray(options.doctrines)
    ? options.doctrines
    : listRegistryDoctrines();

  const unresolved = [];
  let miningCapable = 0;
  let checked = 0;
  for (const entry of doctrines) {
    const doctrine = entry && entry.doctrine ? entry.doctrine : entry;
    const catalogKey = String((entry && entry.catalog) || "");
    const shipTypeID = toPositiveInt(doctrine && doctrine.shipTypeID, 0);
    checked += 1;
    const { shipItem, fittedItems, error } = buildFittedItemsForDoctrine(doctrine);
    if (!isMiningCapableDoctrine(doctrine, fittedItems)) {
      continue;
    }
    miningCapable += 1;
    const skillMap = fittedShipProfile.buildSkillMap(
      (doctrine && doctrine.pilotSkills) || [],
    );
    // Zero fallback on purpose: this is exactly the call the cycle makes, and a
    // fallback would hide the gap the sweep exists to find.
    const capacityM3 = toFiniteNumber(
      miningNpcOperations.getNpcCargoCapacityM3ForTypeID(shipTypeID, 0, {
        shipItem,
        fittedItems,
        skillMap,
      }),
      0,
    );
    if (capacityM3 > 0) {
      continue;
    }
    unresolved.push({
      catalog: catalogKey,
      doctrineID: String((doctrine && doctrine.doctrineID) || ""),
      shipTypeID,
      fitError: error,
    });
  }

  return { checked, miningCapable, unresolved };
}

function listRegistryDoctrines() {
  const registry = require(path.join(
    __dirname,
    "../../space/npc/governance/npcCatalogRegistry",
  ));
  const doctrines = [];
  for (const catalog of registry.listAllDoctrines()) {
    for (const doctrine of catalog.doctrines) {
      doctrines.push({ catalog: catalog.key, doctrine });
    }
  }
  return doctrines;
}

// One line per offending hull, or one line saying there are none. Returns the
// audit so a caller can act on it rather than only read the log.
function reportMiningHullCapacities(options = {}) {
  const log = options.logger || require(path.join(__dirname, "../../utils/logger"));
  const audit = auditMiningHullCapacities(options);
  if (audit.unresolved.length <= 0) {
    log.info(
      `[MiningFleet] hull capacity sweep: ${audit.miningCapable} mining doctrines, ` +
      "every hull resolves a hold",
    );
    return audit;
  }
  for (const row of audit.unresolved) {
    log.warn(
      `[MiningFleet] ${row.catalog}/${row.doctrineID} (hull ${row.shipTypeID}) has no ` +
      "resolvable cargo capacity; its miners will mine without a ceiling" +
      (row.fitError ? ` (fit did not build: ${row.fitError})` : ""),
    );
  }
  return audit;
}

module.exports = {
  auditMiningHullCapacities,
  isMiningCapableDoctrine,
  listRegistryDoctrines,
  reportMiningHullCapacities,
};
