const path = require("path");

const database = require(path.join(__dirname, "../../gameStore"));
const sessionRegistry = require(path.join(
  __dirname,
  "../chat/sessionRegistry",
));
const { currentFileTime } = require(path.join(
  __dirname,
  "../_shared/serviceHelpers",
));
const {
  CORPORATION_RUNTIME_TABLE,
  getCorporationRuntime,
  updateCorporationRuntime,
} = process.env.EVEJS_WALLET_AUTHORITY_OWNER === "1"
  ? require(path.join(__dirname, "../account/walletAuthorityOwnerState"))
  : require(path.join(__dirname, "./corporationRuntimeState"));
const {
  WALLET_COMMAND_TYPE,
  executeWalletCommand,
  executeWalletCommandAsync,
  registerWalletCommandHandlers,
} = require(path.join(__dirname, "../account/walletCommandAuthority"));
const walletAuthorityProjection = require(path.join(
  __dirname,
  "../account/walletAuthorityProjection",
));

const CORPORATION_WALLET_KEY_START = 1000;
const CORPORATION_WALLET_KEY_END = 1006;
const MAX_JOURNAL_ENTRIES = 100;
const MAX_TRANSACTION_ENTRIES = 2000;
const MAX_MARKET_TRANSACTION_ENTRIES = 2000;
const FILETIME_UNIX_EPOCH = 116444736000000000n;
const FILETIME_TICKS_PER_MS = 10000n;
const LAST_30_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeMoney(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.round(numeric * 100) / 100;
}

function buildMarshalRealMoney(value, fallback = 0) {
  return {
    type: "real",
    value: normalizeMoney(value, fallback),
  };
}

function normalizeCorporationWalletKey(rawValue) {
  const numeric = Number(rawValue);
  if (Number.isInteger(numeric)) {
    if (numeric >= CORPORATION_WALLET_KEY_START && numeric <= CORPORATION_WALLET_KEY_END) {
      return numeric;
    }
  }

  const text = String(rawValue || "").trim().toLowerCase();
  if (text === "cash") {
    return CORPORATION_WALLET_KEY_START;
  }
  const match = /^cash([2-7])$/.exec(text);
  if (match) {
    return CORPORATION_WALLET_KEY_START + Number(match[1]) - 1;
  }

  return CORPORATION_WALLET_KEY_START;
}

function normalizePositiveInteger(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.max(0, Math.trunc(numeric));
}

function getCorporationWalletKeyName(accountKey) {
  const normalizedKey = normalizeCorporationWalletKey(accountKey);
  const offset = normalizedKey - CORPORATION_WALLET_KEY_START;
  return offset <= 0 ? "cash" : `cash${offset + 1}`;
}

function buildLedgerEntry(corporationID, accountKey, amount, balance, options = {}) {
  const timestamp = currentFileTime().toString();
  const transactionID = Number(Date.now()) * 100 + Math.floor(Math.random() * 100);
  const description =
    Object.prototype.hasOwnProperty.call(options, "description") &&
    typeof options.description === "string"
      ? options.description
      : "Corporation wallet balance change";
  return {
    transactionID,
    transactionDate: timestamp,
    referenceID: Number(options.referenceID || transactionID) || transactionID,
    entryTypeID: Number(options.entryTypeID || 10) || 10,
    ownerID1: Number(options.ownerID1 || corporationID) || corporationID,
    ownerID2: Number(options.ownerID2 || 0) || 0,
    accountKey,
    amount: normalizeMoney(amount, 0),
    balance: normalizeMoney(balance, 0),
    description,
    currency: Number(options.currency || 1) || 1,
    sortValue: Number(options.sortValue || 1) || 1,
  };
}

function normalizeMarketTransactionEntry(entry = {}, accountKey = CORPORATION_WALLET_KEY_START) {
  const normalizedAccountKey = normalizeCorporationWalletKey(
    entry.keyID ?? entry.accountKey ?? entry.accountID ?? accountKey,
  );
  return {
    transactionID: normalizePositiveInteger(entry.transactionID, 0),
    transactionDate:
      typeof entry.transactionDate === "bigint"
        ? entry.transactionDate.toString()
        : String(entry.transactionDate || "0"),
    typeID: normalizePositiveInteger(entry.typeID, 0),
    quantity: normalizePositiveInteger(entry.quantity, 0),
    price: normalizeMoney(entry.price, 0),
    stationID: normalizePositiveInteger(entry.stationID, 0),
    locationID: normalizePositiveInteger(entry.locationID ?? entry.stationID, 0),
    buyerID: normalizePositiveInteger(entry.buyerID, 0),
    sellerID: normalizePositiveInteger(entry.sellerID, 0),
    clientID: normalizePositiveInteger(entry.clientID, 0),
    accountID: normalizeCorporationWalletKey(entry.accountID ?? normalizedAccountKey),
    buyerAccountID: normalizeCorporationWalletKey(entry.buyerAccountID ?? normalizedAccountKey),
    sellerAccountID: normalizeCorporationWalletKey(entry.sellerAccountID ?? normalizedAccountKey),
    keyID: normalizedAccountKey,
    journalRefID: Math.trunc(Number(entry.journalRefID ?? entry.journal_ref_id) || -1),
  };
}

