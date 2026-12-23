"use strict";
const { cloneValue: walkCloneValue } = require("../../common/clone");
const { getPersistedCorporationAuthority, corporationAuthorityHasRole } = require("./corporationAuthority");
const { resolveSessionCharacterID } = require("../_shared/sessionIdentity");
const { getStationByID } = require("../../space/worldData");
const { CONCORD_LP_ISSUER, concordLpRates } = require("./concordLpRates");

const path = require("path");

const log = require(path.join(__dirname, "../../utils/logger"));
// Ownership repository (strict): mutations are limited to the tables
// tableOwnership.js assigns to "service:corporation"; reads pass through unrestricted.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const database = createTableRepository("service:corporation", { strict: true });
const sessionRegistry = require(path.join(__dirname, "../chat/sessionRegistry"));
const {
  currentFileTime,
} = require(path.join(__dirname, "../_shared/serviceHelpers"));
const {
  getCorporationMember,
} = require(path.join(__dirname, "./corporationRuntimeState"));
const {
  getAllianceRecord,
  getCorporationRecord,
} = require(path.join(__dirname, "./corporationState"));
const {
  getDaysInAlliance,
} = require(path.join(__dirname, "./allianceViewState"));

const LP_WALLETS_TABLE = "lpWallets";
const EVERMARK_ISSUER_CORP_ID = 1000419;
// The credits that are points earned by a task. A pilot's "Earn Loyalty Points" achievement counts these and
// nothing else: not an admin adjustment, a refund of an LP store purchase, or an Evermark grant.
const ACHIEVEMENT_EARNING_CHANGE_TYPES = new Set(["mission_reward", "earned", "incursion_reward"]);
// Build 3698585's offline heraldry donation flag.
const EM_DONATION_MIN_MEMBERSHIP_DAYS = 30;
const CORP_ROLE_DIRECTOR = 1n;
const CORP_ROLE_BRAND_MANAGER = 34359738368n;

function getCharacterRecord(characterID) {
  const characterState = require(path.join(
    __dirname,
    "../character/characterState",
  ));
  return characterState && typeof characterState.getCharacterRecord === "function"
    ? characterState.getCharacterRecord(characterID)
    : null;
}

const DEFAULT_LP_WALLET_TABLE = Object.freeze({
  _meta: {
    generatedAt: null,
    lastUpdatedAt: null,
  },
  characterWallets: {},
  corporationWallets: {},
  operationReceipts: {},
});

function cloneValue(value) {
  return value === undefined ? JSON.parse(JSON.stringify(value)) : walkCloneValue(value);
}

function normalizePositiveInteger(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    return fallback;
  }
  return numeric;
}

function normalizeLpAmount(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return Math.max(0, Math.trunc(Number(fallback) || 0));
  }
  return Math.max(0, Math.trunc(numeric));
}

function getDaysSinceFiletime(rawValue) {
  try {
    const filetime = BigInt(String(rawValue || "0"));
    if (filetime <= 0n) {
      return 0;
    }
    const diff = currentFileTime() - filetime;
    if (diff <= 0n) {
      return 0;
    }
    return Number(diff / 864000000000n);
  } catch (_error) {
    // ignored: an unreadable time counts as 0 days
    return 0;
  }
}

function getCharacterCorporationMembershipStartDate(characterID, corporationID, characterRecord = null) {
  const corporationMember = getCorporationMember(corporationID, characterID);
  if (corporationMember && corporationMember.startDate) {
    return corporationMember.startDate;
  }

  return (
    characterRecord &&
    (characterRecord.startDateTime ||
      (Array.isArray(characterRecord.employmentHistory)
        ? characterRecord.employmentHistory.find(
            (entry) =>
              Number(entry && entry.corporationID) === Number(corporationID),
          )?.startDate
        : null) ||
      characterRecord.createDateTime)
  );
}

function validatePlayerCorporationDestination(corporationID) {
  const corporation = getCorporationRecord(corporationID);
  if (!corporation || corporation.isNPC === true) {
    return {
      success: false,
      errorMsg: "DESTINATION_CORPORATION_INVALID",
    };
  }
  if (Number(corporation.memberCount || 0) <= 0) {
    return {
      success: false,
      errorMsg: "DESTINATION_CORPORATION_EMPTY",
    };
  }
  return {
    success: true,
    data: corporation,
  };
}

