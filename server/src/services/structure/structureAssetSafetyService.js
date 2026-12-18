"use strict";

const path = require("path");

const BaseService = require(path.join(__dirname, "../baseService"));
const log = require(path.join(__dirname, "../../utils/logger"));
const { throwWrappedUserError } = require(path.join(__dirname, "../../common/machoErrors"));
const {
  notifyAssetSafetyCreated,
} = require(path.join(__dirname, "./structureAssetSafetyNotifications"));
const {
  buildDict,
  buildFiletimeLong,
  buildKeyVal,
  buildList,
  unwrapMarshalValue,
} = require(path.join(__dirname, "../_shared/serviceHelpers"));
const {
  buildCachedMethodCallResult,
} = require(path.join(__dirname, "../cache/objectCacheRuntime"));
const assetSafetyState = require(path.join(
  __dirname,
  "./structureAssetSafetyState",
));
const structureState = require(path.join(
  __dirname,
  "./structureState",
));
const {
  hasStaffAccountRole,
} = require(path.join(__dirname, "../account/accountRoleProfiles"));

function buildEmptyList() {
  return {
    type: "list",
    items: [],
  };
}

function normalizeWrapIds(args) {
  // AssetSafetySvc.GetWrapNames forwards a Python list. Decode its marshal
  // descriptor before choosing the array form, or it becomes a list dict key.
  const wrapIDs = unwrapMarshalValue(Array.isArray(args) && args.length > 0 ? args[0] : []);
  return Array.isArray(wrapIDs) ? wrapIDs : [wrapIDs];
}

function throwAssetSafetyFailure(errorMsg, fallbackMessage) {
  const normalized = String(errorMsg || "").trim();
  if (normalized === "NO_ITEMS_TO_MOVE") {
    throwWrappedUserError("NoItemsToPutInAssetSafety");
  }

  const messageByError = {
    STRUCTURE_NOT_FOUND: "That structure is not available for asset safety.",
    SOLAR_SYSTEM_MISMATCH: "That structure is not in the requested solar system.",
    ASSET_SAFETY_DISABLED: "Asset safety is disabled in this solar system.",
    WRAP_NOT_FOUND: "That asset safety wrap could not be found.",
    WRAP_ALREADY_DELIVERED: "That asset safety wrap has already been delivered.",
    WRAP_ACCESS_DENIED: "You do not have access to that asset safety wrap.",
    CORPORATION_SAFETY_DIVISION_UNKNOWN: "A corporation item has an unsupported asset safety division; nothing was collected.",
    CORPORATION_SAFETY_ORIGIN_UNPROVEN: "This corporation wrap needs its original division custody records before delivery.",
    WRAP_NOT_READY: "That asset safety wrap is not ready for manual delivery yet.",
    DESTINATION_NOT_FOUND: "The requested asset safety destination could not be found.",
    INVALID_DESTINATION_STRUCTURE: "The requested structure cannot receive this asset safety wrap.",
    INVALID_DESTINATION_STATION: "The requested station cannot receive this asset safety wrap.",
    DESTINATION_ACCESS_DENIED: "You do not have access to deliver asset safety to that structure.",
  };

  throwWrappedUserError("CustomNotify", {
    notify: messageByError[normalized] ||
      fallbackMessage ||
      "The asset safety request could not be completed.",
  });
}

function extractDestinationID(kwargs) {
  const unwrapped = unwrapMarshalValue(kwargs);
  if (!unwrapped || typeof unwrapped !== "object" || Array.isArray(unwrapped)) {
    return null;
  }
  return unwrapped.destinationID;
}

function buildStationInfoPayload(info) {
  if (!info || typeof info !== "object") {
    return null;
  }

  return buildKeyVal([
    ["itemID", Number(info.itemID) || 0],
    ["typeID", Number(info.typeID) || 0],
    ["solarSystemID", Number(info.solarSystemID) || 0],
    ["itemName", String(info.itemName || `Station ${Number(info.itemID) || 0}`)],
  ]);
}

