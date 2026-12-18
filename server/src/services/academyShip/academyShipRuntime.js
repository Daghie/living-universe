"use strict";

/**
 * Borrowing and returning an AIR Academy ship.
 *
 * Client-defined (academyships/client/repository.py, ui/fitting_preview_tab.py,
 * ui/controller.py, common/*):
 *   - One ship on loan at a time ("BorrowedShips numOnLoan numTotal=1"). The
 *     "AcademyShipAlreadyActive" dialog asks before a second borrow, so a new
 *     borrow replaces the ship on loan.
 *   - The borrow is one of the 13 offers, named by its fitting ID; the ship is
 *     fitted from that fitting (evefitting/ship_fitter.py: modules by auto-fit,
 *     cargo, then onlining when shouldOnlineModules is set).
 *   - borrow_academy_ship answers truthy when accepted and falsy (or raises) when
 *     refused, which the client shows as "request_refused". An accepted request
 *     ends in OnAcademyShipBorrowed(new_ship_id, new_ship_type_id) or
 *     OnAcademyShipBorrowFailed(error_key); a return ends in OnAcademyShipReturned
 *     or, with nothing to return, OnAcademyShipBorrowFailed("no_ship_to_return").
 *   - The borrow is for a pilot docked in a station in Exordium
 *     (repository.can_borrow_here, NotDockedInAcademyStationError). The ship is
 *     looked up in starter-space stations only (the QA tool "No starter-space
 *     stations resolve" makes borrow and return fail with grant_failed and the
 *     state unreadable), and a half-fitted ship is junked before boarding and the
 *     borrow fails with grant_failed (QA "incomplete fitting").
 *   - Requests are spaced by REQUEST_COOLDOWN_SECONDS (2.0).
 *   - The ship is boarded as part of the borrow (the button reads "Board" and the
 *     client arms the first-boarding moment before it asks).
 *
 * Needs a TQ check (the client does not define these): who may borrow and any
 * limit beyond one ship; that the borrowed ship is stored per character and not
 * per account; what becomes of the old ship's contents on a replace or return
 * (here: anything that is not an academy item goes to the hangar of the station
 * the ship is in, academy items are removed, as the server events
 * eve.academy.ships.events.Borrowed / Returned with returned_items and
 * removed_items suggest); whether a ship in space or in a station outside
 * Exordium is found; the insurance a fitting may carry (the 13 offers carry
 * none). The state needs no store of its own: it is the character's academy
 * hulls in Exordium stations.
 */

const path = require("path");

const config = require(path.join(__dirname, "../../config"));
const log = require(path.join(__dirname, "../../utils/logger"));
const {
  BORROW_ERROR,
  isAcademyType,
  isAcademyShipType,
  REGION_EXORDIUM,
} = require("./academyShipRules");
const {
  getAcademyOfferByFittingID,
  getAcademyOfferByShipTypeID,
} = require("./academyShipData");

const SHIP_CATEGORY_ID = 6;
const DRONE_CATEGORY_ID = 18;
const MODULE_CATEGORY_ID = 7;
// academyships/common/const.py REQUEST_COOLDOWN_SECONDS
const REQUEST_COOLDOWN_MS = 2000;

const lastRequestAtMs = new Map();
const qaOverrides = new Map();

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

// Required here, not at load: these modules reach most of the server.
function itemStore() {
  return require(path.join(__dirname, "../inventory/itemStore"));
}
function characterState() {
  return require(path.join(__dirname, "../character/characterState"));
}
function liveFittingState() {
  return require(path.join(__dirname, "../fitting/liveFittingState"));
}
function typeRegistry() {
  return require(path.join(__dirname, "../inventory/itemTypeRegistry"));
}
function worldData() {
  return require(path.join(__dirname, "../../space/worldData"));
}
function structureLocation() {
  return require(path.join(__dirname, "../structure/structureLocation"));
}

function isFeatureEnabled() {
  return config.academyShipsEnabled === true;
}

function getSessionCharacterID(session) {
  return toInt(session && (session.characterID || session.charid), 0);
}

function getQaOverrides(characterID) {
  return qaOverrides.get(toInt(characterID, 0)) || { forceIncompleteFitting: false, forceNoStarterStations: false };
}

