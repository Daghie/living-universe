"use strict";

// Ore custody for NPC mining fleets: what is in whose hold, and what moved.
//
// This module owns the accounting only. Which ship flies where, when a jetcan is
// spawned and when a tractor beam fires all stay in miningNpcOperations.js, because
// a boundary drawn around both is a boundary a foreign custody implementation could
// not land behind -- it would replace the accounting and not the warps.
//
// The defect it exists to fix: ore used to enter an NPC hold keyed by type ID and
// leave it as a bare m3 number. A hold was emptied, a volume was returned, and
// nothing recorded what was delivered or whether it had been delivered already.
// Everything here is arithmetic over plain objects plus nativeNpcStore writes, so
// it carries no dependency on the space runtime and runs in the fast lane.

const path = require("path");
const crypto = require("crypto");

const CUSTODY_VERSION = 1;

// Two ore stacks whose volumes differ by less than this are the same volume. The
// mining hold arithmetic compares floating-point m3 sums, so an exact-full test
// without it reports a hold that is full as very slightly not full forever.
const MINING_CARGO_FULL_EPSILON_M3 = 0.000001;

const ORE_ORIGIN = Object.freeze({
  // Ore that came out of an asteroid. Only this increments the mined total.
  MINED: "mined",
  // Ore that already existed in the ledger and changed hands -- a hauler emptying
  // a jetcan. Counting it again would report twice what the belt gave up.
  TRANSFER: "transfer",
  // Item 23: ore that was never in this ledger (a pilot's own jettisoned can) loaded
  // into a hold. Counted outstanding (it is somewhere) but not mined, and kept in its
  // own total so mined + external == delivered + written off + outstanding.
  EXTERNAL: "external",
});

const MANIFEST_STATUS = Object.freeze({
  SEALED: "sealed",
  DELIVERED: "delivered",
});

// A delivery is remembered so a repeat of the same one can be recognised rather
// than counted twice. Deliveries are small and a busy server makes a few thousand
// a day, so the table is bounded and the oldest fall off.
const MAX_REMEMBERED_DELIVERIES = 2_048;

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function getDefaultItemTypeRegistry() {
  return require(path.join(__dirname, "../inventory/itemTypeRegistry"));
}

function getDefaultNativeNpcStore() {
  return require(path.join(__dirname, "../../space/npc/nativeNpcStore"));
}

function getDefaultLogger() {
  return require(path.join(__dirname, "../../utils/logger"));
}

function addUnits(totalsByTypeID, typeID, units) {
  const key = String(toInt(typeID, 0));
  const next = toInt(totalsByTypeID[key], 0) + toInt(units, 0);
  if (next <= 0) {
    delete totalsByTypeID[key];
    return;
  }
  totalsByTypeID[key] = next;
}

function sumUnits(totalsByTypeID) {
  return Object.values(totalsByTypeID).reduce(
    (sum, units) => sum + toInt(units, 0),
    0,
  );
}

function fingerprintManifest(manifest, destinationID) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({
      manifestID: manifest.manifestID,
      sourceEntityID: manifest.sourceEntityID,
      destinationID: toInt(destinationID, 0),
      lines: manifest.lines,
      ...(manifest.observationResumeAtMs === undefined ? {} : {
        holdingID: manifest.holdingID, observationResumeAtMs: manifest.observationResumeAtMs,
      }),
    }))
    .digest("hex");
}

// Corp miners hold ore against the actual issued item. Their temporary ship
// ID can change on a cold boot without changing custody.
function oreHoldingID(entity) {
  return entity?.corpIssuedMiningHull?.itemID || entity?.itemID;
}

