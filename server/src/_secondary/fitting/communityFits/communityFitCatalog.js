"use strict";

// The FitALL community fits, served read-only to the PLAYER's Fitting window
// (Hulls & Fits > Filter: Community Fittings) for the community pseudo-corp
// 1000282.
//
// Owner rule (28 Oct 2026, permanent): these fits are for the player only.
// They are never AI / LU pilot fits, so nothing under space/, allianceAi/,
// the doctrine catalogs or tools/doctrine-fit may read this module or its data
// file; communityFitsAiIsolation.test.js enforces that.
//
// The list ships with LU as fitall-community-fits-v1.json beside this file and
// is loaded once per process. Nothing here writes to a world: every world, new
// or existing, shows the same list, and an LU update refreshes it.
//
// Fitting IDs are derived, not allocated: COMMUNITY_FIT_ID_BASE + hull typeID *
// COMMUNITY_FIT_VARIANTS_PER_HULL + the fit's rank among that hull's fits by
// name. So an ID is the same across restarts and file reorderings, and a fit
// keeps its ID when a refreshed list adds fits for other hulls. Player, corp
// and alliance fittings allocate upward from 1 (fittingStore's nextFittingID),
// so they cannot reach the reserved range, and the largest ship typeID (~93k)
// keeps every ID inside a signed 32-bit int.

const fs = require("fs");
const path = require("path");

const COMMUNITY_FITS_SCHEMA = "x-eve.community-fits.fitall.v1";
const DEFAULT_COMMUNITY_FITS_PATH = path.join(__dirname, "fitall-community-fits-v1.json");
const COMMUNITY_FIT_ID_BASE = 2_000_000_000;
const COMMUNITY_FIT_VARIANTS_PER_HULL = 100;
const COMMUNITY_FIT_ID_MAX = 2_147_483_647;
const DEFAULT_COMMUNITY_OWNER_ID = 1000282;
const FILETIME_UNIX_EPOCH_OFFSET = 116444736000000000n;

function communityFitIDFor(shipTypeID, variantIndex) {
  const typeID = Number(shipTypeID);
  const variant = Number(variantIndex);
  if (!Number.isSafeInteger(typeID) || typeID <= 0) return 0;
  if (!Number.isSafeInteger(variant) || variant < 0 || variant >= COMMUNITY_FIT_VARIANTS_PER_HULL) return 0;
  const fittingID = COMMUNITY_FIT_ID_BASE + typeID * COMMUNITY_FIT_VARIANTS_PER_HULL + variant;
  return fittingID <= COMMUNITY_FIT_ID_MAX ? fittingID : 0;
}

function isCommunityFitID(fittingID) {
  const numeric = Number(fittingID);
  return Number.isSafeInteger(numeric) && numeric > COMMUNITY_FIT_ID_BASE && numeric <= COMMUNITY_FIT_ID_MAX;
}