function setQaOverride(characterID, name, value) {
  const current = getQaOverrides(characterID);
  qaOverrides.set(toInt(characterID, 0), { ...current, [name]: value === true });
}

function clearAcademyShipRuntimeState() {
  lastRequestAtMs.clear();
  qaOverrides.clear();
}

// A request inside the cooldown is refused. A clock that has gone backwards
// (a changed system time) does not hold a pilot out.
function consumeRequestCooldown(characterID, nowMs) {
  const last = lastRequestAtMs.get(characterID);
  if (last !== undefined && nowMs >= last && nowMs - last < REQUEST_COOLDOWN_MS) {
    return false;
  }
  lastRequestAtMs.set(characterID, nowMs);
  return true;
}

function getStationRegionID(stationID) {
  const station = worldData().getStationByID(stationID);
  if (!station) {
    return 0;
  }
  if (toInt(station.regionID, 0) > 0) {
    return toInt(station.regionID, 0);
  }
  const system = worldData().getSolarSystemByID(station.solarSystemID);
  return toInt(system && system.regionID, 0);
}

// repository.can_borrow_here: docked in a station whose region is Exordium.
function getBorrowStationID(session) {
  const location = structureLocation();
  if (location.getSessionStructureID(session) > 0) {
    return 0;
  }
  const stationID = location.getSessionStationID(session);
  return stationID > 0 && getStationRegionID(stationID) === REGION_EXORDIUM ? stationID : 0;
}

// The character's academy hulls in a starter-space station, newest first.
function findBorrowedShips(characterID) {
  const ships = itemStore().getCharacterShipItems(characterID)
    .filter((ship) => isAcademyShipType(ship.typeID))
    .filter((ship) => toInt(ship.flagID, 0) === itemStore().ITEM_FLAGS.HANGAR)
    .filter((ship) => getStationRegionID(toInt(ship.locationID, 0)) === REGION_EXORDIUM);
  return ships.sort((left, right) => toInt(right.itemID, 0) - toInt(left.itemID, 0));
}

/**
 * academyships.common.types.AcademyShipState, as plain fields. Throws when the
 * lookup is forced to fail, which the client reads as a failed state fetch.
 */
function getAcademyShipState(characterID) {
  if (getQaOverrides(characterID).forceNoStarterStations) {
    throw new Error("QA: no starter-space stations resolve");
  }
  const [ship] = findBorrowedShips(characterID);
  if (!ship) {
    return { current_ship_id: null, current_ship_type_id: null, current_fitting_id: null, location_id: null };
  }
  const offer = getAcademyOfferByShipTypeID(ship.typeID);
  return {
    current_ship_id: toInt(ship.itemID, 0),
    current_ship_type_id: toInt(ship.typeID, 0),
    current_fitting_id: offer ? offer.fittingID : null,
    location_id: toInt(ship.locationID, 0),
  };
}

function syncChanges(session, changes) {
  if (!session || typeof session.sendNotification !== "function") {
    return;
  }
  const { syncInventoryItemForSession } = characterState();
  const { buildRemovedItemNotificationState } = itemStore();
  for (const change of Array.isArray(changes) ? changes : []) {
    if (!change) {
      continue;
    }
    if (change.removed === true && change.previousData) {
      const removedState = buildRemovedItemNotificationState(change.previousData);
      if (removedState) {
        syncInventoryItemForSession(session, removedState, change.previousData, { emitCfgLocation: true });
      }
      continue;
    }
    if (change.item) {
      syncInventoryItemForSession(
        session,
        change.item,
        change.previousData || change.previousState || {},
        { emitCfgLocation: true },
      );
    }
  }
}

function notify(session, name, args) {
  if (session && typeof session.sendNotification === "function") {
    session.sendNotification(name, "charid", args);
  }
}

/**
 * evefitting/ship_fitter.py ShipFitter.apply_fitting for one offer: modules by
 * auto-fit (a module moved into a slot comes up online, as on Tranquility),
 * drones into the drone bay, then the cargo. Nothing is validated against the
 * pilot: an academy type asks for no skill, and the fits are CCP's.
 */