function appendLimited(list, entry, maxEntries) {
  list.push(entry);
  if (list.length > maxEntries) {
    list.splice(0, list.length - maxEntries);
  }
}

function fileTimeToDate(value) {
  try {
    const filetime = BigInt(String(value || "0"));
    if (filetime <= 0n) {
      return new Date(NaN);
    }
    return new Date(Number((filetime - FILETIME_UNIX_EPOCH) / FILETIME_TICKS_PER_MS));
  } catch (_error) {
    return new Date(NaN);
  }
}

function isLedgerEntryInMonth(entry, year, month) {
  const date = fileTimeToDate(entry && entry.transactionDate);
  if (Number.isNaN(date.valueOf())) {
    return false;
  }
  return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month;
}

function isLedgerEntryWithinLast30Days(entry) {
  const date = fileTimeToDate(entry && entry.transactionDate);
  if (Number.isNaN(date.valueOf())) {
    return false;
  }
  return date.getTime() >= Date.now() - LAST_30_DAYS_MS;
}

function filterLedgerEntries(entries = [], options = {}) {
  const year = Number(options.year);
  const month = Number(options.month);
  const hasMonthFilter = Number.isFinite(year) && Number.isFinite(month);
  return entries
    .filter((entry) => {
      if (hasMonthFilter) {
        return isLedgerEntryInMonth(entry, year, month);
      }
      if (options.last30DaysDefault) {
        return isLedgerEntryWithinLast30Days(entry);
      }
      return true;
    })
    .map((entry) => cloneValue(entry));
}

function getCorporationWallet(corporationID) {
  const projected = walletAuthorityProjection.getCorporationProjection(corporationID);
  if (projected) {
    return projected.wallet ? cloneValue(projected.wallet) : null;
  }
  const runtime = getCorporationRuntime(corporationID);
  if (!runtime || !runtime.wallet) {
    return null;
  }
  return cloneValue(runtime.wallet);
}

function getCorporationWalletDivision(corporationID, accountKey = CORPORATION_WALLET_KEY_START) {
  const wallet = getCorporationWallet(corporationID);
  const normalizedKey = normalizeCorporationWalletKey(accountKey);
  if (!wallet || !wallet.divisions || !wallet.divisions[String(normalizedKey)]) {
    return null;
  }
  return cloneValue(wallet.divisions[String(normalizedKey)]);
}

function getCorporationWalletBalance(corporationID, accountKey = CORPORATION_WALLET_KEY_START) {
  const division = getCorporationWalletDivision(corporationID, accountKey);
  return division ? normalizeMoney(division.balance, 0) : 0;
}

function normalizeWalletOperationID(value) {
  return String(value || "").trim().slice(0, 180);
}

function normalizeWalletOperationFingerprint(value) {
  return String(value || "").trim().slice(0, 512);
}

function getCorporationWalletOperation(corporationID, operationID) {
  const normalizedOperationID = normalizeWalletOperationID(operationID);
  if (!normalizedOperationID) {
    return null;
  }
  const wallet = getCorporationWallet(corporationID);
  const operation =
    wallet &&
    wallet.operationsByID &&
    wallet.operationsByID[normalizedOperationID];
  return operation ? cloneValue(operation) : null;
}