function buildCharacterEvermarkDestinationSet(characterRecord, session) {
  const characterID = normalizePositiveInteger(
    session && session.characterID,
    normalizePositiveInteger(characterRecord && characterRecord.characterID, 0),
  );
  const sourceCorporationID = normalizePositiveInteger(
    session && (session.corporationID || session.corpid),
    normalizePositiveInteger(characterRecord && characterRecord.corporationID, 0),
  );
  if (!sourceCorporationID) {
    return [];
  }

  const sourceCorporation = getCorporationRecord(sourceCorporationID);
  if (!sourceCorporation || sourceCorporation.isNPC === true) {
    return [];
  }

  const corpMembershipDays = getDaysSinceFiletime(
    getCharacterCorporationMembershipStartDate(
      characterID,
      sourceCorporationID,
      characterRecord,
    ),
  );
  if (corpMembershipDays < EM_DONATION_MIN_MEMBERSHIP_DAYS) {
    return [];
  }

  const allowed = new Set([sourceCorporationID]);
  const allianceID = normalizePositiveInteger(sourceCorporation.allianceID, 0);
  if (!allianceID) {
    return [...allowed];
  }

  if (getDaysInAlliance(allianceID, sourceCorporationID) < EM_DONATION_MIN_MEMBERSHIP_DAYS) {
    return [...allowed];
  }

  const alliance = getAllianceRecord(allianceID);
  const executorCorpID = normalizePositiveInteger(
    alliance && (alliance.executorCorpID || alliance.executorCorporationID),
    0,
  );
  if (
    executorCorpID &&
    executorCorpID !== sourceCorporationID &&
    getDaysInAlliance(allianceID, executorCorpID) >= EM_DONATION_MIN_MEMBERSHIP_DAYS
  ) {
    allowed.add(executorCorpID);
  }
  return [...allowed];
}

function getPersonalEvermarkDonationEligibility(session) {
  const authority = getPersistedCorporationAuthority(session);
  const recipients = authority
    ? buildCharacterEvermarkDestinationSet(getCharacterRecord(authority.characterID), {
        characterID: authority.characterID,
        corporationID: authority.corporationID,
      }).filter(id => validatePlayerCorporationDestination(id).success)
    : [];
  return { minimumDays: EM_DONATION_MIN_MEMBERSHIP_DAYS, recipients };
}

function buildCorporationEvermarkDestinationSet(sourceCorporationID, session) {
  const sourceCorporation = getCorporationRecord(sourceCorporationID);
  if (!sourceCorporation || sourceCorporation.isNPC === true) {
    return [];
  }

  const allianceID = normalizePositiveInteger(
    session && (session.allianceID || session.allianceid),
    normalizePositiveInteger(sourceCorporation.allianceID, 0),
  );
  if (!allianceID) {
    return [];
  }
  if (getDaysInAlliance(allianceID, sourceCorporationID) < EM_DONATION_MIN_MEMBERSHIP_DAYS) {
    return [];
  }

  const alliance = getAllianceRecord(allianceID);
  const executorCorpID = normalizePositiveInteger(
    alliance && (alliance.executorCorpID || alliance.executorCorporationID),
    0,
  );
  if (!executorCorpID) {
    return [];
  }

  const allowed = new Set();
  if (executorCorpID === sourceCorporationID) {
    for (const memberCorporationID of alliance.memberCorporationIDs || []) {
      const normalizedMemberCorporationID = normalizePositiveInteger(memberCorporationID, 0);
      if (
        normalizedMemberCorporationID &&
        normalizedMemberCorporationID !== sourceCorporationID &&
        getDaysInAlliance(allianceID, normalizedMemberCorporationID) >= EM_DONATION_MIN_MEMBERSHIP_DAYS
      ) {
        allowed.add(normalizedMemberCorporationID);
      }
    }
  } else if (getDaysInAlliance(allianceID, executorCorpID) >= EM_DONATION_MIN_MEMBERSHIP_DAYS) {
    allowed.add(executorCorpID);
  }

  return [...allowed];
}

function readLpWalletTable() {
  const result = database.read(LP_WALLETS_TABLE, "/");
  if (!result.success || !result.data || typeof result.data !== "object") {
    return cloneValue(DEFAULT_LP_WALLET_TABLE);
  }

  return {
    _meta:
      result.data._meta && typeof result.data._meta === "object"
        ? {
          generatedAt: result.data._meta.generatedAt || null,
          lastUpdatedAt: result.data._meta.lastUpdatedAt || null,
        }
        : cloneValue(DEFAULT_LP_WALLET_TABLE._meta),
    characterWallets:
      result.data.characterWallets && typeof result.data.characterWallets === "object"
        ? cloneValue(result.data.characterWallets)
        : {},
    corporationWallets:
      result.data.corporationWallets && typeof result.data.corporationWallets === "object"
        ? cloneValue(result.data.corporationWallets)
        : {},
    operationReceipts:
      result.data.operationReceipts && typeof result.data.operationReceipts === "object"
        ? cloneValue(result.data.operationReceipts)
        : {},
  };
}

