"use strict";

// PLEX vault transfers in the inventory broker (invbroker): WithdrawPlexFromVault and
// DepositPlexToVault, the calls the client's PLEX vault and Sell PLEX window make
// (eve/client/script/ui/shared/inventory/plexVault.py, market/sellMulti.py). These are
// InvBrokerService methods; invBrokerService.js puts them on the class prototype.
//
// The client answers each call with a reference and then waits up to 10 s for a result notice
// carrying that reference (vgs/common/listeners.py): OnPlexItemAddedToInventory(itemID,
// reference) or OnPlexWithdrawFailed(errorKey, reference) for a withdrawal, OnPlexDeposited(
// reference) or OnPlexDepositFailed(errorKey, reference) for a deposit. The wallet runs as its own
// process in production, so the vault is debited and credited through its async commands. It registers for them
// only after the call returns, so the notice goes out after the reply.
//
// PLEX leaves the vault only to be sold (owner, 2026-10-28): a VaultToMarket withdrawal puts the
// PLEX in the hangar as a stack for the sell order the client places next; any other withdrawal
// is refused.

const crypto = require("crypto");
const path = require("path");

const {
  adjustCharacterPlexBalanceAsync,
  getCharacterWallet,
} = require(path.join(__dirname, "../../account/walletState"));
const {
  giveItemToHangarForSession,
  syncInventoryItemForSession,
} = require(path.join(__dirname, "../../character/characterState"));
const {
  consumeInventoryItemQuantity,
  findItemById,
  grantItemToOwnerLocation,
  restoreInventoryItemChangesAtomic,
} = require(path.join(__dirname, "../itemStore"));
const {
  resolveItemByTypeID,
} = require(path.join(__dirname, "../itemTypeRegistry"));
const {
  isVirtualEscrowLocationID,
} = require(path.join(__dirname, "../marketItemCustody"));
const {
  ASSET_SAFETY_FLAG_ID,
  ASSET_SAFETY_WRAP_TYPE_ID,
} = require(path.join(__dirname, "../../structure/structureAssetSafetyState"));
const { getDockedLocationID } = require(path.join(__dirname, "../../structure/structureLocation"));
const worldData = require(path.join(__dirname, "../../../space/worldData"));
const log = require(path.join(__dirname, "../../../utils/logger"));

const TYPE_PLEX = 44992;
const FLAG_HANGAR = 4;
const INVOICE_VAULT_TO_MARKET = "VaultToMarket";
const INVOICE_INVENTORY_TO_VAULT = "InventoryToVault";
const RESULT_NOTICE_DELAY_MS = 50;