function applyCorporationWalletOperation(details = {}, options = {}) {
  const operationID = normalizeWalletOperationID(details.operationID);
  const fingerprint = normalizeWalletOperationFingerprint(details.fingerprint);
  const corporationID = Number(details.corporationID) || 0;
  const accountKey = normalizeCorporationWalletKey(
    details.accountKey || CORPORATION_WALLET_KEY_START,
  );
  const delta = normalizeMoney(details.delta, Number.NaN);
  if (
    !operationID ||
    !fingerprint ||
    !corporationID ||
    !Number.isFinite(delta)
  ) {
    return {
      success: false,
      errorMsg: "CORPORATION_WALLET_OPERATION_INVALID",
    };
  }

  let result = null;
  const writeResult = updateCorporationRuntime(corporationID, (runtime) => {
    runtime.wallet =
      runtime.wallet && typeof runtime.wallet === "object"
        ? runtime.wallet
        : { divisions: {}, operationsByID: {} };
    runtime.wallet.divisions =
      runtime.wallet.divisions &&
      typeof runtime.wallet.divisions === "object"
        ? runtime.wallet.divisions
        : {};
    runtime.wallet.operationsByID =
      runtime.wallet.operationsByID &&
      typeof runtime.wallet.operationsByID === "object" &&
      !Array.isArray(runtime.wallet.operationsByID)
        ? runtime.wallet.operationsByID
        : {};

    const existing = runtime.wallet.operationsByID[operationID];
    if (existing) {
      const matches =
        String(existing.fingerprint || "") === fingerprint &&
        Number(existing.corporationID) === corporationID &&
        Number(existing.accountKey) === accountKey &&
        Math.abs(normalizeMoney(existing.delta, 0) - delta) < 0.0001;
      result = matches
        ? { success: true, replayed: true, data: cloneValue(existing) }
        : {
            success: false,
            errorMsg: "CORPORATION_WALLET_OPERATION_CONFLICT",
            data: cloneValue(existing),
          };
      return runtime;
    }

    const divisionKey = String(accountKey);
    const division =
      runtime.wallet.divisions[divisionKey] &&
      typeof runtime.wallet.divisions[divisionKey] === "object"
        ? runtime.wallet.divisions[divisionKey]
        : {
            key: accountKey,
            balance: 0,
            journal: [],
            transactions: [],
            marketTransactions: [],
          };
    const previousBalance = normalizeMoney(division.balance, 0);
    const nextBalance = normalizeMoney(previousBalance + delta, previousBalance);
    if (nextBalance < -0.0001) {
      result = {
        success: false,
        errorMsg: "INSUFFICIENT_FUNDS",
        data: {
          corporationID,
          accountKey,
          balance: previousBalance,
        },
      };
      return runtime;
    }

    division.key = accountKey;
    division.balance = nextBalance;
    division.journal = Array.isArray(division.journal)
      ? division.journal
      : [];
    division.transactions = Array.isArray(division.transactions)
      ? division.transactions
      : [];
    division.marketTransactions = Array.isArray(division.marketTransactions)
      ? division.marketTransactions
      : [];
    const ledgerEntry = Math.abs(delta) > 0.0001
      ? buildLedgerEntry(
          corporationID,
          accountKey,
          delta,
          nextBalance,
          details,
        )
      : null;
    if (ledgerEntry) {
      appendLimited(division.journal, ledgerEntry, MAX_JOURNAL_ENTRIES);
      appendLimited(
        division.transactions,
        ledgerEntry,
        MAX_TRANSACTION_ENTRIES,
      );
    }
    runtime.wallet.divisions[divisionKey] = division;

    const operation = {
      operationID,
      fingerprint,
      kind: String(details.kind || "adjustment").slice(0, 80),
      corporationID,
      accountKey,
      delta,
      balanceBefore: previousBalance,
      balanceAfter: nextBalance,
      status: "applied",
      appliedAtMs: Math.max(
        0,
        Math.trunc(Number(details.nowMs) || Date.now()),
      ),
      referenceID: Number(details.referenceID || 0) || null,
      counterpartyID:
        Number(details.counterpartyID || details.ownerID2 || 0) || null,
      description: String(
        details.description || "Corporation wallet operation",
      ).slice(0, 240),
      journalTransactionID: ledgerEntry
        ? ledgerEntry.transactionID
        : null,
    };
    runtime.wallet.operationsByID[operationID] = operation;
    result = {
      success: true,
      replayed: false,
      data: cloneValue(operation),
    };
    return runtime;
  });

  if (!writeResult || writeResult.success !== true) {
    return {
      success: false,
      errorMsg:
        writeResult && writeResult.errorMsg ||
        "CORPORATION_WALLET_OPERATION_WRITE_FAILED",
    };
  }
  if (!result) {
    return {
      success: false,
      errorMsg: "CORPORATION_NOT_FOUND",
    };
  }
  if (result.success && options.durable !== false) {
    const flush = database.flushTableSync(CORPORATION_RUNTIME_TABLE);
    if (!flush || flush.success !== true) {
      return {
        success: false,
        errorMsg:
          flush && flush.errorMsg ||
          "CORPORATION_WALLET_OPERATION_FLUSH_FAILED",
        uncertain: true,
        data: result.data,
      };
    }
  }
  if (result.success && !result.replayed) {
    notifyCorporationWalletChange(
      corporationID,
      accountKey,
      result.data.balanceAfter,
    );
  }
  return result;
}

function getCorporationWalletDivisionsInfo(corporationID) {
  const wallet = getCorporationWallet(corporationID);
  const divisions = wallet && wallet.divisions && typeof wallet.divisions === "object"
    ? wallet.divisions
    : {};

  return Array.from({ length: 7 }, (_value, index) => {
    const key = CORPORATION_WALLET_KEY_START + index;
    const division = divisions[String(key)] || {};
    return {
      key,
      balance: normalizeMoney(division.balance, 0),
    };
  });
}

function notifyCorporationWalletChange(corporationID, accountKey, balance) {
  const accountKeyName = getCorporationWalletKeyName(accountKey);
  for (const session of sessionRegistry.getSessions()) {
    if (
      Number(session && (session.corporationID || session.corpid)) !== Number(corporationID) ||
      typeof session.sendNotification !== "function"
    ) {
      continue;
    }
    session.sendNotification("OnAccountChange", "*corpid&corpAccountKey", [
      accountKeyName,
      Number(corporationID),
      buildMarshalRealMoney(balance, 0),
    ]);
  }
}