function buildWrapPayload(wrap) {
  return buildKeyVal([
    ["solarSystemID", Number(wrap.solarSystemID) || 0],
    ["assetWrapID", Number(wrap.assetWrapID) || 0],
    ["wrapName", String(wrap.wrapName || `Asset Safety Wrap ${wrap.assetWrapID}`)],
    ["ejectTime", buildFiletimeLong(structureState.toFileTimeLongFromMs(wrap.ejectTimeMs))],
    // Client 24.02 (assetSafetyEntry.py) reads these keys; 24.01 read the "...Const"
    // and "nearestNPCStationInfo" names.
    ["daysUntilCanDeliver", Number(wrap.daysUntilCanDeliverConst) || assetSafetyState.DAYS_UNTIL_CAN_DELIVER],
    ["daysUntilAutoMove", Number(wrap.daysUntilAutoMoveConst) || assetSafetyState.DAYS_UNTIL_AUTO_MOVE],
    ["defaultDestinationInfo", buildStationInfoPayload(wrap.nearestNPCStationInfo)],
    ["structureTypeID", assetSafetyState.getWrapStructureTypeID(wrap)],
  ]);
}

class StructureAssetSafetyService extends BaseService {
  constructor() {
    super("structureAssetSafety");
    assetSafetyState.recoverPendingAssetSafetyWraps();
  }

  Handle_GetItemsInSafetyForCharacter(args, session) {
    const wraps = assetSafetyState.listWrapsForOwner(
      "char",
      session && (session.characterID || session.charid || session.userid),
    );
    log.debug(`[StructureAssetSafety] GetItemsInSafetyForCharacter count=${wraps.length}`);
    return buildList(wraps.map((wrap) => buildWrapPayload(wrap)));
  }

  Handle_GetItemsInSafetyForCorp(args, session) {
    if (!assetSafetyState.sessionCanManageCorporationSafety(session)) {
      throwAssetSafetyFailure("WRAP_ACCESS_DENIED");
    }
    const wraps = assetSafetyState.listWrapsForOwner(
      "corp",
      session && (session.corporationID || session.corpid),
    );
    log.debug(`[StructureAssetSafety] GetItemsInSafetyForCorp count=${wraps.length}`);
    return buildCachedMethodCallResult(
      buildList(wraps.map((wrap) => buildWrapPayload(wrap))),
      {
        serviceName: "structureAssetSafety",
        method: "GetItemsInSafetyForCorp",
        args: [],
        versionCheck: "1 minute",
      },
    );
  }

  Handle_GetWrapNames(args, session) {
    const wrapIDs = normalizeWrapIds(args);
    log.debug(`[StructureAssetSafety] GetWrapNames count=${wrapIDs.length}`);
    // A name lookup must not run the asset-safety tick (auto-delivery), once
    // per requested ID; names do not change when a wrap is delivered.
    return buildDict(
      wrapIDs.map((wrapID) => {
        const wrap = assetSafetyState.getWrapByID(wrapID, { refresh: false });
        return [Number(wrapID) || wrapID,
          wrap && assetSafetyState.sessionCanManageWrap(session, wrap) ? wrap.wrapName : null];
      }),
    );
  }

  // Client 24.02 (assetSafetyDeliverWindow.ReloadContent) calls
  // GetStructuresICanDeliverTo(solarSystemID, structureTypeID) and takes one
  // list of rows with itemID, typeID and solarSystemID (it adds the names). The
  // 24.01 reply was the pair (structures, nearest NPC station); the nearest
  // station now comes from the wrap's defaultDestinationInfo. The list spans
  // every valid delivery system: the wrap's own, plus Zarzakh for an
  // Insurgency FOB (structures/commonUtil.py GetValidDeliverySystems).
  Handle_GetStructuresICanDeliverTo(args, session) {
    const solarSystemID = Array.isArray(args) && args.length > 0 ? args[0] : null;
    const structureTypeID = Array.isArray(args) && args.length > 1 ? args[1] : 0;
    const targets = assetSafetyState.getDeliveryTargetsForSession(session, solarSystemID, structureTypeID);
    const activeWraps = [
      ...assetSafetyState.listWrapsForOwner(
        "char",
        session && (session.characterID || session.charid || session.userid),
        { refresh: false },
      ),
      ...(assetSafetyState.sessionCanManageCorporationSafety(session) ? assetSafetyState.listWrapsForOwner(
        "corp",
        session && (session.corporationID || session.corpid),
        { refresh: false },
      ) : []),
    ].filter((wrap) => Number(wrap.solarSystemID) === Number(solarSystemID));
    log.debug(
      `[StructureAssetSafety] GetStructuresICanDeliverTo solarSystem=${String(solarSystemID)} structureType=${String(structureTypeID)}`,
    );
    if (activeWraps.length === 0) {
      return buildEmptyList();
    }
    return buildList(
      [...targets.structures, ...targets.stations].map(buildStationInfoPayload),
    );
  }

