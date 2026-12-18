"use strict";

const {
  cloneValue,
} = require("../../common/clone");

const path = require("path");

// Ownership repository (strict): mutations are limited to the tables
// tableOwnership.js assigns to "service:sovereignty"; reads pass through unrestricted.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const database = createTableRepository("service:sovereignty", { strict: true });
const {
  SOVEREIGNTY_TABLE,
} = require(path.join(__dirname, "./sovConstants"));
const { createRuntimeStore } = require(path.join(__dirname, "../../gameStore/runtimeStoreDeclarations"));
const persistence = createRuntimeStore(database, SOVEREIGNTY_TABLE);

function normalizeInteger(value, fallback = 0) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }
  return Math.trunc(numericValue);
}

function buildDefaultSovereigntyTable() {
  return {
    _meta: {
      version: 2,
      updatedAt: null,
    },
    alliances: {},
    systems: {},
    hubs: {},
    skyhooks: {},
    mercenaryDens: {},
  };
}

function mergeSovereigntyTableDefaults(value = {}) {
  const defaults = buildDefaultSovereigntyTable();
  const table = value && typeof value === "object" ? cloneValue(value) : {};
  return {
    _meta: {
      version: Math.max(
        1,
        normalizeInteger(table && table._meta && table._meta.version, defaults._meta.version),
      ),
      updatedAt:
        table && table._meta && table._meta.updatedAt
          ? String(table._meta.updatedAt)
          : null,
      ...(typeof table._meta?.resourceDefinitionDigest === "string"
        ? { resourceDefinitionDigest: table._meta.resourceDefinitionDigest } : {}),
    },
    alliances:
      table && table.alliances && typeof table.alliances === "object"
        ? cloneValue(table.alliances)
        : {},
    systems:
      table && table.systems && typeof table.systems === "object"
        ? cloneValue(table.systems)
        : {},
    hubs:
      table && table.hubs && typeof table.hubs === "object"
        ? cloneValue(table.hubs)
        : {},
    skyhooks:
      table && table.skyhooks && typeof table.skyhooks === "object"
        ? cloneValue(table.skyhooks)
        : {},
    mercenaryDens:
      table && table.mercenaryDens && typeof table.mercenaryDens === "object"
        ? cloneValue(table.mercenaryDens)
        : {},
  };
}

function readSovereigntyTable() {
  return mergeSovereigntyTableDefaults(persistence.readState());
}

/**
 * Reads just `_meta.updatedAt`, without materialising the table (stock 261126.2).
 *
 * readSovereigntyTable has to deep-clone, so it is too expensive as a cache-validity
 * probe. Returns the same value the merged table would carry (a string, or null when
 * absent or unreadable). `_meta` stays in the root row on the split store.
 */
function readSovereigntyTableUpdatedAt() {
  const result = database.read(SOVEREIGNTY_TABLE, "/_meta");
  if (!result || result.success !== true || !result.data) {
    return null;
  }
  return result.data.updatedAt ? String(result.data.updatedAt) : null;
}

// Whether this process may persist the sovereignty table.
//
// The readers normalise and bootstrap the table on load and write the result
// back. That write is a repair, not a state change, so a passive process can
// skip it and keep the normalised table in memory. Genuine sovereignty
// mutations still call writeSovereigntyTable directly and still fail loudly.
function maySovereigntyPersist() {
  return database.mayMutateTable(SOVEREIGNTY_TABLE);
}

function writeSovereigntyTable(table) {
  const nextTable = mergeSovereigntyTableDefaults(table);
  nextTable._meta.updatedAt = new Date().toISOString();
  const result = persistence.writeState(nextTable);
  if (!result.success) throw result.error || new Error(result.errorMsg);
  return nextTable;
}

module.exports = {
  buildDefaultSovereigntyTable,
  cloneValue,
  maySovereigntyPersist,
  mergeSovereigntyTableDefaults,
  readSovereigntyTable,
  readSovereigntyTableUpdatedAt,
  getSovereigntyRevision: persistence.getRevision,
  writeSovereigntyTable,
};