function applySetCorporationWalletDivisionBalance({
  corporationID,
  accountKey,
  nextBalance,
  options = {},
}) {
  const normalizedCorporationID = Number(corporationID) || 0;
  const normalizedAccountKey = normalizeCorporationWalletKey(accountKey);
  let result = null;

  updateCorporationRuntime(normalizedCorporationID, (runtime) => {
    runtime.wallet =
      runtime.wallet && typeof runtime.wallet === "object"
        ? runtime.wallet
        : { divisions: {} };
    runtime.wallet.divisions =
      runtime.wallet.divisions && typeof runtime.wallet.divisions === "object"
        ? runtime.wallet.divisions
        : {};

    const divisionKey = String(normalizedAccountKey);
    const currentDivision =
      runtime.wallet.divisions[divisionKey] &&
      typeof runtime.wallet.divisions[divisionKey] === "object"
        ? runtime.wallet.divisions[divisionKey]
        : {
            key: normalizedAccountKey,
            balance: 0,
            journal: [],
            transactions: [],
          };

    const previousBalance = normalizeMoney(currentDivision.balance, 0);
    const balance = normalizeMoney(nextBalance, previousBalance);
    const delta = normalizeMoney(balance - previousBalance, 0);
    let ledgerEntry = null;

    currentDivision.key = normalizedAccountKey;
    currentDivision.balance = balance;
    currentDivision.journal = Array.isArray(currentDivision.journal)
      ? currentDivision.journal
      : [];
    currentDivision.transactions = Array.isArray(currentDivision.transactions)
      ? currentDivision.transactions
      : [];

    if (Math.abs(delta) > 0.0001) {
      ledgerEntry = buildLedgerEntry(
        normalizedCorporationID,
        normalizedAccountKey,
        delta,
        balance,
        options,
      );
      appendLimited(currentDivision.journal, ledgerEntry, MAX_JOURNAL_ENTRIES);
      appendLimited(
        currentDivision.transactions,
        ledgerEntry,
        MAX_TRANSACTION_ENTRIES,
      );
    }

    runtime.wallet.divisions[divisionKey] = currentDivision;
    result = {
      success: true,
      data: {
        corporationID: normalizedCorporationID,
        accountKey: normalizedAccountKey,
        balance,
        delta,
        journalEntry: ledgerEntry ? cloneValue(ledgerEntry) : null,
      },
    };
    return runtime;
  });

  if (!result) {
    return {
      success: false,
      errorMsg: "CORPORATION_NOT_FOUND",
    };
  }

  return result;
}

function setCorporationWalletDivisionBalance(
  corporationID,
  accountKey,
  nextBalance,
  options = {},
) {
  const result = executeWalletCommand(WALLET_COMMAND_TYPE.CORPORATION_SET_ISK, {
    corporationID,
    accountKey,
    nextBalance,
    options,
  });
  if (result && result.success) {
    notifyCorporationWalletChange(
      result.data.corporationID,
      result.data.accountKey,
      result.data.balance,
    );
  }
  return result;
}

async function setCorporationWalletDivisionBalanceAsync(
  corporationID,
  accountKey,
  nextBalance,
  options = {},
  metadata = {},
) {
  const result = await executeWalletCommandAsync(
    WALLET_COMMAND_TYPE.CORPORATION_SET_ISK,
    { corporationID, accountKey, nextBalance, options },
    metadata,
  );
  if (result && result.success) {
    notifyCorporationWalletChange(
      result.data.corporationID,
      result.data.accountKey,
      result.data.balance,
    );
  }
  return result;
}

function applyAdjustCorporationWalletDivisionBalance({
  corporationID,
  accountKey,
  delta,
  options = {},
}) {
  const normalizedCorporationID = Number(corporationID) || 0;
  const normalizedAccountKey = normalizeCorporationWalletKey(accountKey);
  const currentBalance = getCorporationWalletBalance(
    normalizedCorporationID,
    normalizedAccountKey,
  );
  const nextBalance = normalizeMoney(currentBalance + normalizeMoney(delta, 0), currentBalance);
  if (nextBalance < -0.0001) {
    return {
      success: false,
      errorMsg: "INSUFFICIENT_FUNDS",
      data: {
        corporationID: normalizedCorporationID,
        accountKey: normalizedAccountKey,
        balance: currentBalance,
      },
    };
  }

  return applySetCorporationWalletDivisionBalance({
    corporationID: normalizedCorporationID,
    accountKey: normalizedAccountKey,
    nextBalance,
    options,
  });
}

function adjustCorporationWalletDivisionBalance(
  corporationID,
  accountKey,
  delta,
  options = {},
) {
  const result = executeWalletCommand(
    WALLET_COMMAND_TYPE.CORPORATION_ADJUST_ISK,
    { corporationID, accountKey, delta, options },
  );
  if (result && result.success) {
    notifyCorporationWalletChange(
      result.data.corporationID,
      result.data.accountKey,
      result.data.balance,
    );
  }
  return result;
}

async function adjustCorporationWalletDivisionBalanceAsync(
  corporationID,
  accountKey,
  delta,
  options = {},
  metadata = {},
) {
  const result = await executeWalletCommandAsync(
    WALLET_COMMAND_TYPE.CORPORATION_ADJUST_ISK,
    { corporationID, accountKey, delta, options },
    metadata,
  );
  if (result && result.success) {
    notifyCorporationWalletChange(
      result.data.corporationID,
      result.data.accountKey,
      result.data.balance,
    );
  }
  return result;
}

