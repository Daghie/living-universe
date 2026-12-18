"use strict";

// Owner, 8 October 2026 (#296): all nine factions hold their listed originals.
// Empire custodians retain their libraries; pirate corporations receive theirs
// once too, both at creation and at the first boot of an older world.
//
// Every original lands as a real inventory item through itemStore, with real
// blueprint state through industryRuntimeState, so the client's own blueprint
// window answers for an NPC corporation the same way it answers for a player.
// Nothing here keeps a private table beside the industry one; the point of the
// exercise is that there is only the one.
//
// Exactly-once is the itemStore receipt ledger, keyed per corporation. A second
// run reads its own receipts back and mints nothing.

const path = require("path");

const config = require(path.join(__dirname, "../../../config"));
const gates = require(path.join(__dirname, "../../../config/subsystemGates"));
const log = require(path.join(__dirname, "../../../utils/logger"));
const worldData = require(path.join(__dirname, "../../worldData"));
const authority = require(path.join(__dirname, "./livingEconomyBlueprintAuthority"));
const holdings = require(path.join(__dirname, "./livingEconomyBlueprintHoldings"));
const owners = require("./factionProductionOwners");
const itemStore = require("../../../services/inventory/itemStore");
const {
  seedBlueprintsForOwner,
  listBlueprintInstancesByOwner,
} = require(path.join(__dirname, "../../../services/industry/industryRuntimeState"));

// Bumping this re-runs genesis under fresh receipt keys, which is what a
// corrected library needs and what an ordinary restart must never do. It is
// deliberately *not* bumped for the move from unresearched originals to
// serviceable ones: a re-run grants a second 1,445 items rather than editing
// the first, and a world already seeded is corrected instead by
// livingEconomyBlueprintHoldings raising an adopted original to the floor.
// Hauler catalogue changes also keep this key: only new worlds get a new list;
// an existing receipt replays its original bill below.
const GENESIS_REVISION = 1;

function receiptKeyFor(corporationID) {
  return `living-economy:bpo-genesis:v${GENESIS_REVISION}:corp:${corporationID}`;
}

function isEnabled() {
  return gates.isEnabled("livingEconomy.blueprintGenesis", config);
}

function pirateStation(corporation, world = worldData) {
  const owns = station => station && Number(station.corporationID || station.ownerID) === Number(corporation.corporationID);
  const headquarters = world.getStationByID(corporation.headquarters.stationID);
  if (owns(headquarters)) return headquarters;
  // Provisional for a different world: lowest existing station owned by this
  // very corporation. Never issue a pirate library into a foreign/missing HQ.
  return world.getStationsForOwner(corporation.corporationID).filter(owns)
    .sort((a, b) => Number(a.stationID) - Number(b.stationID))[0] || null;
}

function blueprintManifest(corporation, pirate) {
  const receipt = itemStore.getIdempotentGrantReceipt(receiptKeyFor(corporation.corporationID));
  if (!receipt.success) throw Error(receipt.errorMsg || "BLUEPRINT_RECEIPT_READ_FAILED");
  if (receipt.found) {
    // Replay the frozen missing-only bill, including its location, even when
    // some inventory items committed before their blueprint states did.
    let blueprints = receipt.data.metadata?.blueprints;
    // Older empire receipts predate named frozen bills. Their canonical item
    // manifest still owns the original grant; a new fit catalogue must neither
    // grant its additions nor remove/reject those saved originals.
    const legacy = !pirate && !blueprints && receipt.data.manifest;
    if (Array.isArray(legacy) && legacy.length && legacy.every(row =>
      Number.isSafeInteger(row.typeID) && row.typeID > 0 && row.quantity === 1)) {
      blueprints = legacy.map(row => ({ blueprintTypeID: row.typeID }));
    }
    if (!Array.isArray(blueprints) || !blueprints.length) {
      throw Error(pirate ? "PIRATE_BLUEPRINT_RECEIPT_INVALID" : "BLUEPRINT_RECEIPT_INVALID");
    }
    return { blueprints, stationID: receipt.data.locationID };
  }
  if (!pirate) return { blueprints: corporation.blueprints };
  const held = new Set(listBlueprintInstancesByOwner(corporation.corporationID, null, null)
    .blueprints.filter(blueprint => blueprint.original === true).map(blueprint => Number(blueprint.typeID)));
  return { blueprints: corporation.blueprints.filter(blueprint => !held.has(Number(blueprint.blueprintTypeID))) };
}