function writeLpWalletTable(table) {
  const nextTable = {
    _meta: {
      generatedAt:
        table &&
        table._meta &&
        table._meta.generatedAt
          ? String(table._meta.generatedAt)
          : null,
      lastUpdatedAt: new Date().toISOString(),
    },
    characterWallets:
      table && table.characterWallets && typeof table.characterWallets === "object"
        ? cloneValue(table.characterWallets)
        : {},
    corporationWallets:
      table && table.corporationWallets && typeof table.corporationWallets === "object"
        ? cloneValue(table.corporationWallets)
        : {},
    operationReceipts:
      table && table.operationReceipts && typeof table.operationReceipts === "object"
        ? cloneValue(table.operationReceipts)
        : {},
  };
  const result = database.write(LP_WALLETS_TABLE, "/", nextTable);
  if (!result.success) {
    return {
      success: false,
      errorMsg: result.errorMsg || "WRITE_FAILED",
    };
  }
  return {
    success: true,
    data: nextTable,
  };
}

// LU: a balance change, a balance read and a receipt lookup work on their own rows. Stock cloned the whole table, every
// receipt ever kept included, for each of them and wrote it back as one root write, which the next save compares row by
// row: the longer a world had run, the longer each LP credit stalled it. The stored table is the same.
function lpWalletRows(group) {
  const result = database.read(LP_WALLETS_TABLE, "/");
  const rows = result.success && result.data ? result.data[group] : null;
  return rows && typeof rows === "object" ? rows : {};
}

function readLpWalletRow(group, key) {
  const rows = lpWalletRows(group);
  return Object.prototype.hasOwnProperty.call(rows, key) ? cloneValue(rows[key]) : undefined;
}

// value undefined removes the row.
function writeLpWalletRow(group, key, value) {
  // A "/" in a key would read as a path, so its group is written whole.
  if (key.includes("/")) {
    const rows = lpWalletRows(group);
    if (value === undefined) delete rows[key];
    else rows[key] = value;
    return database.write(LP_WALLETS_TABLE, `/${group}`, rows);
  }
  const rowPath = `/${group}/${key}`;
  if (value !== undefined) return database.write(LP_WALLETS_TABLE, rowPath, value);
  return Object.prototype.hasOwnProperty.call(lpWalletRows(group), key)
    ? database.remove(LP_WALLETS_TABLE, rowPath)
    : { success: true };
}

function writeLpWalletMeta() {
  const generatedAt = lpWalletRows("_meta").generatedAt;
  return database.write(LP_WALLETS_TABLE, "/_meta", {
    generatedAt: generatedAt ? String(generatedAt) : null,
    lastUpdatedAt: new Date().toISOString(),
  });
}

function normalizeWalletRows(source) {
  return Object.entries(source && typeof source === "object" ? source : {})
    .map(([issuerCorpID, amount]) => ({
      issuerCorpID: normalizePositiveInteger(issuerCorpID, 0),
      amount: normalizeLpAmount(amount, 0),
    }))
    .filter((entry) => entry.issuerCorpID > 0 && entry.amount > 0)
    .sort((left, right) => left.issuerCorpID - right.issuerCorpID);
}

function getCharacterWalletLPBalances(characterID) {
  const normalizedCharacterID = normalizePositiveInteger(characterID, 0);
  if (!normalizedCharacterID) {
    return [];
  }

  return normalizeWalletRows(readLpWalletRow("characterWallets", String(normalizedCharacterID)));
}

/**
 * Drop a deleted character's LP wallet.
 *
 * Character deletion's purge, owned here rather than executed against the
 * `lpWallets` table from the character service. Corporation wallets and every
 * other character's are untouched. Idempotent.
 */
function purgeCharacterWallet(characterID) {
  const normalizedCharacterID = normalizePositiveInteger(characterID, 0);
  if (!normalizedCharacterID) {
    return { success: false, errorMsg: "INVALID_CHARACTER_ID", removed: false };
  }

  const table = readLpWalletTable();
  const key = String(normalizedCharacterID);
  if (!Object.prototype.hasOwnProperty.call(table.characterWallets || {}, key)) {
    return { success: true, removed: false };
  }

  delete table.characterWallets[key];
  writeLpWalletTable(table);
  return { success: true, removed: true };
}

