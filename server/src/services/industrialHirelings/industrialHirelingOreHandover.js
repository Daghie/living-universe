"use strict";

// Ore a hired mining crew brings home reaches its employer.
//
// The crew's support hauler seals its hold at the drop-off and the mining
// engine settles that manifest against the ore custody ledger, which calls the
// fleet's onOreDelivered sink exactly once per manifest. Before this module the
// sink was unset for hired crews, so the ledger recorded a delivery and no item
// was ever created anywhere.
//
// The ore is created as real items at the station the crew was hired from,
// through the item store's idempotent grant, whose receipt commits with the
// items:
//
//   - An employer in a player corporation: the corporation's Deliveries hangar
//     there. Every station has one, office or not, and the client opens it
//     with nothing more than being docked.
//   - An employer in an NPC corporation: their own personal hangar there.
//
// The destination is chosen once, when the delivery arrives, and written to
// the handover row, so a retried grant goes to the same place and replays the
// same receipt. An earlier version put the ore into an item exchange contract
// issued by the employer to their corporation; the client never shows Accept
// on a contract you issued yourself unless it is assigned to you personally,
// so the employer could not take their own ore.

const path = require("path");

const STATUS = Object.freeze({
  // Row written, items not yet granted. Reconcile retries the grant.
  GRANTING: "granting",
  // Terminal: the ore exists at its destination.
  DELIVERED: "delivered",
});

// Rows from the contract version ("granted", "contracting", "contracted",
// "hangar") are left alone: their ore is already in the employer's hangar or
// in a contract the employer issued, and either way it is theirs.
const OPEN_STATUSES = Object.freeze([STATUS.GRANTING]);

const DESTINATION = Object.freeze({
  CORPORATION_DELIVERIES: "corporation_deliveries",
  EMPLOYER_HANGAR: "employer_hangar",
});

const HANGAR_FLAG = 4;
const CORP_DELIVERIES_FLAG = 62;
const RECEIPT_PREFIX = "industrial-hireling-ore";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function normalizeLines(lines) {
  const unitsByTypeID = new Map();
  for (const line of Array.isArray(lines) ? lines : []) {
    const typeID = toPositiveInt(line && line.typeID, 0);
    const units = toPositiveInt(line && line.units, 0);
    if (!typeID || !units) continue;
    unitsByTypeID.set(typeID, (unitsByTypeID.get(typeID) || 0) + units);
  }
  return [...unitsByTypeID.entries()]
    .map(([typeID, units]) => ({ typeID, units }))
    .sort((left, right) => left.typeID - right.typeID);
}