// Runs genesis for every corporation in the authority. Safe to call on every
// boot: the corporations already seeded come back as duplicates and cost a
// receipt read each.
function runGenesis(options = {}) {
  const force = options.force === true;
  if (!force && !isEnabled()) {
    return { success: true, skipped: true, reason: "disabled", corporations: [] };
  }

  const results = [];
  let granted = 0;
  let duplicates = 0;
  let failures = 0;

  for (const corporation of authority.listCorporations()) {
    const corporationID = Number(corporation.corporationID);
    const pirate = owners.getEmployer(corporationID)?.pirate === true;
    const manifest = blueprintManifest(corporation, pirate);
    const station = manifest.stationID ? worldData.getStationByID(manifest.stationID)
      : pirate ? pirateStation(corporation) : worldData.getStationByID(corporation.headquarters.stationID);
    const stationID = Number(station?.stationID || corporation.headquarters.stationID);

    // The library was checked against this world when it was imported, but a
    // world generated from a different SDE could still be missing a station.
    // Refusing one corporation is better than granting its originals into a
    // location nothing can reach.
    if (!station || pirate && Number(station.corporationID || station.ownerID) !== corporationID) {
      failures += 1;
      results.push({
        corporationID,
        corporationName: corporation.corporationName,
        success: false,
        errorMsg: pirate ? "PIRATE_OWNED_STATION_MISSING" : "HEADQUARTERS_STATION_MISSING",
        stationID,
      });
      log.warn(
        `[LivingEconomy] BPO genesis skipped ${corporation.corporationName}: ` +
        (pirate ? "no existing station is owned by this pirate corporation; retry at next boot"
          : `headquarters station ${stationID} is not in this world`),
      );
      continue;
    }

    if (!manifest.blueprints.length) {
      results.push({ corporationID, corporationName: corporation.corporationName,
        success: true, duplicate: true, granted: 0, statesWritten: 0, stationID });
      continue;
    }

    const seedResult = seedBlueprintsForOwner(
      corporationID,
      stationID,
      manifest.blueprints.map((blueprint) => ({
        blueprintTypeID: blueprint.blueprintTypeID,
        blueprintName: blueprint.blueprintName,
        // The standing an established corporation's library starts at, and the
        // same figures the living economy's invented originals carried, so the
        // economy adopting a real one changes what the blueprint *is* without
        // changing what production costs. The research lane still grinds these
        // to ME8/TE16, and now does it on the real record.
        materialEfficiency: holdings.SERVICEABLE_MATERIAL_EFFICIENCY,
        timeEfficiency: holdings.SERVICEABLE_TIME_EFFICIENCY,
      })),
      {
        receiptKey: receiptKeyFor(corporationID),
        isCorporation: true,
        receiptMetadata: {
          source: "living-economy-bpo-genesis",
          revision: GENESIS_REVISION,
          corporationName: corporation.corporationName,
          stationName: station.stationName,
          blueprints: manifest.blueprints,
        },
      },
    );

    if (!seedResult.success) {
      failures += 1;
      results.push({
        corporationID,
        corporationName: corporation.corporationName,
        success: false,
        errorMsg: seedResult.errorMsg,
      });
      log.warn(
        `[LivingEconomy] BPO genesis failed for ${corporation.corporationName}: ` +
        `${seedResult.errorMsg}`,
      );
      continue;
    }

    if (seedResult.duplicate) {
      duplicates += seedResult.data.granted;
    } else {
      granted += seedResult.data.granted;
    }
    results.push({
      corporationID,
      corporationName: corporation.corporationName,
      success: true,
      duplicate: seedResult.duplicate,
      granted: seedResult.data.granted,
      statesWritten: seedResult.data.statesWritten,
      stationID,
    });
  }

  // The holdings index may have answered "this corporation owns nothing" before
  // the grant landed. Dropping it is cheaper than never caching it.
  if (granted > 0 || results.some(row => row.success && row.statesWritten > 0)) {
    holdings.invalidate();
  }

  const summary = {
    success: failures === 0,
    skipped: false,
    revision: GENESIS_REVISION,
    corporations: results,
    granted,
    duplicates,
    failures,
  };

  if (granted > 0) {
    log.info(
      `[LivingEconomy] BPO genesis granted ${granted} blueprint originals across ` +
      `${results.filter((row) => row.success && !row.duplicate).length} corporations`,
    );
  } else if (failures === 0) {
    log.info(
      `[LivingEconomy] BPO genesis already complete: ${duplicates} originals held`,
    );
  }

  return summary;
}