function getCorporationWalletLPBalances(corporationID) {
  const normalizedCorporationID = normalizePositiveInteger(corporationID, 0);
  if (!normalizedCorporationID) {
    return [];
  }

  return normalizeWalletRows(readLpWalletRow("corporationWallets", String(normalizedCorporationID)));
}

function getCharacterWalletLPBalance(characterID, issuerCorpID) {
  const normalizedIssuerCorpID = normalizePositiveInteger(issuerCorpID, 0);
  return getCharacterWalletLPBalances(characterID)
    .find((entry) => entry.issuerCorpID === normalizedIssuerCorpID)
    ?.amount || 0;
}

function getCorporationWalletLPBalance(corporationID, issuerCorpID) {
  const normalizedIssuerCorpID = normalizePositiveInteger(issuerCorpID, 0);
  return getCorporationWalletLPBalances(corporationID)
    .find((entry) => entry.issuerCorpID === normalizedIssuerCorpID)
    ?.amount || 0;
}

function exchangeConcordLp(session, issuerID, amount) {
  const characterID = resolveSessionCharacterID(session);
  const stationID = Number(session?.stationID || session?.stationid);
  const rate = concordLpRates.get(issuerID);
  if (!characterID || !Number.isSafeInteger(stationID) || !getStationByID(stationID) ||
      !rate || !Number.isSafeInteger(amount) || amount <= 0) {
    return { success: false, errorMsg: "INVALID_EXCHANGE" };
  }

  const wallet = readLpWalletRow("characterWallets", String(characterID)) || {};
  const source = normalizeLpAmount(wallet[CONCORD_LP_ISSUER]);
  const target = normalizeLpAmount(wallet[issuerID]);
  const cost = Math.ceil(amount / rate);
  if (amount > Math.floor(source * rate) || cost > source) {
    return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
  }
  // Both issuers are stored in the same character wallet. Apply the debit and
  // credit together before emitting either balance notification.
  if (target + amount > 0x7fffffff || issuerID === CONCORD_LP_ISSUER) {
    return { success: false, errorMsg: "INVALID_EXCHANGE" };
  }
  wallet[issuerID] = target + amount;
  if (source === cost) delete wallet[CONCORD_LP_ISSUER];
  else wallet[CONCORD_LP_ISSUER] = source - cost;
  let result = writeLpWalletRow("characterWallets", String(characterID), wallet);
  if (result.success) result = writeLpWalletMeta();
  if (!result.success) return { success: false, errorMsg: result.errorMsg || "WRITE_FAILED" };
  notifyCharacterLpBalanceChange(characterID, CONCORD_LP_ISSUER, source, source - cost, "exchange");
  notifyCharacterLpBalanceChange(characterID, issuerID, target, target + amount, "exchange");
  return { success: true };
}

function notifyCharacterLpBalanceChange(characterID, issuerCorpID, previousAmount, nextAmount, changeType = "set") {
  const normalizedCharacterID = normalizePositiveInteger(characterID, 0);
  const normalizedIssuerCorpID = normalizePositiveInteger(issuerCorpID, 0);
  if (!normalizedCharacterID || !normalizedIssuerCorpID) {
    return;
  }

  for (const session of sessionRegistry.getSessions()) {
    if (
      Number(session && session.characterID) !== normalizedCharacterID ||
      typeof session.sendNotification !== "function"
    ) {
      continue;
    }
    session.sendNotification("OnLPChange", "clientID", [
      String(changeType || "set"),
      normalizedIssuerCorpID,
      normalizeLpAmount(previousAmount, 0),
      normalizeLpAmount(nextAmount, 0),
    ]);
  }
}

function notifyCorporationLpBalanceChange(corporationID, issuerCorpID, reason = "set") {
  const normalizedCorporationID = normalizePositiveInteger(corporationID, 0);
  const normalizedIssuerCorpID = normalizePositiveInteger(issuerCorpID, 0);
  if (!normalizedCorporationID || !normalizedIssuerCorpID) {
    return;
  }

  for (const session of sessionRegistry.getSessions()) {
    if (
      Number(session && (session.corporationID || session.corpid)) !== normalizedCorporationID ||
      typeof session.sendNotification !== "function"
    ) {
      continue;
    }
    session.sendNotification("OnCorpLPChange", "clientID", [
      String(reason || "set"),
      normalizedIssuerCorpID,
    ]);
  }
}

