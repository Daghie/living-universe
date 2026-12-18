"use strict";

// A player corporation's home station and its corp hangar. Home is the stock
// HQ (corporation.stationID, moved by MoveCorpHQHere). Home works only with a
// corp office there, because the office is the corp hangar: members keep their
// hulls at home, and the corp issues real hulls from the hangar's divisions.
//
// Corp hangar items are ownerID = corporation, locationID = office.officeID,
// flag 115-121 (divisions 1-7). An issued hull leaves the hangar for the home
// station's hangar flag, still owned by the corporation, so no player hangar
// lists it and the corp can take it back.

const CORP_HANGAR_FLAGS = Object.freeze([115, 116, 117, 118, 119, 120, 121]);
const ISSUED_HULL_FLAG = 4;
const SHIP_CATEGORY_ID = 6;
// Released deposit receipts are retired in one batch this long after the first.
const RECEIPT_RELEASE_DELAY_MS = 1000;

// A keyed drop refused while its record could not be read: ambiguous, retry
// with the same key (the refusal itself is in `cause`).
const DROP_RECORD_UNREADABLE = "PLAYER_CORP_DROP_RECORD_UNREADABLE";
// The store's answers for a drop record that is not there.
const DROP_RECORD_MISSING = new Set(["ENTRY_NOT_FOUND", "NOT_FOUND", "TABLE_NOT_FOUND"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createCorpHome(deps = {}) {
  const {
    getCorporationRecord,
    getStationByID,
    getCorporationOffices,
    itemStore,
  } = deps;
  for (const [name, value] of Object.entries({ getCorporationRecord, getStationByID, getCorporationOffices, itemStore })) {
    if (!value) throw new TypeError(`createCorpHome requires ${name}`);
  }
  const typeName = typeof deps.typeName === "function" ? deps.typeName : () => null;
  const fanOfficeChanges = typeof deps.fanOfficeChanges === "function" ? deps.fanOfficeChanges : null;
  // eve.js's itemCustody (services/inventory/itemCustody), for wreck loot.
  const itemCustody = deps.itemCustody || null;
  const log = deps.log || null;
  // X1-d (port 261126.2, bounded game-thread fences; R33: SCOPED to the ore buyback): (-> ms) the shared #430 wait budget for the items fence of a keyed GRANT into an office,
  // used ONLY when the drop request says boundedFence: true (playerCorpPrograms.stockBuyback); every other dropToHangar caller keeps the full fence. A pending answer
  // is ambiguous: the drop answers failure(ambiguous), the buyback 'retry's WITHOUT saving its stocked stage (never the refund branch), and the retry reaches grantBatch again
  // with the same receipt key (no double grant; a pending grant runs no move: the others loop is skipped on a fault).
  const syncWaitMs = typeof deps.syncWaitMs === "function" ? deps.syncWaitMs : () => undefined;
  const grantFenceOf = (request) => {
    if (!request || request.boundedFence !== true) return {};
    const ms = syncWaitMs();
    return Number.isFinite(ms) ? { syncWaitMs: ms, caller: "playerCorp.buyback" } : {};
  };
  // Operation centers (step 1): closestOffice(corpID, systemID). Without it
  // every deposit goes to the HQ office.
  const centers = deps.centers && typeof deps.centers.closestOffice === "function" ? deps.centers : null;
  // Offices already reported lost, so the warning is logged once.
  const lostOfficeWarned = new Set();

  function activeOfficeAt(corporationID, stationID) {
    if (!corporationID || !stationID) return null;
    const offices = getCorporationOffices(corporationID) || [];
    return offices.find((office) =>
      office && toPositiveInt(office.stationID, 0) === stationID && office.impounded !== true) || null;
  }

  // { corporationID, stationID, solarSystemID, stationName, office } or null
  // when the corporation has no HQ station. office is null without an active
  // office at the HQ.
  function resolve(corporationOrID) {
    const corporation = typeof corporationOrID === "object" && corporationOrID
      ? corporationOrID
      : getCorporationRecord(toPositiveInt(corporationOrID, 0));
    const corporationID = toPositiveInt(corporation && corporation.corporationID, 0);
    const stationID = toPositiveInt(corporation && corporation.stationID, 0);
    const station = stationID ? getStationByID(stationID) : null;
    if (!corporationID || !station) return null;
    const office = activeOfficeAt(corporationID, stationID);
    return {
      corporationID,
      stationID,
      solarSystemID: toPositiveInt(station.solarSystemID, 0),
      stationName: stationLabel(stationID, station),
      office: office
        ? { officeID: toPositiveInt(office.officeID, 0), stationID }
        : null,
    };
  }

  function stationLabel(stationID, station = stationID ? getStationByID(stationID) : null) {
    return String((station && (station.stationName || station.itemName)) || stationID || "");
  }

  // The office a deposit goes to: { officeID, stationID, stationName } or null.
  //   1. options.officeID, when it is still an active office of the corp (an
  //      office that was lost falls through; a warning is logged once).
  //   2. the corp's office closest to options.nearSystemID, when centers is wired.
  //   3. the HQ office.
  function officeFor(corporationID, options = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return null;
    const wanted = toPositiveInt(options && options.officeID, 0);
    if (wanted) {
      let found = null;
      try {
        found = (getCorporationOffices(corpID) || []).find((office) =>
          office && toPositiveInt(office.officeID, 0) === wanted && office.impounded !== true) || null;
      } catch (_) {
        found = null;
      }
      if (found) {
        const stationID = toPositiveInt(found.stationID, 0);
        return { officeID: wanted, stationID, stationName: stationLabel(stationID) };
      }
      const warnKey = `${corpID}:${wanted}`;
      if (log && !lostOfficeWarned.has(warnKey)) {
        lostOfficeWarned.add(warnKey);
        log.warn(`[PlayerCorpHome] office ${wanted} of corp ${corpID} is gone; using the closest or HQ office`);
      }
    }
    const nearSystemID = toPositiveInt(options && options.nearSystemID, 0);
    if (nearSystemID && centers) {
      let closest = null;
      try {
        closest = centers.closestOffice(corpID, nearSystemID);
      } catch (_) {
        closest = null;
      }
      const officeID = toPositiveInt(closest && closest.officeID, 0);
      if (officeID) {
        const stationID = toPositiveInt(closest.stationID, 0);
        return { officeID, stationID, stationName: stationLabel(stationID) };
      }
    }
    const home = resolve(corpID);
    return home && home.office
      ? { officeID: home.office.officeID, stationID: home.stationID, stationName: home.stationName }
      : null;
  }

  // The office a deposit request goes to: { corporationID, office } from
  // officeFor, or { error }. PLAYER_CORP_HOME_REQUIRED only when the corp has
  // no HQ and no office was found; PLAYER_CORP_OFFICE_REQUIRED otherwise.
  function target(request) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const office = officeFor(corporationID, { officeID: request.officeID, nearSystemID: request.nearSystemID });
    if (office) return { corporationID, office };
    return { corporationID, error: resolve(corporationID) ? "PLAYER_CORP_OFFICE_REQUIRED" : "PLAYER_CORP_HOME_REQUIRED" };
  }

  function describeHull(item) {
    const typeID = toPositiveInt(item.typeID, 0);
    return {
      itemID: toPositiveInt(item.itemID, 0),
      typeID,
      name: String(item.itemName || item.customInfo || typeName(typeID) || typeID),
      typeName: typeName(typeID) || null,
      division: toPositiveInt(item.flagID, 0) - 114,
      flagID: toPositiveInt(item.flagID, 0),
    };
  }

  function isHangarHull(item, corporationID, officeID) {
    return Boolean(item) &&
      toPositiveInt(item.ownerID, 0) === corporationID &&
      toPositiveInt(item.locationID, 0) === officeID &&
      CORP_HANGAR_FLAGS.includes(toPositiveInt(item.flagID, 0)) &&
      toPositiveInt(item.categoryID, 0) === SHIP_CATEGORY_ID &&
      Number(item.singleton) > 0;
  }

  // The assembled hulls in the home office's divisions, ready to issue.
  function listHangarHulls(corporationID) {
    const home = resolve(corporationID);
    if (!home || !home.office) return [];
    const officeID = home.office.officeID;
    return (itemStore.listOwnedItems(home.corporationID, {
      locationID: officeID,
      categoryID: SHIP_CATEGORY_ID,
    }) || [])
      .filter((item) => isHangarHull(item, home.corporationID, officeID))
      .map(describeHull)
      .sort((left, right) => left.flagID - right.flagID || left.itemID - right.itemID);
  }

  function fan(corporationID, changes) {
    if (!fanOfficeChanges || !Array.isArray(changes) || changes.length === 0) return;
    try {
      fanOfficeChanges(changes, { corporationID });
    } catch (error) {
      if (log) log.warn(`[PlayerCorpHome] office hangar notify failed corp=${corporationID}: ${error.message}`);
    }
  }

  // Takes a hull out of the home office's hangar into the home station's
  // hangar flag. Returns what the member's hangar records.
  function takeHull(corporationID, itemID) {
    const home = resolve(corporationID);
    if (!home) return { success: false, errorMsg: "PLAYER_CORP_HOME_REQUIRED" };
    if (!home.office) return { success: false, errorMsg: "PLAYER_CORP_OFFICE_REQUIRED" };
    const item = itemStore.findItemById(toPositiveInt(itemID, 0));
    if (!isHangarHull(item, home.corporationID, home.office.officeID)) {
      return { success: false, errorMsg: "PLAYER_CORP_HULL_NOT_IN_HANGAR" };
    }
    const hull = describeHull(item);
    const moved = itemStore.moveItemToLocation(hull.itemID, home.stationID, ISSUED_HULL_FLAG);
    if (!moved || moved.success !== true) {
      return { success: false, errorMsg: (moved && moved.errorMsg) || "PLAYER_CORP_HULL_MOVE_FAILED" };
    }
    fan(home.corporationID, moved.data && moved.data.changes);
    return { success: true, data: { hull, stationID: home.stationID } };
  }

  // Puts an issued hull back into a division of the home office, the one it
  // left when that division still exists. Without an office at home it goes
  // to an office at the station where it sits, if the corporation has one.
  function returnHull(corporationID, itemID, division) {
    const numericCorporationID = toPositiveInt(corporationID, 0);
    const item = itemStore.findItemById(toPositiveInt(itemID, 0));
    if (!item || toPositiveInt(item.ownerID, 0) !== numericCorporationID) {
      return { success: false, errorMsg: "PLAYER_CORP_HULL_GONE" };
    }
    const home = resolve(numericCorporationID);
    const office = (home && home.office) ||
      activeOfficeAt(numericCorporationID, toPositiveInt(item.locationID, 0));
    if (!office) return { success: false, errorMsg: "PLAYER_CORP_OFFICE_REQUIRED" };
    const flagID = CORP_HANGAR_FLAGS[Math.min(6, Math.max(0, toPositiveInt(division, 1) - 1))];
    const moved = itemStore.moveItemToLocation(toPositiveInt(item.itemID, 0), toPositiveInt(office.officeID, 0), flagID);
    if (!moved || moved.success !== true) {
      return { success: false, errorMsg: (moved && moved.errorMsg) || "PLAYER_CORP_HULL_MOVE_FAILED" };
    }
    fan(numericCorporationID, moved.data && moved.data.changes);
    return { success: true, data: { itemID: toPositiveInt(item.itemID, 0), officeID: toPositiveInt(office.officeID, 0), flagID } };
  }

  // An issued hull follows its member to a new home station.
  function moveIssuedHull(corporationID, itemID, stationID) {
    const item = itemStore.findItemById(toPositiveInt(itemID, 0));
    if (!item || toPositiveInt(item.ownerID, 0) !== toPositiveInt(corporationID, 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_HULL_GONE" };
    }
    if (toPositiveInt(item.locationID, 0) === toPositiveInt(stationID, 0)) return { success: true };
    const moved = itemStore.moveItemToLocation(toPositiveInt(item.itemID, 0), toPositiveInt(stationID, 0), ISSUED_HULL_FLAG);
    return moved && moved.success === true
      ? { success: true }
      : { success: false, errorMsg: (moved && moved.errorMsg) || "PLAYER_CORP_HULL_MOVE_FAILED" };
  }

  // The location an item stands at now (0 when the item is gone). The member
  // ships use it to move only the hulls that stand at the station a member left.
  function locationOf(itemID) {
    const item = itemStore.findItemById(toPositiveInt(itemID, 0));
    return item ? toPositiveInt(item.locationID, 0) : 0;
  }

  // A ship a member owns (one taken through a ship order) follows the member
  // to the station it now lives at. The ship moves as one item: what is fitted
  // and carried keeps the ship's itemID as its locationID, so it stays inside.
  // With options.corporationID the station must hold an active office of that
  // corporation; the member's ships only live at office stations. A failed move
  // leaves the ship where it is.
  function moveOwnedShip(characterID, itemID, stationID, options = {}) {
    const item = itemStore.findItemById(toPositiveInt(itemID, 0));
    if (!item || toPositiveInt(item.ownerID, 0) !== toPositiveInt(characterID, 0) ||
      toPositiveInt(item.categoryID, 0) !== SHIP_CATEGORY_ID || !(Number(item.singleton) > 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_HULL_GONE" };
    }
    const target = toPositiveInt(stationID, 0);
    if (toPositiveInt(item.locationID, 0) === target) return { success: true };
    const corporationID = toPositiveInt(options && options.corporationID, 0);
    if (corporationID && !activeOfficeAt(corporationID, target)) {
      return { success: false, errorMsg: "PLAYER_CORP_OFFICE_REQUIRED" };
    }
    const shipID = toPositiveInt(item.itemID, 0);
    const contentsBefore = countContents(shipID);
    let moved;
    try {
      moved = itemStore.moveItemToLocation(shipID, target, ISSUED_HULL_FLAG);
    } catch (error) {
      return { success: false, errorMsg: error.message || "PLAYER_CORP_HULL_MOVE_FAILED" };
    }
    if (!moved || moved.success !== true) {
      return { success: false, errorMsg: (moved && moved.errorMsg) || "PLAYER_CORP_HULL_MOVE_FAILED" };
    }
    if (corporationID) fan(corporationID, moved.data && moved.data.changes);
    const contentsAfter = countContents(shipID);
    if (contentsAfter !== contentsBefore && log) {
      log.warn(`[PlayerCorpHome] ship ${shipID} held ${contentsBefore} items before the move and ${contentsAfter} after`);
    }
    return { success: true };
  }

  function countContents(shipID) {
    try {
      return (itemStore.listContainerItems(null, shipID, null) || []).length;
    } catch (_) {
      return 0;
    }
  }

  function issuedHullRoute(itemID, ownerID, typeID) {
    const item = itemStore.findItemById(itemID);
    if (!item || item.ownerID !== ownerID || item.typeID !== typeID) return null;
    return { itemID, ownerID, locationID: item.locationID, flagID: item.flagID, typeID };
  }

  function settleIssuedHullLoss(route, key) {
    if (!itemCustody || !key) return { success: false, errorMsg: "PLAYER_CORP_LOSS_CUSTODY_UNAVAILABLE" };
    const { itemID, ownerID, locationID, flagID, typeID } = route;
    const item = itemStore.findItemById(itemID);
    if (item && (item.ownerID !== ownerID || item.locationID !== locationID ||
        item.flagID !== flagID || item.typeID !== typeID)) {
      return { success: false, errorMsg: "PLAYER_CORP_LOSS_CUSTODY_CHANGED" };
    }
    const settled = itemCustody.transfer({
      items: { itemID },
      from: itemCustody.custodyRef.ownerLocation(ownerID, locationID, flagID),
      to: itemCustody.custodyRef.void(),
      options: { removeContents: true },
      reason: itemCustody.CUSTODY_REASON.DEATH_ITEM_DESTROY,
      actor: ownerID,
      idempotencyKey: key,
    });
    if (settled?.success && settled.durable && !settled.pending && !itemStore.findItemById(itemID)) return settled;
    return { success: false, errorMsg: settled?.errorMsg || "PLAYER_CORP_LOSS_CUSTODY_UNCONFIRMED" };
  }

  // An issued hull lost in space: the item leaves the world with its contents.
  function destroyIssuedHull(corporationID, itemID) {
    const item = itemStore.findItemById(toPositiveInt(itemID, 0));
    if (!item || toPositiveInt(item.ownerID, 0) !== toPositiveInt(corporationID, 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_HULL_GONE" };
    }
    const removed = itemStore.removeInventoryItem(toPositiveInt(item.itemID, 0), { removeContents: true });
    return removed && removed.success === true
      ? { success: true }
      : { success: false, errorMsg: (removed && removed.errorMsg) || "PLAYER_CORP_HULL_REMOVE_FAILED" };
  }

  // ---- dropping goods into a corp hangar division ----
  //
  // dropToHangar is the one way NPC members put goods into a corp office's
  // hangar: created goods (a grant), stacks moved in from a member's hangar or
  // ship, native wreck loot and hacked-can loot. After the goods are in, the
  // destination division is stacked (Stack All), so the hangar does not grow a
  // row per drop: only grants merged before, moves kept their own row.
  //
  // request:
  //   corporationID
  //   division (1-7) or flagID (115-121): the destination division
  //   officeID | nearSystemID: the office (see officeFor; HQ without either).
  //     A named officeID that is gone refuses a move (PLAYER_CORP_OFFICE_REQUIRED);
  //     only created goods fall back to the closest or HQ office.
  //   key: the drop's idempotency key. A drop that succeeded is recorded under
  //     it (/hangarDrops/<corp>/<key>), so a retry answers duplicate from the
  //     record and never asks eve.js about an item a later merge deleted.
  //     Without a key the drop is not idempotent (as bankItem was).
  //   receiptKey: the grant batch's eve.js receipt key (default: key)
  //   actorID: the actor of a wreck or can loot
  //   items, in order, any mix of:
  //     { typeID, quantity }                    created: one grant batch, keyed receiptKey
  //     { itemID, quantity?, receiptKey?, reownContents?, flagID? }
  //                                             moved as the corp's (itemStore owner
  //                                             transfer; idempotent with receiptKey)
  //     { wreckID, wreckItemID, idempotencyKey } native wreck loot (itemCustody)
  //     { item, idempotencyKey }                a row moved by the broker owner
  //                                             transfer (deliveryItemCustody), e.g. a can's
  //   An entry's own flagID (a corp hangar flag) overrides the division for it.
  //
  // Answers { success, data: { officeID, stationID, stationName, flagID,
  // duplicate, itemIDs } } or { success: false, ambiguous, errorMsg }.
  // ambiguous: the outcome is unknown; retry with the same key. itemIDs are
  // the rows that hold the dropped goods after the stacking. A keyed drop
  // whose record cannot be read is tried as a fresh one; if that is refused,
  // the answer is PLAYER_CORP_DROP_RECORD_UNREADABLE, ambiguous (the drop may
  // have landed before, its row since merged away), the refusal in `cause`.
  //
  // The stacking never fails the drop (the goods are already in) and never
  // touches a row open LU Corp work still names by itemID
  // (deps.claimedItemIDs(corporationID)); without that provider, or when it
  // fails, nothing is stacked. Only rows the corporation owns in that office
  // division take part: a player's own items are never touched.
  // One record per keyed drop at /hangarDrops/<corpID>:<key>: the table's row
  // group stores each record as its own row, so recording a drop writes one
  // small row, never the corporation's other records.
  const DROP_ROOT = "/hangarDrops";
  // A drop record outlives any retry of its key: callers retry within a pass
  // or after a restart. Released keys go at once (releaseReceipt).
  const DROP_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
  const DROP_SWEEP_MS = 60 * 60 * 1000;
  const BLUEPRINT_CATEGORY_ID = 9;
  const DAMAGEABLE_CHARGE_CATEGORY_ID = 8;
  const DYNAMIC_ITEM_MARKER = "\"evejsDynamicItem\"";
  const repo = deps.repo && deps.table ? deps.repo : null;
  const table = repo ? deps.table : null;
  const claimedItemIDs = typeof deps.claimedItemIDs === "function" ? deps.claimedItemIDs : null;
  const deliveryCustody = deps.deliveryCustody || null;
  // eve.js's invBrokerItemCustody.mergeStacks({ sourceItem, destinationItem,
  // actor }), the merge its StackAll makes; itemStore.mergeItemStacks without it.
  const mergeStacks = typeof deps.mergeStacks === "function" ? deps.mergeStacks : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  let lastSweep = 0; // ms
  // A drop record not yet handed to the save journal: any merge, keyed drop or
  // not, hands the table off first (handOffDrops), so a merge never deletes a
  // row whose drop record is not yet durable.
  let unflushed = false;
  // The sweep removes at most this many old records a run; when it stops short
  // it runs again a minute later instead of an hour.
  const DROP_SWEEP_MAX_REMOVALS = 2000;
  const DROP_SWEEP_SOON_MS = 60 * 1000;
  // Divisions whose Stack All waits for the drop records to be durable: the
  // handoff answered pending (the save worker still held an earlier batch), and
  // nothing on the game thread waits for it. Stacked a few seconds later by
  // restackQueued, with the claims as they are then (no exemption for the
  // drop's own stacks: work may have claimed them since), or on the hourly
  // sweep. Bounded: past RESTACK_MAX the oldest entry is dropped
  // (the division's next drop stacks it).
  const RESTACK_MAX = 512;
  const RESTACK_PER_RUN = 32;
  const RESTACK_RETRY_MS = 5000;
  const restackQueue = new Map(); // "corp:office:flag" -> { corporationID, officeID, flagID, actorID, keys: Set }
  let restackTimer = null;
  // stop() (LU Corp built again, or stopped): no timer, no queue, no later merge.
  let stopped = false;
  const clearTimer = typeof deps.clearTimer === "function" ? deps.clearTimer : (timer) => clearTimeout(timer);
  const setTimer = typeof deps.setTimer === "function" ? deps.setTimer : (fn, ms) => {
    const timer = setTimeout(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpHome", fn), ms);
    if (timer && typeof timer.unref === "function") timer.unref();
    return timer;
  };

  // The key is encoded, so the ":" after the corporation is the only one.
  const dropKeyPath = (corporationID, key) =>
    `${DROP_ROOT}/${corporationID}:${encodeURIComponent(String(key)).replace(/\./g, "%2E")}`;

  // The drop's record, or null when there is none or it cannot be read.
  function readDrop(corporationID, key) {
    return readDropState(corporationID, key).record;
  }

  // { record, unreadable }: record is the drop's record or null when there is
  // none; unreadable when the read threw, or the store refused it with
  // anything but a missing row or table (one naming no error included; the
  // strict table repo answers { success: false, errorMsg } rather than
  // throwing), so "none" is not known.
  function readDropState(corporationID, key) {
    if (!repo || !key) return { record: null, unreadable: false };
    try {
      const result = repo.read(table, dropKeyPath(corporationID, key));
      if (result && result.success === false && !DROP_RECORD_MISSING.has(result.errorMsg)) {
        if (log) log.warn(`[PlayerCorpHome] drop record ${key} of corp ${corporationID} unreadable: ${result.errorMsg || "refused"}`);
        return { record: null, unreadable: true };
      }
      return { record: result && result.success && result.data && typeof result.data === "object" ? result.data : null, unreadable: false };
    } catch (error) {
      if (log) log.warn(`[PlayerCorpHome] drop record ${key} of corp ${corporationID} unreadable: ${error.message}`);
      return { record: null, unreadable: true };
    }
  }

  // true when the record is written (it goes out with the table's next save,
  // or the next handOffDrops).
  function writeDrop(corporationID, key, record) {
    if (!repo || !key) return false;
    try {
      const written = repo.write(table, dropKeyPath(corporationID, key), record);
      if (written && written.success === false) return false;
      unflushed = true;
      return true;
    } catch (error) {
      if (log) log.warn(`[PlayerCorpHome] drop ${key} of corp ${corporationID} not recorded: ${error.message}`);
      return false;
    }
  }

  // Hands the drop records to the save journal without waiting
  // (repo.handoffFence, gameStore durableHandoff): true when they are durable
  // (or none is pending), false while the save worker still holds an earlier
  // batch. Never a synchronous wait on the game thread: a pending answer puts
  // the stacking off (restackQueued), it does not block the drop.
  function handOffDrops() {
    if (!repo || !unflushed) return true;
    if (typeof repo.handoffFence !== "function") {
      unflushed = false;
      return true;
    }
    try {
      const fenced = repo.handoffFence(table);
      if (!fenced || fenced.success !== true || fenced.durable !== true) return false;
      unflushed = false;
      return true;
    } catch (error) {
      if (log) log.warn(`[PlayerCorpHome] drop records not handed off: ${error.message}`);
      return false;
    }
  }

  function scheduleRestack(ms = RESTACK_RETRY_MS) {
    if (stopped || restackTimer || !restackQueue.size) return;
    restackTimer = setTimer(() => {
      restackTimer = null;
      restackQueued();
    }, ms);
  }

  // A division to stack once the records are durable, with the drop's key (its
  // record's itemIDs follow the merges).
  function queueRestack(corporationID, officeID, flagID, actorID, key) {
    if (stopped) return;
    const id = `${corporationID}:${officeID}:${flagID}`;
    let entry = restackQueue.get(id);
    if (!entry) {
      if (restackQueue.size >= RESTACK_MAX) restackQueue.delete(restackQueue.keys().next().value);
      entry = { corporationID, officeID, flagID, actorID: actorID || null, keys: new Set() };
      restackQueue.set(id, entry);
    }
    if (key) entry.keys.add(key);
    scheduleRestack();
  }

  // Stack All on the queued divisions, RESTACK_PER_RUN a run, once the drop
  // records are durable; until then it waits and tries again. Returns the
  // number of divisions stacked.
  function restackQueued() {
    if (stopped || !restackQueue.size) return 0;
    if (!handOffDrops()) {
      scheduleRestack();
      return 0;
    }
    let done = 0;
    for (const [id, entry] of restackQueue) {
      if (done >= RESTACK_PER_RUN) break;
      restackQueue.delete(id);
      done += 1;
      try {
        stackDivision(entry);
      } catch (error) {
        if (log) log.warn(`[PlayerCorpHome] division ${entry.flagID} of office ${entry.officeID} not stacked later: ${error.message}`);
      }
    }
    scheduleRestack();
    return done;
  }

  // The claims are read now and all honoured: a row claimed since the drop
  // (a sale line, a reprocess intent, a PI draw, an ammo load, a kit hold) is
  // never merged away nor into.
  function stackDivision({ corporationID, officeID, flagID, actorID, keys }) {
    if (!canStack()) return;
    let groups = stackGroups(corporationID, officeID, flagID);
    const claims = groups.length ? claimsOf(corporationID) : null;
    if (!claims) return;
    groups = unclaimedGroups(groups, claims);
    if (!groups.length) return;
    const result = stackRows(groups, actorID);
    fan(corporationID, result.changes);
    if (!result.mergedInto.size) return;
    // A retry of a queued drop answers the rows that hold its goods now.
    for (const key of keys) {
      const record = readDrop(corporationID, key);
      if (record && Array.isArray(record.itemIDs)) {
        writeDrop(corporationID, key, { ...record, itemIDs: survivorsOf(record.itemIDs, result.mergedInto) });
      }
    }
  }

  // LU Corp built again (wiring.start) or stopped: the queued Stack Alls are
  // dropped (the divisions' next drops stack them) and no timer is left.
  function stop() {
    stopped = true;
    if (restackTimer) clearTimer(restackTimer);
    restackTimer = null;
    restackQueue.clear();
  }

  function survivorsOf(itemIDs, stacked) {
    const survivor = (itemID) => {
      let current = itemID;
      for (let hops = 0; stacked.has(current) && hops < 64; hops += 1) current = stacked.get(current);
      return current;
    };
    return [...new Set(itemIDs.map(survivor))];
  }

  function forgetDrop(corporationID, key) {
    if (!repo || !key || !corporationID) return;
    try {
      repo.remove(table, dropKeyPath(corporationID, key));
    } catch (error) {
      if (log) log.warn(`[PlayerCorpHome] drop record ${key} not removed: ${error.message}`);
    }
  }

  // Drop records older than DROP_KEEP_MS go, every corporation's, at most once
  // an hour and at most DROP_SWEEP_MAX_REMOVALS a run (a run that stops short
  // runs again a minute later). It also stacks any division still queued.
  function sweepDrops() {
    if (!repo) return;
    const at = now();
    if (at - lastSweep < DROP_SWEEP_MS) return;
    lastSweep = at;
    restackQueued();
    try {
      const result = repo.read(table, DROP_ROOT);
      const records = result && result.success && result.data && typeof result.data === "object" ? result.data : {};
      let removed = 0;
      for (const [storedKey, record] of Object.entries(records)) {
        if (record && at - (Number(record.atMs) || 0) <= DROP_KEEP_MS) continue;
        if (removed >= DROP_SWEEP_MAX_REMOVALS) {
          lastSweep = at - DROP_SWEEP_MS + DROP_SWEEP_SOON_MS;
          break;
        }
        repo.remove(table, `${DROP_ROOT}/${storedKey}`);
        removed += 1;
      }
    } catch (error) {
      if (log) log.warn(`[PlayerCorpHome] old drop records not swept: ${error.message}`);
    }
  }

  function flagOfDivision(request) {
    const flagID = toPositiveInt(request.flagID, 0);
    if (flagID) return CORP_HANGAR_FLAGS.includes(flagID) ? flagID : 0;
    return CORP_HANGAR_FLAGS[Math.min(6, Math.max(0, toPositiveInt(request.division, 1) - 1))];
  }

  function kindOfEntry(entry) {
    if (!entry || typeof entry !== "object") return null;
    if (entry.item && typeof entry.item === "object") return "custody";
    if (toPositiveInt(entry.wreckID, 0) || toPositiveInt(entry.wreckItemID, 0)) return "wreck";
    if (toPositiveInt(entry.itemID, 0)) return "move";
    if (toPositiveInt(entry.typeID, 0)) return "grant";
    return null;
  }

  // The rows of the office the changes left holding goods.
  function arrivedIn(changes, officeID) {
    const ids = [];
    for (const change of Array.isArray(changes) ? changes : []) {
      const item = change && change.item;
      if (!item || change.removed === true || toPositiveInt(item.locationID, 0) !== officeID) continue;
      const itemID = toPositiveInt(item.itemID, 0);
      if (itemID && !ids.includes(itemID)) ids.push(itemID);
    }
    return ids;
  }

  const failure = (errorMsg, ambiguous = false) => ({ success: false, ambiguous: Boolean(ambiguous), errorMsg });

  // One entry: { success, ambiguous?, errorMsg?, duplicate, itemIDs, changes }.
  function grantBatch(corporationID, officeID, flagID, entries, receiptKey, fence = {}) {
    if (typeof itemStore.grantItemsToOwnerLocationIdempotent !== "function") return failure("PLAYER_CORP_HANGAR_UNAVAILABLE");
    let granted;
    try {
      granted = itemStore.grantItemsToOwnerLocationIdempotent(corporationID, officeID, flagID, entries, { receiptKey: String(receiptKey || ""), ...fence });
    } catch (error) {
      return failure(error.message, true);
    }
    if (!granted || granted.success !== true) {
      return failure((granted && granted.errorMsg) || "PLAYER_CORP_HANGAR_DEPOSIT_FAILED", granted && granted.ambiguous);
    }
    const changes = (granted.data && granted.data.changes) || [];
    // A first grant answers no itemIDs (only a replay reads them from the
    // receipt): the rows it created or topped up hold the goods.
    const listed = granted.data && Array.isArray(granted.data.itemIDs) ? granted.data.itemIDs : null;
    return {
      success: true,
      duplicate: granted.duplicate === true,
      itemIDs: listed ? listed.map((id) => toPositiveInt(id, 0)).filter(Boolean) : arrivedIn(changes, officeID),
      changes,
    };
  }

  function moveEntry(corporationID, officeID, flagID, entry) {
    const itemID = toPositiveInt(entry.itemID, 0);
    const quantity = toPositiveInt(entry.quantity, 0) || null;
    const receiptKey = entry.receiptKey ? String(entry.receiptKey) : "";
    let moved;
    try {
      if (receiptKey) {
        if (typeof itemStore.transferItemToOwnerLocationIdempotent !== "function") return failure("PLAYER_CORP_HANGAR_UNAVAILABLE");
        // The fingerprint keeps the shape the callers used before, so a
        // receipt written before this drop existed still matches.
        moved = itemStore.transferItemToOwnerLocationIdempotent(itemID, corporationID, officeID, flagID, quantity, {
          receiptKey,
          fingerprint: { itemID, ownerID: corporationID, locationID: officeID, flagID, quantity },
        });
      } else {
        if (typeof itemStore.transferItemToOwnerLocation !== "function") return failure("PLAYER_CORP_HANGAR_UNAVAILABLE");
        moved = entry.reownContents === true
          ? itemStore.transferItemToOwnerLocation(itemID, corporationID, officeID, flagID, quantity, { reownContents: true })
          : itemStore.transferItemToOwnerLocation(itemID, corporationID, officeID, flagID, quantity);
      }
    } catch (error) {
      return failure(error.message, Boolean(receiptKey));
    }
    if (!moved || moved.success !== true) {
      return failure((moved && moved.errorMsg) || "PLAYER_CORP_BANK_FAILED", moved && moved.ambiguous);
    }
    const changes = (moved.data && moved.data.changes) || [];
    const arrived = arrivedIn(moved.duplicate ? (moved.data && moved.data.committedChanges) : changes, officeID);
    return { success: true, duplicate: moved.duplicate === true, itemIDs: arrived.length ? arrived : (quantity ? [] : [itemID]), changes };
  }

  function wreckEntry(corporationID, officeID, flagID, entry, actorID) {
    if (!itemCustody || typeof itemCustody.transfer !== "function" || !itemCustody.custodyRef) {
      return failure("PLAYER_CORP_WRECK_LOOT_UNAVAILABLE");
    }
    const wreckID = toPositiveInt(entry.wreckID, 0);
    const wreckItemID = toPositiveInt(entry.wreckItemID, 0);
    if (!wreckID || !wreckItemID) return failure("PLAYER_CORP_WRECK_ITEM_REQUIRED");
    let moved;
    try {
      moved = itemCustody.transfer({
        items: { itemID: wreckItemID },
        from: itemCustody.custodyRef.nativeWreck(wreckID),
        to: itemCustody.custodyRef.ownerLocation(corporationID, officeID, flagID),
        reason: itemCustody.CUSTODY_REASON && itemCustody.CUSTODY_REASON.NATIVE_WRECK_LOOT,
        actor: actorID || null,
        idempotencyKey: String(entry.idempotencyKey || ""),
      });
    } catch (error) {
      return failure(error.message, true);
    }
    if (!moved || moved.success !== true) {
      return failure((moved && moved.errorMsg) || "PLAYER_CORP_WRECK_LOOT_FAILED", moved && moved.ambiguous);
    }
    const changes = (moved.data && moved.data.destinationChanges) || [];
    return { success: true, duplicate: moved.duplicate === true, itemIDs: arrivedIn(changes, officeID), changes };
  }

  function custodyEntry(corporationID, officeID, flagID, entry, actorID) {
    if (!deliveryCustody || typeof deliveryCustody.transferItem !== "function" || !itemCustody || !itemCustody.CUSTODY_REASON) {
      return failure("PLAYER_CORP_LOOT_UNAVAILABLE");
    }
    let moved;
    try {
      moved = deliveryCustody.transferItem({
        item: entry.item,
        ownerID: corporationID,
        locationID: officeID,
        flagID,
        actor: actorID || null,
        reason: itemCustody.CUSTODY_REASON.INV_BROKER_OWNER_TRANSFER,
        idempotencyKey: String(entry.idempotencyKey || ""),
      });
    } catch (error) {
      return failure(error.message, true);
    }
    if (!moved || moved.success !== true) {
      return failure((moved && moved.errorMsg) || "PLAYER_CORP_LOOT_FAILED", moved && moved.ambiguous);
    }
    const changes = (moved.data && (moved.data.destinationChanges || moved.data.changes)) || [];
    return { success: true, duplicate: moved.duplicate === true, itemIDs: arrivedIn(changes, officeID), changes };
  }

  function stackableRow(item) {
    if (!item) return false;
    if (typeof itemStore.isStackableInventoryItem === "function") {
      if (!itemStore.isStackableInventoryItem(item)) return false;
    } else {
      // eve.js's isStackableInventoryItem, for a store without it.
      if (Math.trunc(Number(item.singleton) || 0) !== 0) return false;
      if (toPositiveInt(item.categoryID, 0) === DAMAGEABLE_CHARGE_CATEGORY_ID &&
        Number(item.moduleState && item.moduleState.damage) > 0) return false;
      if (typeof item.customInfo === "string" && item.customInfo.includes(DYNAMIC_ITEM_MARKER)) return false;
    }
    // Never a blueprint (copies are singleton 2 already; an original's itemID
    // is what industry reservations hold), never an assembled item.
    return Math.trunc(Number(item.singleton) || 0) === 0 && toPositiveInt(item.categoryID, 0) !== BLUEPRINT_CATEGORY_ID;
  }

  const canStack = () => typeof itemStore.listContainerItems === "function" &&
    (Boolean(mergeStacks) || typeof itemStore.mergeItemStacks === "function");

  // The rows of one office division that could stack: the corp's own
  // stackable rows, grouped per type (and career binding), each group in
  // itemID order, only groups of two or more: [[row, ...], ...]. Never throws.
  function stackGroups(corporationID, officeID, flagID) {
    let rows;
    try {
      rows = itemStore.listContainerItems(corporationID, officeID, flagID) || [];
    } catch (error) {
      if (log) log.warn(`[PlayerCorpHome] division ${flagID} of office ${officeID} not read for stacking: ${error.message}`);
      return [];
    }
    const groups = new Map();
    for (const row of rows) {
      if (!toPositiveInt(row && row.itemID, 0)) continue;
      if (toPositiveInt(row.ownerID, 0) !== corporationID || toPositiveInt(row.locationID, 0) !== officeID ||
        toPositiveInt(row.flagID, 0) !== flagID || !stackableRow(row)) continue;
      const groupKey = `${toPositiveInt(row.typeID, 0)}:${toPositiveInt(row.careerBoundCharacterID, 0)}`;
      if (!groups.has(groupKey)) groups.set(groupKey, []);
      groups.get(groupKey).push(row);
    }
    return [...groups.values()]
      .filter((group) => group.length >= 2)
      .map((group) => group.sort((left, right) => toPositiveInt(left.itemID, 0) - toPositiveInt(right.itemID, 0)));
  }

  // Leaves out the claimed rows; only groups that still have two or more.
  function unclaimedGroups(groups, claimed) {
    return groups.map((group) => group.filter((row) => !claimed.has(toPositiveInt(row.itemID, 0))))
      .filter((group) => group.length >= 2);
  }

  // One merge as eve.js's invbroker StackAll makes it (custody), else the
  // store's own: { success, errorMsg?, data: { changes } } either way.
  function mergeOne(sourceRow, destinationRow, actorID) {
    if (mergeStacks) {
      const destinationItem = itemStore.findItemById(toPositiveInt(destinationRow.itemID, 0));
      if (!destinationItem) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      return mergeStacks({ sourceItem: sourceRow, destinationItem, actor: actorID || null });
    }
    return itemStore.mergeItemStacks(toPositiveInt(sourceRow.itemID, 0), toPositiveInt(destinationRow.itemID, 0));
  }

  // Stack All over planned groups (stackGroups), as eve.js's invbroker
  // StackAll does: every row merges into the lowest itemID; a row a full
  // stack cannot take becomes the next destination. Returns { changes,
  // mergedInto: Map<sourceID, destinationID> }. Never throws.
  function stackRows(groups, actorID) {
    const changes = [];
    const mergedInto = new Map();
    for (const rows of groups) {
      let destination = rows[0];
      for (const sourceRow of rows.slice(1)) {
        const source = toPositiveInt(sourceRow.itemID, 0);
        let merged;
        try {
          merged = mergeOne(sourceRow, destination, actorID);
        } catch (error) {
          merged = { success: false, errorMsg: error.message };
        }
        if (!merged || merged.success !== true) {
          // A full destination: this row takes the type's next merges.
          if (merged && merged.errorMsg === "STACK_LIMIT_REACHED") destination = sourceRow;
          else if (log) log.warn(`[PlayerCorpHome] stack ${source} not merged into ${destination.itemID}: ${(merged && merged.errorMsg) || "unknown"}`);
          continue;
        }
        const mergeChanges = (merged.data && merged.data.changes) || [];
        changes.push(...mergeChanges);
        const sourceGone = mergeChanges.some((change) => change && change.removed === true &&
          toPositiveInt((change.previousData || change.item || {}).itemID, 0) === source);
        if (sourceGone) mergedInto.set(source, toPositiveInt(destination.itemID, 0));
        else destination = sourceRow; // part of it stayed: the destination is full
      }
    }
    return { changes, mergedInto };
  }

  function claimsOf(corporationID) {
    if (!claimedItemIDs) return null;
    try {
      const claimed = claimedItemIDs(corporationID);
      if (!claimed) return null;
      return new Set([...claimed].map((id) => toPositiveInt(id, 0)).filter(Boolean));
    } catch (error) {
      if (log) log.warn(`[PlayerCorpHome] claimed stacks of corp ${corporationID} unreadable, not stacking: ${error.message}`);
      return null;
    }
  }

  function dropToHangar(request = {}) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const key = request.key ? String(request.key) : "";
    // A retry of a drop that is done answers from the record, before anything else.
    const read = key && corporationID ? readDropState(corporationID, key) : { record: null, unreadable: false };
    const recorded = read.record;
    if (recorded) {
      return {
        success: true,
        data: {
          officeID: toPositiveInt(recorded.officeID, 0),
          stationID: toPositiveInt(recorded.stationID, 0),
          stationName: String(recorded.stationName || ""),
          flagID: toPositiveInt(recorded.flagID, 0),
          duplicate: true,
          itemIDs: Array.isArray(recorded.itemIDs) ? recorded.itemIDs.slice() : [],
        },
      };
    }
    const result = freshDrop(request, corporationID, key);
    // The record could not be read: this key's drop may have landed already
    // and its row been stacked away since, so a refusal now (the item gone)
    // says nothing about the goods. Unknown, not refused: tried again with
    // the same key once the record reads.
    if (read.unreadable && result.success !== true) {
      return { ...failure(DROP_RECORD_UNREADABLE, true), cause: result.errorMsg };
    }
    return result;
  }

  // dropToHangar with no record of the key (or none read).
  function freshDrop(request, corporationID, key) {
    const where = target(request);
    if (where.error) return failure(where.error);
    const { office } = where;
    const officeID = office.officeID;
    const flagID = flagOfDivision(request);
    if (!flagID) return failure("PLAYER_CORP_DIVISION_INVALID");
    const actorID = toPositiveInt(request.actorID, 0);
    const entries = Array.isArray(request.items) ? request.items : [];
    // Goods moved to a named office (a haul's destination, the office for
    // datacores, the office where a returned ship stands) go there or nowhere:
    // only created goods fall back to the closest or HQ office.
    const namedOffice = toPositiveInt(request.officeID, 0);
    if (namedOffice && namedOffice !== officeID && entries.some((entry) => {
      const kind = kindOfEntry(entry);
      return kind && kind !== "grant";
    })) return failure("PLAYER_CORP_OFFICE_REQUIRED");

    const grants = [];
    const others = [];
    for (const entry of entries) {
      const kind = kindOfEntry(entry);
      if (kind === "grant") {
        const grant = { itemType: toPositiveInt(entry.typeID, 0), quantity: toPositiveInt(entry.quantity, 0) };
        if (grant.itemType && grant.quantity) grants.push(grant);
      } else if (kind) {
        const entryFlag = toPositiveInt(entry.flagID, 0);
        if (entryFlag && !CORP_HANGAR_FLAGS.includes(entryFlag)) return failure("PLAYER_CORP_DIVISION_INVALID");
        others.push({ kind, entry, flagID: entryFlag || flagID });
      }
    }

    const results = [];
    const touched = new Set();
    const ownItemIDs = new Set(); // the stacks this drop moved in (whole moves keep their itemID)
    let fault = null;
    if (grants.length) {
      const result = grantBatch(corporationID, officeID, flagID, grants, request.receiptKey || key, grantFenceOf(request));
      if (!result.success) fault = result;
      else {
        results.push(result);
        touched.add(flagID);
      }
    }
    for (const { kind, entry, flagID: entryFlag } of fault ? [] : others) {
      const result = kind === "move" ? moveEntry(corporationID, officeID, entryFlag, entry)
        : kind === "wreck" ? wreckEntry(corporationID, officeID, entryFlag, entry, actorID)
          : custodyEntry(corporationID, officeID, entryFlag, entry, actorID);
      if (!result.success) {
        fault = result;
        break;
      }
      results.push(result);
      touched.add(entryFlag);
      if (kind === "move") ownItemIDs.add(toPositiveInt(entry.itemID, 0));
      if (kind === "custody") ownItemIDs.add(toPositiveInt(entry.item.itemID, 0));
    }
    // What did move is announced even when a later entry failed.
    fan(corporationID, results.flatMap((result) => result.changes || []));
    if (fault) return failure(fault.errorMsg, fault.ambiguous === true);

    const itemIDs = [...new Set(results.flatMap((result) => result.itemIDs || []))];
    const duplicate = results.length > 0 && results.every((result) => result.duplicate === true);
    const data = { officeID, stationID: office.stationID, stationName: office.stationName, flagID, duplicate, itemIDs };
    if (key) sweepDrops();

    // Stack All on each division the drop touched. The divisions are read
    // first, the claims only when some type there has two rows or more. A
    // keyed drop is recorded, and every drop record not yet durable (this
    // one or an earlier drop's) handed to the save journal, before any merge:
    // once a merge deletes a row, only the record can answer a retry of its
    // key. The handoff never waits: while the save worker still holds an
    // earlier batch the divisions are queued and stacked a few seconds later.
    let stacked = null;
    let written = false;
    try {
      let groups = [];
      const stackable = [];
      if (touched.size && canStack()) {
        for (const divisionFlag of touched) {
          const found = stackGroups(corporationID, officeID, divisionFlag);
          if (found.length) stackable.push(divisionFlag);
          groups.push(...found);
        }
      }
      const claims = groups.length ? claimsOf(corporationID) : null;
      if (claims) {
        // The drop's own stacks are no claim: this key's record answers a retry.
        if (key) for (const itemID of ownItemIDs) claims.delete(itemID);
        groups = unclaimedGroups(groups, claims);
      } else {
        groups = [];
      }
      if (key) {
        written = true;
        if (!writeDrop(corporationID, key, { ...data, atMs: now() })) groups = [];
      }
      // An unkeyed drop may merge away a row an earlier keyed drop recorded unhanded.
      if (groups.length && !handOffDrops()) {
        for (const divisionFlag of stackable) {
          queueRestack(corporationID, officeID, divisionFlag, actorID, key);
        }
        groups = [];
      }
      if (groups.length) {
        const result = stackRows(groups, actorID || null);
        fan(corporationID, result.changes);
        stacked = result.mergedInto;
      }
    } catch (error) {
      if (log) log.warn(`[PlayerCorpHome] division of office ${officeID} not stacked after a drop: ${error.message}`);
    }
    if (key && !written) writeDrop(corporationID, key, { ...data, atMs: now() });
    if (stacked && stacked.size) {
      data.itemIDs = survivorsOf(data.itemIDs, stacked);
      // A retry answers the rows that hold the goods now, as this call does.
      // Not handed off: the record before the merge is durable already, and
      // this update goes out with the table's next save.
      if (key) writeDrop(corporationID, key, { ...data, atMs: now() });
    }
    return { success: true, data };
  }

  // A deposit's receipt, once its caller has recorded the deposit: receipts
  // are never retired otherwise, and one per member window would only grow.
  //
  // Released receipts are retired together, one store write a batch, a second
  // after the first of them: a catch-up pass settles many windows, and each
  // release was a write of its own. The batch retires by key
  // (itemStore.retireIdempotentGrantReceipts), never by walking the ledger.
  // Deferring is safe: a receipt only guards its own deposit against a replay,
  // and every caller releases it after it saved the step that ends the
  // replays (the buyback's "stocked" stage, an op's delivered deposit, a
  // removed wreck), so keeping it longer only keeps that guard longer. A stop
  // before the batch is written leaves those receipts in the ledger, as a stop
  // between the save and the release always could: nothing is granted twice.
  const pendingReceipts = new Set();
  let releaseScheduled = false;
  const deferRelease = typeof deps.deferRelease === "function" ? deps.deferRelease : (fn) => {
    const timer = setTimeout(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpHome.2", fn), RECEIPT_RELEASE_DELAY_MS);
    if (timer && typeof timer.unref === "function") timer.unref();
  };

  function canRetire() {
    return typeof itemStore.retireIdempotentGrantReceipts === "function" ||
      typeof itemStore.pruneIdempotentGrantReceipts === "function";
  }

  // With the corporation, the drop's own record (dropToHangar, /hangarDrops)
  // goes at once too, not with the batch; without it the record expires on
  // its own.
  function releaseReceipt(receiptKey, corporationID) {
    if (!receiptKey) return;
    forgetDrop(toPositiveInt(corporationID, 0), String(receiptKey));
    if (!canRetire()) return;
    pendingReceipts.add(String(receiptKey));
    if (releaseScheduled) return;
    releaseScheduled = true;
    deferRelease(flushReceipts);
  }

  // Retires every released receipt now: { released }. A batch that fails is
  // logged and dropped (its receipts stay in the ledger).
  function flushReceipts() {
    releaseScheduled = false;
    if (pendingReceipts.size === 0) return { released: 0 };
    const keys = [...pendingReceipts];
    pendingReceipts.clear();
    try {
      // The keyed retire where the item store has it; else the prune, which
      // looks only at the listed receipts.
      const result = typeof itemStore.retireIdempotentGrantReceipts === "function"
        ? itemStore.retireIdempotentGrantReceipts(keys)
        : itemStore.pruneIdempotentGrantReceipts(() => true, { receiptKeys: keys });
      if (result && result.success === false && log) {
        log.warn(`[PlayerCorpHome] ${keys.length} receipt(s) not released: ${result.errorMsg || "refused"}`);
      }
      return { released: result && result.success !== false ? keys.length : 0 };
    } catch (error) {
      if (log) log.warn(`[PlayerCorpHome] ${keys.length} receipt(s) not released: ${error.message}`);
      return { released: 0 };
    }
  }

  return Object.freeze({
    announce: fan,
    destroyIssuedHull,
    issuedHullRoute,
    settleIssuedHullLoss,
    dropToHangar,
    readDropState,
    flushReceipts,
    listHangarHulls,
    locationOf,
    moveIssuedHull,
    moveOwnedShip,
    officeFor,
    releaseReceipt,
    // Stacks the divisions a pending handoff queued (normally its own timer does).
    restackQueued,
    stop,
    resolve,
    returnHull,
    takeHull,
  });
}

module.exports = {
  CORP_HANGAR_FLAGS,
  DROP_RECORD_UNREADABLE,
  ISSUED_HULL_FLAG,
  RECEIPT_RELEASE_DELAY_MS,
  SHIP_CATEGORY_ID,
  createCorpHome,
};