// Owner, 28 Oct 2026 (fights-tackle-refit): the wing tackler fits added these
// originals to the library after played worlds had run genesis, and genesis
// replays its frozen bill, so those worlds never got them. Each corporation
// gets once, under its own receipt, only the ones its library lists, its
// genesis bill did not grant and it does not already hold. Genesis itself is
// not re-run and its revision is not bumped. A fresh world's bill already holds
// them, so it gets nothing and no receipt.
const TACKLER_GRANT_KEY = "tackler-20261028";
const TACKLER_BLUEPRINT_NAMES = Object.freeze([
  "Warp Scrambler I Blueprint", "Stasis Webifier I Blueprint", "125mm Railgun I Blueprint", "1MN Afterburner I Blueprint",
]);

function tacklerGrantReceiptKeyFor(corporationID) {
  return `living-economy:bpo-delta:${TACKLER_GRANT_KEY}:corp:${corporationID}`;
}

function tacklerGrantManifest(corporation) {
  const corporationID = Number(corporation.corporationID);
  const own = itemStore.getIdempotentGrantReceipt(tacklerGrantReceiptKeyFor(corporationID));
  if (!own.success) throw Error(own.errorMsg || "BLUEPRINT_RECEIPT_READ_FAILED");
  // Replay the frozen bill, so blueprint states missed by a failed run land.
  if (own.found) return { blueprints: own.data.metadata?.blueprints || [], stationID: own.data.locationID };
  const genesis = itemStore.getIdempotentGrantReceipt(receiptKeyFor(corporationID));
  if (!genesis.success) throw Error(genesis.errorMsg || "BLUEPRINT_RECEIPT_READ_FAILED");
  // No genesis yet: genesis grants the whole current library itself.
  if (!genesis.found) return { blueprints: [] };
  const billed = new Set([
    ...(genesis.data.metadata?.blueprints || []).map(row => Number(row.blueprintTypeID)),
    ...(Array.isArray(genesis.data.manifest) ? genesis.data.manifest.map(row => Number(row.typeID)) : []),
  ]);
  const held = new Set(listBlueprintInstancesByOwner(corporationID, null, null)
    .blueprints.filter(blueprint => blueprint.original === true).map(blueprint => Number(blueprint.typeID)));
  return {
    blueprints: corporation.blueprints.filter(blueprint => TACKLER_BLUEPRINT_NAMES.includes(blueprint.blueprintName) &&
      !billed.has(Number(blueprint.blueprintTypeID)) && !held.has(Number(blueprint.blueprintTypeID))),
    stationID: genesis.data.locationID,
  };
}