function updateWalletBalance(kind, ownerID, issuerCorpID, updater, options = {}) {
  const normalizedOwnerID = normalizePositiveInteger(ownerID, 0);
  const normalizedIssuerCorpID = normalizePositiveInteger(issuerCorpID, 0);
  if (!normalizedOwnerID || !normalizedIssuerCorpID) {
    return {
      success: false,
      errorMsg: "INVALID_OWNER_OR_ISSUER",
    };
  }

  const hasIdempotencyKey = Object.prototype.hasOwnProperty.call(
    options,
    "idempotencyKey",
  );
  const idempotencyKey = hasIdempotencyKey
    ? String(options.idempotencyKey || "").trim()
    : null;
  if (hasIdempotencyKey && !idempotencyKey) {
    return { success: false, errorMsg: "IDEMPOTENCY_KEY_INVALID" };
  }
  const idempotencyFingerprint = idempotencyKey
    ? String(options.idempotencyFingerprint || "")
    : null;
  if (idempotencyKey) {
    const existingReceipt = readLpWalletRow("operationReceipts", idempotencyKey);
    if (existingReceipt) {
      if (existingReceipt.fingerprint !== idempotencyFingerprint) {
        return { success: false, errorMsg: "IDEMPOTENCY_KEY_REUSED" };
      }
      return {
        success: true,
        ...cloneValue(existingReceipt.result),
        duplicate: true,
      };
    }
  }
  const walletKey = kind === "corporation" ? "corporationWallets" : "characterWallets";
  const ownerKey = String(normalizedOwnerID);
  const issuerKey = String(normalizedIssuerCorpID);
  const storedWallet = readLpWalletRow(walletKey, ownerKey);
  const wallet = storedWallet && typeof storedWallet === "object" ? storedWallet : {};
  const previousAmount = normalizeLpAmount(wallet[issuerKey], 0);
  const minimumPreviousAmount = normalizeLpAmount(
    options.minimumPreviousAmount,
    0,
  );
  if (minimumPreviousAmount > 0 && previousAmount < minimumPreviousAmount) {
    return {
      success: false,
      errorMsg: "INSUFFICIENT_FUNDS",
      data: {
        ownerID: normalizedOwnerID,
        issuerCorpID: normalizedIssuerCorpID,
        previousAmount,
        requiredAmount: minimumPreviousAmount,
      },
    };
  }
  const nextAmount = normalizeLpAmount(updater(previousAmount), previousAmount);

  if (nextAmount > 0) wallet[issuerKey] = nextAmount;
  else delete wallet[issuerKey];

  const resultData = {
    ownerID: normalizedOwnerID,
    issuerCorpID: normalizedIssuerCorpID,
    previousAmount,
    amount: nextAmount,
    delta: nextAmount - previousAmount,
  };
  // One save batch takes all three (no await between). The receipt goes first and is taken back if it or the wallet
  // write is refused or throws, so the retry pays (or charges) once. If taking it back is refused too, it stays: the
  // retry then answers duplicate and that change is lost, never repeated.
  let writeResult;
  try {
    writeResult = idempotencyKey
      ? writeLpWalletRow("operationReceipts", idempotencyKey, {
        fingerprint: idempotencyFingerprint,
        result: { data: cloneValue(resultData) },
        createdAt: new Date().toISOString(),
      })
      : { success: true };
    if (writeResult.success) writeResult = writeLpWalletRow(walletKey, ownerKey, Object.keys(wallet).length > 0 ? wallet : undefined);
  } catch (error) {
    log.warn(`[LPWallet] write failed: ${error.message}`);
    writeResult = { success: false, errorMsg: "WRITE_FAILED" };
  }
  if (!writeResult.success && idempotencyKey) {
    try {
      const takenBack = writeLpWalletRow("operationReceipts", idempotencyKey, undefined);
      if (!takenBack.success) log.warn(`[LPWallet] receipt ${idempotencyKey} kept without its change: ${takenBack.errorMsg}`);
    } catch (error) {
      log.warn(`[LPWallet] receipt ${idempotencyKey} kept without its change: ${error.message}`);
    }
  }
  if (writeResult.success) writeResult = writeLpWalletMeta();
  if (!writeResult.success) {
    return { success: false, errorMsg: writeResult.errorMsg || "WRITE_FAILED" };
  }

  if (kind === "corporation") {
    notifyCorporationLpBalanceChange(
      normalizedOwnerID,
      normalizedIssuerCorpID,
      options.reason || "set",
    );
  } else {
    notifyCharacterLpBalanceChange(
      normalizedOwnerID,
      normalizedIssuerCorpID,
      previousAmount,
      nextAmount,
      options.changeType || "set",
    );
  }

  return {
    success: true,
    data: resultData,
  };
}

