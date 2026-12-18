"use strict";

const path = require("path");
const { ROLE, ORDER } = require("./industrialHirelingContracts");

const MANIFEST_STATUS = Object.freeze({
  RESERVED: "reserved",
  COLLECTING: "collecting",
  IN_TRANSIT: "in_transit",
  DELIVERED: "delivered",
  CANCELLED: "cancelled",
  RECOVERY_REQUIRED: "recovery_required",
});

const OPEN_MANIFEST_STATUSES = Object.freeze([
  MANIFEST_STATUS.RESERVED,
  MANIFEST_STATUS.COLLECTING,
  MANIFEST_STATUS.IN_TRANSIT,
  MANIFEST_STATUS.RECOVERY_REQUIRED,
]);

const gates = require(path.join(__dirname, "../../config/subsystemGates"));

function getDefaultConfig() {
  return require(path.join(__dirname, "../../config"));
}

function getDefaultStateStore() {
  return require("./industrialHirelingState").getDefaultStateStore();
}

function getDefaultItemStore() {
  return require(path.join(__dirname, "../inventory/itemStore"));
}

function getDefaultItemTypeRegistry() {
  return require(path.join(__dirname, "../inventory/itemTypeRegistry"));
}

function getDefaultWorldData() {
  return require(path.join(__dirname, "../../space/worldData"));
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function getStackQuantity(item) {
  return Math.max(0, toPositiveInt(item && (item.quantity ?? item.stacksize), 0));
}

function getDistanceMeters(left, right) {
  const dx = toFiniteNumber(left && left.x, 0) - toFiniteNumber(right && right.x, 0);
  const dy = toFiniteNumber(left && left.y, 0) - toFiniteNumber(right && right.y, 0);
  const dz = toFiniteNumber(left && left.z, 0) - toFiniteNumber(right && right.z, 0);
  return Math.sqrt((dx ** 2) + (dy ** 2) + (dz ** 2));
}

function createCargoCustodyService(options = {}) {
  const config = options.config || getDefaultConfig();
  let stateStore = options.stateStore || null;
  let itemStore = options.itemStore || null;
  let itemTypeRegistry = options.itemTypeRegistry || null;
  let worldData = options.worldData || null;

  function getState() {
    if (!stateStore) stateStore = getDefaultStateStore();
    return stateStore;
  }

  function getItems() {
    if (!itemStore) itemStore = getDefaultItemStore();
    return itemStore;
  }

  function getTypes() {
    if (!itemTypeRegistry) itemTypeRegistry = getDefaultItemTypeRegistry();
    return itemTypeRegistry;
  }

  function getWorld() {
    if (!worldData) worldData = getDefaultWorldData();
    return worldData;
  }

  function isEnabled() {
    return gates.isEnabled("industrialHirelings.hauling", config);
  }

  function disabledResult() {
    return gates.disabledResult("industrialHirelings.hauling", config);
  }

  function getItemVolumeM3(item) {
    const typeRecord = getTypes().resolveItemByTypeID(toPositiveInt(item && item.typeID, 0)) || {};
    return getStackQuantity(item) * Math.max(
      0,
      toFiniteNumber(item && item.volume, toFiniteNumber(typeRecord.volume, 0)),
    );
  }

  function isCargoContainer(item) {
    const typeRecord = getTypes().resolveItemByTypeID(toPositiveInt(item && item.typeID, 0)) || {};
    const groupName = String(typeRecord.groupName || item && item.groupName || "")
      .trim()
      .toLowerCase();
    return groupName.includes("container") || groupName === "spawn container";
  }

  function isValidDestination(destinationID) {
    const normalizedID = toPositiveInt(destinationID, 0);
    if (!normalizedID) return false;
    const world = getWorld();
    return Boolean(
      (typeof world.getStationByID === "function" && world.getStationByID(normalizedID)) ||
      (typeof world.getStructureByID === "function" && world.getStructureByID(normalizedID)),
    );
  }

  function listOpenManifests(contractID = "") {
    return getState().listManifests({
      contractID,
      statuses: [...OPEN_MANIFEST_STATUSES, MANIFEST_STATUS.DELIVERED, MANIFEST_STATUS.CANCELLED],
      includeUnsettledArchive: true,
    });
  }

  function getOpenManifestForContract(contractID) {
    return listOpenManifests(String(contractID || "").trim())
      .sort((left, right) => (
        toFiniteNumber(right.updatedAtMs, 0) - toFiniteNumber(left.updatedAtMs, 0)
      ))[0] || null;
  }

  function saveManifest(manifest) {
    const result = getState().saveManifest(manifest);
    return result && result.success === true
      ? { success: true, data: cloneValue(manifest) }
      : result;
  }

  function markContractCargo(manifest, cargoStatus, nowMs) {
    return setCargoManifest({
      ownerCharacterID: manifest.ownerCharacterID,
      contractID: manifest.contractID,
      manifestID: cargoStatus === MANIFEST_STATUS.DELIVERED ||
        cargoStatus === MANIFEST_STATUS.CANCELLED
        ? null
        : manifest.manifestID,
      cargoStatus,
      sourceManifestID: manifest.manifestID,
    }, nowMs);
  }

  function setCargoManifest(input = {}, nowMs = Date.now()) {
    const ownerCharacterID = toPositiveInt(input.ownerCharacterID, 0);
    const contractID = String(input.contractID || "").trim();
    if (!ownerCharacterID || !contractID) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CONTRACT_NOT_FOUND" };
    }
    const store = getState();
    const current = store.getContract(contractID);
    if (
      !current ||
      toPositiveInt(current.ownerCharacterID, 0) !== ownerCharacterID ||
      current.role !== ROLE.HAULER
    ) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CONTRACT_NOT_FOUND" };
    }
    if (current.activeManifestID && current.activeManifestID !== input.sourceManifestID) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CARGO_CONTRACT_CONFLICT" };
    }
    const next = {
      ...current,
      activeManifestID: String(input.manifestID || "").trim() || null,
      ...(input.cargoStatus === MANIFEST_STATUS.CANCELLED
        ? { lastCancelledHaulManifestID: input.sourceManifestID } : {}),
      cargoStatus: String(input.cargoStatus || "idle").trim() || "idle",
      updatedAtMs: Math.max(0, Math.trunc(Number(nowMs) || Date.now())),
      revision: toPositiveInt(current.revision, 1) + 1,
    };
    const saved = store.saveContract(next);
    return saved && saved.success === true
      ? { success: true, data: cloneValue(next) }
      : saved;
  }

  function recordHaulDelivery(input = {}, nowMs = Date.now()) {
    const ownerCharacterID = toPositiveInt(input.ownerCharacterID, 0);
    const contractID = String(input.contractID || "").trim();
    if (!ownerCharacterID || !contractID) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CONTRACT_NOT_FOUND" };
    }
    const store = getState();
    const current = store.getContract(contractID);
    if (
      !current ||
      toPositiveInt(current.ownerCharacterID, 0) !== ownerCharacterID ||
      current.role !== ROLE.HAULER
    ) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CONTRACT_NOT_FOUND" };
    }
    const manifestID = String(input.manifestID || "");
    if (current.lastSettledHaulManifestID === manifestID) {
      return { success: true, data: cloneValue(current), reused: true };
    }
    if (current.activeManifestID && current.activeManifestID !== manifestID) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CARGO_CONTRACT_CONFLICT" };
    }
    const deliveredAtMs = Math.max(0, Math.trunc(Number(nowMs) || Date.now()));
    const deliveredVolumeM3 = Math.max(0, Number(input.deliveredVolumeM3) || 0);
    const currentStatistics = current.statistics && typeof current.statistics === "object"
      ? current.statistics
      : {};
    const next = {
      ...current,
      activeManifestID: null,
      cargoStatus: "delivered",
      order: ORDER.STANDBY,
      runtimeFleetID: 0,
      runtimeEntityIDs: [],
      runtimeShipItemID: 0,
      lastSettledHaulManifestID: manifestID,
      lastDeliveryAtMs: deliveredAtMs,
      lastDeliveryStationID: toPositiveInt(input.destinationStationID, 0),
      updatedAtMs: deliveredAtMs,
      revision: toPositiveInt(current.revision, 1) + 1,
      statistics: {
        ...currentStatistics,
        cargoHauledM3: Math.max(0, Number(currentStatistics.cargoHauledM3) || 0) + deliveredVolumeM3,
        tripsCompleted: Math.max(0, toPositiveInt(currentStatistics.tripsCompleted, 0)) + 1,
      },
    };
    const saved = store.saveContract(next);
    return saved && saved.success === true
      ? { success: true, data: cloneValue(next) }
      : saved;
  }

  function buildItemSnapshots(contents) {
    return contents.map((item) => ({
      itemID: toPositiveInt(item.itemID, 0),
      typeID: toPositiveInt(item.typeID, 0),
      quantity: getStackQuantity(item),
      volumeM3: getItemVolumeM3(item),
    }));
  }

  function reserveNearestContainer(input = {}, nowMs = Date.now()) {
    if (!isEnabled()) return disabledResult();
    const contract = input.contract || {};
    const ownerCharacterID = toPositiveInt(contract.ownerCharacterID, 0);
    const destinationStationID = toPositiveInt(contract.destinationStationID, 0);
    const scene = input.scene || null;
    const referenceEntity = input.referenceEntity || null;
    if (!scene || !ownerCharacterID || !referenceEntity || !referenceEntity.position) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_EMPLOYER_SHIP_NOT_FOUND" };
    }
    if (!isValidDestination(destinationStationID)) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_DESTINATION_INVALID" };
    }

    const existing = getOpenManifestForContract(contract.contractID);
    if (existing) {
      if (existing.status === MANIFEST_STATUS.DELIVERED || existing.status === MANIFEST_STATUS.CANCELLED) {
        const settled = settleManifest(existing, nowMs);
        if (!settled || settled.success !== true) return settled;
      } else {
        const marked = markContractCargo(existing, existing.status, nowMs);
        if (!marked || marked.success !== true) return marked;
        return { success: true, data: { manifest: existing, reused: true } };
      }
    }

    const reservedContainerIDs = new Set(
      listOpenManifests().map((manifest) => toPositiveInt(manifest.sourceContainerID, 0)),
    );
    const maxDistanceMeters = Math.max(
      2_500,
      toFiniteNumber(config.industrialHirelingsHaulerMaxPickupDistanceMeters, 250_000),
    );
    const dynamicEntities = scene.dynamicEntities instanceof Map
      ? [...scene.dynamicEntities.values()]
      : [];
    const candidates = [];
    for (const entity of dynamicEntities) {
      const containerID = toPositiveInt(entity && entity.itemID, 0);
      if (!containerID || reservedContainerIDs.has(containerID)) continue;
      const containerItem = getItems().findItemById(containerID);
      if (
        !containerItem ||
        toPositiveInt(containerItem.ownerID, 0) !== ownerCharacterID ||
        toPositiveInt(containerItem.locationID, 0) !== toPositiveInt(scene.systemID, 0) ||
        toFiniteNumber(containerItem.flagID, -1) !== 0 ||
        !isCargoContainer(containerItem)
      ) {
        continue;
      }
      const contents = getItems().listContainerItems(ownerCharacterID, containerID, null)
        .filter((item) => getStackQuantity(item) > 0);
      if (contents.length <= 0) continue;
      const distanceMeters = getDistanceMeters(referenceEntity.position, entity.position);
      if (distanceMeters > maxDistanceMeters) continue;
      candidates.push({ containerID, containerItem, entity, contents, distanceMeters });
    }
    candidates.sort((left, right) => (
      left.distanceMeters - right.distanceMeters || left.containerID - right.containerID
    ));
    const selected = candidates[0] || null;
    if (!selected) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_NO_OWNED_JETCAN" };
    }

    const allocated = getState().allocateManifestID(nowMs);
    if (!allocated || allocated.success !== true) return allocated;
    const normalizedNowMs = Math.max(0, Math.trunc(Number(nowMs) || Date.now()));
    const itemSnapshots = buildItemSnapshots(selected.contents);
    const manifest = {
      schemaVersion: 2,
      manifestID: allocated.data.manifestID,
      serial: allocated.data.serial,
      contractID: String(contract.contractID || ""),
      ownerCharacterID,
      sourceSystemID: toPositiveInt(scene.systemID, 0),
      sourceContainerID: selected.containerID,
      destinationStationID,
      escrowLocationID: allocated.data.escrowLocationID,
      status: MANIFEST_STATUS.RESERVED,
      itemIDs: itemSnapshots.map((item) => item.itemID),
      itemSnapshots,
      totalVolumeM3: itemSnapshots.reduce((sum, item) => sum + item.volumeM3, 0),
      createdAtMs: normalizedNowMs,
      updatedAtMs: normalizedNowMs,
      collectedAtMs: 0,
      readyAtMs: 0,
      deliveredAtMs: 0,
      nextAttemptAtMs: 0,
      lastError: null,
      revision: 1,
    };
    const saved = saveManifest(manifest);
    if (!saved || saved.success !== true) return saved;
    const marked = markContractCargo(manifest, MANIFEST_STATUS.RESERVED, normalizedNowMs);
    if (!marked || marked.success !== true) {
      return marked;
    }
    return {
      success: true,
      data: {
        manifest,
        reused: false,
        sourceEntity: selected.entity,
        distanceMeters: selected.distanceMeters,
      },
    };
  }

  function saveRecovery(manifest, errorMsg, nowMs) {
    const normalizedNowMs = Math.max(0, Math.trunc(Number(nowMs) || Date.now()));
    const next = {
      ...manifest,
      status: MANIFEST_STATUS.RECOVERY_REQUIRED,
      lastError: String(errorMsg || "INDUSTRIAL_HIRELING_CARGO_RECOVERY_REQUIRED"),
      nextAttemptAtMs: normalizedNowMs + 60_000,
      updatedAtMs: normalizedNowMs,
      revision: toPositiveInt(manifest.revision, 1) + 1,
    };
    const saved = saveManifest(next);
    if (saved && saved.success === true) {
      markContractCargo(next, MANIFEST_STATUS.RECOVERY_REQUIRED, normalizedNowMs);
    }
    return { success: false, errorMsg: next.lastError, data: next };
  }

  function collectReservedManifest(manifestID, nowMs = Date.now()) {
    if (!isEnabled()) return disabledResult();
    const manifest = getState().getManifest(manifestID);
    if (!manifest || !OPEN_MANIFEST_STATUSES.includes(String(manifest.status || ""))) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_MANIFEST_NOT_FOUND" };
    }
    if (manifest.status === MANIFEST_STATUS.IN_TRANSIT) {
      const marked = markContractCargo(manifest, MANIFEST_STATUS.IN_TRANSIT, nowMs);
      if (!marked || marked.success !== true) return marked;
      return { success: true, data: { manifest, reused: true } };
    }
    const normalizedNowMs = Math.max(0, Math.trunc(Number(nowMs) || Date.now()));
    let collecting = {
      ...manifest,
      status: MANIFEST_STATUS.COLLECTING,
      lastError: null,
      nextAttemptAtMs: 0,
      updatedAtMs: normalizedNowMs,
      revision: toPositiveInt(manifest.revision, 1) + 1,
    };
    const collectingSaved = saveManifest(collecting);
    if (!collectingSaved || collectingSaved.success !== true) return collectingSaved;
    const collectingMarked = markContractCargo(collecting, MANIFEST_STATUS.COLLECTING, normalizedNowMs);
    if (!collectingMarked || collectingMarked.success !== true) return collectingMarked;

    for (const itemID of collecting.itemIDs || []) {
      const item = getItems().findItemById(itemID);
      if (!item || toPositiveInt(item.ownerID, 0) !== collecting.ownerCharacterID) {
        return saveRecovery(collecting, "INDUSTRIAL_HIRELING_CARGO_ITEM_MISSING", normalizedNowMs);
      }
      const locationID = toPositiveInt(item.locationID, 0);
      if (
        locationID === collecting.escrowLocationID ||
        locationID === collecting.destinationStationID
      ) {
        continue;
      }
      if (locationID !== collecting.sourceContainerID) {
        return saveRecovery(collecting, "INDUSTRIAL_HIRELING_CARGO_LOCATION_MISMATCH", normalizedNowMs);
      }
      if (typeof getItems().setInventoryItemTransient === "function") {
        const persistenceResult = getItems().setInventoryItemTransient(itemID, false);
        if (!persistenceResult || persistenceResult.success !== true) {
          return saveRecovery(
            collecting,
            persistenceResult && persistenceResult.errorMsg ||
              "INDUSTRIAL_HIRELING_CARGO_PERSISTENCE_FAILED",
            normalizedNowMs,
          );
        }
      }
      const moveResult = getItems().moveItemToLocation(
        itemID,
        collecting.escrowLocationID,
        getItems().ITEM_FLAGS.HANGAR,
        null,
      );
      if (!moveResult || moveResult.success !== true) {
        return saveRecovery(
          collecting,
          moveResult && moveResult.errorMsg || "INDUSTRIAL_HIRELING_CARGO_ESCROW_MOVE_FAILED",
          normalizedNowMs,
        );
      }
    }

    const transitMs = Math.max(
      5_000,
      toFiniteNumber(config.industrialHirelingsHaulerTransitSeconds, 30) * 1_000,
    );
    collecting = {
      ...collecting,
      status: MANIFEST_STATUS.IN_TRANSIT,
      collectedAtMs: collecting.collectedAtMs || normalizedNowMs,
      readyAtMs: collecting.readyAtMs || normalizedNowMs + transitMs,
      updatedAtMs: normalizedNowMs,
      revision: toPositiveInt(collecting.revision, 1) + 1,
    };
    const saved = saveManifest(collecting);
    if (!saved || saved.success !== true) return saved;
    const marked = markContractCargo(collecting, MANIFEST_STATUS.IN_TRANSIT, normalizedNowMs);
    if (!marked || marked.success !== true) return marked;
    return { success: true, data: { manifest: collecting, reused: false } };
  }

  function deliverManifest(manifestID, nowMs = Date.now()) {
    if (!isEnabled()) return disabledResult();
    let manifest = getState().getManifest(manifestID);
    if (!manifest) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_MANIFEST_NOT_FOUND" };
    }
    if (manifest.status === MANIFEST_STATUS.DELIVERED || manifest.status === MANIFEST_STATUS.CANCELLED) {
      return settleManifest(manifest, nowMs);
    }
    if (!OPEN_MANIFEST_STATUSES.includes(manifest.status)) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_MANIFEST_STATUS_INVALID" };
    }
    const normalizedNowMs = Math.max(0, Math.trunc(Number(nowMs) || Date.now()));
    if (
      toFiniteNumber(manifest.readyAtMs, 0) > normalizedNowMs &&
      manifest.status === MANIFEST_STATUS.IN_TRANSIT
    ) {
      return { success: true, data: { manifest, waiting: true } };
    }

    const locations = (manifest.itemIDs || []).map((itemID) => {
      const item = getItems().findItemById(itemID);
      return item ? toPositiveInt(item.locationID, 0) : 0;
    });
    const hasSourceCargo = locations.some((locationID) => locationID === manifest.sourceContainerID);
    const hasEscrowCargo = locations.some((locationID) => locationID === manifest.escrowLocationID);
    if (hasSourceCargo && (hasEscrowCargo || manifest.status !== MANIFEST_STATUS.RESERVED)) {
      const recovered = collectReservedManifest(manifest.manifestID, normalizedNowMs);
      if (!recovered || recovered.success !== true) return recovered;
      manifest = recovered.data.manifest;
      if (manifest.readyAtMs > normalizedNowMs) {
        return { success: true, data: { manifest, waiting: true, recovered: true } };
      }
    } else if (hasSourceCargo) {
      return { success: true, data: { manifest, waitingForPickup: true } };
    }

    for (const itemID of manifest.itemIDs || []) {
      const item = getItems().findItemById(itemID);
      if (!item || toPositiveInt(item.ownerID, 0) !== manifest.ownerCharacterID) {
        return saveRecovery(manifest, "INDUSTRIAL_HIRELING_CARGO_ITEM_MISSING", normalizedNowMs);
      }
      const locationID = toPositiveInt(item.locationID, 0);
      if (locationID === manifest.destinationStationID) continue;
      if (locationID !== manifest.escrowLocationID) {
        return saveRecovery(manifest, "INDUSTRIAL_HIRELING_CARGO_LOCATION_MISMATCH", normalizedNowMs);
      }
      const moveResult = getItems().moveItemToLocation(
        itemID,
        manifest.destinationStationID,
        getItems().ITEM_FLAGS.HANGAR,
        null,
      );
      if (!moveResult || moveResult.success !== true) {
        return saveRecovery(
          manifest,
          moveResult && moveResult.errorMsg || "INDUSTRIAL_HIRELING_CARGO_DELIVERY_FAILED",
          normalizedNowMs,
        );
      }
    }

    const delivered = {
      ...manifest,
      schemaVersion: 2,
      status: MANIFEST_STATUS.DELIVERED,
      deliveredAtMs: normalizedNowMs,
      updatedAtMs: normalizedNowMs,
      nextAttemptAtMs: 0,
      lastError: null,
      revision: toPositiveInt(manifest.revision, 1) + 1,
    };
    const saved = saveManifest(delivered);
    if (!saved || saved.success !== true) return saved;
    return settleManifest(delivered, normalizedNowMs);
  }

  // A delivered manifest records item movement. settlementVersion records the
  // contract write; the contract receipt closes the crash gap between them.
  function settleManifest(manifest, nowMs) {
    const cancelled = manifest.status === MANIFEST_STATUS.CANCELLED;
    if (manifest.settlementVersion === 1 && manifest.archivedAtMs) {
      return { success: true, data: { manifest, reused: true } };
    }
    if (manifest.archivedAtMs) {
      // Restore a pending row before clearing the old contract's reference.
      // Otherwise a crash after accounting would hide it from the scheduler.
      manifest = { ...manifest };
      delete manifest.archivedAtMs;
      delete manifest.archiveReason;
      const restored = saveManifest(manifest);
      if (!restored || restored.success !== true) return restored;
    }
    if (manifest.settlementVersion !== 1) {
      const current = getState().getContract(manifest.contractID, { includeArchived: true });
      if (!current || toPositiveInt(current.ownerCharacterID, 0) !== manifest.ownerCharacterID || current.role !== ROLE.HAULER) {
        return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CONTRACT_NOT_FOUND" };
      }
      let alreadySettled = (cancelled ? current.lastCancelledHaulManifestID
        : current.lastSettledHaulManifestID) === manifest.manifestID;
      // Old deliveries had no receipt. An exact matching completion timestamp
      // is evidence of accounting; an active reference is evidence it failed.
      // Anything else needs operator reconciliation rather than guessed totals.
      if (!cancelled && manifest.schemaVersion !== 2 && !alreadySettled && current.activeManifestID !== manifest.manifestID) {
        alreadySettled = Number(manifest.deliveredAtMs) > 0 &&
          Number(current.lastDeliveryAtMs) === Number(manifest.deliveredAtMs) &&
          Number(current.lastDeliveryStationID) === Number(manifest.destinationStationID);
        if (!alreadySettled) return {
          success: false, errorMsg: "INDUSTRIAL_HIRELING_LEGACY_SETTLEMENT_AMBIGUOUS",
          data: { manifest },
        };
      }
      if (!alreadySettled) {
        if (current.archivedAtMs) {
          return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CONTRACT_NOT_FOUND" };
        }
        const marked = cancelled
          ? markContractCargo(manifest, MANIFEST_STATUS.CANCELLED, nowMs)
          : recordHaulDelivery({
            ownerCharacterID: manifest.ownerCharacterID,
            contractID: manifest.contractID,
            destinationStationID: manifest.destinationStationID,
            deliveredVolumeM3: manifest.totalVolumeM3,
            manifestID: manifest.manifestID,
          }, manifest.deliveredAtMs || nowMs);
        if (!marked || marked.success !== true) return marked;
      }
      manifest = { ...manifest, settlementVersion: 1, updatedAtMs: nowMs,
        revision: toPositiveInt(manifest.revision, 1) + 1 };
      // Recovered legacy archives become pending records until archived again.
      delete manifest.archivedAtMs;
      delete manifest.archiveReason;
      const saved = saveManifest(manifest);
      if (!saved || saved.success !== true) return saved;
    }
    if (!manifest.archivedAtMs) {
      const archived = getState().archiveManifest(manifest, cancelled ? "cancelled" : "delivered", nowMs);
      if (!archived || archived.success !== true) return archived;
      manifest = archived.data || manifest;
    }
    return { success: true, data: { manifest, delivered: !cancelled, cancelled } };
  }

  function cancelReservation(manifestID, nowMs = Date.now()) {
    if (!isEnabled()) return disabledResult();
    const manifest = getState().getManifest(manifestID);
    if (!manifest) {
      return { success: true, data: { cancelled: false } };
    }
    if (manifest.status === MANIFEST_STATUS.CANCELLED) return settleManifest(manifest, nowMs);
    if (manifest.status !== MANIFEST_STATUS.RESERVED) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CARGO_IN_TRANSIT" };
    }
    const hasEscrowCargo = (manifest.itemIDs || []).some((itemID) => {
      const item = getItems().findItemById(itemID);
      return item && toPositiveInt(item.locationID, 0) === manifest.escrowLocationID;
    });
    if (hasEscrowCargo) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CARGO_IN_TRANSIT" };
    }
    const normalizedNowMs = Math.max(0, Math.trunc(Number(nowMs) || Date.now()));
    const cancelled = {
      ...manifest,
      status: MANIFEST_STATUS.CANCELLED,
      updatedAtMs: normalizedNowMs,
      revision: toPositiveInt(manifest.revision, 1) + 1,
    };
    const saved = saveManifest(cancelled);
    if (!saved || saved.success !== true) return saved;
    return settleManifest(cancelled, normalizedNowMs);
  }

  function reconcileDueManifests(nowMs = Date.now(), optionsArg = {}) {
    if (!isEnabled()) {
      return { success: true, data: { enabled: false, inspected: 0, delivered: 0 } };
    }
    const normalizedNowMs = Math.max(0, Math.trunc(Number(nowMs) || Date.now()));
    const maxJobs = Math.max(
      1,
      toPositiveInt(
        optionsArg.maxJobs,
        toPositiveInt(config.industrialHirelingsMaxJobsPerPass, 4),
      ),
    );
    const due = listOpenManifests()
      .filter((manifest) => toFiniteNumber(manifest.nextAttemptAtMs, 0) <= normalizedNowMs)
      .slice(0, maxJobs);
    let delivered = 0;
    let recovered = 0;
    const errors = [];
    for (const manifest of due) {
      let result;
      try { result = deliverManifest(manifest.manifestID, normalizedNowMs); }
      catch (error) { result = { success: false, errorMsg: error.message }; }
      if (!result || result.success !== true) errors.push({ manifestID: manifest.manifestID,
        errorMsg: result && result.errorMsg || "INDUSTRIAL_HIRELING_SETTLEMENT_FAILED" });
      if (result && result.success === true && result.data && result.data.delivered) delivered += 1;
      if (result && result.success === true && result.data && result.data.recovered) recovered += 1;
    }
    return {
      success: errors.length === 0,
      errorMsg: errors.length ? errors[0].errorMsg : null,
      data: { enabled: true, inspected: due.length, delivered, recovered, errors },
    };
  }

  return Object.freeze({
    MANIFEST_STATUS,
    OPEN_MANIFEST_STATUSES,
    cancelReservation,
    collectReservedManifest,
    deliverManifest,
    getOpenManifestForContract,
    isEnabled,
    reconcileDueManifests,
    reserveNearestContainer,
  });
}

let defaultService = null;
function getDefaultCargoCustodyService() {
  if (!defaultService) defaultService = createCargoCustodyService();
  return defaultService;
}

module.exports = {
  MANIFEST_STATUS,
  OPEN_MANIFEST_STATUSES,
  createCargoCustodyService,
  getDefaultCargoCustodyService,
};
