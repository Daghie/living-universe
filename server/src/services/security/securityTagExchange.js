"use strict";

const { randomUUID } = require("node:crypto");
const { createTableRepository } = require("../../gameStore/tableRepository");
const { throwWrappedUserError } = require("../../common/machoErrors");
const log = require("../../utils/logger");
const world = require("../../space/worldData");
const wallet = require("../account/walletState");
const characters = require("../character/characterState");
const sessions = require("../chat/sessionRegistry");
const items = require("../inventory/itemStore");
const { getTypeAttributeValue } = require("../fitting/liveFittingState");
const { getDockedLocationKind, getSessionStationID } = require("../structure/structureLocation");
const { isLowSecuritySystem } = require("./systemSecurity");
const crimewatch = require("./crimewatchState");
const { SECURITY_STATUS_EVENT } = require("./securityStatusHistory");

const TABLE = "securityTagExchanges";
const repo = createTableRepository("service:security");
const exchanges = new Map();
const TAGS = [[33138, -8], [33139, -5], [33140, -2], [33141, 0]];
const SECURITY_TAG_PROCESSING_FEE = 117;

function pending(characterID) {
  if (!repo.tableExists(TABLE)) return null;
  const read = repo.read(TABLE, `/${characterID}`);
  if (read.success) return read.data;
  if (read.errorMsg !== "ENTRY_NOT_FOUND") throw new Error(read.errorMsg);
  return null;
}

function save(characterID, operation) {
  if (operation) repo.ensureTable(TABLE);
  const result = operation ? repo.write(TABLE, `/${characterID}`, operation) :
    repo.remove(TABLE, `/${characterID}`);
  if (!result?.success || !repo.flushTableSync(TABLE)?.success) {
    throw new Error("SECURITY_TAG_EXCHANGE_WRITE_FAILED");
  }
}

function office(session) {
  if (getDockedLocationKind(session) !== "station") return null;
  const station = world.getStationByID(getSessionStationID(session));
  if (station?.serviceIDs?.includes(27) &&
      (station.corporationID === 1000125 || station.corporationID === 1000137) &&
      isLowSecuritySystem(world.getSolarSystemByID(station.solarSystemID))) return station;
  return null;
}

function refuse(notify) {
  throwWrappedUserError("CustomNotify", { notify });
}

function quote(characterID, station, current, target) {
  let reached = current, fee = 0;
  const requests = [];
  const local = items.listContainerItems(characterID, station.stationID, items.ITEM_FLAGS.HANGAR);
  for (const [typeID, below] of TAGS) {
    if (reached >= target || reached >= below) continue;
    const count = Math.ceil((Math.min(target, below) - reached) / 0.5);
    reached += count * 0.5;
    const price = getTypeAttributeValue(typeID, "securityProcessingFee");
    if (!Number.isSafeInteger(price) || price < 0) refuse("The security tag fee is unavailable.");
    fee += count * price;
    let remaining = count;
    for (const item of local) {
      if (item.typeID !== typeID || item.singleton || item.custodyReservation || remaining === 0) continue;
      const quantity = Math.min(remaining, item.stacksize);
      requests.push({ itemID: item.itemID, quantity, expectedTypeID: typeID,
        expectedOwnerID: characterID, expectedFlagID: items.ITEM_FLAGS.HANGAR, expectedLocationID: station.stationID });
      remaining -= quantity;
    }
    if (remaining > 0) refuse("You do not have the required security tags in this station's item hangar.");
  }
  // Selections advance one tag at a time and the final tag can overshoot zero.
  if (Math.abs(reached - target) > 1e-8 || requests.length === 0) refuse("Choose a valid security status.");
  return { fee, requests };
}

function charge(operation, refund = false) {
  if (operation.fee === 0) return { success: true };
  const commandID = `${operation.id}:${refund ? "refund" : "charge"}`;
  return wallet.adjustCharacterBalanceAsync(operation.characterID, refund ? operation.fee : -operation.fee, {
    description: refund ? "Security tag processing fee refund" : "Security tag processing fee",
    entryTypeID: SECURITY_TAG_PROCESSING_FEE,
    ownerID1: refund ? operation.ownerID : operation.characterID,
    ownerID2: refund ? operation.characterID : operation.ownerID,
    referenceID: operation.stationID, idempotencyKey: commandID,
  }, { commandID, idempotencyKey: commandID, source: "security-office" });
}

async function refund(operation) {
  const refunded = await charge(operation, true);
  if (!refunded?.success) throw new Error(refunded?.errorMsg || "SECURITY_TAG_REFUND_FAILED");
  save(operation.characterID, null);
  return "The security status or tag inventory changed. Any processing fee was refunded.";
}