function setCharacterWalletLPBalance(characterID, issuerCorpID, amount, options = {}) {
  return updateWalletBalance(
    "character",
    characterID,
    issuerCorpID,
    () => normalizeLpAmount(amount, 0),
    { changeType: options.changeType || "set" },
  );
}

function adjustCharacterWalletLPBalanceDurable(characterID, issuerCorpID, delta, options = {}) {
  const result = adjustCharacterWalletLPBalance(characterID, issuerCorpID, delta, options);
  if (!result.success) return result;
  // Repeating the flush also fences a successful receipt whose previous reply
  // failed during persistence. The receipt and balance share this table.
  // X1-a (port 261126.2, bounded game-thread fences): a caller that opts in with { syncWaitMs, caller } gets the shared #430 bounded fence; a fence that is still
  // pending answers { success:false, ambiguous:true, pending:true } - the credit and its receipt are in memory and queued, and the SAME idempotency key retried
  // later returns the stored receipt and fences again (no second credit). Without syncWaitMs the fence is the full one, as before.
  const bounded = Number.isFinite(options.syncWaitMs) ? { syncWaitMs: options.syncWaitMs, caller: options.caller } : undefined;
  const flushed = database.flushTableSync(LP_WALLETS_TABLE, bounded);
  if (flushed?.success) return result;
  return { success: false, ambiguous: true, ...(flushed?.pending === true ? { pending: true } : {}), errorMsg: flushed?.errorMsg || "LP_WALLET_FLUSH_FAILED" };
}
function adjustCharacterWalletLPBalance(characterID, issuerCorpID, delta, options = {}) {
  const normalizedDelta = Math.trunc(Number(delta) || 0);
  const normalizedCharacterID = normalizePositiveInteger(characterID, 0);
  const normalizedIssuerCorpID = normalizePositiveInteger(issuerCorpID, 0);
  const result = updateWalletBalance(
    "character",
    normalizedCharacterID,
    normalizedIssuerCorpID,
    (previousAmount) => Math.max(0, previousAmount + normalizedDelta),
    {
      changeType: options.changeType || "set",
      ...(options.requireSufficientFunds === true && normalizedDelta < 0
        ? { minimumPreviousAmount: Math.abs(normalizedDelta) }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(options, "idempotencyKey")
        ? {
            idempotencyKey: options.idempotencyKey,
            idempotencyFingerprint: JSON.stringify({
              kind: "character",
              ownerID: normalizedCharacterID,
              issuerCorpID: normalizedIssuerCorpID,
              delta: normalizedDelta,
            }),
          }
        : {}),
    },
  );
  // Advance the "Earn N LP for any corporation" AIR daily goal by LP earned.
  // Positive deltas only (ignores LP-store spends and other debits). Evermarks
  // are LP under the Evermark issuer corp and are not corporation loyalty points,
  // so they don't count (and this avoids the daily-goal EM reward self-triggering
  // the goal). A credit taxed by the member's corporation passes grossEarned:
  // the goal counts LP before corporation tax (patch 22.01), not the net that
  // reached the wallet. Defensive so bookkeeping can never disrupt the LP wallet
  // mutation.
  const earned = Object.prototype.hasOwnProperty.call(options, "grossEarned")
    ? Math.trunc(Number(options.grossEarned) || 0)
    : normalizedDelta;
  if (
    result && result.success && result.duplicate !== true &&
    normalizedDelta >= 0 &&
    earned > 0 &&
    normalizedIssuerCorpID !== EVERMARK_ISSUER_CORP_ID
  ) {
    try {
      require(path.join(
        __dirname,
        "../dailyGoals/dailyGoalsState",
      )).recordActivity(Number(characterID) || 0, "earn_loyalty_points", earned);
    } catch (dailyGoalError) {
      log.debug(
        `[LPWalletState] daily-goal earn_loyalty_points hook failed: ${dailyGoalError.message}`,
      );
    }
  }
  // Earn Loyalty Points in the achievement catalogue: the credit's own idempotency key is the receipt, so a
  // credit that is answered again after a restart (duplicate) reports again and still counts once. Like the
  // daily goal it counts the points before corporation tax.
  if (
    result && result.success &&
    normalizedDelta >= 0 &&
    earned > 0 &&
    ACHIEVEMENT_EARNING_CHANGE_TYPES.has(options.changeType) &&
    options.idempotencyKey &&
    normalizedIssuerCorpID !== EVERMARK_ISSUER_CORP_ID
  ) {
    try {
      require(path.join(
        __dirname,
        "../achievement/achievementRuntime",
      )).recordLoyaltyPointsEarned(
        normalizedCharacterID,
        normalizedIssuerCorpID,
        earned,
        options.idempotencyKey,
      );
    } catch (achievementError) {
      log.debug(
        `[LPWalletState] achievement earn_loyalty_points hook failed: ${achievementError.message}`,
      );
    }
  }
  return result;
}