function savedDateFor(generatedAt) {
  const ms = Date.parse(generatedAt);
  return Number.isFinite(ms)
    ? (BigInt(Math.trunc(ms)) * 10000n + FILETIME_UNIX_EPOCH_OFFSET).toString()
    : FILETIME_UNIX_EPOCH_OFFSET.toString();
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function defaultLog() {
  return require("../../../utils/logger");
}

// filePath: the shipped list (default beside this file).
// validate(record) -> { success, errorMsg }: fittingStore's validateFittingRecord,
//   so a community fit passes exactly the rules a player's saved fit passes.
// normalize(record, { fittingID, ownerID }) -> record | null: fittingStore's
//   stored-record normaliser (name/description limits, fitData tuples).
function createCommunityFitCatalog(options = {}) {
  const filePath = options.filePath || DEFAULT_COMMUNITY_FITS_PATH;
  const ownerID = Number(options.ownerID) || DEFAULT_COMMUNITY_OWNER_ID;
  const validate = typeof options.validate === "function" ? options.validate : null;
  const normalize = typeof options.normalize === "function" ? options.normalize : null;
  let log = options.log || null;
  let records = null;
  let byID = null;

  function logger() {
    if (!log) log = defaultLog();
    return log;
  }

  function readFile() {
    if (!fs.existsSync(filePath)) {
      logger().info(`[CommunityFits] no community fit list at ${path.basename(filePath)}; Community Fittings is empty`);
      return null;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || parsed.schema !== COMMUNITY_FITS_SCHEMA || !Array.isArray(parsed.fits)) {
        logger().warn(`[CommunityFits] ${path.basename(filePath)} is not ${COMMUNITY_FITS_SCHEMA}; Community Fittings is empty`);
        return null;
      }
      return parsed;
    } catch (error) {
      logger().warn(`[CommunityFits] could not read ${path.basename(filePath)}: ${error.message}; Community Fittings is empty`);
      return null;
    }
  }

  function drop(fit, reason) {
    logger().warn(
      `[CommunityFits] dropped "${fit && fit.name}" (shipTypeID ${fit && fit.shipTypeID}): ${reason}`,
    );
  }

  function load() {
    const parsed = readFile();
    const fits = parsed ? parsed.fits : [];
    const savedDate = savedDateFor(parsed && parsed.generatedAt);
    const seen = new Set();
    const accepted = [];
    for (const fit of fits) {
      const candidate = {
        ownerID,
        shipTypeID: Number(fit && fit.shipTypeID),
        name: String((fit && fit.name) || "").trim(),
        description: String((fit && fit.description) || ""),
        fitData: Array.isArray(fit && fit.fitData)
          ? fit.fitData.map((tuple) => (Array.isArray(tuple) ? tuple.map(Number) : []))
          : [],
        savedDate,
      };
      const key = `${candidate.shipTypeID}\u0000${candidate.name}`;
      if (seen.has(key)) {
        drop(fit, "duplicate name for this hull");
        continue;
      }
      const verdict = validate ? validate(candidate) : { success: true };
      if (!verdict || !verdict.success) {
        drop(fit, (verdict && verdict.errorMsg) || "invalid");
        continue;
      }
      seen.add(key);
      accepted.push(candidate);
    }

    // Rank each hull's fits by name so IDs do not depend on file order.
    accepted.sort((left, right) =>
      left.shipTypeID - right.shipTypeID ||
      (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    const out = [];
    let hull = 0;
    let variant = 0;
    for (const candidate of accepted) {
      variant = candidate.shipTypeID === hull ? variant + 1 : 0;
      hull = candidate.shipTypeID;
      const fittingID = communityFitIDFor(candidate.shipTypeID, variant);
      if (!fittingID) {
        drop(candidate, "no free community fitting ID for this hull");
        continue;
      }
      const record = normalize
        ? normalize({ ...candidate, fittingID }, { fittingID, ownerID })
        : { ...candidate, fittingID };
      if (!record) {
        drop(candidate, "rejected by the saved-fitting normaliser");
        continue;
      }
      out.push(deepFreeze(record));
    }
    records = Object.freeze(out);
    byID = new Map(records.map((record) => [record.fittingID, record]));
  }

  return Object.freeze({
    filePath,
    list() {
      if (!records) load();
      return records;
    },
    findByID(fittingID) {
      if (!records) load();
      return byID.get(Number(fittingID)) || null;
    },
  });
}

let defaultCatalog = null;
let testFilePath = null;

// One catalog per process, built on first use with fittingStore's rules.
function getCommunityFitCatalog(options = {}) {
  if (!defaultCatalog) {
    defaultCatalog = createCommunityFitCatalog({
      ...options,
      filePath: testFilePath || options.filePath,
    });
  }
  return defaultCatalog;
}

function setCommunityFitCatalogPathForTests(filePath) {
  testFilePath = filePath || null;
  defaultCatalog = null;
}

module.exports = {
  COMMUNITY_FITS_SCHEMA,
  COMMUNITY_FIT_ID_BASE,
  COMMUNITY_FIT_VARIANTS_PER_HULL,
  DEFAULT_COMMUNITY_FITS_PATH,
  communityFitIDFor,
  createCommunityFitCatalog,
  getCommunityFitCatalog,
  isCommunityFitID,
  setCommunityFitCatalogPathForTests,
};
