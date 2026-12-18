"use strict";

const path = require("path");
const { createSplitStorage } = require(path.join(__dirname, "../../../gameStore/splitStorage"));
const SCHEMA_VERSION = 1;
const LEGACY = "/ambientTraffic";
const clone = (value) => JSON.parse(JSON.stringify(value));

function createAmbientTrafficStorage(database) {
  const defaults = () => ({ schemaVersion: SCHEMA_VERSION, routes: {} });
  const normalize = (value) => ({ ...defaults(), ...value });
  const storage = createSplitStorage({
    database, tableName: "npcRuntimeState", label: "Ambient traffic",
    errorNamespace: "AMBIENT_TRAFFIC_STORAGE", batchTokenPrefix: "ATV2",
    storageSchemaVersion: 2, rowKeySeparator: "\u001f",
    paths: { manifest: "/ambientTrafficStorageV2", meta: "/ambientTrafficMetaV2" },
    collectionSpecs: [{ stateKey: "routes", path: "/ambientTrafficRoutesV2", idField: "routeID" }],
    buildDefaultState: defaults, normalizeState: normalize,
    buildMeta(state) { const meta = { ...state }; delete meta.routes; return meta; },
    deltaFastPath: true, stageManifestOnEveryWrite: true,
    requireCollectionObject: true, rowWriteOptions: { force: true },
  });
  function readState() {
    // A refused snapshot (torn, or stamped by a newer build) answers state null, so this reads as no
    // routes; getRoute/listRoutes must not throw. The runtime asks refusal() first and keeps traffic
    // off instead of running on those empty routes, and every write is refused, so the saved routes
    // are never written over (b29 L11, R5 nit 1).
    return normalize(clone(storage.readSnapshot(LEGACY).state || defaults()));
  }
  // Why the saved routes were refused (a newer build's save, a torn one), or null when they load.
  function refusal() {
    readState();
    const status = storage.getPersistenceStatus();
    return status.source === "refused" ? String(status.lastError || "refused") : null;
  }
  function writeState(state, options = {}) {
    return storage.writeState({ ...defaults(), ...clone(state || {}), schemaVersion: SCHEMA_VERSION }, options, LEGACY);
  }
  function upsertRoute(route, options = {}) {
    const id = String(route && route.routeID || "").trim();
    if (!id) return { success: false, errorMsg: "AMBIENT_TRAFFIC_ROUTE_ID_REQUIRED" };
    const state = readState();
    state.routes[id] = clone(route);
    return writeState(state, { ...options, dirtyRoutesIDs: [id] });
  }
  function removeRoute(routeID) {
    const id = String(routeID || "").trim();
    if (!id) return { success: false, errorMsg: "AMBIENT_TRAFFIC_ROUTE_ID_REQUIRED" };
    const state = readState();
    delete state.routes[id];
    return writeState(state, { removedRoutesIDs: [id] });
  }
  return {
    SCHEMA_VERSION, readState, writeState, upsertRoute, removeRoute, refusal,
    getRoute: (id) => readState().routes[String(id || "").trim()] || null,
    listRoutes: () => Object.values(readState().routes)
      .sort((left, right) => String(left.routeID || "").localeCompare(String(right.routeID || ""))),
  };
}

module.exports = { createAmbientTrafficStorage };