function publishItems(session, changes) {
  if (!session) return;
  for (const { item, previousData } of changes) {
    characters.syncInventoryItemForSession(session, item || items.buildRemovedItemNotificationState(previousData), previousData);
  }
}

async function settle(operation) {
  const { characterID, id, current, target, stationID } = operation;
  if (!repo.flushTableSync(TABLE)?.success) throw new Error("SECURITY_TAG_EXCHANGE_WRITE_FAILED");
  if (operation.refunding) return refund(operation);
  const paid = await charge(operation);
  if (!paid?.success) {
    if (paid?.errorMsg !== "INSUFFICIENT_FUNDS") throw new Error(paid?.errorMsg || "SECURITY_TAG_CHARGE_FAILED");
    save(characterID, null);
    return "You do not have enough ISK to pay the security tag processing fee.";
  }
  const session = sessions.findSessionByCharacterID(characterID);
  const receiptKey = `${id}:tags`;
  const receipt = items.getIdempotentGrantReceipt(receiptKey, { reconcileWriteRefusal: true });
  if (!receipt.success) throw new Error(receipt.errorMsg);
  let changes = [];
  if (!receipt.found) {
    const stillEligible = (!session || office(session)?.stationID === stationID) &&
      crimewatch.getCharacterSecurityStatus(characterID, 0) === current &&
      operation.requests.every(({ itemID }) => !items.findItemById(itemID)?.custodyReservation);
    const consumed = stillEligible && items.exchangeInventoryItemStacksIdempotent(operation.requests, [], {
      receiptKey, fingerprint: { characterID, stationID, requests: operation.requests },
    });
    if (!consumed?.success) {
      if (consumed && !["ITEM_NOT_FOUND", "ITEM_CUSTODY_CHANGED"].includes(consumed.errorMsg)) throw new Error(consumed.errorMsg);
      save(characterID, { ...operation, refunding: true });
      return refund(operation);
    }
    changes = consumed.changes;
  }
  const status = crimewatch.getCharacterSecurityStatus(characterID, 0);
  const secured = crimewatch.setCharacterSecurityStatus(characterID, status + (target - current), {
    session, securityTagExchangeID: id,
    securityStatusEvents: [{ eventTypeID: SECURITY_STATUS_EVENT.HAND_IN_TAGS }],
  });
  if (!secured.success) throw new Error(secured.errorMsg);
  save(characterID, null);
  publishItems(session, changes);
  return null;
}

function enqueue(characterID, action) {
  const job = (exchanges.get(characterID) || Promise.resolve()).catch(() => {}).then(action);
  exchanges.set(characterID, job);
  return job.finally(() => {
    if (exchanges.get(characterID) === job) exchanges.delete(characterID);
  });
}

function applyTagsForSecurityStatus(session, target, expected) {
  const characterID = Number(session?.characterID || session?.charid);
  if (!Number.isSafeInteger(characterID) || characterID <= 0) refuse("Select a pilot to exchange security tags.");
  return enqueue(characterID, async () => {
    const existing = pending(characterID);
    if (existing) {
      const error = await settle(existing);
      if (error) refuse(error);
      if (existing.current === expected && existing.target === target) return null;
    }
    const station = office(session);
    if (!station) refuse("Security tags can only be exchanged at an eligible Security Office.");
    const current = crimewatch.getCharacterSecurityStatus(characterID, 0);
    if (expected !== current) refuse("Your security status changed. Choose a new target.");
    if (!Number.isFinite(target) || current >= 0 || target <= current || target >= 0.5) {
      refuse("Choose a valid security status.");
    }
    const { fee, requests } = quote(characterID, station, current, target);
    const operation = { id: `sec-tag:${characterID}:${randomUUID()}`, characterID, stationID: station.stationID,
      ownerID: station.corporationID, current, target, fee, requests };
    save(characterID, operation);
    const error = await settle(operation);
    if (error) refuse(error);
    return null;
  });
}

async function recoverSecurityTagExchange(characterID) {
  if (!pending(characterID)) return;
  await enqueue(characterID, async () => {
    const operation = pending(characterID);
    if (operation) await settle(operation);
  }).catch(error => log.warn(`[Security Office] Exchange for ${characterID} remains pending: ${error.message}`));
}

async function recoverSecurityTagExchanges() {
  if (!repo.tableExists(TABLE)) return;
  const result = repo.read(TABLE, "/");
  if (result.success) await Promise.all(Object.keys(result.data).map(recoverSecurityTagExchange));
}

module.exports = { applyTagsForSecurityStatus, recoverSecurityTagExchange, recoverSecurityTagExchanges };