function fitOffer(characterID, stationID, ship, offer) {
  const store = itemStore();
  const fittingState = liveFittingState();
  const registry = typeRegistry();
  const issues = [];
  const changes = [];

  const grantToShip = (typeID, flagID, quantity) => {
    const type = registry.resolveItemByTypeID(typeID);
    if (!type) {
      issues.push({ typeID, errorMsg: "ITEM_TYPE_NOT_FOUND" });
      return null;
    }
    const result = store.grantItemToCharacterLocation(characterID, ship.itemID, flagID, type, quantity);
    if (!result.success) {
      issues.push({ typeID, errorMsg: result.errorMsg || "GRANT_FAILED" });
      return null;
    }
    changes.push(...((result.data && result.data.changes) || []));
    return result;
  };

  for (const entry of offer.modules) {
    const type = registry.resolveItemByTypeID(entry.typeID);
    if (!type) {
      issues.push({ typeID: entry.typeID, errorMsg: "ITEM_TYPE_NOT_FOUND" });
      continue;
    }
    if (toInt(type.categoryID, 0) === DRONE_CATEGORY_ID) {
      grantToShip(entry.typeID, store.ITEM_FLAGS.DRONE_BAY, entry.amount);
      continue;
    }
    if (toInt(type.categoryID, 0) !== MODULE_CATEGORY_ID) {
      issues.push({ typeID: entry.typeID, errorMsg: "NOT_A_MODULE_OR_DRONE" });
      continue;
    }
    for (let count = 0; count < entry.amount; count += 1) {
      const fittedItems = fittingState.getFittedModuleItems(characterID, ship.itemID);
      const flagID = toInt(fittingState.selectAutoFitFlagForType(ship, fittedItems, entry.typeID), 0);
      if (flagID <= 0) {
        issues.push({ typeID: entry.typeID, errorMsg: "NO_SLOT_AVAILABLE" });
        break;
      }
      const granted = store.grantItemToCharacterLocation(
        characterID,
        stationID,
        store.ITEM_FLAGS.HANGAR,
        type,
        1,
      );
      const grantedItem = granted.success && granted.data && Array.isArray(granted.data.items)
        ? granted.data.items[0]
        : null;
      if (!grantedItem) {
        issues.push({ typeID: entry.typeID, errorMsg: granted.errorMsg || "GRANT_FAILED" });
        break;
      }
      changes.push(...((granted.data && granted.data.changes) || []));
      const moved = store.moveItemToLocation(grantedItem.itemID, ship.itemID, flagID);
      if (!moved.success) {
        issues.push({ typeID: entry.typeID, errorMsg: moved.errorMsg || "FIT_MOVE_FAILED" });
        break;
      }
      changes.push(...((moved.data && moved.data.changes) || []));
    }
  }

  for (const entry of offer.cargo) {
    grantToShip(entry.typeID, store.ITEM_FLAGS.CARGO_HOLD, entry.amount);
  }

  return { issues, changes };
}

// Every module, drone and cargo line of the offer is in the ship.
function isFittingComplete(ship, offer) {
  const store = itemStore();
  const contents = store.listContainerItems(null, ship.itemID, null);
  const have = (typeID, predicate) => contents
    .filter((item) => toInt(item.typeID, 0) === typeID && predicate(item))
    .reduce((sum, item) => sum + Math.max(1, toInt(item.stacksize ?? item.quantity, 1)), 0);
  const registry = typeRegistry();
  for (const entry of offer.modules) {
    const type = registry.resolveItemByTypeID(entry.typeID);
    const isDrone = toInt(type && type.categoryID, 0) === DRONE_CATEGORY_ID;
    const count = have(entry.typeID, (item) => isDrone
      ? toInt(item.flagID, 0) === store.ITEM_FLAGS.DRONE_BAY
      : liveFittingState().isShipFittingFlag(item.flagID));
    if (count < entry.amount) {
      return false;
    }
  }
  for (const entry of offer.cargo) {
    if (have(entry.typeID, (item) => toInt(item.flagID, 0) === store.ITEM_FLAGS.CARGO_HOLD) < entry.amount) {
      return false;
    }
  }
  return true;
}

function junkShip(session, shipID) {
  const result = itemStore().removeInventoryItem(shipID, { removeContents: true });
  if (result.success) {
    syncChanges(session, (result.data && result.data.changes) || []);
  }
  return result;
}