function applyTransferCorporationWalletBalance({
  fromCorporationID,
  fromAccountKey,
  toCorporationID,
  toAccountKey = CORPORATION_WALLET_KEY_START,
  amount,
  options = {},
}) {
  const normalizedAmount = normalizeMoney(amount, 0);
  const additionalDebitAmount = normalizeMoney(
    options.additionalDebitAmount,
    0,
  );
  if (!(normalizedAmount > 0) && !(additionalDebitAmount > 0)) {
    return { success: false, errorMsg: "AMOUNT_REQUIRED" };
  }
  const normalizedFromCorporationID = normalizePositiveInteger(
    fromCorporationID,
    0,
  );
  const normalizedToCorporationID = normalizePositiveInteger(
    toCorporationID,
    0,
  );
  if (
    !getCorporationRuntime(normalizedFromCorporationID) ||
    (normalizedAmount > 0 && !getCorporationRuntime(normalizedToCorporationID))
  ) {
    return { success: false, errorMsg: "CORPORATION_NOT_FOUND" };
  }
  const sourceAccountKey = normalizeCorporationWalletKey(fromAccountKey);
  if (
    getCorporationWalletBalance(
      normalizedFromCorporationID,
      sourceAccountKey,
    ) + 0.0001 <
    normalizedAmount + additionalDebitAmount
  ) {
    return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
  }

  const sourceOwnerID = normalizePositiveInteger(
    options.fromOwnerID,
    normalizedFromCorporationID,
  );
  const targetOwnerID = normalizePositiveInteger(
    options.toOwnerID,
    normalizedToCorporationID,
  );
  const description = typeof options.description === "string"
    ? options.description
    : `Corporation wallet transfer to ${targetOwnerID}`;
  const entryTypeID = normalizePositiveInteger(options.entryTypeID, 10) || 10;
  const referenceID = normalizePositiveInteger(
    options.referenceID,
    targetOwnerID,
  );
  let additionalDebitResult = null;
  if (additionalDebitAmount > 0) {
    const additionalOptions =
      options.additionalDebitOptions &&
      typeof options.additionalDebitOptions === "object"
        ? options.additionalDebitOptions
        : {};
    additionalDebitResult = applyAdjustCorporationWalletDivisionBalance({
      corporationID: normalizedFromCorporationID,
      accountKey: sourceAccountKey,
      delta: -additionalDebitAmount,
      options: {
        description: additionalOptions.description || description,
        entryTypeID: normalizePositiveInteger(
          additionalOptions.entryTypeID,
          entryTypeID,
        ),
        ownerID1: normalizePositiveInteger(
          additionalOptions.ownerID1,
          sourceOwnerID,
        ),
        ownerID2: normalizePositiveInteger(additionalOptions.ownerID2, 0),
        referenceID: normalizePositiveInteger(
          additionalOptions.referenceID,
          referenceID,
        ),
      },
    });
    if (!additionalDebitResult.success) {
      return additionalDebitResult;
    }
  }
  let debitResult = null;
  let creditResult = null;
  if (normalizedAmount > 0) {
    debitResult = applyAdjustCorporationWalletDivisionBalance({
      corporationID: normalizedFromCorporationID,
      accountKey: sourceAccountKey,
      delta: -normalizedAmount,
      options: {
        description,
        entryTypeID,
        ownerID1: sourceOwnerID,
        ownerID2: targetOwnerID,
        referenceID,
      },
    });
    if (!debitResult.success) {
      return debitResult;
    }
    creditResult = applyAdjustCorporationWalletDivisionBalance({
      corporationID: normalizedToCorporationID,
      accountKey: normalizeCorporationWalletKey(toAccountKey),
      delta: normalizedAmount,
      options: {
        description,
        entryTypeID,
        ownerID1: sourceOwnerID,
        ownerID2: targetOwnerID,
        referenceID: normalizePositiveInteger(options.referenceID, sourceOwnerID),
      },
    });
    if (!creditResult.success) {
      return creditResult;
    }
  }
  return {
    success: true,
    amount: normalizedAmount,
    additionalDebitAmount,
    additionalDebit: additionalDebitResult && additionalDebitResult.data,
    from: debitResult ? debitResult.data : additionalDebitResult.data,
    to: creditResult && creditResult.data,
  };
}

function notifyCorporationTransfer(result) {
  if (!result || !result.success) {
    return;
  }
  notifyCorporationWalletChange(
    result.from.corporationID,
    result.from.accountKey,
    result.from.balance,
  );
  if (result.to) {
    notifyCorporationWalletChange(
      result.to.corporationID,
      result.to.accountKey,
      result.to.balance,
    );
  }
}

function applyLiquidateCorporationWallet({
  fromCorporationID,
  toCharacterID,
  options = {},
}) {
  const normalizedCorporationID = normalizePositiveInteger(
    fromCorporationID,
    0,
  );
  const normalizedCharacterID = normalizePositiveInteger(toCharacterID, 0);
  const corporationRuntime = getCorporationRuntime(normalizedCorporationID);
  const { getCharacterWallet, _applyAdjustCharacterBalance } = require(path.join(
    __dirname,
    "../account/walletState",
  ));
  if (!corporationRuntime || !getCharacterWallet(normalizedCharacterID)) {
    return { success: false, errorMsg: "OWNER_NOT_FOUND" };
  }

  const divisions = getCorporationWalletDivisionsInfo(
    normalizedCorporationID,
  ).map((division) => ({
    accountKey: normalizeCorporationWalletKey(division && division.key),
    balance: Math.max(0, normalizeMoney(division && division.balance, 0)),
  }));
  const payout = normalizeMoney(
    divisions.reduce((total, division) => total + division.balance, 0),
    0,
  );
  const entryTypeID = normalizePositiveInteger(options.entryTypeID, 10) || 10;
  const description = typeof options.description === "string"
    ? options.description
    : "Corporation liquidation";

  const corporationResults = [];
  for (const division of divisions) {
    const result = applySetCorporationWalletDivisionBalance({
      corporationID: normalizedCorporationID,
      accountKey: division.accountKey,
      nextBalance: 0,
      options: {
        description,
        entryTypeID,
        ownerID1: normalizedCorporationID,
        ownerID2: normalizedCharacterID,
        referenceID: normalizedCorporationID,
      },
    });
    if (!result || result.success !== true) {
      return result || { success: false, errorMsg: "CORPORATION_DEBIT_FAILED" };
    }
    corporationResults.push(result.data);
  }

  let characterResult = null;
  if (payout > 0) {
    characterResult = _applyAdjustCharacterBalance({
      charId: normalizedCharacterID,
      amount: payout,
      options: {
        description,
        entryTypeID,
        ownerID1: normalizedCorporationID,
        ownerID2: normalizedCharacterID,
        referenceID: normalizedCorporationID,
      },
    });
    if (!characterResult || characterResult.success !== true) {
      return characterResult || {
        success: false,
        errorMsg: "CHARACTER_CREDIT_FAILED",
      };
    }
  }

  return {
    success: true,
    payout,
    corporationID: normalizedCorporationID,
    characterID: normalizedCharacterID,
    divisions: corporationResults,
    character: characterResult && characterResult.data,
  };
}

