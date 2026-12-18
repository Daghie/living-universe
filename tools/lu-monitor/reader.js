"use strict";
// Read industrial hireling contracts out of a game store, read-only.
//
// This module never writes. The SQLite connection is opened read-only, so
// read-only is enforced by SQLite's pager rather than by convention, and WAL
// mode means a running server is neither blocked by nor blocks this read.
//
// Freshness: gameStore flushes on a 2 second debounce
// (server/src/gameStore/index.js) and the hireling scheduler ticks every
// industrialHirelingsSchedulerIntervalMs (5 s by default), so a read here is
// at worst a couple of seconds behind state that only moves every five.
//
// The public entry point is readPanel().

const fs = require("node:fs");

const {
  CONTRACTS_TABLE,
  groupRowPrefix,
  splitRowKey,
} = require("./gamestoreRows.js");
const { NameBook } = require("./names.js");
// openReadonly is re-exported deliberately: reader.test.js reaches for
// reader.openReadonly, matching the module's original API.
const { openReadonly, tableExists } = require("./store.js");

const HOUR_MS = 60 * 60 * 1000;

// From industrialHirelingContracts.js: CONTRACT_STATE / ORDER.
const ACTIVE_STATES = ["active", "paused"];

const ORDER_LABELS = {
  standby: "Standby",
  support_mining: "Mining",
  haul_operation: "Hauling",
  return_home: "Returning home",
  emergency_withdraw: "Withdrawing",
};

const STATE_LABELS = {
  active: "Active",
  paused: "Paused",
  dismissed: "Dismissed",
  expired: "Expired",
  lost: "Lost",
};

function asInt(value, fallback = 0) {
  const number = typeof value === "number" ? Math.trunc(value) : parseInt(value, 10);
  return Number.isNaN(number) ? fallback : number;
}