/**
 * Remove one borrowed ship. Items in it that are not academy items go to the
 * hangar of the station it is in; academy items are removed with it. Returns
 * { removedItems, returnedItems } as item lists.
 */
function removeBorrowedShip(session, ship) {
  const store = itemStore();
  const stationID = toInt(ship.locationID, 0);
  const returnedItems = [];
  const removedItems = [];
  const contents = store.listContainerItems(null, ship.itemID, null);
  for (const item of contents) {
    if (isAcademyType(item.typeID)) {
      removedItems.push(item);
      continue;
    }
    const moved = store.moveItemToLocation(item.itemID, stationID, store.ITEM_FLAGS.HANGAR);
    if (moved.success) {
      returnedItems.push(item);
      syncChanges(session, (moved.data && moved.data.changes) || []);
    } else {
      log.warn(
        `[AcademyShip] could not return item ${item.itemID} (type ${item.typeID}) from ship ${ship.itemID}: ${moved.errorMsg}`,
      );
    }
  }
  const removed = store.removeInventoryItem(ship.itemID, { removeContents: true });
  if (!removed.success) {
    return { success: false, errorMsg: removed.errorMsg, removedItems: [], returnedItems };
  }
  removedItems.push({ itemID: ship.itemID, typeID: ship.typeID });
  syncChanges(session, (removed.data && removed.data.changes) || []);
  return { success: true, removedItems, returnedItems };
}

// A pilot docked in the ship that is leaving is put in a capsule first.
function leaveActiveShip(session, characterID, stationID) {
  const store = itemStore();
  const state = characterState();
  const capsule = store.ensureCapsuleForCharacter(characterID, stationID);
  if (!capsule.success || !capsule.data) {
    return false;
  }
  if (capsule.created === true) {
    state.syncInventoryItemForSession(
      session,
      capsule.data,
      { locationID: 0, flagID: 0, quantity: 0, singleton: 0, stacksize: 0 },
      { emitCfgLocation: true },
    );
  }
  const activated = state.activateShipForSession(session, capsule.data.itemID, {
    emitNotifications: true,
    logSelection: false,
  });
  return activated.success === true;
}

/**
 * borrow_academy_ship(fitting_id). Returns { accepted } and, when accepted, the
 * outcome the caller reports with a notification.
 */
function borrowAcademyShip(session, fittingID, options = {}) {
  const characterID = getSessionCharacterID(session);
  const nowMs = toInt(options.nowMs, Date.now());
  if (!isFeatureEnabled() || characterID <= 0) {
    return { accepted: false, reason: "FEATURE_DISABLED" };
  }
  const offer = getAcademyOfferByFittingID(fittingID);
  if (!offer) {
    return { accepted: false, reason: "INVALID_OFFER" };
  }
  const stationID = getBorrowStationID(session);
  if (stationID <= 0) {
    return { accepted: false, reason: "NOT_DOCKED_IN_ACADEMY_STATION" };
  }
  if (!consumeRequestCooldown(characterID, nowMs)) {
    return { accepted: false, reason: "COOLDOWN" };
  }

  const qa = getQaOverrides(characterID);
  const fail = (errorKey, reason) => ({ accepted: true, ok: false, errorKey, reason });
  if (qa.forceNoStarterStations) {
    return fail(BORROW_ERROR.GRANT_FAILED, "NO_STARTER_STATIONS");
  }

  const store = itemStore();
  const state = characterState();
  const hullType = typeRegistry().resolveItemByTypeID(offer.shipTypeID);
  if (!hullType || toInt(hullType.categoryID, 0) !== SHIP_CATEGORY_ID) {
    return fail(BORROW_ERROR.GRANT_FAILED, "HULL_TYPE_NOT_FOUND");
  }

  const previousShips = findBorrowedShips(characterID);
  const granted = store.grantItemToCharacterLocation(
    characterID,
    stationID,
    store.ITEM_FLAGS.HANGAR,
    hullType,
    1,
    { singleton: 1 },
  );
  const ship = granted.success && granted.data && Array.isArray(granted.data.items)
    ? granted.data.items[0]
    : null;
  if (!ship) {
    return fail(BORROW_ERROR.GRANT_FAILED, granted.errorMsg || "GRANT_FAILED");
  }
  syncChanges(session, (granted.data && granted.data.changes) || []);

  const fitted = fitOffer(characterID, stationID, ship, offer);
  const complete = fitted.issues.length === 0 &&
    !qa.forceIncompleteFitting &&
    isFittingComplete(ship, offer);
  if (!complete) {
    log.warn(
      `[AcademyShip] fitting ${offer.fittingID} for char=${characterID} is incomplete: ${JSON.stringify(fitted.issues)}`,
    );
    junkShip(session, ship.itemID);
    return fail(BORROW_ERROR.GRANT_FAILED, "INCOMPLETE_FITTING");
  }

  const boarded = state.activateShipForSession(session, ship.itemID, {
    emitNotifications: true,
    logSelection: true,
  });
  if (!boarded.success) {
    log.warn(`[AcademyShip] could not board ship ${ship.itemID} for char=${characterID}: ${boarded.errorMsg}`);
    junkShip(session, ship.itemID);
    return fail(BORROW_ERROR.GRANT_FAILED, boarded.errorMsg || "BOARD_FAILED");
  }

  // One ship on loan: the ship it replaces goes back, now that it is not the
  // active ship.
  const returned = [];
  for (const previous of previousShips) {
    const result = removeBorrowedShip(session, previous);
    returned.push({ shipID: previous.itemID, ...result });
  }

  return {
    accepted: true,
    ok: true,
    shipID: toInt(ship.itemID, 0),
    shipTypeID: toInt(ship.typeID, 0),
    fittingID: offer.fittingID,
    returned,
  };
}

