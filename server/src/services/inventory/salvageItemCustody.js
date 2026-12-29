"use strict";

// Moving a native NPC wreck's loot into the salvage loot container. The
// salvager converts a looted native wreck into an inventory container; this
// half of that conversion changes item custody (native wreck rows become owned
// inventory items), so it lives with the other custody helpers here. It was
// moved unchanged from space/modules/salvagerRuntime.js, which keeps the
// container creation, wreck removal and rollback around it (a49264051 made the
// whole conversion atomic, which a per-item itemCustody.transfer cannot be).

const path = require("path");

const {
  cloneValue,
} = require("../../common/clone");
const {
  toPositiveInt,
} = require("../../common/numbers");
const {
  ITEM_FLAGS,
  grantItemsToOwnerLocation,
} = require(path.join(__dirname, "./itemStore"));
const {
  resolveItemByTypeID,
} = require(path.join(__dirname, "./itemTypeRegistry"));
const nativeNpcStore = require(path.join(__dirname, "../../space/npc/nativeNpcStore"));
const {
  ensureGrantedBlueprintCopyState,
  resolveBlueprintLootCopyState,
} = require(path.join(__dirname, "./blueprintRewardState"));

// A native wreck row keeps a blueprint copy as singleton 2 (with its copy
// state), an assembled item as true or 1, and a packaged stack as false or 0.
// Granting a copy as 0 would make it a packaged stack, which is an original.
function nativeWreckSingleton(itemRecord) {
  const singleton = itemRecord && itemRecord.singleton;
  if (Number(singleton) === 2) return 2;
  return singleton === true || Number(singleton) > 0 ? 1 : 0;
}

// The copy state the direct loot path (itemCustody) gives the same row: the
// row's stored state, or one resolved from a seed that names the row.
function resolveWreckBlueprintCopyState(itemRecord, itemType) {
  return resolveBlueprintLootCopyState(
    {
      ...(itemType || {}),
      typeID: itemRecord.typeID,
      name: itemRecord.itemName,
      categoryID: 9,
    },
    itemRecord.blueprintState || itemRecord,
    {
      kind: "native-wreck",
      seed: `native-wreck-blueprint:${itemRecord.wreckID}:${itemRecord.wreckItemID}:${itemRecord.transient ? "salvage" : "durable"}`,
    },
  );
}

// Compensation for a salvage that granted copies and then failed: the
// inventory rollback removes the copies, this removes their industry state so
// a later item cannot inherit it.
function removeSalvagedBlueprintCopyStates(itemIDs = []) {
  const ids = Array.isArray(itemIDs) ? itemIDs : [];
  if (ids.length === 0) return { success: true };
  const industry = require(path.join(__dirname, "../industry/industryRuntimeState"));
  let removed = true;
  for (const itemID of ids) {
    try {
      if (!industry.removeBlueprintState(itemID)) removed = false;
    } catch (error) {
      removed = false;
    }
  }
  return removed
    ? { success: true }
    : { success: false, errorMsg: "SALVAGE_BLUEPRINT_ROLLBACK_FAILED" };
}

function callSalvageMutationSafely(executor, fallbackErrorMsg) {
  try {
    return executor();
  } catch (error) {
    return {
      success: false,
      errorMsg:
        String(error && error.message || "").trim() || fallbackErrorMsg,
    };
  }
}

function transferNativeWreckLootToContainer(wreckRecord, containerID, fallbackOwnerID = 0) {
  const wreckID = toPositiveInt(wreckRecord && wreckRecord.wreckID, 0);
  const changes = [];
  const contents = nativeNpcStore.listNativeWreckItemsForWreck(wreckID);
  const removedSourceRecords = [];
  const blueprintCopyItemIDs = [];
  const failure = (errorMsg) => ({
    success: false,
    errorMsg,
    changes,
    removedSourceRecords,
    blueprintCopyItemIDs,
  });

  for (const itemRecord of contents) {
    const singleton = nativeWreckSingleton(itemRecord);
    const quantity = singleton
      ? 1
      : Math.max(1, toPositiveInt(itemRecord && itemRecord.quantity, 1));
    const ownerID = toPositiveInt(
      (itemRecord && itemRecord.ownerID) || fallbackOwnerID,
      0,
    );
    const itemType = resolveItemByTypeID(
      toPositiveInt(itemRecord && itemRecord.typeID, 0),
    ) || {
      typeID: toPositiveInt(itemRecord && itemRecord.typeID, 0),
      name: String(itemRecord && itemRecord.itemName || "Item"),
    };
    let blueprintState = null;
    if (singleton === 2) {
      try {
        blueprintState = resolveWreckBlueprintCopyState(itemRecord, itemType);
      } catch (error) {
        return failure(error && error.code || "INVALID_BLUEPRINT_RUNS");
      }
    }
    const grantResult = callSalvageMutationSafely(
      () => grantItemsToOwnerLocation(
        ownerID,
        containerID,
        ITEM_FLAGS.HANGAR,
        [{
          itemType,
          quantity,
          options: {
            singleton,
            itemName: String(itemRecord && itemRecord.itemName || itemType.name || "Item"),
            customInfo: String(itemRecord && itemRecord.customInfo || ""),
            moduleState: itemRecord && itemRecord.moduleState
              ? cloneValue(itemRecord.moduleState)
              : undefined,
          },
        }],
      ),
      "LOOT_TRANSFER_FAILED",
    );
    if (!grantResult.success || !grantResult.data) {
      return failure(grantResult.errorMsg || "LOOT_TRANSFER_FAILED");
    }
    changes.push(...(grantResult.data.changes || []));
    if (blueprintState) {
      const copies = (grantResult.data.items || []).filter(
        (item) => Number(item && item.singleton) === 2,
      );
      blueprintCopyItemIDs.push(...copies.map((item) => item.itemID));
      const stateResult = callSalvageMutationSafely(
        () => ensureGrantedBlueprintCopyState(copies, blueprintState),
        "BLUEPRINT_COPY_STATE_FAILED",
      );
      if (!stateResult || stateResult.success !== true) {
        return failure(stateResult && stateResult.errorMsg || "BLUEPRINT_COPY_STATE_FAILED");
      }
    }
  }

  // Do not retire any native source until every destination grant succeeded.
  // A later source-row failure can then restore only the already removed rows
  // while the inventory grant changes are compensated as one CAS transaction.
  for (const itemRecord of contents) {
    const removeResult = callSalvageMutationSafely(
      () => nativeNpcStore.removeNativeWreckItem(
        toPositiveInt(itemRecord && itemRecord.wreckItemID, 0),
      ),
      "LOOT_TRANSFER_FAILED",
    );
    if (!removeResult || removeResult.success !== true) {
      return failure(removeResult && removeResult.errorMsg || "LOOT_TRANSFER_FAILED");
    }
    removedSourceRecords.push(cloneValue(itemRecord));
  }

  return {
    success: true,
    changes,
    removedSourceRecords,
    blueprintCopyItemIDs,
  };
}

module.exports = {
  removeSalvagedBlueprintCopyStates,
  transferNativeWreckLootToContainer,
};