function runTacklerBlueprintGrant(options = {}) {
  if (options.force !== true && !isEnabled()) return { success: true, skipped: true, granted: 0, failures: 0, corporations: [] };
  const results = [];
  let granted = 0, failures = 0;
  for (const corporation of authority.listCorporations()) {
    const corporationID = Number(corporation.corporationID);
    let manifest;
    try { manifest = tacklerGrantManifest(corporation); } catch (error) {
      failures += 1;
      results.push({ corporationID, success: false, errorMsg: error.message });
      continue;
    }
    if (!manifest.blueprints.length) continue;
    const station = worldData.getStationByID(Number(manifest.stationID));
    if (!station) {
      failures += 1;
      results.push({ corporationID, success: false, errorMsg: "GENESIS_STATION_MISSING" });
      continue;
    }
    const seedResult = seedBlueprintsForOwner(corporationID, Number(station.stationID),
      manifest.blueprints.map(blueprint => ({
        blueprintTypeID: blueprint.blueprintTypeID,
        blueprintName: blueprint.blueprintName,
        materialEfficiency: holdings.SERVICEABLE_MATERIAL_EFFICIENCY,
        timeEfficiency: holdings.SERVICEABLE_TIME_EFFICIENCY,
      })),
      {
        receiptKey: tacklerGrantReceiptKeyFor(corporationID),
        isCorporation: true,
        receiptMetadata: {
          source: "living-economy-bpo-tackler-grant",
          grant: TACKLER_GRANT_KEY,
          corporationName: corporation.corporationName,
          stationName: station.stationName,
          blueprints: manifest.blueprints,
        },
      });
    if (!seedResult.success) {
      failures += 1;
      results.push({ corporationID, success: false, errorMsg: seedResult.errorMsg });
      log.warn(`[LivingEconomy] Tackler BPO grant failed for ${corporation.corporationName}: ${seedResult.errorMsg}`);
      continue;
    }
    if (!seedResult.duplicate) granted += seedResult.data.granted;
    results.push({ corporationID, success: true, duplicate: seedResult.duplicate,
      granted: seedResult.duplicate ? 0 : seedResult.data.granted, statesWritten: seedResult.data.statesWritten });
  }
  if (granted > 0 || results.some(row => row.success && row.statesWritten > 0)) holdings.invalidate();
  if (granted > 0) {
    log.info(`[LivingEconomy] Tackler BPO grant: ${granted} blueprint originals across ` +
      `${results.filter(row => row.success && !row.duplicate).length} corporations (one time)`);
  }
  return { success: failures === 0, skipped: false, corporations: results, granted, failures };
}

const DRONE_GRANT_KEY = "drones-20261103";
// Accepted A3 generator delta against 4b8cf5f8. The one-time played-world
// grant is scoped to this update's addition for these five Blood drone pilots.
const DRONE_BLUEPRINT_ADDITIONS = Object.freeze({
  "Blood Raider Covenant": Object.freeze(["Acolyte I Blueprint"]),
});
function droneGrantReceiptKeyFor(corporationID) {
  return `living-economy:bpo-delta:${DRONE_GRANT_KEY}:corp:${corporationID}`;
}