function asFloat(value, fallback = 0) {
  const number = typeof value === "number" ? value : parseFloat(value);
  return Number.isNaN(number) ? fallback : number;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Return {records: [[contractID, record]], errors} for every stored contract.
//
// Relies on the grouped-row layout: one row per contract, keyed
// contracts<U+001F><contractID>. The bare "contracts" skeleton row is skipped.
// A row whose JSON will not parse is reported rather than raised, so one bad
// record cannot blank the panel. The prefix contains no LIKE wildcards, so it
// needs no escaping.
function loadContractRows(connection) {
  const prefix = groupRowPrefix("contracts");
  const rows = connection
    .prepare(`SELECT key, json FROM "${CONTRACTS_TABLE}" WHERE key LIKE ?`)
    .all(prefix + "%");
  const records = [];
  const errors = [];
  for (const row of rows) {
    const [, entityKey] = splitRowKey(row.key);
    if (!entityKey) continue;
    let record;
    try {
      record = JSON.parse(row.json);
    } catch (error) {
      errors.push({ contractID: entityKey, error: String(error.message) });
      continue;
    }
    if (isObject(record)) {
      records.push([entityKey, record]);
    } else {
      errors.push({ contractID: entityKey, error: "record is not an object" });
    }
  }
  return { records, errors };
}

function normalizeNavigation(navigation, nowMs, book) {
  if (!isObject(navigation)) return null;
  const phase = String(navigation.phase || "");
  const arrivalAtMs = asInt(navigation.arrivalAtMs);
  const route = (navigation.routeSystemIDs || []).map((systemID) => asInt(systemID));
  const legIndex = asInt(navigation.legIndex);
  return {
    phase,
    docked: phase === "docked",
    inTransit: phase !== "" && phase !== "docked",
    legIndex,
    legCount: Math.max(0, route.length - 1),
    arrivalAtMs,
    arrivalInMs: arrivalAtMs ? arrivalAtMs - nowMs : null,
    destinationSystem: book.system(navigation.destinationSystemID),
    destinationStation: book.station(navigation.destinationStationID),
  };
}

// Roster summary. Legacy schemaVersion 1 records have no members[].
//
// `lost` counts members the runtime has marked state: "lost". `hullLosses` is
// the contract's own lifetime counter, which is what recordHullLoss()
// increments -- it does not mark a member, so the two numbers move
// independently and both are worth showing.
function normalizeCrew(record) {
  const hullLosses = asInt((record.statistics || {}).hullLosses);
  const members = record.members;
  if (!Array.isArray(members) || members.length === 0) {
    // A legacy contract is a single pilot in a single hull.
    const shipTypeID = asInt(record.shipTypeID);
    return {
      isCrew: false,
      total: shipTypeID ? 1 : 0,
      alive: shipTypeID ? 1 : 0,
      lost: 0,
      hullLosses,
      members: [],
    };
  }

  const normalized = [];
  let lost = 0;
  for (const member of members) {
    if (!isObject(member)) continue;
    const state = String(member.state || "");
    if (state === "lost") lost += 1;
    normalized.push({
      slotID: member.slotID !== undefined ? member.slotID : null,
      role: member.role !== undefined ? member.role : null,
      shipTypeName: member.shipTypeName !== undefined ? member.shipTypeName : null,
      shipName: member.shipName !== undefined ? member.shipName : null,
      pilotName: member.pilotName !== undefined ? member.pilotName : null,
      isCrewChief: member.isCrewChief === true,
      state,
      materialized: !["unmaterialized", "lost", ""].includes(state),
      statistics: member.statistics || {},
    });
  }
  return {
    isCrew: true,
    total: normalized.length,
    alive: normalized.length - lost,
    lost,
    hullLosses,
    members: normalized,
  };
}

// Cargo summary. cargoState exists only on crew contracts.
function normalizeCargo(record) {
  const cargoState = record.cargoState;
  const summary = {
    status: record.cargoStatus !== undefined ? record.cargoStatus : null,
    policy: record.cargoPolicy !== undefined ? record.cargoPolicy : null,
    activeManifestID:
      record.activeManifestID !== undefined ? record.activeManifestID : null,
    minerHoldM3: 0,
    sealedCanCount: 0,
    sealedCanM3: 0,
    haulerLoadM3: 0,
    activeTrip: null,
    hasDetail: isObject(cargoState),
  };
  if (!isObject(cargoState)) return summary;

  function totalVolume(container) {
    if (!isObject(container)) return 0;
    let running = 0;
    for (const entry of Object.values(container)) {
      if (isObject(entry)) running += asFloat(entry.volumeM3 || entry.m3);
    }
    return running;
  }

  summary.minerHoldM3 = totalVolume(cargoState.minerHolds);
  summary.haulerLoadM3 = totalVolume(cargoState.haulerLoads);

  const sealed = cargoState.sealedCans;
  if (Array.isArray(sealed)) {
    summary.sealedCanCount = sealed.length;
    summary.sealedCanM3 = sealed.reduce(
      (sum, can) => sum + (isObject(can) ? asFloat(can.volumeM3 || can.m3) : 0),
      0
    );
  }

  const trip = cargoState.activeTrip;
  summary.activeTrip = isObject(trip) ? trip : null;
  return summary;
}

// Mining support boost. Written by the hireling scheduler from the live fleet
// record (industrialHirelingRuntime.reconcileMiningSupportState).
//
// Three states worth telling apart, because they mean different things to the
// person who paid for the crew:
//   - null           the crew has no burst fitted, or has not deployed yet
//   - configured > 0, active === configured   boosting
//   - configured > 0, active < configured     fitted but not running, and
//                                             lastErrorMsg says why
const SUPPORT_ERROR_LABELS = {
  MINING_COMMAND_BURST_CHARGE_REQUIRED: "no charge loaded",
  COMMAND_BURST_WEAPON_TIMER_FAILED: "blocked by crimewatch preflight",
  MINING_COMMAND_BURST_ACTIVATION_FAILED: "activation refused",
};

function normalizeMiningSupport(record) {
  const support = record.miningSupport;
  if (!isObject(support)) return null;
  const configured = asInt(support.burstsConfigured);
  const active = asInt(support.burstsActive);
  const lastErrorMsg = support.lastErrorMsg ? String(support.lastErrorMsg) : null;
  const boosting = configured > 0 && active >= configured;
  return {
    configured,
    active,
    boosting,
    lastErrorMsg,
    lastErrorLabel: lastErrorMsg
      ? SUPPORT_ERROR_LABELS[lastErrorMsg] || lastErrorMsg
      : null,
    label: configured === 0
      ? "No boost fitted"
      : boosting
        ? `Boosting (${active}/${configured})`
        : `Not boosting (${active}/${configured})`,
    updatedAtMs: asInt(support.updatedAtMs),
  };
}

// Quoted contract pricing.
//
// None of these figures are charged. mobilizationFeeISK,
// refundableLossEscrowISK, activePayrollISKPerHour and contractBalanceISK are
// copied from industrialMiningCrewCatalog.js onto the record at hire and are
// read by nothing else in the server -- there is no wallet call anywhere in
// services/industrialHirelings/. notionalAccrued is this panel's own
// arithmetic, not a debt the game is tracking.
function normalizeMoney(record, nowMs) {
  const payrollPerHour = asFloat(record.activePayrollISKPerHour);
  const createdAtMs = asInt(record.createdAtMs);
  const expiresAtMs = asInt(record.expiresAtMs);
  const billedUntilMs = expiresAtMs ? Math.min(nowMs, expiresAtMs) : nowMs;
  const elapsedMs = createdAtMs ? Math.max(0, billedUntilMs - createdAtMs) : 0;

  return {
    payrollPerHour,
    mobilizationFee: asFloat(record.mobilizationFeeISK),
    lossEscrow: asFloat(record.refundableLossEscrowISK),
    balance: asFloat(record.contractBalanceISK),
    notionalAccrued: payrollPerHour * (elapsedMs / HOUR_MS),
    elapsedMs,
    charged: false,
  };
}

// Turn a stored record into the flat shape the panel renders.
function normalizeContract(contractID, record, nowMs, book) {
  const state = String(record.state || "");
  const order = String(record.order || "");
  const expiresAtMs = asInt(record.expiresAtMs);
  const paidThroughAtMs = asInt(record.paidThroughAtMs);
  const currentSystemID = asInt(record.currentSystemID);
  const assignedSystemID = asInt(record.assignedSystemID);
  const schemaVersion = asInt(record.schemaVersion, 1);

  return {
    contractID,
    serial: asInt(record.serial),
    schemaVersion,
    isCrewContract: schemaVersion >= 2,
    crewName: record.crewName || null,
    crewTypeID: record.crewTypeID !== undefined ? record.crewTypeID : null,
    tier: record.tier !== undefined ? record.tier : null,
    tierLabel: record.tierLabel !== undefined ? record.tierLabel : null,
    packageName: record.packageName !== undefined ? record.packageName : null,
    composition: record.composition !== undefined ? record.composition : null,
    role: record.role !== undefined ? record.role : null,
    state,
    stateLabel: STATE_LABELS[state] || state || "unknown",
    isActive: ACTIVE_STATES.includes(state),
    order,
    orderLabel: ORDER_LABELS[order] || order || "unknown",
    threatState: record.threatState !== undefined ? record.threatState : null,
    owner: {
      characterID: asInt(record.ownerCharacterID),
      corporationID: asInt(record.ownerCorporationID),
      allianceID: asInt(record.ownerAllianceID),
    },
    location: {
      currentSystem: book.system(currentSystemID),
      assignedSystem: book.system(assignedSystemID),
      homeStation: book.station(record.homeStationID),
      destinationStation: book.station(record.destinationStationID),
      navigation: normalizeNavigation(record.navigation, nowMs, book),
    },
    crew: normalizeCrew(record),
    miningSupport: normalizeMiningSupport(record),
    cargo: normalizeCargo(record),
    money: normalizeMoney(record, nowMs),
    time: {
      createdAtMs: asInt(record.createdAtMs),
      updatedAtMs: asInt(record.updatedAtMs),
      expiresAtMs,
      expiresInMs: expiresAtMs ? expiresAtMs - nowMs : null,
      paidThroughAtMs,
    },
    statistics: record.statistics || {},
  };
}

// Fleet-level totals across the active contracts only.
function summarize(contracts) {
  const active = contracts.filter((contract) => contract.isActive);
  const working = active.filter((contract) =>
    ["support_mining", "haul_operation"].includes(contract.order)
  );
  const expiries = active
    .map((contract) => contract.time.expiresAtMs)
    .filter((expiresAtMs) => expiresAtMs);
  const sum = (items, pick) => items.reduce((total, item) => total + pick(item), 0);
  // Crews that fit a burst and are not running it. A standing count of these is
  // the readout that would have caught the crimewatch preflight blocking every
  // NPC command burst, instead of it being invisible for the life of the mod.
  const boostBroken = active.filter(
    (contract) =>
      contract.miningSupport &&
      contract.miningSupport.configured > 0 &&
      !contract.miningSupport.boosting
  ).length;
  return {
    contractCount: contracts.length,
    activeCount: active.length,
    workingCount: working.length,
    boostingCount: active.filter(
      (contract) => contract.miningSupport && contract.miningSupport.boosting
    ).length,
    boostBrokenCount: boostBroken,
    crewCount: sum(active, (c) => c.crew.total),
    lostCount: sum(active, (c) => c.crew.lost),
    hullLosses: sum(contracts, (c) => c.crew.hullLosses),
    payrollPerHour: sum(active, (c) => c.money.payrollPerHour),
    notionalAccrued: sum(active, (c) => c.money.notionalAccrued),
    mobilizationFee: sum(active, (c) => c.money.mobilizationFee),
    lossEscrow: sum(active, (c) => c.money.lossEscrow),
    soonestExpiryAtMs: expiries.length ? Math.min(...expiries) : null,
    oreMinedM3: sum(contracts, (c) => asFloat(c.statistics.oreMinedM3)),
    cargoHauledM3: sum(contracts, (c) => asFloat(c.statistics.cargoHauledM3)),
  };
}

// Read every contract and summarize. Never raises on missing data.
//
// Returns an object with `available`, `message`, `contracts`, `totals` and
// `errors`. `available` is false when the database or the hireling table is
// not there -- a stock EveJS tree, or Living Universe switched off.
function readPanel(dbPath, { book = null, nowMs = null } = {}) {
  nowMs = nowMs != null ? Math.trunc(nowMs) : Date.now();
  book = book || NameBook.load();
  const envelope = {
    nowMs,
    dbPath,
    available: false,
    message: null,
    namesLoaded: book.loaded,
    contracts: [],
    totals: summarize([]),
    errors: [],
  };

  if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) {
    envelope.message = `No game store at ${dbPath}`;
    return envelope;
  }

  let connection;
  try {
    connection = openReadonly(dbPath);
  } catch (error) {
    envelope.message = `Could not open the game store read-only: ${error.message}`;
    return envelope;
  }

  try {
    if (!tableExists(connection, CONTRACTS_TABLE)) {
      envelope.message =
        `This game store has no ${CONTRACTS_TABLE} table. Either Living ` +
        "Universe is not installed in this tree, or " +
        "industrialHirelingsEnabled is off.";
      return envelope;
    }

    const { records, errors } = loadContractRows(connection);
    const contracts = [];
    for (const [contractID, record] of records) {
      try {
        contracts.push(normalizeContract(contractID, record, nowMs, book));
      } catch (error) {
        // One bad record must not blank the panel.
        errors.push({ contractID, error: String(error) });
      }
    }

    contracts.sort(
      (a, b) => (a.isActive === b.isActive ? a.serial - b.serial : a.isActive ? -1 : 1)
    );
    envelope.available = true;
    envelope.contracts = contracts;
    envelope.totals = summarize(contracts);
    envelope.errors = errors;
    if (contracts.length === 0) {
      envelope.message =
        "No hireling contracts yet. Dock in game and run " +
        "/hireling hire crew <crewTypeID>.";
    }
    return envelope;
  } catch (error) {
    envelope.message = `Read failed: ${error.message}`;
    return envelope;
  } finally {
    connection.close();
  }
}

module.exports = {
  HOUR_MS,
  ACTIVE_STATES,
  ORDER_LABELS,
  STATE_LABELS,
  openReadonly,
  loadContractRows,
  normalizeContract,
  summarize,
  readPanel,
};