function notifyCorporationLiquidationWallet(result) {
  if (!result || result.success !== true) {
    return;
  }
  for (const division of result.divisions || []) {
    notifyCorporationWalletChange(
      result.corporationID,
      division.accountKey,
      division.balance,
    );
  }
  if (result.character) {
    const { notifyCharacterWalletChange } = require(path.join(
      __dirname,
      "../account/walletState",
    ));
    notifyCharacterWalletChange(result.characterID, result.character, {
      accountKey: "cash",
      balance: result.character.balance,
    });
  }
}

function liquidateCorporationWallet(
  fromCorporationID,
  toCharacterID,
  options = {},
) {
  const result = executeWalletCommand(
    WALLET_COMMAND_TYPE.CORPORATION_LIQUIDATE_TO_CHARACTER,
    { fromCorporationID, toCharacterID, options },
  );
  notifyCorporationLiquidationWallet(result);
  return result;
}

async function liquidateCorporationWalletAsync(
  fromCorporationID,
  toCharacterID,
  options = {},
  metadata = {},
) {
  const result = await executeWalletCommandAsync(
    WALLET_COMMAND_TYPE.CORPORATION_LIQUIDATE_TO_CHARACTER,
    { fromCorporationID, toCharacterID, options },
    metadata,
  );
  notifyCorporationLiquidationWallet(result);
  return result;
}

function normalizeDistributionAllocations(allocations = []) {
  const aggregated = new Map();
  for (const candidate of Array.isArray(allocations) ? allocations : []) {
    const kind = candidate && candidate.kind === "corporation"
      ? "corporation"
      : candidate && candidate.kind === "character"
        ? "character"
        : null;
    const ownerID = normalizePositiveInteger(candidate && candidate.ownerID, 0);
    const amount = normalizeMoney(candidate && candidate.amount, 0);
    if (!kind || !ownerID || !(amount > 0)) {
      continue;
    }
    const key = `${kind}:${ownerID}`;
    const current = aggregated.get(key) || { kind, ownerID, amount: 0 };
    current.amount = normalizeMoney(current.amount + amount, 0);
    aggregated.set(key, current);
  }
  return [...aggregated.values()].sort((left, right) =>
    left.kind.localeCompare(right.kind) || left.ownerID - right.ownerID);
}

function applyDistributeCorporationWallet({
  sourceCorporationID,
  sourceAccountKey,
  totalAmount,
  allocations = [],
  options = {},
}) {
  const normalizedSourceID = normalizePositiveInteger(sourceCorporationID, 0);
  const normalizedSourceKey = normalizeCorporationWalletKey(sourceAccountKey);
  const normalizedTotal = normalizeMoney(totalAmount, 0);
  const normalizedAllocations = normalizeDistributionAllocations(allocations);
  const allocatedTotal = normalizeMoney(
    normalizedAllocations.reduce(
      (total, allocation) => total + allocation.amount,
      0,
    ),
    0,
  );
  if (
    !(normalizedTotal > 0) ||
    Math.abs(allocatedTotal - normalizedTotal) > 0.0001
  ) {
    return { success: false, errorMsg: "INVALID_DISTRIBUTION" };
  }
  if (!getCorporationRuntime(normalizedSourceID)) {
    return { success: false, errorMsg: "CORPORATION_NOT_FOUND" };
  }
  const { getCharacterWallet, _applyAdjustCharacterBalance } = require(path.join(
    __dirname,
    "../account/walletState",
  ));
  for (const allocation of normalizedAllocations) {
    const exists = allocation.kind === "character"
      ? Boolean(getCharacterWallet(allocation.ownerID))
      : Boolean(getCorporationRuntime(allocation.ownerID));
    if (!exists) {
      return { success: false, errorMsg: "RECIPIENT_NOT_FOUND" };
    }
  }
  if (
    getCorporationWalletBalance(normalizedSourceID, normalizedSourceKey) +
      0.0001 < normalizedTotal
  ) {
    return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
  }

  const entryTypeID = normalizePositiveInteger(options.entryTypeID, 10) || 10;
  const debitResult = applyAdjustCorporationWalletDivisionBalance({
    corporationID: normalizedSourceID,
    accountKey: normalizedSourceKey,
    delta: -normalizedTotal,
    options: {
      description: typeof options.debitDescription === "string"
        ? options.debitDescription
        : "Corporation wallet distribution",
      entryTypeID,
      ownerID1: normalizedSourceID,
      ownerID2: normalizePositiveInteger(options.sourceOwnerID2, 0),
      referenceID: normalizePositiveInteger(
        options.referenceID,
        normalizedSourceID,
      ),
    },
  });
  if (!debitResult || debitResult.success !== true) {
    return debitResult || { success: false, errorMsg: "SOURCE_DEBIT_FAILED" };
  }

  const credits = [];
  for (const allocation of normalizedAllocations) {
    const creditOptions = {
      description: typeof options.creditDescription === "string"
        ? options.creditDescription
        : `Corporation distribution from ${normalizedSourceID}`,
      entryTypeID,
      ownerID1: normalizedSourceID,
      ownerID2: allocation.ownerID,
      referenceID: normalizePositiveInteger(
        options.referenceID,
        normalizedSourceID,
      ),
    };
    const creditResult = allocation.kind === "character"
      ? _applyAdjustCharacterBalance({
          charId: allocation.ownerID,
          amount: allocation.amount,
          options: creditOptions,
        })
      : applyAdjustCorporationWalletDivisionBalance({
          corporationID: allocation.ownerID,
          accountKey: CORPORATION_WALLET_KEY_START,
          delta: allocation.amount,
          options: creditOptions,
        });
    if (!creditResult || creditResult.success !== true) {
      return creditResult || {
        success: false,
        errorMsg: "RECIPIENT_CREDIT_FAILED",
      };
    }
    credits.push({ ...allocation, data: creditResult.data });
  }
  return {
    success: true,
    sourceCorporationID: normalizedSourceID,
    totalAmount: normalizedTotal,
    source: debitResult.data,
    credits,
  };
}