/**
 * return_academy_ship(). Removes every borrowed ship the lookup finds. Returns
 * { accepted, ok, errorKey }.
 */
function returnAcademyShip(session, options = {}) {
  const characterID = getSessionCharacterID(session);
  const nowMs = toInt(options.nowMs, Date.now());
  if (!isFeatureEnabled() || characterID <= 0) {
    return { accepted: false, reason: "FEATURE_DISABLED" };
  }
  if (!consumeRequestCooldown(characterID, nowMs)) {
    return { accepted: false, reason: "COOLDOWN" };
  }
  if (getQaOverrides(characterID).forceNoStarterStations) {
    return { accepted: true, ok: false, errorKey: BORROW_ERROR.GRANT_FAILED, reason: "NO_STARTER_STATIONS" };
  }
  return { accepted: true, ...removeAllBorrowedShips(session, characterID) };
}

function removeAllBorrowedShips(session, characterID) {
  const ships = findBorrowedShips(characterID);
  if (ships.length === 0) {
    return { ok: false, errorKey: BORROW_ERROR.NO_SHIP_TO_RETURN, returned: [] };
  }
  const activeShipID = toInt(
    session && (session.shipID || session.shipid || session.activeShipID),
    0,
  );
  const returned = [];
  for (const ship of ships) {
    const docked = structureLocation().isStationDockedSession(session) &&
      toInt(structureLocation().getSessionStationID(session), 0) === toInt(ship.locationID, 0);
    if (toInt(ship.itemID, 0) === activeShipID) {
      if (!docked || !leaveActiveShip(session, characterID, toInt(ship.locationID, 0))) {
        return { ok: false, errorKey: BORROW_ERROR.GRANT_FAILED, returned };
      }
    }
    const result = removeBorrowedShip(session, ship);
    if (!result.success) {
      return { ok: false, errorKey: BORROW_ERROR.GRANT_FAILED, returned };
    }
    returned.push({ shipID: ship.itemID, ...result });
  }
  return { ok: true, returned };
}

/**
 * qa_remove_academy_ships: reset to never-borrowed. The same removal, without
 * the cooldown and without a notification of its own.
 */
function removeBorrowedShipsForQa(session) {
  const characterID = getSessionCharacterID(session);
  return removeAllBorrowedShips(session, characterID);
}

module.exports = {
  REQUEST_COOLDOWN_MS,
  borrowAcademyShip,
  clearAcademyShipRuntimeState,
  findBorrowedShips,
  getAcademyShipState,
  getBorrowStationID,
  isFeatureEnabled,
  notify,
  removeBorrowedShipsForQa,
  returnAcademyShip,
  setQaOverride,
};