function createOreCustodyService(options = {}) {
  let itemTypeRegistry = options.itemTypeRegistry || null;
  let nativeNpcStore = options.nativeNpcStore || null;
  let log = options.logger || null;
  // Both are null by default and wired at the production call site
  // (miningNpcOperations), which is what keeps this module free of any import
  // of the space runtime or the living economy and keeps it in the fast lane.
  //
  // `store` is the durable half: the ledger, the holdings and the deliveries
  // used to be process-memory Maps, so stopping the server mid-haul lost the
  // ore, the manifest and the fleet with no write-off at all.
  //
  // `stockCredit` is the economic half: a delivery used to credit a counter
  // and write a destinationID nothing read, while the living economy bought
  // the same ore off the market.
  let store = options.store || null;
  let stockCredit = typeof options.stockCredit === "function" ? options.stockCredit : null;

  function getTypes() {
    if (!itemTypeRegistry) itemTypeRegistry = getDefaultItemTypeRegistry();
    return itemTypeRegistry;
  }

  function getStore() {
    if (!nativeNpcStore) nativeNpcStore = getDefaultNativeNpcStore();
    return nativeNpcStore;
  }

  function getLog() {
    if (!log) log = getDefaultLogger();
    return log;
  }

  function setStore(nextStore) {
    store = nextStore || null;
  }

  function setStockCredit(nextStockCredit) {
    stockCredit = typeof nextStockCredit === "function" ? nextStockCredit : null;
  }

  // Every durable write goes through here so a store that throws -- a locked
  // database, a role that may not mutate the table -- degrades to the old
  // in-memory behaviour with a log line rather than taking the mining tick down.
  function persist(method, ...args) {
    if (!store || typeof store[method] !== "function") return false;
    try {
      store[method](...args);
      return true;
    } catch (error) {
      getLog().warn(
        `[OreCustody] durable ${method} failed: ${String(error && error.message || error)}`,
      );
      return false;
    }
  }

  function persistLedger() {
    return persist("saveLedger", getLedgerSnapshot());
  }

  // Everything the belt has given up, everything that reached a destination, and
  // everything written off in between. The three are what makes "units mined =
  // units delivered" an assertion rather than a hope.
  const ledger = {
    minedUnitsByTypeID: {},
    deliveredUnitsByTypeID: {},
    writtenOffUnitsByTypeID: {},
    // Mined but not yet delivered or written off: ore sitting in a hold, a jetcan
    // or a hauler right now. Also where ore that quietly vanished shows up.
    outstandingUnitsByTypeID: {},
    // LU: units compressed in a hold, by the type they had before.
    compressedUnitsByTypeID: {},
    // Item 23: ore loaded from a member pilot's own can (not mined by the fleet).
    externalUnitsByTypeID: {},
    deliveryCount: 0,
  };
  // Item 23: ore a hauler took out of a member pilot's own can, until the op credits it.
  // key -> { key, state: "pickup" | "held" | "recovered", holdingID, characterID,
  // corporationID, opID, canID, lines: [{ typeID, units }], atMs }. "pickup" is written
  // BEFORE the can is touched, "held" when the hold has the ore, "recovered" when a
  // restart found it in a hold that no longer exists.
  const externalReceipts = new Map();
  const deliveriesByManifestID = new Map();
  const restoredCorpDeliveries = new Map();
  // What each ship is believed to be holding, kept alongside the hold itself so a
  // ship that dies can still be written off. By the time the fleet notices a miner
  // is gone its entity and its nativeCargoItems are gone with it, so there is
  // nothing left to seal -- this is the last thing that remembers the ore existed.
  const holdingsByEntityID = new Map();
  let nextManifestSerial = 1;

  function getHoldings(entityID, create = false) {
    const key = String(toInt(entityID, 0));
    const existing = holdingsByEntityID.get(key) || null;
    if (existing || !create) return existing;
    const created = {};
    holdingsByEntityID.set(key, created);
    return created;
  }

  function trackHolding(entityID, typeID, units) {
    const numericEntityID = toInt(entityID, 0);
    if (numericEntityID <= 0) return;
    const holdings = getHoldings(numericEntityID, true);
    addUnits(holdings, typeID, units);
    if (Object.keys(holdings).length <= 0) {
      holdingsByEntityID.delete(String(numericEntityID));
      persist("removeHolding", numericEntityID);
      return;
    }
    persist("saveHolding", numericEntityID, holdings);
  }

  function resolveTypeRecord(typeID) {
    const numericTypeID = toInt(typeID, 0);
    if (numericTypeID <= 0) return null;
    try {
      return getTypes().resolveItemByTypeID(numericTypeID) || null;
    } catch (_error) {
      return null;
    }
  }

  function getUnitVolumeM3(cargoItem) {
    const typeRecord = resolveTypeRecord(cargoItem && cargoItem.typeID) || {};
    return Math.max(0, toFiniteNumber(
      cargoItem && cargoItem.volume,
      toFiniteNumber(typeRecord.volume, 0),
    ));
  }

  function getStackQuantity(cargoItem) {
    return Math.max(
      0,
      toInt(cargoItem && (cargoItem.quantity ?? cargoItem.stacksize), 0),
    );
  }

  // A fitted module's ammunition lives in the same array as ore and is not cargo.
  // moduleID is what separates them and has done since the native store was added.
  function listOreCargo(entity) {
    return (Array.isArray(entity && entity.nativeCargoItems) ? entity.nativeCargoItems : [])
      .filter((entry) => toInt(entry && entry.moduleID, 0) <= 0);
  }

  function getOreVolumeM3(entity) {
    return listOreCargo(entity).reduce(
      (sum, entry) => sum + (getStackQuantity(entry) * getUnitVolumeM3(entry)),
      0,
    );
  }

  function getOreUnitsByTypeID(entity) {
    const unitsByTypeID = {};
    for (const entry of listOreCargo(entity)) {
      addUnits(unitsByTypeID, entry && entry.typeID, getStackQuantity(entry));
    }
    return unitsByTypeID;
  }

  function getOreSummary(entity) {
    const entries = listOreCargo(entity);
    return {
      usedVolumeM3: getOreVolumeM3(entity),
      stackCount: entries.length,
      quantity: entries.reduce((sum, entry) => sum + getStackQuantity(entry), 0),
      unitsByTypeID: getOreUnitsByTypeID(entity),
    };
  }

  function getSmallestUnitVolumeM3(entity) {
    let smallestUnitVolumeM3 = Number.POSITIVE_INFINITY;
    for (const entry of listOreCargo(entity)) {
      const unitVolumeM3 = getUnitVolumeM3(entry);
      if (getStackQuantity(entry) > 0 && unitVolumeM3 > 0 && unitVolumeM3 < smallestUnitVolumeM3) {
        smallestUnitVolumeM3 = unitVolumeM3;
      }
    }
    return Number.isFinite(smallestUnitVolumeM3) ? smallestUnitVolumeM3 : 0;
  }

  // Capacity resolution is dogma and stays with the fitting code that owns it;
  // this only decides whether the hold that capacity describes is full.
  function getFullState(entity, capacityM3 = 0) {
    const usedVolumeM3 = Math.max(0, getOreVolumeM3(entity));
    const normalizedCapacityM3 = Math.max(0, toFiniteNumber(capacityM3, 0));
    const freeVolumeM3 = Math.max(0, normalizedCapacityM3 - usedVolumeM3);
    const smallestUnitVolumeM3 = getSmallestUnitVolumeM3(entity);
    const exactFull =
      normalizedCapacityM3 > 0 &&
      usedVolumeM3 >= normalizedCapacityM3 - MINING_CARGO_FULL_EPSILON_M3;
    // A hold with less room left than the smallest thing in it cannot take another
    // unit, so it is full for every purpose the fleet tick cares about.
    const operationallyFull =
      exactFull ||
      (
        normalizedCapacityM3 > 0 &&
        usedVolumeM3 > 0 &&
        smallestUnitVolumeM3 > 0 &&
        freeVolumeM3 + MINING_CARGO_FULL_EPSILON_M3 < smallestUnitVolumeM3
      );
    return {
      capacityM3: normalizedCapacityM3,
      usedVolumeM3,
      freeVolumeM3,
      smallestUnitVolumeM3,
      exactFull,
      operationallyFull,
    };
  }

  function ensureStoreEntry(entity, cargoItem) {
    if (!entity || !cargoItem || toInt(cargoItem.itemID, 0) <= 0) return;
    // EveJS 261028 writes a transient NPC's mined cargo as a durable row marked with
    // the owning process (miningOwnerInstanceID, set in npcMiningCargo.prepareGrant and
    // read in nativeNpcStore.listNativeCargoForEntity), so a restart cannot attach it to
    // a new NPC that reused the entity ID. The row is rebuilt whole below, so carry the
    // marker, and the durable-row flag it was written with, over from the stored row.
    const nativeStore = getStore();
    const stored = typeof nativeStore.getNativeCargo === "function"
      ? nativeStore.getNativeCargo(toInt(cargoItem.itemID, 0))
      : null;
    const ownerInstanceID = stored && stored.miningOwnerInstanceID || "";
    const transient = ownerInstanceID ? stored.transient === true : entity.transient === true;
    getStore().upsertNativeCargo({
      cargoID: toInt(cargoItem.itemID, 0),
      entityID: toInt(entity.itemID, 0),
      ownerID: toInt(entity.ownerID ?? entity.pilotCharacterID ?? entity.characterID, 0),
      moduleID: 0,
      typeID: toInt(cargoItem.typeID, 0),
      groupID: toInt(cargoItem.groupID, 0),
      categoryID: toInt(cargoItem.categoryID, 0),
      itemName: String(cargoItem.itemName || ""),
      quantity: Math.max(0, toInt(cargoItem.quantity, 0)),
      singleton: false,
      transient,
      ...(ownerInstanceID ? { miningOwnerInstanceID: ownerInstanceID } : {}),
    }, {
      transient,
    });
    // LU C50b: a row that goes to disk has no waiting save yet. A memory-only row never does.
    if (!transient) nativeStore.markUnsavedMiningOre?.(entity.itemID);
  }

  // Ledger and holdings for ore that was mined into a hold by a path that wrote the
  // cargo itself (miningCargoCommits / npcMiningCargo receipts). Same bookkeeping as
  // creditOre with origin MINED, and no cargo write. Like creditOre it leaves the
  // ledger snapshot to the next delivery; the per-ship holding is saved here.
  function recordMinedOre(entity, typeID, quantity) {
    const numericTypeID = toInt(typeID, 0);
    const numericQuantity = Math.max(0, toInt(quantity, 0));
    if (!entity || numericTypeID <= 0 || numericQuantity <= 0) {
      return 0;
    }
    addUnits(ledger.minedUnitsByTypeID, numericTypeID, numericQuantity);
    addUnits(ledger.outstandingUnitsByTypeID, numericTypeID, numericQuantity);
    trackHolding(oreHoldingID(entity), numericTypeID, numericQuantity);
    if (entity.corpIssuedMiningHull) persistLedger();
    return numericQuantity;
  }

  // Put ore in a hold. `origin` decides whether the belt is credited: a hauler
  // taking ore out of a jetcan is the same ore moving, not new ore.
  function creditOre(entity, typeID, quantity, creditOptions = {}) {
    const numericTypeID = toInt(typeID, 0);
    const numericQuantity = Math.max(0, toInt(quantity, 0));
    if (!entity || numericTypeID <= 0 || numericQuantity <= 0) {
      return 0;
    }
    if (!Array.isArray(entity.nativeCargoItems)) {
      entity.nativeCargoItems = [];
    }
    const origin = String(creditOptions.origin || ORE_ORIGIN.MINED);
    if (origin === ORE_ORIGIN.MINED) {
      addUnits(ledger.minedUnitsByTypeID, numericTypeID, numericQuantity);
      addUnits(ledger.outstandingUnitsByTypeID, numericTypeID, numericQuantity);
    } else if (origin === ORE_ORIGIN.EXTERNAL) {
      addUnits(ledger.externalUnitsByTypeID, numericTypeID, numericQuantity);
      addUnits(ledger.outstandingUnitsByTypeID, numericTypeID, numericQuantity);
    }

    const typeRecord = resolveTypeRecord(numericTypeID) || {};
    const existingEntry = entity.nativeCargoItems.find((entry) => (
      toInt(entry && entry.typeID, 0) === numericTypeID &&
      toInt(entry && entry.moduleID, 0) <= 0
    )) || null;
    trackHolding(oreHoldingID(entity), numericTypeID, numericQuantity);
    if (existingEntry) {
      existingEntry.quantity = toInt(existingEntry.quantity, 0) + numericQuantity;
      existingEntry.stacksize = existingEntry.quantity;
      ensureStoreEntry(entity, existingEntry);
      return numericQuantity;
    }

    const cargoIDResult = getStore().allocateCargoID({
      transient: entity.transient === true,
    });
    const nextCargoID = cargoIDResult && cargoIDResult.success && cargoIDResult.data
      ? cargoIDResult.data
      : -(entity.nativeCargoItems.length + 1);
    const cargoItem = {
      itemID: nextCargoID,
      ownerID: toInt(entity.ownerID ?? entity.pilotCharacterID ?? entity.characterID, 0),
      locationID: toInt(entity.itemID, 0),
      moduleID: 0,
      typeID: numericTypeID,
      groupID: toInt(typeRecord.groupID, 0),
      categoryID: toInt(typeRecord.categoryID, 0),
      quantity: numericQuantity,
      stacksize: numericQuantity,
      singleton: 0,
      flagID: 5,
      itemName: String(typeRecord.name || `type ${numericTypeID}`),
      volume: Math.max(0, toFiniteNumber(typeRecord.volume, 0)),
    };
    entity.nativeCargoItems.push(cargoItem);
    ensureStoreEntry(entity, cargoItem);
    return numericQuantity;
  }

  // Take ore out of a hold without settling it. The ore is still in custody --
  // it has moved to a jetcan, and the jetcan is somebody's next problem.
  function debitOre(entity, cargoItem, quantity) {
    const requestedQuantity = Math.max(0, toInt(quantity, 0));
    const currentQuantity = getStackQuantity(cargoItem);
    if (!entity || !cargoItem || requestedQuantity <= 0 || currentQuantity <= 0) {
      return 0;
    }
    const removedQuantity = Math.min(currentQuantity, requestedQuantity);
    const remainingQuantity = currentQuantity - removedQuantity;
    trackHolding(oreHoldingID(entity), cargoItem.typeID, -removedQuantity);
    if (remainingQuantity > 0) {
      cargoItem.quantity = remainingQuantity;
      cargoItem.stacksize = remainingQuantity;
      ensureStoreEntry(entity, cargoItem);
      return removedQuantity;
    }
    entity.nativeCargoItems = (
      Array.isArray(entity.nativeCargoItems) ? entity.nativeCargoItems : []
    ).filter(
      (entry) => toInt(entry && entry.itemID, 0) !== toInt(cargoItem.itemID, 0),
    );
    if (toInt(cargoItem.itemID, 0) > 0) {
      getStore().removeNativeCargo(cargoItem.itemID);
    }
    return removedQuantity;
  }

  // LU (ore compression): turn units of one ore stack in a hold into
  // the same number of units of another type (its compressed form). The ore
  // stays in custody: the hold changes type, and so does the ledger's
  // outstanding ore, so a delivery of the compressed type settles it. Mined
  // totals keep the type that came out of the rock.
  function convertOre(entity, cargoItem, toTypeID, quantity) {
    const numericToTypeID = toInt(toTypeID, 0);
    const fromTypeID = toInt(cargoItem && cargoItem.typeID, 0);
    if (!entity || !cargoItem || numericToTypeID <= 0 || fromTypeID <= 0 || fromTypeID === numericToTypeID) {
      return 0;
    }
    const stackQuantity = getStackQuantity(cargoItem);
    const target = (Array.isArray(entity.nativeCargoItems) ? entity.nativeCargoItems : []).find((entry) => (
      entry !== cargoItem && toInt(entry && entry.typeID, 0) === numericToTypeID && toInt(entry && entry.moduleID, 0) <= 0
    )) || null;
    let removed = 0;
    let credited = 0;
    if (!target && toInt(quantity, 0) >= stackQuantity && stackQuantity > 0) {
      // The whole stack, and no stack of the compressed type yet: the row changes
      // type in place, so it keeps its durable-row flag and owner marker (a
      // transient NPC's mined cargo is retired by them after a crash, as raw ore is).
      const typeRecord = resolveTypeRecord(numericToTypeID) || {};
      trackHolding(oreHoldingID(entity), fromTypeID, -stackQuantity);
      cargoItem.typeID = numericToTypeID;
      cargoItem.groupID = toInt(typeRecord.groupID, 0);
      cargoItem.categoryID = toInt(typeRecord.categoryID, 0);
      cargoItem.itemName = String(typeRecord.name || `type ${numericToTypeID}`);
      cargoItem.volume = Math.max(0, toFiniteNumber(typeRecord.volume, 0));
      trackHolding(oreHoldingID(entity), numericToTypeID, stackQuantity);
      ensureStoreEntry(entity, cargoItem);
      removed = stackQuantity;
      credited = stackQuantity;
    } else {
      // Into the existing compressed stack, whose row already carries its marker.
      removed = debitOre(entity, cargoItem, quantity);
      if (removed <= 0) return 0;
      credited = creditOre(entity, numericToTypeID, removed, { origin: ORE_ORIGIN.TRANSFER });
    }
    addUnits(ledger.outstandingUnitsByTypeID, fromTypeID, -removed);
    addUnits(ledger.outstandingUnitsByTypeID, numericToTypeID, credited);
    addUnits(ledger.compressedUnitsByTypeID, fromTypeID, removed);
    persistLedger();
    return credited;
  }

  // One manifest shape for every source. A hold being emptied builds its lines
  // from nativeCargoItems; a jetcan about to be destroyed builds them from the
  // item-store rows, which is the only form its ore has by then.
  function buildManifest(manifestOptions = {}) {
    const nowMs = Math.max(0, toInt(manifestOptions.nowMs, Date.now()));
    const sourceEntityID = toInt(manifestOptions.sourceEntityID, 0);
    const lines = (Array.isArray(manifestOptions.lines) ? manifestOptions.lines : [])
      .map((line) => {
        const units = Math.max(0, toInt(line && line.units, 0));
        const unitVolumeM3 = Math.max(0, toFiniteNumber(line && line.unitVolumeM3, 0));
        return {
          typeID: toInt(line && line.typeID, 0),
          units,
          unitVolumeM3,
          volumeM3: units * unitVolumeM3,
        };
      })
      .filter((line) => line.typeID > 0 && line.units > 0)
      .sort((left, right) => left.typeID - right.typeID);
    const serial = nextManifestSerial;
    nextManifestSerial += 1;
    return {
      version: CUSTODY_VERSION,
      status: MANIFEST_STATUS.SEALED,
      manifestID: `${sourceEntityID}:${nowMs}:${serial}`,
      serial,
      sourceEntityID,
      sourceKind: String(manifestOptions.sourceKind || "npc_hold"),
      fleetID: toInt(manifestOptions.fleetID, 0),
      lines,
      totalUnits: lines.reduce((sum, line) => sum + line.units, 0),
      totalVolumeM3: lines.reduce((sum, line) => sum + line.volumeM3, 0),
      sealedAtMs: nowMs,
    };
  }

  // Empty a hold into a manifest. This is what used to be a volume number: the
  // stacks are gone from the ship either way, but now what left is written down.
  function sealHold(entity, sealOptions = {}) {
    const nowMs = Math.max(0, toInt(sealOptions.nowMs, Date.now()));
    const sourceEntityID = toInt(entity && entity.itemID, 0);
    const lines = [];
    const retainedCargoItems = [];
    for (const cargoItem of (Array.isArray(entity && entity.nativeCargoItems)
      ? entity.nativeCargoItems
      : [])) {
      if (toInt(cargoItem && cargoItem.moduleID, 0) > 0) {
        retainedCargoItems.push(cargoItem);
        continue;
      }
      const units = getStackQuantity(cargoItem);
      const unitVolumeM3 = getUnitVolumeM3(cargoItem);
      if (units > 0) {
        lines.push({
          typeID: toInt(cargoItem && cargoItem.typeID, 0),
          units,
          unitVolumeM3,
          volumeM3: units * unitVolumeM3,
        });
      }
      if (toInt(cargoItem && cargoItem.itemID, 0) > 0) {
        getStore().removeNativeCargo(cargoItem.itemID);
      }
    }
    if (entity) {
      entity.nativeCargoItems = retainedCargoItems;
    }
    const holdingID = oreHoldingID(entity);
    holdingsByEntityID.delete(String(holdingID));
    persist("removeHolding", holdingID);
    return buildManifest({
      nowMs,
      sourceEntityID,
      sourceKind: sealOptions.sourceKind,
      fleetID: sealOptions.fleetID,
      lines,
    });
  }

  // ---- Item 23: ore from a member pilot's own can ----------------------------------
  //
  // Order that makes a crash neither lose nor double the ore:
  //   1. beginExternalPickup  receipt "pickup" with the can's ore lines is durable
  //      BEFORE the can is touched;
  //   2. the caller takes the ore out of the can (the item store);
  //   3. commitExternalPickup the hold is credited (ledger external + outstanding,
  //      holding tracked) and the receipt becomes "held", durable.
  // At delivery the receipt rides on the delivery (externalShares) and is closed with it;
  // after a restart a "held" receipt is "recovered" (its hold is gone) and a "pickup"
  // receipt is resolved against what is left in the can (recoverExternalReceipts).

  function persistReceipt(receipt) {
    return persist("saveExternalReceipt", receipt.key, receipt);
  }

  function beginExternalPickup(receipt) {
    const key = String(receipt && receipt.key || "");
    if (!key || externalReceipts.has(key)) return { success: false, errorMsg: "EXTERNAL_RECEIPT_KEY_INVALID" };
    const lines = (Array.isArray(receipt.lines) ? receipt.lines : [])
      .map((line) => ({ typeID: toInt(line && line.typeID, 0), units: Math.max(0, toInt(line && line.units, 0)) }))
      .filter((line) => line.typeID > 0 && line.units > 0);
    if (lines.length <= 0) return { success: false, errorMsg: "EXTERNAL_RECEIPT_EMPTY" };
    const record = {
      key,
      state: "pickup",
      holdingID: toInt(receipt.holdingID, 0),
      characterID: toInt(receipt.characterID, 0),
      corporationID: toInt(receipt.corporationID, 0),
      opID: String(receipt.opID || ""),
      canID: toInt(receipt.canID, 0),
      lines,
      atMs: toInt(receipt.atMs, Date.now()),
    };
    if (!store || typeof store.saveExternalReceipt !== "function") {
      // No durable store (the fast lane): memory only, as every other custody write.
      externalReceipts.set(key, record);
      return { success: true, data: cloneValue(record) };
    }
    if (!persistReceipt(record)) return { success: false, errorMsg: "EXTERNAL_RECEIPT_WRITE_FAILED" };
    externalReceipts.set(key, record);
    return { success: true, data: cloneValue(record) };
  }

  function commitExternalPickup(entity, key, taken) {
    const record = externalReceipts.get(String(key));
    if (!record || record.state !== "pickup") return { success: false, errorMsg: "EXTERNAL_RECEIPT_NOT_PENDING" };
    // `taken` is what really left the can (a failed move can leave less than the
    // receipt began with); the receipt is cut down to it.
    const takenByType = {};
    for (const line of Array.isArray(taken) ? taken : []) addUnits(takenByType, line.typeID, toInt(line.units, 0));
    record.lines = record.lines
      .map((line) => ({ typeID: line.typeID, units: Math.min(line.units, toInt(takenByType[String(line.typeID)], 0)) }))
      .filter((line) => line.units > 0);
    if (record.lines.length <= 0) {
      externalReceipts.delete(record.key);
      persist("removeExternalReceipt", record.key);
      return { success: true, data: { empty: true } };
    }
    for (const line of record.lines) {
      creditOre(entity, line.typeID, line.units, { origin: ORE_ORIGIN.EXTERNAL });
    }
    record.state = "held";
    record.holdingID = oreHoldingID(entity);
    persistReceipt(record);
    persistLedger();
    return { success: true, data: cloneValue(record) };
  }

  // The op's credit of this receipt is durable: close it (no ledger move, a delivery settled that).
  function closeExternalReceipt(key) {
    const record = externalReceipts.get(String(key));
    if (!record) return false;
    externalReceipts.delete(record.key);
    persist("removeExternalReceipt", record.key);
    return true;
  }

  function abandonExternalPickup(key) {
    const record = externalReceipts.get(String(key));
    if (!record || record.state !== "pickup") return false;
    externalReceipts.delete(record.key);
    persist("removeExternalReceipt", record.key);
    return true;
  }

  function listExternalReceipts() {
    return [...externalReceipts.values()].map((record) => cloneValue(record));
  }

  // Receipts riding in one hold, for the delivery that empties it.
  function externalReceiptsOfHold(holdingID) {
    return [...externalReceipts.values()].filter(
      (record) => record.state === "held" && record.holdingID === toInt(holdingID, 0),
    );
  }

  // A recovered/pickup receipt resolved by the caller: `credit` hands the ore to the op
  // (idempotent by receipt key); only a success closes the receipt and moves the ledger.
  // `canRemaining(canID)` -> { [typeID]: units } still in the can (for "pickup" receipts).
  // `isOurs(receipt)` limits a pass to one op's receipts; `opGone(receipt)` true -> write off.
  function writeOffExternal(record, lines, wasHeld, why) {
    for (const line of lines) {
      if (!wasHeld) addUnits(ledger.externalUnitsByTypeID, line.typeID, line.units);
      else addUnits(ledger.outstandingUnitsByTypeID, line.typeID, -line.units);
      addUnits(ledger.writtenOffUnitsByTypeID, line.typeID, line.units);
    }
    getLog().warn(
      `[OreCustody] external receipt ${record.key} written off (${String(why || "terminal")}): ` +
      `character=${record.characterID} units=${lines.reduce((sum, line) => sum + line.units, 0)}`,
    );
    externalReceipts.delete(record.key);
    persist("removeExternalReceipt", record.key);
    persistLedger();
  }

  // Item 23 follow-up (b): a receipt handed back to the pilot is marked "returned" and made
  // durable BEFORE the hangar grant. The grant is idempotent on the items side (keyed
  // `item23-return:<receipt key>`), so a crash anywhere between the mark and the receipt's
  // removal can only ever re-grant; a "returned" receipt is never offered to `credit`, so the
  // ore can never end up in his hangar AND in the op's gross.
  // { marked: true } (also for an already-marked record), { marked: false } when the durable
  // write failed (the caller must not grant then), { missing: true } when no receipt is open
  // under the key (nothing to protect: the unkeyed memory path).
  function markExternalReceiptReturned(recordOrKey, grantedLines) {
    const key = String((recordOrKey && recordOrKey.key) || recordOrKey || "");
    const record = externalReceipts.get(key);
    if (!record) return { missing: true };
    if (record.state !== "returned") {
      const previousState = record.state;
      // FU-b fix: the lines this return is granting are frozen with the mark. A "pickup"
      // receipt's lines still name the whole can while only what left it is being returned,
      // so the retry pass must re-grant (and close) exactly these, never the full lines.
      record.returned = {
        wasHeld: previousState === "recovered",
        settled: previousState === "delivered",
        lines: Array.isArray(grantedLines) && grantedLines.length > 0 ? cloneValue(grantedLines) : record.lines,
      };
      record.state = "returned";
      if (store && typeof store.saveExternalReceipt === "function" &&
          persist("saveExternalReceipt", record.key, record) !== true) {
        record.state = previousState;
        delete record.returned;
        return { marked: false };
      }
    }
    return { marked: true };
  }

  // FU-b fix: the lines a "returned" receipt's retry re-grants and closes: the ones the mark
  // froze (what the first pass was actually returning), else the receipt's own lines (a mark
  // that named no subset: rows written before the fix, whole-receipt returns).
  function returnedGrantLines(record) {
    return record.returned && Array.isArray(record.returned.lines) && record.returned.lines.length > 0
      ? record.returned.lines
      : record.lines;
  }

  // A returned receipt's ledger close uses the context the mark froze from the state it was
  // marked in (a "delivered" one was already settled by its delivery; a "recovered" one was
  // already counted external and outstanding when its hold was committed).
  function closeReturnedReceipt(record) {
    const settled = record.returned && record.returned.settled === true;
    const wasHeld = record.returned && record.returned.wasHeld === true;
    // FU-b fix: close the lines the mark froze (what the return granted), not the receipt's full lines.
    if (!settled) for (const line of returnedGrantLines(record)) {
      if (!wasHeld) addUnits(ledger.externalUnitsByTypeID, line.typeID, line.units);
      else addUnits(ledger.outstandingUnitsByTypeID, line.typeID, -line.units);
      addUnits(ledger.deliveredUnitsByTypeID, line.typeID, line.units);
    }
    externalReceipts.delete(record.key);
    persist("removeExternalReceipt", record.key);
    persistLedger();
  }

  function recoverExternalReceipts(recoverOptions = {}) {
    const credit = typeof recoverOptions.credit === "function" ? recoverOptions.credit : null;
    const canRemaining = typeof recoverOptions.canRemaining === "function" ? recoverOptions.canRemaining : () => ({});
    const isOurs = typeof recoverOptions.isOurs === "function" ? recoverOptions.isOurs : () => true;
    // `returnToOwner(receipt, lines)`: when the op can no longer take the ore (terminal), the pilot gets it
    // back instead of losing it: { success: true } (delivered back), { pending } (retry next pass) or a
    // terminal failure (then it is written off, logged).
    const returnToOwner = typeof recoverOptions.returnToOwner === "function" ? recoverOptions.returnToOwner : null;
    const result = { credited: 0, writtenOff: 0, dropped: 0, pending: 0, returned: 0 };
    for (const record of [...externalReceipts.values()]) {
      if (!isOurs(record)) continue;
      if (record.state === "held") continue; // still riding a live hold
      if (record.state === "returned") {
        // Follow-up (b): the pilot's hangar already took this ore; the idempotent re-grant is
        // the only step left, and a credit here would double-count it into the op's gross.
        // FU-b fix: the re-grant (and the close below) is the lines the mark froze, never the
        // receipt's full lines - a "pickup" receipt's full lines still name his whole can.
        const lines = returnedGrantLines(record);
        if (!returnToOwner) { result.pending += 1; continue; }
        const back = returnToOwner(cloneValue(record), cloneValue(lines));
        if (back && back.success === true) {
          getLog().info(
            `[OreCustody] external receipt ${record.key} re-returned to character=${record.characterID} ` +
            `(idempotent) units=${lines.reduce((sum, line) => sum + line.units, 0)}`,
          );
          closeReturnedReceipt(record);
          result.returned += 1;
        } else if (back && back.pending === true) {
          result.pending += 1;
        } else if (record.returned && record.returned.settled) {
          getLog().warn(`[OreCustody] delivered receipt ${record.key} could not be returned (${String(back && back.errorMsg || "terminal")}); dropped`);
          externalReceipts.delete(record.key);
          persist("removeExternalReceipt", record.key);
          result.writtenOff += 1;
        } else {
          writeOffExternal(record, lines, record.returned && record.returned.wasHeld === true,
            back && back.errorMsg || "OWNER_HANGAR_GRANT_FAILED");
          result.writtenOff += 1;
        }
        continue;
      }
      let lines = record.lines;
      const settled = record.state === "delivered"; // the ledger already moved with its delivery
      let wasHeld = record.state === "recovered";
      if (record.state === "pickup") {
        const left = canRemaining(record.canID) || {};
        lines = record.lines
          .map((line) => ({ typeID: line.typeID, units: Math.max(0, line.units - toInt(left[String(line.typeID)], 0)) }))
          .filter((line) => line.units > 0);
        wasHeld = false;
        if (lines.length <= 0) {
          externalReceipts.delete(record.key);
          persist("removeExternalReceipt", record.key);
          result.dropped += 1;
          continue;
        }
      }
      const outcome = credit ? credit({ ...cloneValue(record), lines: cloneValue(lines) }) : { success: false, pending: true };
      if (outcome && outcome.success === true) {
        if (!settled) for (const line of lines) {
          if (!wasHeld) {
            addUnits(ledger.externalUnitsByTypeID, line.typeID, line.units);
          } else {
            addUnits(ledger.outstandingUnitsByTypeID, line.typeID, -line.units);
          }
          addUnits(ledger.deliveredUnitsByTypeID, line.typeID, line.units);
        }
        externalReceipts.delete(record.key);
        persist("removeExternalReceipt", record.key);
        persistLedger();
        result.credited += 1;
      } else if (outcome && outcome.terminal === true && returnToOwner) {
        const mark = markExternalReceiptReturned(record, lines);
        if (mark && mark.marked !== true) {
          // Follow-up (b): the return could not be made durable: leave the receipt open and
          // retry this pass. Granting an unmarked receipt is what a crash between the grant
          // and the receipt's removal would turn into his hangar AND the op's gross.
          result.pending += 1;
          continue;
        }
        const back = returnToOwner(cloneValue(record), cloneValue(lines));
        if (back && back.success === true) {
          if (!settled) for (const line of lines) {
            if (!wasHeld) addUnits(ledger.externalUnitsByTypeID, line.typeID, line.units);
            else addUnits(ledger.outstandingUnitsByTypeID, line.typeID, -line.units);
            addUnits(ledger.deliveredUnitsByTypeID, line.typeID, line.units);
          }
          getLog().info(
            `[OreCustody] external receipt ${record.key} returned to character=${record.characterID} ` +
            `(${String(outcome.errorMsg || "op gone")}) units=${lines.reduce((sum, line) => sum + line.units, 0)}`,
          );
          externalReceipts.delete(record.key);
          persist("removeExternalReceipt", record.key);
          persistLedger();
          result.returned += 1;
        } else if (back && back.pending === true) {
          result.pending += 1;
        } else if (settled) {
          getLog().warn(`[OreCustody] delivered receipt ${record.key} could not be returned (${String(back && back.errorMsg || "terminal")}); dropped`);
          externalReceipts.delete(record.key);
          persist("removeExternalReceipt", record.key);
          result.writtenOff += 1;
        } else {
          writeOffExternal(record, lines, wasHeld, back && back.errorMsg || outcome.errorMsg);
          result.writtenOff += 1;
        }
      } else if (outcome && outcome.terminal === true) {
        if (!settled) for (const line of lines) {
          if (!wasHeld) addUnits(ledger.externalUnitsByTypeID, line.typeID, line.units);
          else addUnits(ledger.outstandingUnitsByTypeID, line.typeID, -line.units);
          addUnits(ledger.writtenOffUnitsByTypeID, line.typeID, line.units);
        }
        getLog().warn(
          `[OreCustody] external receipt ${record.key} written off (${String(outcome.errorMsg || "terminal")}): ` +
          `character=${record.characterID} units=${lines.reduce((sum, line) => sum + line.units, 0)}`,
        );
        externalReceipts.delete(record.key);
        persist("removeExternalReceipt", record.key);
        persistLedger();
        result.writtenOff += 1;
      } else {
        result.pending += 1;
      }
    }
    return result;
  }

  // Settle a sealed manifest. Replaying the same delivery returns the record that
  // already exists instead of crediting the ore twice; replaying it with different
  // contents is a conflict rather than a silent overwrite.
  function recordDelivery(manifest, deliveryOptions = {}) {
    if (!manifest || !manifest.manifestID || !Array.isArray(manifest.lines)) {
      return { success: false, errorMsg: "MANIFEST_REQUIRED" };
    }
    const destinationID = toInt(deliveryOptions.destinationID, 0);
    const fingerprint = fingerprintManifest(manifest, destinationID);
    const existing = deliveriesByManifestID.get(manifest.manifestID) || null;
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return { success: false, errorMsg: "DELIVERY_CONFLICT", data: cloneValue(existing) };
      }
      return { success: true, idempotent: true, data: cloneValue(existing) };
    }

    const nowMs = Math.max(0, toInt(deliveryOptions.nowMs, Date.now()));
    const delivery = {
      version: CUSTODY_VERSION,
      status: MANIFEST_STATUS.DELIVERED,
      manifestID: manifest.manifestID,
      fingerprint,
      sourceEntityID: toInt(manifest.sourceEntityID, 0),
      sourceKind: String(manifest.sourceKind || "npc_hold"),
      fleetID: toInt(deliveryOptions.fleetID, toInt(manifest.fleetID, 0)),
      destinationID,
      // Named so an operator reading a log knows a timer fired rather than a ship
      // arriving. Arrival gating is a separate change: 2026-08-28-haul-cycle-fires-on-a-timer.
      trigger: String(deliveryOptions.trigger || "unspecified"),
      lines: cloneValue(manifest.lines),
      totalUnits: toInt(manifest.totalUnits, 0),
      totalVolumeM3: toFiniteNumber(manifest.totalVolumeM3, 0),
      sealedAtMs: toInt(manifest.sealedAtMs, nowMs),
      deliveredAtMs: nowMs,
      // What became of the economic half of this settlement, written down so
      // "delivered but never became stock" is a query rather than a silence.
      // "none" -- no credit path wired (the fast lane, or the living economy
      // switched off). "refused" -- the economy declined it, an unmodelled
      // destination station most often. "failed" -- it threw.
      stockCredit: "none",
      stockCreditError: null,
    };

    // Item 23: ore of a member pilot's own can riding in this hold goes to him; the sink
    // reads externalShares and credits it to his character instead of the hauler's.
    const externalShares = externalReceiptsOfHold(manifest.sourceEntityID)
      .map((record) => ({
        key: record.key,
        characterID: record.characterID,
        corporationID: record.corporationID,
        opID: record.opID,
        lines: cloneValue(record.lines),
      }));
    if (externalShares.length > 0) delivery.externalShares = externalShares;

    // The economic half of the settlement, inside it: the credit writes a
    // durable deposit synchronously, and the living economy's next pulse does
    // the market write, idempotently by adjustment token. Stock therefore
    // cannot be credited without a delivery.
    //
    // It cannot go the other way and refuse the delivery, because by the time
    // this runs sealHold has already emptied the ship. A delivery abandoned
    // here would leave the ore outstanding forever with no hold to write it
    // off from -- exactly the drift custody exists to stop. So a credit that
    // refuses or throws is recorded on the delivery and the ledger still
    // settles.
    if (stockCredit) {
      try {
        const creditResult = stockCredit(delivery);
        delivery.stockCredit = creditResult === true || (creditResult && creditResult.success === true)
          ? "credited"
          : "refused";
        if (delivery.stockCredit === "refused") {
          delivery.stockCreditError = String(
            (creditResult && creditResult.errorMsg) || "UNSPECIFIED",
          );
        }
      } catch (error) {
        delivery.stockCredit = "failed";
        delivery.stockCreditError = String(error && error.message || error);
        getLog().warn(
          `[OreCustody] stock credit threw for manifest=${delivery.manifestID}: ` +
          `${delivery.stockCreditError}`,
        );
      }
    }

    for (const line of manifest.lines) {
      addUnits(ledger.deliveredUnitsByTypeID, line.typeID, line.units);
      addUnits(ledger.outstandingUnitsByTypeID, line.typeID, -line.units);
    }
    ledger.deliveryCount += 1;
    deliveriesByManifestID.set(delivery.manifestID, delivery);
    if (deliveriesByManifestID.size > MAX_REMEMBERED_DELIVERIES) {
      const oldest = deliveriesByManifestID.keys().next();
      if (!oldest.done) {
        deliveriesByManifestID.delete(oldest.value);
        persist("removeDelivery", oldest.value);
      }
    }
    persist("saveDelivery", delivery);
    persistLedger();
    // R4: the receipts stay open ("delivered": the ledger is settled, only his credit is owed) until
    // the op's credit of them is durable (closeExternalReceipt, called by the squads after the
    // keyed credit succeeded). A crash in between re-credits idempotently by key, never loses the ore.
    for (const share of externalShares) {
      const open = externalReceipts.get(String(share.key));
      if (!open) continue; // already credited and closed by the sink
      open.state = "delivered";
      persistReceipt(open);
    }
    return { success: true, idempotent: false, data: cloneValue(delivery) };
  }

  // Ore that will never reach a destination -- a destroyed hold, a crew standing
  // down. Written off rather than left outstanding, so the outstanding total keeps
  // meaning "ore that is still somewhere".
  function writeOffManifest(manifest, reason = "unspecified") {
    if (!manifest || !Array.isArray(manifest.lines)) {
      return { success: false, errorMsg: "MANIFEST_REQUIRED" };
    }
    // Never write off more than is outstanding. A write-off is built from what a
    // ship or a can was last believed to hold, and a stale belief that outran the
    // ledger would inflate the written-off total instead of failing loudly --
    // which is exactly the drift this path exists to stop.
    let writtenOffUnits = 0;
    for (const line of manifest.lines) {
      const key = String(toInt(line.typeID, 0));
      const units = Math.min(
        Math.max(0, toInt(line.units, 0)),
        toInt(ledger.outstandingUnitsByTypeID[key], 0),
      );
      if (units <= 0) continue;
      addUnits(ledger.writtenOffUnitsByTypeID, line.typeID, units);
      addUnits(ledger.outstandingUnitsByTypeID, line.typeID, -units);
      writtenOffUnits += units;
    }
    getLog().info(
      `[OreCustody] wrote off manifest=${manifest.manifestID} ` +
      `units=${writtenOffUnits} reason=${String(reason)}`,
    );
    if (writtenOffUnits > 0) persistLedger();
    return { success: true, writtenOffUnits, data: cloneValue(manifest) };
  }

  // A ship that will not be coming back. The hold is unreachable by now, so the
  // manifest is built from what custody last recorded going into it.
  function writeOffEntityHold(entityID, reason = "entity_lost", writeOffOptions = {}) {
    const holdings = getHoldings(entityID) || null;
    if (!holdings) return null;
    holdingsByEntityID.delete(String(toInt(entityID, 0)));
    persist("removeHolding", entityID);
    // Item 23: ore of a member pilot's can in this hold is written off with it (the
    // hold's ore is the receipt's ore), and the receipt closes, so it cannot be credited.
    for (const record of externalReceiptsOfHold(entityID)) {
      externalReceipts.delete(record.key);
      persist("removeExternalReceipt", record.key);
      getLog().warn(
        `[OreCustody] external receipt ${record.key} lost with hold ${toInt(entityID, 0)}: character=${record.characterID}`,
      );
    }
    const manifest = buildManifest({
      nowMs: writeOffOptions.nowMs,
      sourceEntityID: entityID,
      sourceKind: String(writeOffOptions.sourceKind || "npc_hold_lost"),
      fleetID: writeOffOptions.fleetID,
      lines: Object.entries(holdings).map(([typeID, units]) => ({
        typeID,
        units,
        unitVolumeM3: toFiniteNumber(
          (resolveTypeRecord(typeID) || {}).volume,
          0,
        ),
      })),
    });
    if (manifest.totalUnits <= 0) return null;
    writeOffManifest(manifest, reason);
    return manifest;
  }

  function recordSafeReturn(row) {
    if (!store?.returnHolding) throw Error("SAFE_RETURN_MINING_STORE_REQUIRED");
    const result = store.returnHolding(row);
    // The coherent batch is now in the owner cache even while the fence waits.
    // A new ordinary mining action must increment those staged totals.
    if (!result?.success && !result?.staged) return false;
    if (result.ledger) {
      for (const key of ["minedUnitsByTypeID", "deliveredUnitsByTypeID", "writtenOffUnitsByTypeID", "outstandingUnitsByTypeID", "deliveryCount"])
        ledger[key] = cloneValue(result.ledger[key]);
      ledger.compressedUnitsByTypeID = cloneValue(result.ledger.compressedUnitsByTypeID) || ledger.compressedUnitsByTypeID;
    }
    holdingsByEntityID.delete(String(row.entityID));
    if (result.receipt) {
      deliveriesByManifestID.set(result.receipt.manifestID, cloneValue(result.receipt));
      nextManifestSerial = Math.max(nextManifestSerial, result.receipt.serial + 1);
    }
    return result.success === true;
  }

  function repairCorpExtractionHold(holdingID, rows, totals, provenByCargoID) {
    const holdings = getEntityHoldings(holdingID);
    if (Object.keys(holdings).some(id => !totals[id])) return "CORP_MINING_HOLD_MISMATCH";
    const missing = Object.entries(totals).filter(([id, units]) => holdings[id] !== units);
    if (!missing.length) return null;
    const nextLedger = getLedgerSnapshot();
    for (const [id, units] of missing) {
      const typeRows = rows.filter(row => row.typeID === Number(id));
      const previous = holdings[id] || 0;
      if (units <= previous || typeRows.length !== 1 || provenByCargoID?.get(typeRows[0].cargoID) !== previous) {
        return "CORP_MINING_HOLD_MISMATCH";
      }
      addUnits(nextLedger.minedUnitsByTypeID, Number(id), units - previous);
      addUnits(nextLedger.outstandingUnitsByTypeID, Number(id), units - previous);
    }
    nextLedger.minedUnits = sumUnits(nextLedger.minedUnitsByTypeID);
    nextLedger.outstandingUnits = sumUnits(nextLedger.outstandingUnitsByTypeID);
    if (!store.saveRecoveredCorpExtraction?.(holdingID, totals, nextLedger)) return "CORP_MINING_MIRROR_WRITE_PENDING";
    holdingsByEntityID.set(String(holdingID), totals);
    ledger.minedUnitsByTypeID = nextLedger.minedUnitsByTypeID;
    ledger.outstandingUnitsByTypeID = nextLedger.outstandingUnitsByTypeID;
    // The existing sealed handoff fence acknowledges both rows before any debit.
    return null;
  }

  function acknowledgeRetainedCorpHold(holdingID, rows, provenByCargoID) {
    const totals = {};
    for (const row of rows) addUnits(totals, row.typeID, row.quantity);
    const repaired = repairCorpExtractionHold(holdingID, rows, totals, provenByCargoID);
    if (repaired) return { success: false, pending: true, errorMsg: repaired };
    if (rows.length && !store?.fenceCorpDelivery?.()) {
      return { success: false, pending: true, errorMsg: "CORP_MINING_MIRROR_FENCE_PENDING" };
    }
    return { success: true };
  }

  function oreLinesText(lines, key) {
    return lines.map(line => `${line.typeID} x${line[key]}`).join(", ") || "none";
  }

  // Op 98000001-16 only (options.custodyExcess === "credit"): the engine removed the hull's cargo rows without a custody
  // write-off, so custody holds MORE ore than the rows. Returns the per-type lines {typeID, custody, rows} when this hold
  // may be credited from custody: an all-dropped hold (no proven extraction) where, for EVERY type, rows <= custody and
  // custody really exceeds the rows somewhere. Anything else returns null = today's path (equal) or today's refusal.
  function custodyExcessLines(hold, totals, options) {
    if (options?.custodyExcess !== "credit" || hold.allDropped !== true || hold.provenByCargoID?.size) return null;
    const holdings = getEntityHoldings(hold.holdingID);
    const ids = Object.keys(holdings);
    if (!ids.length || Object.keys(totals).some(id => !(holdings[id] > 0) || totals[id] > holdings[id])) return null;
    if (!ids.some(id => holdings[id] > (totals[id] || 0))) return null;
    return ids.map(id => ({ typeID: Number(id), custody: holdings[id], rows: totals[id] || 0 }));
  }

  function recoverCompletedCorpHold({ corpOp, holdingID, rows, provenByCargoID, allDropped }, nowMs, credit, options = {}) {
    const pending = errorMsg => ({ success: false, pending: true, errorMsg });
    if (!store?.fenceCorpDelivery || typeof credit !== "function" || !Number.isSafeInteger(nowMs) || nowMs <= 0) {
      return pending("CORP_MINING_CUSTODY_UNAVAILABLE");
    }
    const totals = {};
    for (const row of rows) addUnits(totals, row.typeID, row.quantity);
    const excess = custodyExcessLines({ holdingID, provenByCargoID, allDropped }, totals, options);
    if (excess) {
      // A delivery of this hold that is already saved settles first: never build a second one (credited once).
      if ([...(restoredCorpDeliveries.get(corpOp.opID)?.values() || [])].some(d => String(d.holdingID) === String(holdingID))) {
        return pending("CORP_MINING_CUSTODY_CREDIT_IN_FLIGHT");
      }
      const holdings = getEntityHoldings(holdingID);
      const excessUnits = excess.reduce((sum, line) => sum + line.custody - line.rows, 0);
      for (const line of excess) {
        getLog().warn(`[OreCustody] release: op ${corpOp.opID} hold ${holdingID} of ${corpOp.characterID}: type ${line.typeID} custody ${line.custody}, rows ${line.rows}, credited ${line.custody}`);
      }
      getLog().warn(`[OreCustody] release: op ${corpOp.opID} hold ${holdingID} of ${corpOp.characterID}: custody ${oreLinesText(excess, "custody")} rows ${oreLinesText(excess, "rows")} excess ${excessUnits} credited from custody (hull rows removed without a custody write-off)`);
      const manifest = buildManifest({ sourceEntityID: rows[0]?.entityID || holdingID, sourceKind: "managed_recall", nowMs,
        lines: excess.map(line => ({ typeID: line.typeID, units: line.custody, unitVolumeM3: getUnitVolumeM3({ typeID: line.typeID }) })) });
      const id = "corp-mining:" + crypto.createHash("sha256")
        .update(JSON.stringify([corpOp, rows.map(row => [row.cargoID, row.miningRevision]), holdings, "custody-excess"])).digest("hex");
      const delivery = { ...manifest, manifestID: id, destinationID: 0, holdingID, corpOp,
        trigger: "paid_mining_cold_handoff", cargoPlan: cloneValue(rows), stockCredit: "pending", observationResumeAtMs: nowMs };
      delivery.fingerprint = fingerprintManifest(delivery, 0);
      if (!store.saveLedger(getLedgerSnapshot()) || !store.saveDelivery(delivery)) return pending("CORP_MINING_MANIFEST_WRITE_PENDING");
      const byOp = restoredCorpDeliveries.get(corpOp.opID) || new Map();
      byOp.set(id, delivery);
      restoredCorpDeliveries.set(corpOp.opID, byOp);
      const settled = recoverCorpHandoffs(corpOp.corporationID, corpOp.opID, nowMs, credit);
      return settled.success ? { ...settled, credited: excess.map(line => ({ typeID: line.typeID, quantity: line.custody })) } : settled;
    }
    const repaired = repairCorpExtractionHold(holdingID, rows, totals, provenByCargoID);
    if (repaired) return pending(repaired);
    if (!rows.length) return { success: true, completed: 0 };
    // The ordinary sealed delivery owner can settle these exact prior-generation
    // rows. A cold stand-down does not need to recreate the depleted lasers.
    const manifest = buildManifest({ sourceEntityID: rows[0].entityID, sourceKind: "managed_recall", nowMs,
      lines: Object.entries(totals).map(([id, units]) => ({
        typeID: Number(id), units, unitVolumeM3: getUnitVolumeM3({ typeID: Number(id) }),
      })) });
    const id = "corp-mining:" + crypto.createHash("sha256")
      .update(JSON.stringify([corpOp, rows.map(row => [row.cargoID, row.miningRevision])])).digest("hex");
    const delivery = { ...manifest, manifestID: id, destinationID: 0, holdingID, corpOp,
      trigger: "paid_mining_cold_handoff", cargoPlan: cloneValue(rows), stockCredit: "pending", observationResumeAtMs: nowMs };
    delivery.fingerprint = fingerprintManifest(delivery, 0);
    if (!store.saveLedger(getLedgerSnapshot()) || !store.saveDelivery(delivery)) return pending("CORP_MINING_MANIFEST_WRITE_PENDING");
    const byOp = restoredCorpDeliveries.get(corpOp.opID) || new Map();
    byOp.set(id, delivery);
    restoredCorpDeliveries.set(corpOp.opID, byOp);
    return recoverCorpHandoffs(corpOp.corporationID, corpOp.opID, nowMs, credit);
  }

  function settleCorpHandoff(entity, fleetRecord, corpOp, nowMs, trigger, refresh) {
    const pending = errorMsg => ({ success: false, pending: true, errorMsg });
    if (!store?.fenceCorpDelivery || !stockCredit || !corpOp.corporationID) return pending("CORP_MINING_CUSTODY_UNAVAILABLE");
    // This handoff stays on the original body until the exact delivery is durable.
    // A saved plan precedes the first cargo debit, and each debit is replayable.
    let delivery = entity.corpMiningDelivery;
    if (!delivery) {
      const holdingID = oreHoldingID(entity);
      const holdings = getEntityHoldings(holdingID);
      const native = getStore();
      const cargoPlan = native.listNativeCargoForEntity(entity.itemID)
        .filter(row => row.miningOwnerInstanceID === native.miningCargoOwnerInstanceID && !row.moduleID);
      const totals = {};
      for (const row of cargoPlan) addUnits(totals, row.typeID, row.quantity);
      if (Object.keys(totals).length !== Object.keys(holdings).length ||
          Object.entries(totals).some(([id, units]) => holdings[id] !== units)) return pending("CORP_MINING_HOLD_MISMATCH");
      if (!cargoPlan.length) return { success: true };
      const manifest = buildManifest({ sourceEntityID: entity.itemID, fleetID: fleetRecord.fleetID,
        sourceKind: "managed_recall", nowMs, lines: Object.entries(totals).map(([id, units]) => ({
          typeID: Number(id), units, unitVolumeM3: getUnitVolumeM3({ typeID: Number(id) }),
        })) });
      delivery = { ...manifest, manifestID: "corp-mining:" + crypto.randomUUID(), destinationID: 0,
        trigger: String(trigger || "managed_recall"), corpOp, holdingID, cargoPlan: cloneValue(cargoPlan), stockCredit: "pending" };
      delivery.fingerprint = fingerprintManifest(delivery, 0);
      entity.corpMiningDelivery = delivery;
    }
    if (!delivery.sourceSaved) {
      if (store.saveLedger(getLedgerSnapshot()) !== true) return pending("CORP_MINING_LEDGER_WRITE_PENDING");
      if (store.saveDelivery({ ...delivery, sourceSaved: undefined }) !== true) return pending("CORP_MINING_MANIFEST_WRITE_PENDING");
      delivery.sourceSaved = true;
    }
    const result = completeCorpHandoff(delivery, nowMs, stockCredit, refresh);
    if (result.success) delete entity.corpMiningDelivery;
    return result;
  }

  function completeCorpHandoff(delivery, nowMs, credit, refresh) {
    const pending = errorMsg => ({ success: false, pending: true, errorMsg });
    if (getDelivery(delivery.manifestID)) return { success: true, delivery: getDelivery(delivery.manifestID) };
    if (!store.fenceCorpDelivery()) return pending("CORP_MINING_MANIFEST_FENCE_PENDING");
      for (const previous of delivery.cargoPlan) {
        const result = getStore().applyMiningCargoMutation({ cargoID: previous.cargoID, previous, next: null,
          commandID: delivery.manifestID + ":" + previous.cargoID, expectedRevision: previous.miningRevision || 0,
          disposition: "corp-mining-handoff" });
        if (!result.success) return pending(result.errorMsg);
      }
    refresh?.();
    const credited = credit(delivery);
      if (!credited?.success || !credited.durable || credited.data?.receiptID !== delivery.manifestID) {
        return pending(credited?.errorMsg || "CORP_MINING_CREDIT_PENDING");
      }
      const sealed = { ...delivery, sourceSaved: undefined };
      if (!recordSafeReturn({ id: credited.data.receiptID, entityID: delivery.holdingID || delivery.sourceEntityID, stationID: 0, atMs: nowMs,
          cargo: delivery.lines.map(line => ({ typeID: line.typeID, quantity: line.units })), corpDelivery: sealed })) {
        return pending("CORP_MINING_SETTLEMENT_PENDING");
      }
    return { success: true, delivery: getDelivery(delivery.manifestID) };
  }

  function recoverCorpHandoffs(corporationID, opID, nowMs, credit) {
    const records = restoredCorpDeliveries.get(opID);
    if (!records) return { success: true, completed: 0 };
    let completed = 0;
    for (const [id, delivery] of records) {
      if (delivery.corpOp.corporationID !== corporationID) return { success: false, errorMsg: "CORP_MINING_WRONG_CUSTODY" };
      const result = completeCorpHandoff(delivery, nowMs, credit);
      if (!result.success) return result;
      records.delete(id);
      completed++;
    }
    restoredCorpDeliveries.delete(opID);
    return { success: true, completed };
  }

  function hasRestoredCorpHandoff(opID) {
    return restoredCorpDeliveries.get(opID)?.size > 0;
  }

  function getEntityHoldings(entityID) {
    return cloneValue(getHoldings(entityID) || {});
  }

  function getDelivery(manifestID) {
    const delivery = deliveriesByManifestID.get(String(manifestID || "")) || null;
    return delivery ? cloneValue(delivery) : null;
  }

  // The whole point of the module, in one object: what the belt gave up, what
  // reached a destination, and what is unaccounted for right now.
  function getLedgerSnapshot() {
    return {
      version: CUSTODY_VERSION,
      minedUnitsByTypeID: cloneValue(ledger.minedUnitsByTypeID),
      deliveredUnitsByTypeID: cloneValue(ledger.deliveredUnitsByTypeID),
      writtenOffUnitsByTypeID: cloneValue(ledger.writtenOffUnitsByTypeID),
      outstandingUnitsByTypeID: cloneValue(ledger.outstandingUnitsByTypeID),
      compressedUnitsByTypeID: cloneValue(ledger.compressedUnitsByTypeID),
      externalUnitsByTypeID: cloneValue(ledger.externalUnitsByTypeID),
      minedUnits: sumUnits(ledger.minedUnitsByTypeID),
      externalUnits: sumUnits(ledger.externalUnitsByTypeID),
      deliveredUnits: sumUnits(ledger.deliveredUnitsByTypeID),
      writtenOffUnits: sumUnits(ledger.writtenOffUnitsByTypeID),
      outstandingUnits: sumUnits(ledger.outstandingUnitsByTypeID),
      deliveryCount: ledger.deliveryCount,
    };
  }

  function resetLedger() {
    ledger.minedUnitsByTypeID = {};
    ledger.deliveredUnitsByTypeID = {};
    ledger.writtenOffUnitsByTypeID = {};
    ledger.outstandingUnitsByTypeID = {};
    ledger.compressedUnitsByTypeID = {};
    ledger.externalUnitsByTypeID = {};
    externalReceipts.clear();
    ledger.deliveryCount = 0;
    deliveriesByManifestID.clear();
    restoredCorpDeliveries.clear();
    holdingsByEntityID.clear();
    nextManifestSerial = 1;
    persist("clear");
  }

  // Boot. Read back what the last process was holding and settle it, because
  // custody had a careful path for a lost SHIP and none for a lost PROCESS: a
  // restart mid-haul used to lose the ore, the manifest and the fleet with no
  // write-off at all, and the ledger came up believing nothing had ever been
  // mined.
  //
  // Every holding restored is ore aboard a ship that no longer exists -- NPC
  // entities do not survive the restart either -- so it is written off rather
  // than carried. The manifest serial restarts above the highest one seen, so a
  // replayed delivery is still recognised by its ID.
  function restoreFromStore(restoreOptions = {}) {
    if (!store || typeof store.load !== "function") {
      return { restored: false, reason: "NO_STORE" };
    }
    let snapshot = null;
    try {
      snapshot = store.load() || null;
    } catch (error) {
      getLog().warn(
        `[OreCustody] durable load failed: ${String(error && error.message || error)}`,
      );
      return { restored: false, reason: "LOAD_FAILED" };
    }
    if (!snapshot) return { restored: false, reason: "EMPTY" };

    const persistedLedger = snapshot.ledger || {};
    ledger.minedUnitsByTypeID = cloneValue(persistedLedger.minedUnitsByTypeID) || {};
    ledger.deliveredUnitsByTypeID = cloneValue(persistedLedger.deliveredUnitsByTypeID) || {};
    ledger.writtenOffUnitsByTypeID = cloneValue(persistedLedger.writtenOffUnitsByTypeID) || {};
    ledger.outstandingUnitsByTypeID = cloneValue(persistedLedger.outstandingUnitsByTypeID) || {};
    ledger.compressedUnitsByTypeID = cloneValue(persistedLedger.compressedUnitsByTypeID) || {};
    ledger.externalUnitsByTypeID = cloneValue(persistedLedger.externalUnitsByTypeID) || {};
    ledger.deliveryCount = toInt(persistedLedger.deliveryCount, 0);

    deliveriesByManifestID.clear();
    restoredCorpDeliveries.clear();
    const retainedHolds = new Set(restoreOptions.retainedHoldIDs?.map(String));
    for (const delivery of (Array.isArray(snapshot.deliveries) ? snapshot.deliveries : [])) {
      if (delivery?.corpOp && delivery.status === MANIFEST_STATUS.SEALED) {
        const key = delivery.corpOp.opID;
        if (!restoredCorpDeliveries.has(key)) restoredCorpDeliveries.set(key, new Map());
        restoredCorpDeliveries.get(key).set(delivery.manifestID, delivery);
        retainedHolds.add(String(delivery.holdingID || delivery.sourceEntityID));
      } else if (delivery && delivery.manifestID) {
        deliveriesByManifestID.set(String(delivery.manifestID), delivery);
      }
    }

    holdingsByEntityID.clear();
    const holdings = snapshot.holdingsByEntityID || {};
    let lostEntities = 0;
    let lostUnits = 0;
    for (const entityID of Object.keys(holdings)) {
      holdingsByEntityID.set(String(entityID), cloneValue(holdings[entityID]) || {});
    }
    // Item 23: receipts of ore taken from a member pilot's own can. One named by a stored
    // delivery was settled with it (the crash fell between the delivery and the receipt
    // removal): dropped. A "held" one lost its hold with the process: its ore leaves the
    // dead hold's holding (so the write-off below does not count it) and the receipt is
    // "recovered", waiting for the op to take it. A "pickup" one waits to be resolved
    // against its can.
    externalReceipts.clear();
    const settledReceiptKeys = new Set();
    for (const delivery of (Array.isArray(snapshot.deliveries) ? snapshot.deliveries : [])) {
      for (const share of Array.isArray(delivery && delivery.externalShares) ? delivery.externalShares : []) {
        settledReceiptKeys.add(String(share && share.key));
      }
    }
    for (const [key, record] of Object.entries(snapshot.externalReceipts || {})) {
      if (!record || !record.key) continue;
      const restored = cloneValue(record);
      if (restored.state === "returned") {
        // Follow-up (b): his hangar grant is this receipt's only resolution left; the
        // idempotent re-grant closes it, and it is never offered for a credit again.
        externalReceipts.set(String(restored.key), restored);
        continue;
      }
      if (settledReceiptKeys.has(String(record.key)) || restored.state === "delivered") {
        // The delivery that carried it was saved (ledger settled): only his credit is still owed.
        if (restored.state !== "delivered") { restored.state = "delivered"; persistReceipt(restored); }
        externalReceipts.set(String(restored.key), restored);
        continue;
      }
      if (restored.state === "held") {
        const holding = holdingsByEntityID.get(String(restored.holdingID));
        if (holding) {
          for (const line of restored.lines) addUnits(holding, line.typeID, -line.units);
          if (Object.keys(holding).length <= 0) {
            holdingsByEntityID.delete(String(restored.holdingID));
            persist("removeHolding", restored.holdingID);
          } else {
            persist("saveHolding", restored.holdingID, holding);
          }
        }
        restored.state = "recovered";
        persistReceipt(restored);
      }
      externalReceipts.set(String(restored.key), restored);
    }
    for (const entityID of [...holdingsByEntityID.keys()]) {
      if (retainedHolds.has(entityID)) continue;
      const native = getStore();
      if (native.getNativeEntity?.(entityID)?.livingUniverseActorID ||
          native.getNativeController?.(entityID)?.operatorKind === "livingUniverse") continue;
      const manifest = writeOffEntityHold(
        entityID,
        String(restoreOptions.reason || "process_restart"),
        { sourceKind: "npc_hold_lost_restart", nowMs: restoreOptions.nowMs },
      );
      if (manifest) {
        lostEntities += 1;
        lostUnits += toInt(manifest.totalUnits, 0);
      }
    }

    nextManifestSerial = Math.max(
      1,
      toInt(snapshot.nextManifestSerial, 1),
      ...[...deliveriesByManifestID.values()].map(
        (delivery) => toInt(delivery && delivery.serial, 0) + 1,
      ),
    );
    persistLedger();
    if (lostUnits > 0) {
      getLog().info(
        `[OreCustody] restart wrote off ${lostUnits} unit(s) in flight ` +
        `across ${lostEntities} hold(s)`,
      );
    }
    return {
      restored: true,
      deliveryCount: ledger.deliveryCount,
      writtenOffEntities: lostEntities,
      writtenOffUnits: lostUnits,
    };
  }

  return {
    MANIFEST_STATUS,
    ORE_ORIGIN,
    MINING_CARGO_FULL_EPSILON_M3,
    buildManifest,
    convertOre,
    creditOre,
    recordMinedOre,
    debitOre,
    getDelivery,
    getEntityHoldings,
    getFullState,
    getLedgerSnapshot,
    getOreSummary,
    getOreUnitsByTypeID,
    getOreVolumeM3,
    getSmallestUnitVolumeM3,
    listOreCargo,
    recordDelivery,
    recordSafeReturn,
    settleCorpHandoff,
    recoverCompletedCorpHold,
    acknowledgeRetainedCorpHold,
    recoverCorpHandoffs,
    hasRestoredCorpHandoff,
    abandonExternalPickup,
    closeExternalReceipt,
    beginExternalPickup,
    commitExternalPickup,
    listExternalReceipts,
    markExternalReceiptReturned,
    recoverExternalReceipts,
    resetLedger,
    restoreFromStore,
    sealHold,
    setStockCredit,
    setStore,
    writeOffEntityHold,
    writeOffManifest,
  };
}

let defaultService = null;
function getDefaultOreCustodyService() {
  if (!defaultService) defaultService = createOreCustodyService();
  return defaultService;
}

module.exports = {
  CUSTODY_VERSION,
  MANIFEST_STATUS,
  MINING_CARGO_FULL_EPSILON_M3,
  ORE_ORIGIN,
  createOreCustodyService,
  getDefaultOreCustodyService,
  _testing: {
    addUnits,
    fingerprintManifest,
    sumUnits,
  },
};