function notifyCorporationDistribution(result) {
  if (!result || result.success !== true) {
    return;
  }
  notifyCorporationWalletChange(
    result.source.corporationID,
    result.source.accountKey,
    result.source.balance,
  );
  const { notifyCharacterWalletChange } = require(path.join(
    __dirname,
    "../account/walletState",
  ));
  for (const credit of result.credits || []) {
    if (credit.kind === "character") {
      notifyCharacterWalletChange(credit.ownerID, credit.data, {
        accountKey: "cash",
        balance: credit.data.balance,
      });
    } else {
      notifyCorporationWalletChange(
        credit.data.corporationID,
        credit.data.accountKey,
        credit.data.balance,
      );
    }
  }
}

function distributeCorporationWallet(
  sourceCorporationID,
  sourceAccountKey,
  totalAmount,
  allocations,
  options = {},
) {
  const result = executeWalletCommand(
    WALLET_COMMAND_TYPE.CORPORATION_DISTRIBUTE_ISK,
    { sourceCorporationID, sourceAccountKey, totalAmount, allocations, options },
  );
  notifyCorporationDistribution(result);
  return result;
}

async function distributeCorporationWalletAsync(
  sourceCorporationID,
  sourceAccountKey,
  totalAmount,
  allocations,
  options = {},
  metadata = {},
) {
  const result = await executeWalletCommandAsync(
    WALLET_COMMAND_TYPE.CORPORATION_DISTRIBUTE_ISK,
    { sourceCorporationID, sourceAccountKey, totalAmount, allocations, options },
    metadata,
  );
  notifyCorporationDistribution(result);
  return result;
}

function transferCorporationWalletBalance(
  fromCorporationID,
  fromAccountKey,
  toCorporationID,
  toAccountKey,
  amount,
  options = {},
) {
  const result = executeWalletCommand(
    WALLET_COMMAND_TYPE.CORPORATION_TRANSFER_ISK,
    {
      fromCorporationID,
      fromAccountKey,
      toCorporationID,
      toAccountKey,
      amount,
      options,
    },
  );
  notifyCorporationTransfer(result);
  return result;
}

async function transferCorporationWalletBalanceAsync(
  fromCorporationID,
  fromAccountKey,
  toCorporationID,
  toAccountKey,
  amount,
  options = {},
  metadata = {},
) {
  const result = await executeWalletCommandAsync(
    WALLET_COMMAND_TYPE.CORPORATION_TRANSFER_ISK,
    {
      fromCorporationID,
      fromAccountKey,
      toCorporationID,
      toAccountKey,
      amount,
      options,
    },
    metadata,
  );
  notifyCorporationTransfer(result);
  return result;
}

function getCorporationWalletJournal(corporationID, options = {}) {
  const division = getCorporationWalletDivision(
    corporationID,
    options.accountKey || CORPORATION_WALLET_KEY_START,
  );
  if (!division) {
    return [];
  }
  return filterLedgerEntries(division.journal || [], options);
}

function getCorporationWalletTransactions(corporationID, options = {}) {
  const division = getCorporationWalletDivision(
    corporationID,
    options.accountKey || CORPORATION_WALLET_KEY_START,
  );
  if (!division) {
    return [];
  }
  return filterLedgerEntries(division.transactions || [], {
    ...options,
    last30DaysDefault: true,
  });
}

