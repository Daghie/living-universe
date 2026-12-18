"use strict";

const path = require("path");
const { createRootSplitStorage } = require(path.join(__dirname, "rootSplitStorage"));

const { createTypedArrayRootStore } = require(path.join(__dirname, "typedArrayRootStore"));

// sqliteStore.isSharedSchemaTable exists once the stock v35 store is merged (port P2a); absent = never typed.
function typedTable(tableName) {
  const { isSharedSchemaTable } = require(path.join(__dirname, "sqliteStore"));
  return typeof isSharedSchemaTable === "function" && isSharedSchemaTable(tableName) === true;
}

const declarations = {
  industryJobs: [{ stateKey: "jobs", idField: "jobID" }],
  industryBlueprintState: [{ stateKey: "records", keyOnly: true }],
  industryRuntime: [{ stateKey: "monitors", keyOnly: true }],
  structures: [{ stateKey: "structures", idField: "structureID", legacyArray: true }],
  planetRuntimeState: [
    "resourcesByPlanetID", "coloniesByKey", "launchesByID", "acceptedNetworkEditsByKey",
    "networkEditReceiptsByKey", "customsOperationReceipts",
  ].map((stateKey) => ({ stateKey, keyOnly: true })),
  sovereignty: ["alliances", "systems", "hubs", "skyhooks", "mercenaryDens"]
    .map((stateKey) => ({ stateKey, keyOnly: true })),
};

function createRuntimeStore(database, tableName) {
  if (!Object.hasOwn(declarations, tableName)) throw new Error(`Unknown runtime store: ${tableName}`);
  const collections = declarations[tableName];
  // Port 261126.2 seam: a legacyArray collection on a typed (v35) table is the stock whole-root array.
  const split = createRootSplitStorage({ database, tableName, collections });
  if (!collections.every((spec) => spec.legacyArray === true)) return split;
  // The store may be opened after this module loads, so the choice is made per call, not here.
  const typed = createTypedArrayRootStore({ database, tableName, collections });
  const pick = () => (typedTable(tableName) ? typed : split);
  return {
    readState: () => pick().readState(),
    writeState: (state) => pick().writeState(state),
    getRevision: () => pick().getRevision(),
    get deltaMode() { return split.deltaMode; },
    getPersistenceStatus: (...args) => pick().getPersistenceStatus(...args),
  };
}

module.exports = { createRuntimeStore, declarations };