function droneGrantManifest(corporation) {
  const corporationID = Number(corporation.corporationID);
  const own = itemStore.getIdempotentGrantReceipt(droneGrantReceiptKeyFor(corporationID));
  if (!own.success) throw Error(own.errorMsg || "BLUEPRINT_RECEIPT_READ_FAILED");
  // Replay the frozen bill, so blueprint states missed by a failed run land.
  if (own.found) return { blueprints: own.data.metadata?.blueprints || [], stationID: own.data.locationID };
  const genesis = itemStore.getIdempotentGrantReceipt(receiptKeyFor(corporationID));
  if (!genesis.success) throw Error(genesis.errorMsg || "BLUEPRINT_RECEIPT_READ_FAILED");
  // No genesis yet: genesis grants the whole current library itself.
  if (!genesis.found) return { blueprints: [] };
  const billed = new Set([
    ...(genesis.data.metadata?.blueprints || []).map(row => Number(row.blueprintTypeID)),
    ...(Array.isArray(genesis.data.manifest) ? genesis.data.manifest.map(row => Number(row.typeID)) : []),
  ]);
  const held = new Set(listBlueprintInstancesByOwner(corporationID, null, null)
    .blueprints.filter(blueprint => blueprint.original === true).map(blueprint => Number(blueprint.typeID)));
  return {
    blueprints: corporation.blueprints.filter(blueprint =>
      (DRONE_BLUEPRINT_ADDITIONS[corporation.factionName] || []).includes(blueprint.blueprintName) &&
      !billed.has(Number(blueprint.blueprintTypeID)) && !held.has(Number(blueprint.blueprintTypeID))),
    stationID: genesis.data.locationID,
  };
}

function runDroneBlueprintGrant(options = {}) {
  if (options.force !== true && !isEnabled()) return { success: true, skipped: true, granted: 0, failures: 0, corporations: [] };
  const results = [];
  let granted = 0, failures = 0;
  for (const corporation of authority.listCorporations()) {
    const corporationID = Number(corporation.corporationID);
    let manifest;
    try { manifest = droneGrantManifest(corporation); } catch (error) {
      failures += 1;
      results.push({ corporationID, success: false, errorMsg: error.message });
      continue;
    }
    if (!manifest.blueprints.length) continue;
    const station = worldData.getStationByID(Number(manifest.stationID));
    if (!station) {
      failures += 1;
      results.push({ corporationID, success: false, errorMsg: "GENESIS_STATION_MISSING" });
      continue;
    }
    const seedResult = seedBlueprintsForOwner(corporationID, Number(station.stationID),
      manifest.blueprints.map(blueprint => ({
        blueprintTypeID: blueprint.blueprintTypeID,
        blueprintName: blueprint.blueprintName,
        materialEfficiency: holdings.SERVICEABLE_MATERIAL_EFFICIENCY,
        timeEfficiency: holdings.SERVICEABLE_TIME_EFFICIENCY,
      })),
      {
        receiptKey: droneGrantReceiptKeyFor(corporationID),
        isCorporation: true,
        receiptMetadata: {
          source: "living-economy-bpo-drone-grant",
          grant: DRONE_GRANT_KEY,
          corporationName: corporation.corporationName,
          stationName: station.stationName,
          blueprints: manifest.blueprints,
        },
      });
    if (!seedResult.success) {
      failures += 1;
      results.push({ corporationID, success: false, errorMsg: seedResult.errorMsg });
      log.warn(`[LivingEconomy] Drone BPO grant failed for ${corporation.corporationName}: ${seedResult.errorMsg}`);
      continue;
    }
    if (!seedResult.duplicate) granted += seedResult.data.granted;
    results.push({ corporationID, success: true, duplicate: seedResult.duplicate,
      granted: seedResult.duplicate ? 0 : seedResult.data.granted, statesWritten: seedResult.data.statesWritten });
  }
  if (granted > 0 || results.some(row => row.success && row.statesWritten > 0)) holdings.invalidate();
  if (granted > 0) {
    log.info(`[LivingEconomy] Drone BPO grant: ${granted} blueprint originals across ` +
      `${results.filter(row => row.success && !row.duplicate).length} corporations (one time)`);
  }
  return { success: failures === 0, skipped: false, corporations: results, granted, failures };
}


module.exports = {
  GENESIS_REVISION,
  TACKLER_BLUEPRINT_NAMES,
  isEnabled,
  receiptKeyFor,
  tacklerGrantReceiptKeyFor,
  pirateStation,
  runGenesis,
  runTacklerBlueprintGrant,
  runDroneBlueprintGrant,
  droneGrantReceiptKeyFor,
  DRONE_BLUEPRINT_ADDITIONS,
};