function getCorporationMarketTransactions(corporationID, options = {}) {
  const hasAccountKey = options.accountKey !== undefined && options.accountKey !== null;
  const divisions = [];
  if (hasAccountKey) {
    const division = getCorporationWalletDivision(corporationID, options.accountKey);
    if (division) {
      divisions.push(division);
    }
  } else {
    const wallet = getCorporationWallet(corporationID);
    if (wallet && wallet.divisions && typeof wallet.divisions === "object") {
      divisions.push(...Object.values(wallet.divisions));
    }
  }

  if (divisions.length === 0) {
    return [];
  }
  return divisions
    .flatMap((division) => {
      const accountKey = normalizeCorporationWalletKey(division && division.key);
      return (Array.isArray(division && division.marketTransactions)
        ? division.marketTransactions
        : []
      ).map((entry) => normalizeMarketTransactionEntry(cloneValue(entry), accountKey));
    })
    .sort((left, right) => right.transactionID - left.transactionID);
}

function applyAppendCorporationMarketTransaction({
  corporationID,
  accountKey,
  entry = {},
}) {
  const normalizedCorporationID = Number(corporationID) || 0;
  const normalizedAccountKey = normalizeCorporationWalletKey(accountKey);
  const normalizedEntry = normalizeMarketTransactionEntry(
    {
      transactionID: Number(Date.now()) * 100 + Math.floor(Math.random() * 100),
      transactionDate: currentFileTime().toString(),
      ...entry,
    },
    normalizedAccountKey,
  );
  let result = null;

  updateCorporationRuntime(normalizedCorporationID, (runtime) => {
    runtime.wallet =
      runtime.wallet && typeof runtime.wallet === "object"
        ? runtime.wallet
        : { divisions: {} };
    runtime.wallet.divisions =
      runtime.wallet.divisions && typeof runtime.wallet.divisions === "object"
        ? runtime.wallet.divisions
        : {};
    const divisionKey = String(normalizedAccountKey);
    const division =
      runtime.wallet.divisions[divisionKey] &&
      typeof runtime.wallet.divisions[divisionKey] === "object"
        ? runtime.wallet.divisions[divisionKey]
        : {
            key: normalizedAccountKey,
            balance: 0,
            journal: [],
            transactions: [],
            marketTransactions: [],
          };

    division.marketTransactions = Array.isArray(division.marketTransactions)
      ? division.marketTransactions
      : [];
    appendLimited(
      division.marketTransactions,
      normalizedEntry,
      MAX_MARKET_TRANSACTION_ENTRIES,
    );
    runtime.wallet.divisions[divisionKey] = division;
    result = {
      success: true,
      data: cloneValue(normalizedEntry),
    };
    return runtime;
  });

  return result || {
    success: false,
    errorMsg: "CORPORATION_NOT_FOUND",
  };
}

function appendCorporationMarketTransaction(corporationID, accountKey, entry = {}) {
  return executeWalletCommand(
    WALLET_COMMAND_TYPE.CORPORATION_APPEND_MARKET_TRANSACTION,
    { corporationID, accountKey, entry },
  );
}

async function appendCorporationMarketTransactionAsync(
  corporationID,
  accountKey,
  entry = {},
  metadata = {},
) {
  return executeWalletCommandAsync(
    WALLET_COMMAND_TYPE.CORPORATION_APPEND_MARKET_TRANSACTION,
    { corporationID, accountKey, entry },
    metadata,
  );
}

registerWalletCommandHandlers("corporation-wallet", {
  [WALLET_COMMAND_TYPE.CORPORATION_APPEND_MARKET_TRANSACTION]:
    applyAppendCorporationMarketTransaction,
  [WALLET_COMMAND_TYPE.CORPORATION_SET_ISK]:
    applySetCorporationWalletDivisionBalance,
  [WALLET_COMMAND_TYPE.CORPORATION_ADJUST_ISK]:
    applyAdjustCorporationWalletDivisionBalance,
  [WALLET_COMMAND_TYPE.CORPORATION_TRANSFER_ISK]:
    applyTransferCorporationWalletBalance,
  [WALLET_COMMAND_TYPE.CORPORATION_LIQUIDATE_TO_CHARACTER]:
    applyLiquidateCorporationWallet,
  [WALLET_COMMAND_TYPE.CORPORATION_DISTRIBUTE_ISK]:
    applyDistributeCorporationWallet,
});

module.exports = {
  CORPORATION_WALLET_KEY_START,
  CORPORATION_WALLET_KEY_END,
  appendCorporationMarketTransaction,
  appendCorporationMarketTransactionAsync,
  applyCorporationWalletOperation,
  adjustCorporationWalletDivisionBalance,
  adjustCorporationWalletDivisionBalanceAsync,
  getCorporationWallet,
  getCorporationWalletBalance,
  getCorporationWalletDivision,
  getCorporationWalletDivisionsInfo,
  getCorporationWalletJournal,
  getCorporationWalletKeyName,
  getCorporationWalletOperation,
  getCorporationWalletTransactions,
  getCorporationMarketTransactions,
  distributeCorporationWallet,
  distributeCorporationWalletAsync,
  normalizeCorporationWalletKey,
  liquidateCorporationWallet,
  liquidateCorporationWalletAsync,
  setCorporationWalletDivisionBalance,
  setCorporationWalletDivisionBalanceAsync,
  transferCorporationWalletBalance,
  transferCorporationWalletBalanceAsync,
};