function setCorporationWalletLPBalance(corporationID, issuerCorpID, amount, options = {}) {
  return updateWalletBalance(
    "corporation",
    corporationID,
    issuerCorpID,
    () => normalizeLpAmount(amount, 0),
    { reason: options.reason || "set" },
  );
}

function adjustCorporationWalletLPBalance(corporationID, issuerCorpID, delta, options = {}) {
  const normalizedDelta = Math.trunc(Number(delta) || 0);
  const normalizedCorporationID = normalizePositiveInteger(corporationID, 0);
  const normalizedIssuerCorpID = normalizePositiveInteger(issuerCorpID, 0);
  return updateWalletBalance(
    "corporation",
    normalizedCorporationID,
    normalizedIssuerCorpID,
    (previousAmount) => Math.max(0, previousAmount + normalizedDelta),
    {
      reason: options.reason || "set",
      ...(options.requireSufficientFunds === true && normalizedDelta < 0
        ? { minimumPreviousAmount: Math.abs(normalizedDelta) }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(options, "idempotencyKey")
        ? {
            idempotencyKey: options.idempotencyKey,
            idempotencyFingerprint: JSON.stringify({
              kind: "corporation",
              ownerID: normalizedCorporationID,
              issuerCorpID: normalizedIssuerCorpID,
              delta: normalizedDelta,
            }),
          }
        : {}),
    },
  );
}

function transferCharacterWalletLPToCorporation(session, destinationCorporationID, issuerCorpID, amount) {
  const characterID = normalizePositiveInteger(session && session.characterID, 0);
  const normalizedDestinationCorporationID = normalizePositiveInteger(destinationCorporationID, 0);
  const normalizedIssuerCorpID = normalizePositiveInteger(issuerCorpID, 0);
  const normalizedAmount = normalizeLpAmount(amount, 0);
  if (!characterID || !normalizedDestinationCorporationID || !normalizedIssuerCorpID || normalizedAmount <= 0) {
    return {
      success: false,
      errorMsg: "INVALID_TRANSFER",
    };
  }

  const destinationValidation = validatePlayerCorporationDestination(normalizedDestinationCorporationID);
  if (!destinationValidation.success) {
    return destinationValidation;
  }

  const currentBalance = getCharacterWalletLPBalance(characterID, normalizedIssuerCorpID);
  if (currentBalance < normalizedAmount) {
    return {
      success: false,
      errorMsg: "INSUFFICIENT_FUNDS",
    };
  }

  if (normalizedIssuerCorpID === EVERMARK_ISSUER_CORP_ID) {
    if (!getPersonalEvermarkDonationEligibility(session).recipients.includes(normalizedDestinationCorporationID)) {
      return {
        success: false,
        errorMsg: "DESTINATION_NOT_ALLOWED",
      };
    }
  }

  const debitResult = adjustCharacterWalletLPBalance(
    characterID,
    normalizedIssuerCorpID,
    -normalizedAmount,
    { changeType: "transfer_out" },
  );
  if (!debitResult.success) {
    return debitResult;
  }

  const creditResult = adjustCorporationWalletLPBalance(
    normalizedDestinationCorporationID,
    normalizedIssuerCorpID,
    normalizedAmount,
    { reason: "transfer_in" },
  );
  if (!creditResult.success) {
    adjustCharacterWalletLPBalance(
      characterID,
      normalizedIssuerCorpID,
      normalizedAmount,
      { changeType: "transfer_rollback" },
    );
    return creditResult;
  }

  return {
    success: true,
    data: {
      sourceCharacterID: characterID,
      destinationCorporationID: normalizedDestinationCorporationID,
      issuerCorpID: normalizedIssuerCorpID,
      amount: normalizedAmount,
      sourceNewBalance: debitResult.data.amount,
      destinationNewBalance: creditResult.data.amount,
    },
  };
}

