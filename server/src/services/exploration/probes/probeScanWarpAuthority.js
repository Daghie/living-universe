"use strict";

const {
  toInt,
} = require("../../../common/numbers");

const path = require("path");

const {
  normalizePersistentEntityID,
} = require(path.join(
  __dirname,
  "../../../space/destiny/identity/entityID.js",
));

const MAX_CACHED_SIGNATURE_SYSTEMS = 50;
const completedScanBySession = new WeakMap();
const completedSignaturesBySession = new WeakMap();

function normalizeSystemID(value) {
  return Math.max(0, toInt(value, 0));
}

function resolveSessionSystemID(session) {
  return normalizeSystemID(
    session && (session.solarsystemid2 || session.solarsystemid),
  );
}

function normalizeTargetKey(value) {
  const persistentID = normalizePersistentEntityID(value);
  if (persistentID !== null) {
    return `entity:${persistentID.toString()}`;
  }
  const text = String(value == null ? "" : value).trim().toUpperCase();
  return text ? `signature:${text}` : null;
}

function normalizePoint(value) {
  if (!value || typeof value !== "object") {
    return null;
  }
  const source = Array.isArray(value)
    ? { x: value[0], y: value[1], z: value[2] }
    : value;
  const point = {
    x: Number(source.x),
    y: Number(source.y),
    z: Number(source.z),
  };
  return Object.values(point).every(Number.isFinite) ? point : null;
}

function normalizeWarpTarget(target) {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    return null;
  }
  const key = normalizeTargetKey(target.targetID);
  const point = normalizePoint(target.point || target.position);
  if (!key || !point) {
    return null;
  }
  const instanceID = normalizePersistentEntityID(
    target.destinationStaticInstanceID ?? target.instanceID,
  );
  const roomKey = String(
    target.destinationDungeonRoomKey ?? target.roomKey ?? "",
  ).trim() || null;
  const siteID = normalizePersistentEntityID(
    target.destinationDungeonSiteID ?? target.siteID,
  );
  return {
    destinationDungeonRoomKey: roomKey,
    destinationDungeonSiteID: siteID,
    destinationStaticInstanceID: instanceID,
    ...(target.signatureSiteID != null
      ? { signatureSiteID: normalizePersistentEntityID(target.signatureSiteID) }
      : {}),
    point,
    targetID: target.targetID,
  };
}

// The client retains perfect exploration signatures across scans and system
// visits, while transient numeric combat results belong to the latest scan.
function recordCompletedSignatures(session, scanResult) {
  const systemID = normalizeSystemID(scanResult.systemID) || resolveSessionSystemID(session);
  if (systemID <= 0) {
    return;
  }
  const characterID = session.characterID || session.charid;
  let cache = completedSignaturesBySession.get(session);
  if (!cache || cache.characterID !== characterID) {
    cache = { characterID, bySystemID: new Map() };
    completedSignaturesBySession.set(session, cache);
  }
  const bySystemID = cache.bySystemID;
  const targetsByKey = bySystemID.get(systemID) || new Map();
  const visibleSiteIDs = scanResult.visibleSignatureSiteIDs;
  if (visibleSiteIDs instanceof Set) {
    for (const [key, target] of targetsByKey) {
      if (!visibleSiteIDs.has(target.signatureSiteID)) {
        targetsByKey.delete(key);
      }
    }
  }
  const rawTargets = Array.isArray(scanResult.perfectWarpTargets)
    ? scanResult.perfectWarpTargets
    : [];
  for (const rawTarget of rawTargets) {
    const target = normalizeWarpTarget(rawTarget);
    const key = target && normalizeTargetKey(target.targetID);
    if (target?.signatureSiteID && key?.startsWith("signature:")) {
      targetsByKey.set(key, target);
    }
  }
  if (targetsByKey.size > 0) {
    bySystemID.set(systemID, targetsByKey);
    if (bySystemID.size > MAX_CACHED_SIGNATURE_SYSTEMS) {
      bySystemID.delete(bySystemID.keys().next().value);
    }
  } else {
    bySystemID.delete(systemID);
  }
}

function recordCompletedScan(session, scanResult) {
  if (!session || typeof session !== "object") {
    return false;
  }
  const systemID = normalizeSystemID(
    scanResult && scanResult.systemID,
  ) || resolveSessionSystemID(session);
  const targetsByKey = new Map();
  const rawTargets = Array.isArray(scanResult && scanResult.perfectWarpTargets)
    ? scanResult.perfectWarpTargets
    : [];
  for (const rawTarget of rawTargets) {
    const target = normalizeWarpTarget(rawTarget);
    const key = target && normalizeTargetKey(target.targetID);
    if (target && key) {
      targetsByKey.set(key, target);
    }
  }
  if (scanResult) {
    recordCompletedSignatures(session, scanResult);
  }
  completedScanBySession.set(session, {
    systemID,
    targetsByKey,
  });
  return true;
}

function resolveCompletedScanWarpTarget(session, targetID, options = {}) {
  if (!session || typeof session !== "object") {
    return null;
  }
  const state = completedScanBySession.get(session);
  const key = normalizeTargetKey(targetID);
  const systemID = normalizeSystemID(options.systemID) || resolveSessionSystemID(session);
  if (!state || !key || systemID <= 0 || state.systemID !== systemID) {
    return null;
  }
  const target = state.targetsByKey.get(key);
  return target
    ? {
        ...target,
        point: { ...target.point },
      }
    : null;
}

function resolveCompletedSignatureWarpTarget(session, site, options = {}) {
  if (!session || !site) {
    return null;
  }
  const cache = completedSignaturesBySession.get(session);
  if (!cache || cache.characterID !== (session.characterID || session.charid)) {
    return null;
  }
  const systemID = normalizeSystemID(options.systemID) || resolveSessionSystemID(session);
  const targetsByKey = cache.bySystemID.get(systemID);
  const key = normalizeTargetKey(site.targetID);
  const target = targetsByKey?.get(key);
  if (!target) {
    return null;
  }
  if (target.signatureSiteID !== normalizePersistentEntityID(site.siteID)) {
    targetsByKey.delete(key);
    return null;
  }
  return { ...target, point: { ...target.point } };
}

function clearSession(session) {
  if (!session) {
    return false;
  }
  const signaturesCleared = completedSignaturesBySession.delete(session);
  return completedScanBySession.delete(session) || signaturesCleared;
}

module.exports = {
  clearSession,
  recordCompletedScan,
  recordCompletedSignatures,
  resolveCompletedScanWarpTarget,
  resolveCompletedSignatureWarpTarget,
};