function newReference() {
  return crypto.randomUUID();
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function isPlexDepositSource(item, characterID) {
  const visited = new Set();
  for (let current = item; current; current = findItemById(current.locationID)) {
    const locationID = positiveInteger(current.locationID);
    if (!locationID || visited.has(locationID) || Number(current.ownerID) !== characterID ||
        Number(current.typeID) === ASSET_SAFETY_WRAP_TYPE_ID || Number(current.flagID) === ASSET_SAFETY_FLAG_ID ||
        isVirtualEscrowLocationID(locationID)) {
      return false;
    }
    visited.add(locationID);
    if (worldData.getStationByID(locationID) || worldData.getSolarSystemByID(locationID)) {
      return true;
    }
    // Upwell records live separately from inventory. Trade containers are
    // virtual and never resolve to a physical root.
    if (require("../../structure/structureState").getStructureByID(locationID, { refresh: false })) {
      return true;
    }
  }
  return false;
}

// Puts back PLEX taken from a stack for a deposit the vault refused. The stack
// is restored as it was; if it changed while the vault was being credited, the
// PLEX is granted back to the location and hangar flag the stack was in.
function returnConsumedPlex(session, item, quantity, consumedChanges) {
  let result = restoreInventoryItemChangesAtomic(consumedChanges);
  if (!result || result.success !== true) {
    const plexType = resolveItemByTypeID(TYPE_PLEX);
    result = plexType
      ? grantItemToOwnerLocation(item.ownerID, item.locationID, item.flagID, plexType, quantity)
      : null;
  }
  if (!result || result.success !== true) {
    log.error(
      `[PlexVault] deposit refused by the vault and ${quantity} PLEX could not be returned ` +
        `char=${item.ownerID} item=${item.itemID} location=${item.locationID} ` +
        `error=${result && result.errorMsg}`,
    );
    return false;
  }
  for (const change of (result.data && result.data.changes) || []) {
    if (change && change.item) {
      syncInventoryItemForSession(session, change.item, change.previousData || {}, {
        emitCfgLocation: false,
      });
    }
  }
  return true;
}

function sendResultNotice(session, name, args) {
  setTimeout(() => {
    if (session && typeof session.sendNotification === "function") {
      session.sendNotification(name, "charid", args);
    }
  }, RESULT_NOTICE_DELAY_MS);
}

module.exports = {
  // args: quantity, locationID, invoiceType, flagID, otherPartyID
  async Handle_WithdrawPlexFromVault(args, session) {
    const reference = newReference();
    const charID = positiveInteger(session && (session.characterID || session.charid));
    const quantity = positiveInteger(args && args[0]);
    const invoiceType = String(args && args[2] || "");
    const fail = (errorKey) => {
      log.debug(
        `[PlexVault] withdraw refused char=${charID} quantity=${quantity} invoice=${invoiceType} error=${errorKey}`,
      );
      sendResultNotice(session, "OnPlexWithdrawFailed", [errorKey, reference]);
      return reference;
    };

    if (!charID) {
      return fail("PlexWithdrawalAccountNotFound");
    }
    if (invoiceType !== INVOICE_VAULT_TO_MARKET) {
      return fail("PlexWithdrawalInternalError");
    }
    const locationID = positiveInteger(args && args[1]);
    if (!locationID || locationID !== getDockedLocationID(session) || positiveInteger(args && args[3]) !== FLAG_HANGAR) {
      return fail("PlexWithdrawalInternalError");
    }
    if (!quantity) {
      return fail("PlexWithdrawalInvalidAmount");
    }
    if (getCharacterWallet(charID).plexBalance < quantity) {
      return fail("PlexWithdrawalInsufficientFunds");
    }
    const plexType = resolveItemByTypeID(TYPE_PLEX);
    if (!plexType) {
      return fail("PlexWithdrawalInternalError");
    }

    const debit = await adjustCharacterPlexBalanceAsync(charID, -quantity, {
      requireSufficientFunds: true,
      description: "PLEX vault to market",
    });
    if (!debit || debit.success !== true) {
      return fail(
        debit && debit.errorMsg === "INSUFFICIENT_FUNDS"
          ? "PlexWithdrawalInsufficientFunds"
          : "PlexWithdrawalInternalError",
      );
    }
    const grant = giveItemToHangarForSession(session, plexType, quantity);
    const items = grant && grant.success && grant.data && Array.isArray(grant.data.items)
      ? grant.data.items
      : [];
    const item = items.find((entry) => Number(entry && entry.typeID) === TYPE_PLEX) || items[0];
    if (!item) {
      await adjustCharacterPlexBalanceAsync(charID, quantity, { description: "PLEX vault refund" });
      return fail("PlexWithdrawalInternalError");
    }
    sendResultNotice(session, "OnPlexItemAddedToInventory", [Number(item.itemID), reference]);
    return reference;
  },

  // args: locationID, itemID, quantity, invoiceType
  async Handle_DepositPlexToVault(args, session) {
    const reference = newReference();
    const charID = positiveInteger(session && (session.characterID || session.charid));
    const itemID = positiveInteger(args && args[1]);
    const quantity = positiveInteger(args && args[2]);
    const fail = (errorKey) => {
      log.debug(
        `[PlexVault] deposit refused char=${charID} item=${itemID} quantity=${quantity} error=${errorKey}`,
      );
      sendResultNotice(session, "OnPlexDepositFailed", [errorKey, reference]);
      return reference;
    };

    if (!charID) {
      return fail("PlexDepositAccountNotFound");
    }
    const dockedAt = getDockedLocationID(session);
    if (String(args?.[3] || "") !== INVOICE_INVENTORY_TO_VAULT || (dockedAt && positiveInteger(args?.[0]) !== dockedAt)) {
      return fail("PlexDepositInternalError");
    }
    const item = itemID ? findItemById(itemID) : null;
    if (
      !item ||
      Number(item.typeID) !== TYPE_PLEX ||
      !quantity ||
      !isPlexDepositSource(item, charID)
    ) {
      return fail("PlexDepositInvalidAmount");
    }
    const consume = consumeInventoryItemQuantity(itemID, quantity);
    if (!consume || consume.success !== true) {
      return fail("PlexDepositInvalidAmount");
    }
    for (const change of (consume.data && consume.data.changes) || []) {
      if (change && change.item) {
        syncInventoryItemForSession(session, change.item, change.previousData || {}, {
          emitCfgLocation: false,
        });
      }
    }
    const credit = await adjustCharacterPlexBalanceAsync(charID, quantity, {
      description: "PLEX inventory to vault",
    });
    if (!credit || credit.success !== true) {
      // The vault refused the credit, so the PLEX taken from the stack goes back.
      returnConsumedPlex(session, item, quantity, (consume.data && consume.data.changes) || []);
      return fail("PlexDepositInternalError");
    }
    sendResultNotice(session, "OnPlexDeposited", [reference]);
    return reference;
  },
};