function createOreHandoverService(options = {}) {
  let stateStore = options.stateStore || null;
  let itemStore = options.itemStore || null;
  let worldData = options.worldData || null;
  let log = options.logger || null;
  const resolveAffiliation = typeof options.resolveAffiliation === "function"
    ? options.resolveAffiliation
    : defaultResolveAffiliation;
  const isNpcCorporation = typeof options.isNpcCorporation === "function"
    ? options.isNpcCorporation
    : defaultIsNpcCorporation;
  const findSession = typeof options.findSession === "function"
    ? options.findSession
    : defaultFindSession;
  const syncItemForSession = typeof options.syncItemForSession === "function"
    ? options.syncItemForSession
    : defaultSyncItemForSession;
  // When reconcile last retried each open row; bounded by the open rows, since
  // a granted row drops out.
  const retriedAtMsByManifestID = new Map();

  function getState() {
    if (!stateStore) stateStore = require("./industrialHirelingState").getDefaultStateStore();
    return stateStore;
  }

  function getItems() {
    if (!itemStore) itemStore = require(path.join(__dirname, "../inventory/itemStore"));
    return itemStore;
  }

  function getWorld() {
    if (!worldData) worldData = require(path.join(__dirname, "../../space/worldData"));
    return worldData;
  }

  function getLog() {
    if (!log) log = require(path.join(__dirname, "../../utils/logger"));
    return log;
  }

  function defaultResolveAffiliation(characterID) {
    const record = require(path.join(__dirname, "../character/characterState"))
      .getCharacterRecord(characterID);
    return record
      ? {
          corporationID: toPositiveInt(record.corporationID, 0),
          allianceID: toPositiveInt(record.allianceID, 0),
        }
      : null;
  }

  function defaultIsNpcCorporation(corporationID) {
    return require(path.join(__dirname, "../corporation/corporationState"))
      .isNpcCorporationID(corporationID);
  }

  function defaultFindSession(characterID) {
    try {
      return require(path.join(__dirname, "../chat/sessionRegistry"))
        .findSessionByCharacterID(characterID) || null;
    } catch (_error) {
      return null;
    }
  }

  function defaultSyncItemForSession(session, item, previousState) {
    require(path.join(__dirname, "../character/characterState"))
      .syncInventoryItemForSession(session, item, previousState);
  }

  function isDockable(locationID) {
    const id = toPositiveInt(locationID, 0);
    if (!id) return false;
    const world = getWorld();
    if (typeof world.getStationByID === "function" && world.getStationByID(id)) return true;
    const structure = typeof world.getStructureByID === "function"
      ? world.getStructureByID(id)
      : null;
    return Boolean(structure && !structure.destroyedAt);
  }

  // The station the crew was hired from. A contract written before hire
  // stations were recorded falls back to where it was last told to deliver.
  function resolveStationID(hireContract) {
    for (const candidate of [
      hireContract && hireContract.homeStationID,
      hireContract && hireContract.destinationStationID,
    ]) {
      if (isDockable(candidate)) return toPositiveInt(candidate, 0);
    }
    return 0;
  }

  // The corporation the employer is in when the ore arrives, not at hire:
  // someone who left a corp since should not have their ore given to it.
  function resolveDestination(ownerCharacterID) {
    const affiliation = resolveAffiliation(ownerCharacterID) || {};
    const corporationID = toPositiveInt(affiliation.corporationID, 0);
    if (corporationID && !isNpcCorporation(corporationID)) {
      return {
        kind: DESTINATION.CORPORATION_DELIVERIES,
        ownerID: corporationID,
        flagID: CORP_DELIVERIES_FLAG,
        corporationID,
      };
    }
    return {
      kind: DESTINATION.EMPLOYER_HANGAR,
      ownerID: ownerCharacterID,
      flagID: HANGAR_FLAG,
      corporationID,
    };
  }

  // A row from the contract version carries no destination. Its grant, if one
  // ever committed, went to the employer's hangar, so a retry must too or the
  // receipt would not match.
  function rowDestination(row) {
    return {
      ownerID: toPositiveInt(row.destinationOwnerID, row.ownerCharacterID),
      flagID: toPositiveInt(row.destinationFlagID, HANGAR_FLAG),
    };
  }

  function saveRow(row, nowMs) {
    const next = { ...row, updatedAtMs: nowMs };
    const saved = getState().saveOreHandover(next);
    if (!saved || saved.success !== true) {
      return saved || { success: false, errorMsg: "INDUSTRIAL_HIRELING_ORE_HANDOVER_WRITE_FAILED" };
    }
    return { success: true, data: next };
  }

  // A docked employer sees the ore land without reopening the hangar. Only a
  // nicety: the items are already committed, so a failure here changes nothing.
  function syncLiveSession(row, result) {
    if (!result || result.duplicate) return;
    const changes = Array.isArray(result.data && result.data.changes) ? result.data.changes : [];
    if (changes.length <= 0) return;
    const session = findSession(row.ownerCharacterID);
    if (!session) return;
    try {
      for (const change of changes) {
        if (change && change.item) {
          syncItemForSession(session, change.item, change.previousState || change.previousData || {});
        }
      }
    } catch (error) {
      getLog().warn(
        `[IndustrialHirelings] crew ore inventory sync failed manifest=${row.manifestID}: ` +
        `${String(error && error.message || error)}`,
      );
    }
  }

  function applyGrant(row, nowMs) {
    const destination = rowDestination(row);
    let result;
    try {
      result = getItems().grantItemsToOwnerLocationIdempotent(
        destination.ownerID,
        row.stationID,
        destination.flagID,
        row.lines.map((line) => ({ itemType: line.typeID, quantity: line.units })),
        {
          receiptKey: `${RECEIPT_PREFIX}:${row.manifestID}`,
          receiptMetadata: {
            source: "industrial_hireling_ore",
            manifestID: row.manifestID,
            hireContractID: row.hireContractID,
            employerCharacterID: row.ownerCharacterID,
          },
        },
      );
    } catch (error) {
      result = { success: false, errorMsg: String(error && error.message || error) };
    }
    if (!result || result.success !== true) {
      const errorMsg = String(result && result.errorMsg || "ITEM_GRANT_FAILED");
      getLog().warn(
        `[IndustrialHirelings] crew ore grant failed manifest=${row.manifestID} ` +
        `owner=${destination.ownerID} flag=${destination.flagID} station=${row.stationID} ` +
        `error=${errorMsg}`,
      );
      saveRow({ ...row, lastError: errorMsg }, nowMs);
      return { success: false, errorMsg };
    }
    retriedAtMsByManifestID.delete(row.manifestID);
    syncLiveSession(row, result);
    getLog().info(
      `[IndustrialHirelings] crew ore delivered manifest=${row.manifestID} ` +
      `owner=${destination.ownerID} flag=${destination.flagID} station=${row.stationID}`,
    );
    // `granted` says the items exist even when the status write after them
    // failed; the row then stays open and its retry replays the receipt.
    const saved = saveRow({
      ...row,
      status: STATUS.DELIVERED,
      deliveredAtMs: nowMs,
      lastError: null,
    }, nowMs);
    return { ...saved, granted: true };
  }

  // Called from the crew fleet's onOreDelivered sink, inside the custody
  // settlement. Returns success once the handover row is durable: a grant that
  // fails is retried by reconcile, and the ore is owed, not lost.
  function handleDelivery(input = {}) {
    const hireContract = input.hireContract || {};
    const delivery = input.delivery || {};
    const nowMs = Math.max(0, Math.trunc(Number(input.nowMs) || Date.now()));
    const manifestID = String(delivery.manifestID || "").trim();
    if (!manifestID) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_ORE_MANIFEST_REQUIRED" };
    }
    const existing = getState().getOreHandover(manifestID);
    if (existing) {
      if (OPEN_STATUSES.includes(existing.status)) settle(manifestID, nowMs);
      return {
        success: true,
        duplicate: true,
        data: cloneValue(getState().getOreHandover(manifestID) || existing),
      };
    }
    const lines = normalizeLines(delivery.lines);
    if (lines.length <= 0) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_ORE_MANIFEST_EMPTY" };
    }
    const ownerCharacterID = toPositiveInt(hireContract.ownerCharacterID, 0);
    if (!ownerCharacterID) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_ORE_OWNER_REQUIRED" };
    }
    const stationID = resolveStationID(hireContract);
    if (!stationID) {
      getLog().warn(
        `[IndustrialHirelings] crew ore has no station to go to manifest=${manifestID} ` +
        `contract=${String(hireContract.contractID || "")}`,
      );
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_ORE_NO_HIRE_STATION" };
    }
    const destination = resolveDestination(ownerCharacterID);
    const row = {
      manifestID,
      hireContractID: String(hireContract.contractID || ""),
      crewName: String(hireContract.crewName || "Mining Crew"),
      ownerCharacterID,
      stationID,
      corporationID: destination.corporationID,
      destination: destination.kind,
      destinationOwnerID: destination.ownerID,
      destinationFlagID: destination.flagID,
      fleetID: toPositiveInt(delivery.fleetID, 0),
      lines,
      totalVolumeM3: Math.max(0, Number(delivery.totalVolumeM3) || 0),
      status: STATUS.GRANTING,
      lastError: null,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    const written = saveRow(row, nowMs);
    if (!written.success) {
      // Custody settles this delivery whatever we return, and with no row
      // reconcile has nothing to retry: grant now rather than lose the ore. A
      // failed grant writes the row again, and the receipt keeps a replay from
      // creating the ore twice.
      const granted = applyGrant(row, nowMs);
      const durable = getState().getOreHandover(manifestID);
      if (!granted.granted && !durable) return written;
      return { success: true, data: cloneValue(granted.success ? granted.data : (durable || row)) };
    }
    const granted = applyGrant(written.data, nowMs);
    return {
      success: true,
      data: cloneValue(granted.success ? granted.data : getState().getOreHandover(manifestID)),
    };
  }

  function settle(manifestID, nowMs = Date.now()) {
    const row = getState().getOreHandover(String(manifestID || "").trim());
    if (!row) return { success: false, errorMsg: "INDUSTRIAL_HIRELING_ORE_HANDOVER_NOT_FOUND" };
    if (!OPEN_STATUSES.includes(row.status)) {
      return { success: true, data: cloneValue(row) };
    }
    return applyGrant(row, nowMs);
  }

  // Retry every grant that has not committed. Runs from the hireling
  // scheduler, so a failed write or a restart finishes here.
  function reconcile(runtimeOptions = {}) {
    const nowMs = Math.max(0, Math.trunc(Number(runtimeOptions.nowMs) || Date.now()));
    const maxJobs = Math.max(1, toPositiveInt(runtimeOptions.maxJobs, 4));
    // Least recently tried first, so a row that keeps failing moves to the back
    // instead of starving the rest. Rows this process has not retried yet go
    // first, oldest stamp first; the rest follow in the order their retries
    // ran. The retry time is kept here rather than read from updatedAtMs: it
    // still moves when the row write fails too, and it is one clock (a
    // delivery stamps its row with scene sim time, this pass with the wall).
    const retriedAt = (row) => (retriedAtMsByManifestID.has(row.manifestID)
      ? retriedAtMsByManifestID.get(row.manifestID)
      : -1);
    const open = getState().listOreHandovers({ statuses: OPEN_STATUSES })
      .sort((left, right) => retriedAt(left) - retriedAt(right) ||
        (Number(left.updatedAtMs) || 0) - (Number(right.updatedAtMs) || 0))
      .slice(0, maxJobs);
    let delivered = 0;
    for (const row of open) {
      retriedAtMsByManifestID.set(row.manifestID, nowMs);
      if (applyGrant(row, nowMs).granted) delivered += 1;
    }
    return {
      success: true,
      data: { inspected: open.length, delivered },
    };
  }

  return Object.freeze({
    STATUS,
    DESTINATION,
    handleDelivery,
    reconcile,
    settle,
  });
}

let defaultService = null;
function getDefaultOreHandoverService() {
  if (!defaultService) defaultService = createOreHandoverService();
  return defaultService;
}

module.exports = {
  STATUS,
  OPEN_STATUSES,
  DESTINATION,
  createOreHandoverService,
  getDefaultOreHandoverService,
};