  // New in 24.02 (assetSafetySvc.MoveItemsInStructureToAssetSafety*): asked when
  // more than one delivery system is valid (an Insurgency FOB) to name the system
  // the items are delivered to by default after 20 days. The client reads
  // defaultDestination['solarSystemID'].
  Handle_GetDefaultAssetSafetyDestination(args) {
    const solarSystemID = Array.isArray(args) && args.length > 0 ? args[0] : null;
    const structureTypeID = Array.isArray(args) && args.length > 1 ? args[1] : null;
    const info = assetSafetyState.getDefaultDeliveryStation(solarSystemID, structureTypeID);
    log.debug(
      `[StructureAssetSafety] GetDefaultAssetSafetyDestination solarSystem=${String(solarSystemID)}`,
    );
    return info
      ? buildStationInfoPayload(info)
      : buildKeyVal([
        ["itemID", 0],
        ["typeID", 0],
        ["solarSystemID", Number(solarSystemID) || 0],
        ["itemName", ""],
      ]);
  }

  Handle_MovePersonalAssetsToSafety(args, session) {
    const solarSystemID = Array.isArray(args) && args.length > 0 ? args[0] : null;
    const structureID = Array.isArray(args) && args.length > 1 ? args[1] : null;
    log.debug(
      `[StructureAssetSafety] MovePersonalAssetsToSafety solarSystem=${String(solarSystemID)} structure=${String(structureID)}`,
    );
    const result = assetSafetyState.movePersonalAssetsToSafety(session, solarSystemID, structureID);
    if (!result.success) {
      throwAssetSafetyFailure(result.errorMsg);
    }
    if (!result.data || !result.data.createdWrap) {
      throwAssetSafetyFailure("NO_ITEMS_TO_MOVE");
    }
    notifyAssetSafetyCreated(session, result.data.createdWrap);
    return null;
  }

  Handle_MoveCorpAssetsToSafety(args, session) {
    const solarSystemID = Array.isArray(args) && args.length > 0 ? args[0] : null;
    const structureID = Array.isArray(args) && args.length > 1 ? args[1] : null;
    log.debug(
      `[StructureAssetSafety] MoveCorpAssetsToSafety solarSystem=${String(solarSystemID)} structure=${String(structureID)}`,
    );
    const result = assetSafetyState.moveCorporationAssetsToSafety(session, solarSystemID, structureID);
    if (!result.success) {
      throwAssetSafetyFailure(result.errorMsg);
    }
    if (!result.data || !result.data.createdWrap) {
      throwAssetSafetyFailure("NO_ITEMS_TO_MOVE");
    }
    notifyAssetSafetyCreated(session, result.data.createdWrap);
    return null;
  }

  Handle_MoveSafetyWrapToStructure(args, session, kwargs) {
    const assetWrapID = Array.isArray(args) && args.length > 0 ? args[0] : null;
    const solarSystemID = Array.isArray(args) && args.length > 1 ? args[1] : null;
    const destinationID = extractDestinationID(kwargs);
    log.debug(
      `[StructureAssetSafety] MoveSafetyWrapToStructure wrap=${String(assetWrapID)} solarSystem=${String(solarSystemID)} destination=${String(destinationID)}`,
    );
    const result = assetSafetyState.deliverWrapToDestination(assetWrapID, destinationID, {
      session,
    });
    if (!result.success) {
      throwAssetSafetyFailure(result.errorMsg);
    }
    return null;
  }

  Handle_MoveEjectTimeGM(args, session) {
    const assetWrapID = Array.isArray(args) && args.length > 0 ? args[0] : null;
    const days = Array.isArray(args) && args.length > 1 ? args[1] : null;
    // A GM verb: it moves the eject time of any wrap, whoever owns it. A staff
    // or GM account passes; an account saved with isGM:false is refused and
    // the wrap is left alone.
    if (!hasStaffAccountRole(session)) {
      log.warn(
        `[StructureAssetSafety] MoveEjectTimeGM refused: char=${Number(session && session.characterID) || 0} ` +
        "has no staff role",
      );
      return null;
    }
    log.debug(
      `[StructureAssetSafety] MoveEjectTimeGM wrap=${String(assetWrapID)} days=${String(days)}`,
    );
    assetSafetyState.shiftWrapEjectTimeGM(assetWrapID, days);
    return null;
  }
}

module.exports = StructureAssetSafetyService;