function transferCorporationWalletLPToCorporation(session, destinationCorporationID, issuerCorpID, amount) {
  const sourceCorporationID = normalizePositiveInteger(
    session && (session.corporationID || session.corpid),
    0,
  );
  const normalizedDestinationCorporationID = normalizePositiveInteger(destinationCorporationID, 0);
  const normalizedIssuerCorpID = normalizePositiveInteger(issuerCorpID, 0);
  const normalizedAmount = normalizeLpAmount(amount, 0);
  if (!sourceCorporationID || !normalizedDestinationCorporationID || !normalizedIssuerCorpID || normalizedAmount <= 0) {
    return {
      success: false,
      errorMsg: "INVALID_TRANSFER",
    };
  }

  const authority = getPersistedCorporationAuthority(session);
  const requiredRoleMask =
    normalizedIssuerCorpID === EVERMARK_ISSUER_CORP_ID
      ? CORP_ROLE_BRAND_MANAGER
      : CORP_ROLE_DIRECTOR;
  if (!corporationAuthorityHasRole(authority, requiredRoleMask)) {
    return {
      success: false,
      errorMsg: "ACCESS_DENIED",
    };
  }

  if (normalizedDestinationCorporationID === sourceCorporationID) {
    return {
      success: false,
      errorMsg: "DESTINATION_NOT_ALLOWED",
    };
  }

  const destinationValidation = validatePlayerCorporationDestination(normalizedDestinationCorporationID);
  if (!destinationValidation.success) {
    return destinationValidation;
  }

  const currentBalance = getCorporationWalletLPBalance(sourceCorporationID, normalizedIssuerCorpID);
  if (currentBalance < normalizedAmount) {
    return {
      success: false,
      errorMsg: "INSUFFICIENT_FUNDS",
    };
  }

  if (normalizedIssuerCorpID === EVERMARK_ISSUER_CORP_ID) {
    const allowedDestinations = buildCorporationEvermarkDestinationSet(sourceCorporationID, session);
    if (!allowedDestinations.includes(normalizedDestinationCorporationID)) {
      return {
        success: false,
        errorMsg: "DESTINATION_NOT_ALLOWED",
      };
    }
  }

  const debitResult = adjustCorporationWalletLPBalance(
    sourceCorporationID,
    normalizedIssuerCorpID,
    -normalizedAmount,
    { reason: "transfer_out" },
  );
  if (!debitResult.success) {
    return debitResult;
  }

  const creditResult = adjustCorporationWalletLPBalance(
    normalizedDestinationCorporationID,
    normalizedIssuerCorpID,
    normalizedAmount,
    { reason: "transfer_in" },
  );
  if (!creditResult.success) {
    adjustCorporationWalletLPBalance(
      sourceCorporationID,
      normalizedIssuerCorpID,
      normalizedAmount,
      { reason: "transfer_rollback" },
    );
    return creditResult;
  }

  return {
    success: true,
    data: {
      sourceCorporationID,
      destinationCorporationID: normalizedDestinationCorporationID,
      issuerCorpID: normalizedIssuerCorpID,
      amount: normalizedAmount,
      sourceNewBalance: debitResult.data.amount,
      destinationNewBalance: creditResult.data.amount,
    },
  };
}

/**
 * Read-only lookup of the receipt an LP idempotency key committed, and the
 * whole set of them. Recovery passes need this as the source of truth for
 * "did this LP leg already pay", because a saga's own checkpoint flag can be
 * lost after the credit lands.
 */
function getOperationReceipt(idempotencyKey) {
  const key = String(idempotencyKey || "").trim();
  if (!key) {
    return null;
  }
  return readLpWalletRow("operationReceipts", key) || null;
}

function listOperationReceiptKeys() {
  return Object.keys(lpWalletRows("operationReceipts"));
}

module.exports = {
  LP_WALLETS_TABLE,
  EVERMARK_ISSUER_CORP_ID,
  getOperationReceipt,
  listOperationReceiptKeys,
  getCharacterWalletLPBalances,
  getCorporationWalletLPBalances,
  getCharacterWalletLPBalance,
  getPersonalEvermarkDonationEligibility,
  exchangeConcordLp,
  getCorporationWalletLPBalance,
  purgeCharacterWallet,
  setCharacterWalletLPBalance,
  adjustCharacterWalletLPBalance,
  adjustCharacterWalletLPBalanceDurable,
  setCorporationWalletLPBalance,
  adjustCorporationWalletLPBalance,
  transferCharacterWalletLPToCorporation,
  transferCorporationWalletLPToCorporation,
  _testing: {
    readLpWalletTable,
    writeLpWalletTable,
    buildCharacterEvermarkDestinationSet,
    buildCorporationEvermarkDestinationSet,
  },
};
