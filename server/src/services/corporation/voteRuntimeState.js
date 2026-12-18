"use strict";

const path = require("path");
const { getPersistedCorporationAuthority } = require("./corporationAuthority");

// Ownership repository (strict): mutations are limited to the tables
// tableOwnership.js assigns to "service:corporation"; reads pass through unrestricted.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const database = createTableRepository("service:corporation", { strict: true });
const {
  currentFileTime,
} = require(path.join(__dirname, "../_shared/serviceHelpers"));
const {
  getCharacterRecord,
} = require(path.join(__dirname, "../character/characterState"));
const {
  cloneValue,
  ensureCharacterMemberState,
  getCorporationRuntime,
  getCorporationOfficeByInventoryID,
  normalizeInteger,
  normalizePositiveInteger,
  normalizeText,
  recordCorporationMemberEvent,
  MEMBER_EVENT_BECAME_CEO,
  MEMBER_EVENT_LEFT_CEO,
  syncMemberStateToCharacterRecord,
  updateCorporationRecord,
  updateCorporationRuntime,
} = require(path.join(__dirname, "./corporationRuntimeState"));
const {
  getCorporationRecord,
} = require(path.join(__dirname, "./corporationState"));
const {
  findItemById,
} = require(path.join(__dirname, "../inventory/itemStore"));
const {
  buildCorporationMemberSnapshot,
  buildCorporationSnapshot,
  notifyCorporationChanged,
  notifyCorporationMemberChanged,
  notifyCorporationShareChanges,
  notifyLockedItemChange,
} = require(path.join(__dirname, "./corporationNotifications"));

const VOTES_TABLE = "corporationVotes";
const FILETIME_TICKS_PER_DAY = 864000000000n;
let voteTableCache = null;
let voteTableBootstrapComplete = false;
let nextFreezeDeadline = null;
let freezingVoteCases = false;
let nowFileTimeOverride = null;

const VOTECASE_STATUS_ALL = 0;
const VOTECASE_STATUS_CLOSED = 1;
const VOTECASE_STATUS_OPEN = 2;

const voteCEO = 0;
const voteWar = 1;
const voteShares = 2;
const voteKickMember = 3;
const voteGeneral = 4;
const voteItemLockdown = 5;
const voteItemUnlock = 6;

function currentVoteFileTime() {
  if (typeof nowFileTimeOverride === "function") {
    try {
      const override = nowFileTimeOverride();
      if (override !== null && override !== undefined) {
        return BigInt(override);
      }
    } catch (_error) {
      // ignored: a bad harness clock must not alter production vote timing.
    }
  }
  return currentFileTime();
}

function setNowFileTimeOverride(fn) {
  nowFileTimeOverride = typeof fn === "function" ? fn : null;
}

function resetNowFileTimeOverride() {
  nowFileTimeOverride = null;
}

function cloneDefaultCorporationVoteState() {
  return {
    voteCases: {},
    optionsByVoteCaseID: {},
    votesByVoteCaseID: {},
    actionStatesByVoteCaseID: {},
  };
}

function buildDefaultVoteTable() {
  return {
    _meta: {
      nextVoteCaseID: 1,
    },
    corporations: {},
  };
}

function normalizeVoteTable(table) {
  const nextTable =
    table && typeof table === "object" ? cloneValue(table) : buildDefaultVoteTable();
  nextTable._meta =
    nextTable._meta && typeof nextTable._meta === "object" ? nextTable._meta : {};
  nextTable._meta.nextVoteCaseID =
    normalizePositiveInteger(nextTable._meta.nextVoteCaseID, 1) || 1;
  nextTable.corporations =
    nextTable.corporations && typeof nextTable.corporations === "object"
      ? nextTable.corporations
      : {};
  return nextTable;
}

function voteCaseEndFileTime(storedCase) {
  try {
    return BigInt(String((storedCase && storedCase.endDateTime) || "0"));
  } catch (_error) {
    return 0n;
  }
}

// The earliest deadline among the cases whose weights are not frozen yet, or
// null when there is none. freezeClosedVoteCases compares it with the clock,
// so a write that changes shares or a CEO pays one comparison when no case
// has just closed.
function findNextFreezeDeadline(table) {
  let next = null;
  for (const corporationState of Object.values((table && table.corporations) || {})) {
    for (const storedCase of Object.values((corporationState && corporationState.voteCases) || {})) {
      if (!storedCase || storedCase.weightsFinal) {
        continue;
      }
      const endDateTime = voteCaseEndFileTime(storedCase);
      if (next === null || endDateTime < next) {
        next = endDateTime;
      }
    }
  }
  return next;
}

// The tally used before cases carried weightsAtDeadline: each vote kept the
// weight its voter held when casting it, and the option with the most weight
// won, a tie going to the lowest optionID.
function legacyResultOptionID(corporationState, voteCaseKey) {
  const totals = new Map();
  for (const vote of Object.values(corporationState.votesByVoteCaseID[voteCaseKey] || {})) {
    const optionID = normalizeInteger(vote && vote.optionID, 0);
    totals.set(optionID, (totals.get(optionID) || 0) + normalizeInteger(vote && vote.voteWeight, 0));
  }
  const options = (corporationState.optionsByVoteCaseID[voteCaseKey] || [])
    .map((option) => normalizeInteger(option && option.optionID, 0))
    .sort((left, right) => (totals.get(right) || 0) - (totals.get(left) || 0) || left - right);
  return options.length > 0 ? options[0] : null;
}

// Cases stored before votes were weighted at the deadline carry neither
// weightsAtDeadline nor weightsFinal. Each is classified once, when the table
// is first loaded:
// - a case whose deadline has passed keeps the weights stored on its votes and
//   the result the old tally gave from them, so a result already shown does
//   not change. It is marked final and never reweighted.
// - a case still open has no result yet; it is counted at its deadline like a
//   new case.
// Every case is marked either way, so a later load leaves them alone.
function classifyLegacyVoteCases(table, nowFiletime) {
  let changed = false;
  for (const corporationKey of Object.keys(table.corporations)) {
    const corporationState = ensureCorporationVoteState(table, corporationKey);
    for (const [voteCaseKey, storedCase] of Object.entries(corporationState.voteCases)) {
      if (!storedCase || typeof storedCase !== "object" ||
          storedCase.weightsFinal || storedCase.weightsAtDeadline) {
        continue;
      }
      changed = true;
      if (voteCaseEndFileTime(storedCase) > nowFiletime) {
        storedCase.weightsAtDeadline = 1;
        continue;
      }
      storedCase.weightsFinal = 1;
      storedCase.resultOptionID = legacyResultOptionID(corporationState, voteCaseKey);
    }
  }
  return changed;
}

function loadTable() {
  if (voteTableBootstrapComplete && voteTableCache) {
    return voteTableCache;
  }
  const result = database.read(VOTES_TABLE, "/");
  const nextTable =
    result.success && result.data && typeof result.data === "object"
      ? normalizeVoteTable(result.data)
      : buildDefaultVoteTable();
  if (
    classifyLegacyVoteCases(nextTable, currentVoteFileTime()) &&
    database.mayMutateTable(VOTES_TABLE)
  ) {
    database.write(VOTES_TABLE, "/", nextTable);
  }
  voteTableCache = cloneValue(nextTable);
  voteTableBootstrapComplete = true;
  nextFreezeDeadline = findNextFreezeDeadline(voteTableCache);
  return voteTableCache;
}

function readTable() {
  return cloneValue(loadTable());
}

function writeTable(table) {
  const nextTable = normalizeVoteTable(table);
  const writeResult = database.write(VOTES_TABLE, "/", nextTable);
  if (writeResult && writeResult.success) {
    voteTableCache = cloneValue(nextTable);
    voteTableBootstrapComplete = true;
    nextFreezeDeadline = findNextFreezeDeadline(voteTableCache);
  }
  return writeResult;
}

/** Drop the durable vote-table view after a harness snapshot restore. */
function resetVoteTableCacheForTests() {
  voteTableCache = null;
  voteTableBootstrapComplete = false;
  nextFreezeDeadline = null;
}

function ensureTable() {
  const table = readTable();
  voteTableCache = cloneValue(table);
  voteTableBootstrapComplete = true;
  return voteTableCache;
}

function updateVoteTable(updater) {
  const table = ensureTable();
  const nextTable =
    typeof updater === "function" ? updater(table) || table : table;
  writeTable(nextTable);
  return nextTable;
}

function ensureCorporationVoteState(table, corporationID) {
  const corporationKey = String(corporationID);
  if (!table.corporations[corporationKey]) {
    table.corporations[corporationKey] = cloneDefaultCorporationVoteState();
  }
  const state = table.corporations[corporationKey];
  state.voteCases =
    state.voteCases && typeof state.voteCases === "object" ? state.voteCases : {};
  state.optionsByVoteCaseID =
    state.optionsByVoteCaseID && typeof state.optionsByVoteCaseID === "object"
      ? state.optionsByVoteCaseID
      : {};
  state.votesByVoteCaseID =
    state.votesByVoteCaseID && typeof state.votesByVoteCaseID === "object"
      ? state.votesByVoteCaseID
      : {};
  state.actionStatesByVoteCaseID =
    state.actionStatesByVoteCaseID &&
    typeof state.actionStatesByVoteCaseID === "object"
      ? state.actionStatesByVoteCaseID
      : {};
  return state;
}

function normalizeOptionText(rawValue) {
  if (Array.isArray(rawValue)) {
    if (typeof rawValue[0] === "string") {
      return rawValue[0];
    }
    return rawValue
      .map((entry) => normalizeOptionText(entry))
      .filter(Boolean)
      .join(" ");
  }
  return normalizeText(rawValue, "");
}

// A CEO vote's options as ProposeCEOVote sends them: label tuples, ((SomeoneForCEO, {'char': charid}),
// (DontChangeCEO,)). The client shows a CEO option's optionText as the server stores it
// (corporation/voting/voting.py GetVoteOptionText words every other vote type's options itself, and has
// no voteCEO case), so the server stores them worded, as the client's en-us localization words those
// labels: "{[character]char.name} for CEO" and "Don't change the CEO".
const CEO_OPTION_LABELS = Object.freeze({
  "UI/Corporations/CorporationWindow/Politics/SomeoneForCEO": (kwargs) => {
    const characterID = normalizePositiveInteger(kwargs && kwargs.char, 0) || 0;
    const record = characterID ? getCharacterRecord(characterID) : null;
    const name = normalizeText(record && (record.characterName || record.name), "");
    return name ? `${name} for CEO` : "";
  },
  "UI/Corporations/CorporationWindow/Politics/DontChangeCEO": () => "Don't change the CEO",
});

function normalizeCeoOptionText(rawValue) {
  if (Array.isArray(rawValue) && typeof rawValue[0] === "string" && CEO_OPTION_LABELS[rawValue[0]]) {
    const kwargs = rawValue[1] && typeof rawValue[1] === "object" && !Array.isArray(rawValue[1]) ? rawValue[1] : {};
    return CEO_OPTION_LABELS[rawValue[0]](kwargs) || normalizeOptionText(rawValue);
  }
  return normalizeOptionText(rawValue);
}

function normalizeDurationDays(rawValue) {
  return Math.max(1, Math.min(30, normalizeInteger(rawValue, 1)));
}

function addFiletimeDays(filetimeValue, days) {
  return (
    BigInt(String(filetimeValue || currentVoteFileTime())) +
    BigInt(normalizeDurationDays(days)) * FILETIME_TICKS_PER_DAY
  ).toString();
}

function getVoteCaseStatus(voteCase, nowFiletime = currentVoteFileTime()) {
  if (!voteCase) {
    return VOTECASE_STATUS_CLOSED;
  }
  const endDateTime = BigInt(String(voteCase.endDateTime || "0"));
  return endDateTime > nowFiletime ? VOTECASE_STATUS_OPEN : VOTECASE_STATUS_CLOSED;
}

function normalizeOptionRows(voteType, rawOptions = []) {
  if (voteType === voteGeneral) {
    return rawOptions.map((optionText, optionID) => ({
      optionID,
      optionText: normalizeOptionText(optionText) || `Option ${optionID + 1}`,
      parameter: 0,
      parameter1: 0,
      parameter2: 0,
    }));
  }

  const optionTexts = Array.isArray(rawOptions) ? rawOptions : [];
  const wordOption = voteType === voteCEO ? normalizeCeoOptionText : normalizeOptionText;
  const yesText = wordOption(optionTexts[0]);
  const noText = wordOption(optionTexts[1]);
  const parameter = normalizePositiveInteger(optionTexts[2], 0) || 0;
  const parameter1 = normalizePositiveInteger(optionTexts[3], 0) || 0;
  const parameter2 = normalizePositiveInteger(optionTexts[4], 0) || 0;

  return [
    {
      optionID: 0,
      optionText: yesText,
      parameter,
      parameter1,
      parameter2,
    },
    {
      optionID: 1,
      optionText: noText,
      parameter: 0,
      parameter1,
      parameter2,
    },
  ];
}

function normalizeVoteCaseRow(voteCase) {
  if (!voteCase || typeof voteCase !== "object") {
    return null;
  }
  return {
    voteCaseID: normalizePositiveInteger(voteCase.voteCaseID, 0) || 0,
    corporationID: normalizePositiveInteger(voteCase.corporationID, 0) || 0,
    voteType: normalizeInteger(voteCase.voteType, voteGeneral),
    voteCaseText: normalizeText(voteCase.voteCaseText, ""),
    description: normalizeText(voteCase.description, ""),
    startDateTime: String(voteCase.startDateTime || currentVoteFileTime()),
    endDateTime: String(voteCase.endDateTime || currentVoteFileTime()),
    createdByCharacterID:
      normalizePositiveInteger(voteCase.createdByCharacterID, 0) || 0,
  };
}

function getCorporationVoteState(corporationID) {
  const table = ensureTable();
  const state = table.corporations[String(corporationID)];
  return state ? cloneValue(state) : cloneDefaultCorporationVoteState();
}

function getVoteCase(corporationID, voteCaseID) {
  const state = getCorporationVoteState(corporationID);
  return normalizeVoteCaseRow(
    state.voteCases[String(normalizePositiveInteger(voteCaseID, 0) || 0)],
  );
}

function updateVoteCase(corporationID, voteCaseID, updater) {
  const numericCorporationID =
    normalizePositiveInteger(corporationID, null) || null;
  const numericVoteCaseID = normalizePositiveInteger(voteCaseID, null) || null;
  if (!numericCorporationID || !numericVoteCaseID) {
    return null;
  }

  updateVoteTable((table) => {
    const corporationState = ensureCorporationVoteState(table, numericCorporationID);
    const currentVoteCase = corporationState.voteCases[String(numericVoteCaseID)];
    if (!currentVoteCase) {
      return table;
    }
    corporationState.voteCases[String(numericVoteCaseID)] =
      typeof updater === "function"
        ? updater(cloneValue(currentVoteCase)) || currentVoteCase
        : currentVoteCase;
    return table;
  });

  return getVoteCase(numericCorporationID, numericVoteCaseID);
}

function listVoteCasesByCorporation(corporationID) {
  const state = getCorporationVoteState(corporationID);
  return Object.values(state.voteCases || {})
    .map((voteCase) => normalizeVoteCaseRow(voteCase))
    .filter(Boolean)
    .sort((left, right) => Number(right.voteCaseID) - Number(left.voteCaseID));
}

// The weight a voter's shares carry now: their own shares in the corporation,
// plus the shares held by the corporation they are CEO of (the voting
// corporation itself, or their own corporation holding shares in this one).
// These are the holdings resolveVoteWeight counts, read from the records.
function resolveHolderVoteWeight(corporationID, characterID) {
  const character = getCharacterRecord(characterID);
  if (!character || character.isDeleted || character.deletedAt) return 0;
  const shares = (getCorporationRuntime(corporationID) || {}).shares || {};
  let voteWeight = normalizeInteger(shares[String(characterID)], 0);
  const memberCorporationID = normalizePositiveInteger(character.corporationID, 0) || 0;
  const memberCorporation = memberCorporationID && getCorporationRecord(memberCorporationID);
  if (
    memberCorporation &&
    normalizePositiveInteger(memberCorporation.ceoID, 0) === Number(characterID)
  ) {
    voteWeight += normalizeInteger(shares[String(memberCorporationID)], 0);
  }
  return Math.max(0, voteWeight);
}

function voteCharacterID(characterKey, vote) {
  return normalizePositiveInteger(vote && vote.characterID, 0) ||
    normalizePositiveInteger(characterKey, 0) || 0;
}

// The result of a tally. A motion (CEO, shares, kick, war, lockdown, unlock)
// passes only when Yes outweighs No. No votes at all, or a tie, leaves things
// as they are, so the No option (which carries no parameter) is the result.
// A general vote goes to the option with the most weight.
function pickResultOption(voteType, options) {
  if (options.length === 0) {
    return null;
  }
  if (voteType !== voteGeneral) {
    const yes = options.find((option) => option.optionID === 0);
    const no = options.find((option) => option.optionID === 1);
    if (!yes || !no) {
      return null;
    }
    return Number(yes.votesFor || 0) > Number(no.votesFor || 0) ? yes : no;
  }
  return [...options].sort((left, right) => {
    const voteDelta = Number(right.votesFor || 0) - Number(left.votesFor || 0);
    if (voteDelta !== 0) {
      return voteDelta;
    }
    return Number(left.optionID || 0) - Number(right.optionID || 0);
  })[0];
}

function buildOptionRows(rawOptions, votesByCharacter, weightOf) {
  const voteWeightsByOptionID = new Map();
  for (const [characterKey, vote] of Object.entries(votesByCharacter || {})) {
    const optionID = normalizeInteger(vote && vote.optionID, 0);
    voteWeightsByOptionID.set(
      optionID,
      (voteWeightsByOptionID.get(optionID) || 0) + weightOf(characterKey, vote),
    );
  }
  return (rawOptions || [])
    .map((option) => ({
      optionID: normalizeInteger(option && option.optionID, 0),
      optionText: normalizeText(option && option.optionText, ""),
      parameter: normalizePositiveInteger(option && option.parameter, 0) || 0,
      parameter1: normalizePositiveInteger(option && option.parameter1, 0) || 0,
      parameter2: normalizePositiveInteger(option && option.parameter2, 0) || 0,
      votesFor:
        normalizeInteger(
          voteWeightsByOptionID.get(normalizeInteger(option && option.optionID, 0)),
          0,
        ) || 0,
    }))
    .sort((left, right) => left.optionID - right.optionID);
}

// A vote counts the shares its voter holds at the case's deadline, not when
// the vote was cast: shares moved during the vote then count once, with
// whoever holds them when it ends. Until the deadline the tally reads current
// holdings. Once the deadline has passed, this records each voter's weight and
// the result on the case (weightsFinal, resultOptionID), and nothing reads
// holdings for that case again.
//
// Share ownership and CEO posts change only through corporation runtime and
// record writes (and character deletion), and each of those calls this first.
// So no holding can change between a deadline and its freeze, and the weights
// recorded are the holdings at the deadline, however late the freeze runs.
// Weights cross corporations (a CEO votes shares their corporation holds in
// another one), so every closed case is frozen, not only the writer's.
function freezeClosedVoteCases() {
  if (freezingVoteCases || !database.mayMutateTable(VOTES_TABLE)) {
    return;
  }
  loadTable();
  if (nextFreezeDeadline === null) {
    return;
  }
  const nowFiletime = currentVoteFileTime();
  if (nextFreezeDeadline > nowFiletime) {
    return;
  }
  freezingVoteCases = true;
  const frozenLockdowns = [];
  try {
    updateVoteTable((table) => {
      for (const corporationKey of Object.keys(table.corporations)) {
        const corporationState = ensureCorporationVoteState(table, corporationKey);
        for (const [voteCaseKey, storedCase] of Object.entries(corporationState.voteCases)) {
          if (!storedCase || storedCase.weightsFinal ||
              voteCaseEndFileTime(storedCase) > nowFiletime) {
            continue;
          }
          const corporationID =
            normalizePositiveInteger(storedCase.corporationID, 0) ||
            normalizePositiveInteger(corporationKey, 0) || 0;
          const votesByCharacter = corporationState.votesByVoteCaseID[voteCaseKey] || {};
          for (const [characterKey, vote] of Object.entries(votesByCharacter)) {
            if (vote && typeof vote === "object") {
              vote.voteWeight = resolveHolderVoteWeight(
                corporationID,
                voteCharacterID(characterKey, vote),
              );
            }
          }
          const result = pickResultOption(
            normalizeInteger(storedCase.voteType, voteGeneral),
            buildOptionRows(
              corporationState.optionsByVoteCaseID[voteCaseKey],
              votesByCharacter,
              (_characterKey, vote) => normalizeInteger(vote && vote.voteWeight, 0),
            ),
          );
          storedCase.weightsFinal = 1;
          storedCase.resultOptionID = result ? result.optionID : null;
          if (normalizeInteger(storedCase.voteType, voteGeneral) === voteItemLockdown) {
            frozenLockdowns.push([corporationID, normalizePositiveInteger(voteCaseKey, 0)]);
          }
        }
      }
      return table;
    });
    for (const [corporationID, voteCaseID] of frozenLockdowns) {
      releaseFailedLockdown(corporationID, voteCaseID);
    }
  } finally {
    freezingVoteCases = false;
  }
}

function voteWeightReader(corporationID, storedCase) {
  if (storedCase && storedCase.weightsFinal) {
    return (_characterKey, vote) => normalizeInteger(vote && vote.voteWeight, 0);
  }
  return (characterKey, vote) =>
    resolveHolderVoteWeight(corporationID, voteCharacterID(characterKey, vote));
}

function listVoteCaseOptions(corporationID, voteCaseID) {
  freezeClosedVoteCases();
  const state = getCorporationVoteState(corporationID);
  const voteCase = getVoteCase(corporationID, voteCaseID);
  if (!voteCase) {
    return [];
  }
  const voteCaseKey = String(voteCase.voteCaseID);
  return buildOptionRows(
    state.optionsByVoteCaseID[voteCaseKey],
    state.votesByVoteCaseID[voteCaseKey],
    voteWeightReader(voteCase.corporationID, state.voteCases[voteCaseKey]),
  );
}

function listVotesByVoteCase(corporationID, voteCaseID) {
  freezeClosedVoteCases();
  const state = getCorporationVoteState(corporationID);
  const voteCaseKey = String(normalizePositiveInteger(voteCaseID, 0) || 0);
  const weightOf = voteWeightReader(corporationID, state.voteCases[voteCaseKey]);
  return Object.entries(state.votesByVoteCaseID[voteCaseKey] || {})
    .map(([characterKey, vote]) => ({
      voteCaseID,
      characterID: normalizePositiveInteger(vote && vote.characterID, 0) || 0,
      optionID: normalizeInteger(vote && vote.optionID, 0),
      castDateTime: String(vote && vote.castDateTime ? vote.castDateTime : currentVoteFileTime()),
      voteWeight: weightOf(characterKey, vote),
    }))
    .sort((left, right) => Number(left.characterID) - Number(right.characterID));
}

function resolveVoteWeight(session, corporationID) {
  const runtime = getCorporationRuntime(corporationID) || {};
  const characterID =
    normalizePositiveInteger(session && (session.characterID || session.charid), 0) || 0;
  const character = characterID && getCharacterRecord(characterID);
  if (!character || character.isDeleted || character.deletedAt) return 0;
  const authority = getPersistedCorporationAuthority(session);
  const callerCorporationID =
    normalizePositiveInteger(session && (session.corporationID || session.corpid), 0) || 0;
  const corporationRecord = getCorporationRecord(corporationID);
  let voteWeight = normalizeInteger(
    runtime.shares && runtime.shares[String(characterID)],
    0,
  );

  if (
    authority && authority.corporationID === Number(corporationID) && corporationRecord &&
    normalizePositiveInteger(corporationRecord.ceoID, 0) === characterID
  ) {
    voteWeight += normalizeInteger(runtime.shares && runtime.shares[String(corporationID)], 0);
  }

  if (authority && authority.corporationID === callerCorporationID && callerCorporationID !== corporationID) {
    const callerCorporation = getCorporationRecord(callerCorporationID);
    if (
      callerCorporation &&
      normalizePositiveInteger(callerCorporation.ceoID, 0) === characterID
    ) {
      voteWeight += normalizeInteger(
        runtime.shares && runtime.shares[String(callerCorporationID)],
        0,
      );
    }
  }

  return voteWeight;
}

function chooseWinningOption(corporationID, voteCaseID) {
  const options = listVoteCaseOptions(corporationID, voteCaseID);
  if (options.length === 0) {
    return null;
  }
  const voteCase = getVoteCase(corporationID, voteCaseID);
  if (!voteCase) {
    return null;
  }
  // A closed case's result was recorded when its weights were frozen.
  const storedCase =
    getCorporationVoteState(corporationID).voteCases[String(voteCase.voteCaseID)] || {};
  if (storedCase.weightsFinal) {
    if (storedCase.resultOptionID === null || storedCase.resultOptionID === undefined) {
      return null;
    }
    return options.find(
      (option) => option.optionID === normalizeInteger(storedCase.resultOptionID, -1),
    ) || null;
  }
  return pickResultOption(voteCase.voteType, options);
}

function ensureLockedItemRecord(corporationID, locationID, itemID, typeID) {
  const item = findItemById(itemID);
  const office = item && getCorporationOfficeByInventoryID(corporationID, item.locationID);
  if (!item || Number(item.ownerID) !== Number(corporationID) || Number(item.typeID) !== Number(typeID) ||
      (Number(item.locationID) !== Number(locationID) && Number(office && office.stationID) !== Number(locationID))) return false;
  let created = false;
  const result = updateCorporationRuntime(corporationID, (runtime) => {
    runtime.lockedItemsByLocation =
      runtime.lockedItemsByLocation &&
      typeof runtime.lockedItemsByLocation === "object"
        ? runtime.lockedItemsByLocation
        : {};
    const locationKey = String(locationID);
    const currentLocationState = runtime.lockedItemsByLocation[locationKey];
    const nextLocationState =
      currentLocationState && typeof currentLocationState === "object" && !Array.isArray(currentLocationState)
        ? currentLocationState
        : {};
    created = !Object.prototype.hasOwnProperty.call(nextLocationState, String(itemID));
    nextLocationState[String(itemID)] = {
      itemID,
      typeID,
      locationID,
      ownerID: corporationID,
    };
    runtime.lockedItemsByLocation[locationKey] = nextLocationState;
    return runtime;
  });
  if (!result || !result.success) return false;
  if (created) {
    notifyLockedItemChange(itemID, corporationID, locationID, true);
  }
  return true;
}

function removeLockedItemRecord(corporationID, locationID, itemID) {
  let removed = false;
  updateCorporationRuntime(corporationID, (runtime) => {
    runtime.lockedItemsByLocation =
      runtime.lockedItemsByLocation &&
      typeof runtime.lockedItemsByLocation === "object"
        ? runtime.lockedItemsByLocation
        : {};
    const locationKey = String(locationID);
    const currentLocationState = runtime.lockedItemsByLocation[locationKey];
    if (!currentLocationState) {
      return runtime;
    }
    if (Array.isArray(currentLocationState)) {
      const originalLength = currentLocationState.length;
      runtime.lockedItemsByLocation[locationKey] = currentLocationState.filter(
        (entry) => Number(entry && entry.itemID ? entry.itemID : entry) !== Number(itemID),
      );
      removed = runtime.lockedItemsByLocation[locationKey].length !== originalLength;
      return runtime;
    }
    removed = Object.prototype.hasOwnProperty.call(currentLocationState, String(itemID));
    delete currentLocationState[String(itemID)];
    if (Object.keys(currentLocationState).length === 0) {
      delete runtime.lockedItemsByLocation[locationKey];
    }
    return runtime;
  });
  if (removed) {
    notifyLockedItemChange(itemID, corporationID, locationID, false);
  }
}

function createVoteCase(corporationID, creatorCharacterID, voteCaseText, description, voteType, options, durationDays) {
  let createdVoteCaseID = null;
  updateVoteTable((table) => {
    const corporationState = ensureCorporationVoteState(table, corporationID);
    createdVoteCaseID = table._meta.nextVoteCaseID;
    table._meta.nextVoteCaseID += 1;
    const startDateTime = currentVoteFileTime().toString();
    corporationState.voteCases[String(createdVoteCaseID)] = {
      voteCaseID: createdVoteCaseID,
      corporationID,
      voteType: normalizeInteger(voteType, voteGeneral),
      voteCaseText: normalizeText(voteCaseText, ""),
      description: normalizeText(description, ""),
      startDateTime,
      endDateTime: addFiletimeDays(startDateTime, durationDays),
      createdByCharacterID:
        normalizePositiveInteger(creatorCharacterID, 0) || 0,
      // Votes on this case count the shares held at endDateTime.
      weightsAtDeadline: 1,
    };
    corporationState.optionsByVoteCaseID[String(createdVoteCaseID)] = normalizeOptionRows(
      normalizeInteger(voteType, voteGeneral),
      Array.isArray(options) ? options : [],
    );
    corporationState.votesByVoteCaseID[String(createdVoteCaseID)] = {};
    return table;
  });

  // Lockdown votes lock the blueprint immediately for the duration of the vote.
  // The proposal (Yes) option names the item; no votes exist yet.
  const createdVoteCase = getVoteCase(corporationID, createdVoteCaseID);
  const proposalOption = listVoteCaseOptions(corporationID, createdVoteCaseID)
    .find((option) => option.optionID === 0);
  if (
    createdVoteCase &&
    createdVoteCase.voteType === voteItemLockdown &&
    proposalOption &&
    proposalOption.parameter
  ) {
    ensureLockedItemRecord(
      corporationID,
      proposalOption.parameter2,
      proposalOption.parameter,
      proposalOption.parameter1,
    );
  }

  return createdVoteCase;
}

function createOrUpdateActionState(corporationID, voteCaseID, updater) {
  updateVoteTable((table) => {
    const corporationState = ensureCorporationVoteState(table, corporationID);
    const currentState =
      corporationState.actionStatesByVoteCaseID[String(voteCaseID)] || {};
    corporationState.actionStatesByVoteCaseID[String(voteCaseID)] =
      typeof updater === "function"
        ? updater(cloneValue(currentState)) || currentState
        : currentState;
    return table;
  });
}

// Starting a lockdown vote locks the blueprint for the duration of the vote
// (EVE support, "Corporation Votes"). A lockdown that fails therefore frees
// it, unless another lockdown vote for the same blueprint still holds it: one
// still open, or one that passed and was not undone by an unlock vote.
function lockdownHoldsItem(corporationID, voteCase, itemID) {
  const state = getCorporationVoteState(corporationID);
  const proposal = (state.optionsByVoteCaseID[String(voteCase.voteCaseID)] || [])
    .find((option) => normalizeInteger(option && option.optionID, -1) === 0);
  if (normalizePositiveInteger(proposal && proposal.parameter, 0) !== itemID) {
    return false;
  }
  if (getVoteCaseStatus(voteCase) !== VOTECASE_STATUS_CLOSED) {
    return true;
  }
  const result = chooseWinningOption(corporationID, voteCase.voteCaseID);
  if (!result || !result.parameter) {
    return false;
  }
  const actionState = state.actionStatesByVoteCaseID[String(voteCase.voteCaseID)] || {};
  return !(normalizeInteger(actionState.actedUpon, 0) === 1 &&
    normalizeInteger(actionState.inEffect, 0) !== 1);
}

function releaseFailedLockdown(corporationID, voteCaseID) {
  const voteCase = getVoteCase(corporationID, voteCaseID);
  if (!voteCase || voteCase.voteType !== voteItemLockdown ||
      getVoteCaseStatus(voteCase) !== VOTECASE_STATUS_CLOSED) {
    return false;
  }
  const result = chooseWinningOption(corporationID, voteCaseID);
  if (!result || result.parameter) {
    return false;
  }
  const proposal = listVoteCaseOptions(corporationID, voteCaseID)
    .find((option) => option.optionID === 0);
  const itemID = normalizePositiveInteger(proposal && proposal.parameter, 0);
  if (!itemID) {
    return false;
  }
  const heldElsewhere = listVoteCasesByCorporation(corporationID).some((otherVoteCase) =>
    otherVoteCase.voteCaseID !== voteCase.voteCaseID &&
    otherVoteCase.voteType === voteItemLockdown &&
    lockdownHoldsItem(corporationID, otherVoteCase, itemID));
  if (heldElsewhere || !isItemLocked(corporationID, proposal.parameter2, itemID)) {
    return false;
  }
  removeLockedItemRecord(corporationID, proposal.parameter2, itemID);
  return true;
}

function isItemLocked(corporationID, locationID, itemID) {
  const runtime = getCorporationRuntime(corporationID);
  const locationState = runtime && runtime.lockedItemsByLocation &&
    runtime.lockedItemsByLocation[String(locationID)];
  if (Array.isArray(locationState)) {
    return locationState.some((entry) => Number(entry && entry.itemID ? entry.itemID : entry) === Number(itemID));
  }
  return Boolean(locationState && Object.prototype.hasOwnProperty.call(locationState, String(itemID)));
}

function applyAutomaticVoteEffects(voteCase) {
  if (!voteCase || getVoteCaseStatus(voteCase) !== VOTECASE_STATUS_CLOSED) {
    return;
  }
  const winningOption = chooseWinningOption(voteCase.corporationID, voteCase.voteCaseID);
  if (!winningOption) {
    return;
  }
  const existingVoteState = getCorporationVoteState(voteCase.corporationID);
  const existingActionState =
    (existingVoteState.actionStatesByVoteCaseID || {})[String(voteCase.voteCaseID)] || {};
  const alreadyActedUpon = normalizeInteger(existingActionState.actedUpon, 0) === 1;
  const actionStillInEffect = normalizeInteger(existingActionState.inEffect, 0) === 1;

  if (voteCase.voteType === voteCEO && winningOption.parameter) {
    if (alreadyActedUpon) {
      return;
    }
    const candidate = getCharacterRecord(winningOption.parameter);
    if (!candidate || candidate.isDeleted || candidate.deletedAt || Number(candidate.corporationID) !== Number(voteCase.corporationID)) return;
    const corporationRecord = getCorporationRecord(voteCase.corporationID);
    const previousCorporation = buildCorporationSnapshot(voteCase.corporationID);
    const previousCandidateMember = buildCorporationMemberSnapshot(
      voteCase.corporationID,
      winningOption.parameter,
    );
    const previousCurrentCeoMember = buildCorporationMemberSnapshot(
      voteCase.corporationID,
      corporationRecord && corporationRecord.ceoID,
    );
    if (
      corporationRecord &&
      normalizePositiveInteger(corporationRecord.ceoID, 0) !==
        normalizePositiveInteger(winningOption.parameter, 0)
    ) {
      updateCorporationRecord(voteCase.corporationID, {
        ceoID: normalizePositiveInteger(winningOption.parameter, corporationRecord.ceoID),
      });
      ensureCharacterMemberState(
        voteCase.corporationID,
        normalizePositiveInteger(winningOption.parameter, 0) || 0,
      );
      ensureCharacterMemberState(
        voteCase.corporationID,
        normalizePositiveInteger(corporationRecord.ceoID, 0) || 0,
      );
      syncMemberStateToCharacterRecord(
        voteCase.corporationID,
        normalizePositiveInteger(winningOption.parameter, 0) || 0,
      );
      syncMemberStateToCharacterRecord(
        voteCase.corporationID,
        normalizePositiveInteger(corporationRecord.ceoID, 0) || 0,
      );
      recordCorporationMemberEvent(voteCase.corporationID, corporationRecord.ceoID, MEMBER_EVENT_LEFT_CEO);
      recordCorporationMemberEvent(voteCase.corporationID, winningOption.parameter, MEMBER_EVENT_BECAME_CEO);
      notifyCorporationChanged(voteCase.corporationID, previousCorporation);
      // CorpVoteCEORevokedMsg (26): the standing CEO's role was revoked by the
      // vote; tell them. The record still holds the previous CEO at this point.
      require(path.join(__dirname, "./corpLifecycleNotifications")).notifyCorporationCeoRevoked(
        voteCase.corporationID,
        corporationRecord && corporationRecord.ceoID,
      );
      if (previousCurrentCeoMember) {
        notifyCorporationMemberChanged(
          voteCase.corporationID,
          previousCurrentCeoMember.characterID,
          previousCurrentCeoMember,
        );
      }
      notifyCorporationMemberChanged(
        voteCase.corporationID,
        normalizePositiveInteger(winningOption.parameter, 0) || 0,
        previousCandidateMember,
      );
    }
    createOrUpdateActionState(voteCase.corporationID, voteCase.voteCaseID, (actionState) => ({
      ...actionState,
      actedUpon: 1,
      inEffect: 1,
      timeActedUpon: actionState.timeActedUpon || currentVoteFileTime().toString(),
      expires: actionState.expires || addFiletimeDays(voteCase.endDateTime, 3650),
    }));
  }

  if (voteCase.voteType === voteItemLockdown && !winningOption.parameter) {
    releaseFailedLockdown(voteCase.corporationID, voteCase.voteCaseID);
  }

  if (voteCase.voteType === voteItemLockdown && winningOption.parameter) {
    if (alreadyActedUpon && !actionStillInEffect) {
      return;
    }
    const locked = ensureLockedItemRecord(
      voteCase.corporationID,
      winningOption.parameter2,
      winningOption.parameter,
      winningOption.parameter1,
    );
    if (!locked) return;
    createOrUpdateActionState(voteCase.corporationID, voteCase.voteCaseID, (actionState) => ({
      ...actionState,
      actedUpon: 1,
      inEffect: 1,
      timeActedUpon: actionState.timeActedUpon || currentVoteFileTime().toString(),
      expires: actionState.expires || addFiletimeDays(voteCase.endDateTime, 3650),
    }));
  }
}

function buildActionState(voteCase) {
  if (!voteCase || getVoteCaseStatus(voteCase) !== VOTECASE_STATUS_CLOSED) {
    return null;
  }

  applyAutomaticVoteEffects(voteCase);

  const state = getCorporationVoteState(voteCase.corporationID);
  const winningOption = chooseWinningOption(voteCase.corporationID, voteCase.voteCaseID);
  if (!winningOption) {
    return null;
  }

  const storedState =
    state.actionStatesByVoteCaseID[String(voteCase.voteCaseID)] || {};
  return {
    voteCaseID: voteCase.voteCaseID,
    voteType: voteCase.voteType,
    optionID: normalizeInteger(
      storedState.optionID !== undefined ? storedState.optionID : winningOption.optionID,
      winningOption.optionID,
    ),
    parameter: normalizePositiveInteger(
      storedState.parameter !== undefined ? storedState.parameter : winningOption.parameter,
      0,
    ) || 0,
    parameter1: normalizePositiveInteger(
      storedState.parameter1 !== undefined ? storedState.parameter1 : winningOption.parameter1,
      0,
    ) || 0,
    parameter2: normalizePositiveInteger(
      storedState.parameter2 !== undefined ? storedState.parameter2 : winningOption.parameter2,
      0,
    ) || 0,
    expires: String(storedState.expires || addFiletimeDays(voteCase.endDateTime, 3650)),
    actedUpon: normalizeInteger(storedState.actedUpon, 0) ? 1 : 0,
    inEffect: normalizeInteger(storedState.inEffect, 0) ? 1 : 0,
    timeActedUpon: storedState.timeActedUpon ? String(storedState.timeActedUpon) : null,
    timeRescended: storedState.timeRescended ? String(storedState.timeRescended) : null,
  };
}

function listSanctionedActions(corporationID) {
  return listVoteCasesByCorporation(corporationID)
    .map((voteCase) => buildActionState(voteCase))
    .filter(Boolean)
    .sort((left, right) => Number(right.voteCaseID) - Number(left.voteCaseID));
}

function canViewVotes(corporationID, session) {
  const characterID =
    normalizePositiveInteger(session && (session.characterID || session.charid), 0) || 0;
  const character = characterID && getCharacterRecord(characterID);
  if (!character || character.isDeleted || character.deletedAt) return 0;
  const corporationRecord = getCorporationRecord(corporationID);
  const authority = getPersistedCorporationAuthority(session);
  if (
    authority && authority.corporationID === Number(corporationID) && corporationRecord &&
    normalizePositiveInteger(corporationRecord.ceoID, 0) === characterID
  ) {
    return 1;
  }
  if (authority && authority.corporationID === Number(corporationID) && authority.isDirector) {
    return 1;
  }
  if (resolveVoteWeight(session, corporationID) > 0) {
    return 1;
  }
  return 0;
}

function canVote(corporationID, session) {
  return resolveVoteWeight(session, corporationID) > 0 ? 1 : 0;
}

function canRunForCEO(corporationID, session) {
  const authority = getPersistedCorporationAuthority(session);
  if (!authority || authority.corporationID !== Number(corporationID)) return 0;
  const characterID =
    normalizePositiveInteger(session && (session.characterID || session.charid), 0) || 0;
  const corporationRecord = getCorporationRecord(corporationID);
  if (!corporationRecord) {
    return 0;
  }
  if (normalizePositiveInteger(corporationRecord.ceoID, 0) === characterID) {
    return 0;
  }
  const runtime = getCorporationRuntime(corporationID) || {};
  return normalizeInteger(runtime.shares && runtime.shares[String(characterID)], 0) > 0
    ? 1
    : 0;
}

function castVote(corporationID, voteCaseID, session, optionID) {
  const voteCase = getVoteCase(corporationID, voteCaseID);
  if (!voteCase || getVoteCaseStatus(voteCase) !== VOTECASE_STATUS_OPEN) {
    return { success: false, errorMsg: "VOTE_CASE_NOT_OPEN" };
  }

  const characterID =
    normalizePositiveInteger(session && (session.characterID || session.charid), 0) || 0;
  if (!characterID) {
    return { success: false, errorMsg: "CHARACTER_NOT_FOUND" };
  }

  const voteWeight = resolveVoteWeight(session, corporationID);
  if (voteWeight <= 0) {
    return { success: false, errorMsg: "NO_VOTING_SHARES" };
  }
  if (!listVoteCaseOptions(corporationID, voteCaseID).some((option) => option.optionID === Number(optionID))) {
    return { success: false, errorMsg: "INVALID_VOTE_OPTION" };
  }

  updateVoteTable((table) => {
    const corporationState = ensureCorporationVoteState(table, corporationID);
    corporationState.votesByVoteCaseID[String(voteCaseID)] =
      corporationState.votesByVoteCaseID[String(voteCaseID)] || {};
    corporationState.votesByVoteCaseID[String(voteCaseID)][String(characterID)] = {
      voteCaseID,
      characterID,
      optionID: normalizeInteger(optionID, 0),
      castDateTime: currentVoteFileTime().toString(),
      voteWeight,
    };
    return table;
  });
  return { success: true };
}

function activateSanctionedAction(corporationID, voteCaseID, actingCharacterID) {
  const voteCase = getVoteCase(corporationID, voteCaseID);
  if (!voteCase || getVoteCaseStatus(voteCase) !== VOTECASE_STATUS_CLOSED) {
    return { success: false, errorMsg: "VOTE_CASE_NOT_READY" };
  }
  const actionState = buildActionState(voteCase);
  if (!actionState) {
    return { success: false, errorMsg: "ACTION_NOT_FOUND" };
  }
  if (actionState.actedUpon) {
    return { success: true };
  }

  // War is declared through the war declaration window, which charges the
  // fee, requires a war headquarters and checks the target. A vote carries
  // none of that, so a war vote (only a stored legacy case can reach here)
  // sanctions nothing.
  if (voteCase.voteType === voteWar) {
    return { success: false, errorMsg: "WAR_VOTES_NOT_SUPPORTED" };
  }

  const nowFiletime = currentVoteFileTime().toString();
  const parameter = normalizePositiveInteger(actionState.parameter, 0) || 0;
  let shareChanges = null;

  if (voteCase.voteType === voteShares && parameter > 0) {
    const corporationRecord = getCorporationRecord(corporationID);
    const previousCorporation = buildCorporationSnapshot(corporationID);
    const shareResult = updateCorporationRuntime(corporationID, (nextRuntime) => {
      const before = cloneValue(nextRuntime.shares);
      nextRuntime.shares[String(corporationID)] =
        normalizeInteger(nextRuntime.shares[String(corporationID)], 0) + parameter;
      shareChanges = { before, after: cloneValue(nextRuntime.shares) };
      return nextRuntime;
    });
    if (!shareResult || !shareResult.success) {
      return shareResult || { success: false, errorMsg: "SHARE_CREATION_FAILED" };
    }
    if (corporationRecord) {
      updateCorporationRecord(corporationID, {
        shares: normalizeInteger(corporationRecord.shares, 0) + parameter,
      });
    }
    notifyCorporationChanged(corporationID, previousCorporation);
  } else if (voteCase.voteType === voteKickMember && parameter > 0) {
    const { expelCorporationMember } = require("./corpRegistryRuntime");
    const result = expelCorporationMember(
      corporationID,
      parameter,
      actingCharacterID || getCorporationRecord(corporationID)?.ceoID,
      { sanctioned: true },
    );
    if (!result.success) return result;
  } else if (voteCase.voteType === voteItemUnlock && parameter > 0) {
    removeLockedItemRecord(corporationID, actionState.parameter2, parameter);
  }

  createOrUpdateActionState(corporationID, voteCaseID, (storedState) => ({
    ...storedState,
    optionID: actionState.optionID,
    parameter: actionState.parameter,
    parameter1: actionState.parameter1,
    parameter2: actionState.parameter2,
    actedUpon: 1,
    inEffect: 1,
    timeActedUpon: nowFiletime,
    expires: storedState.expires || addFiletimeDays(voteCase.endDateTime, 3650),
  }));

  // SharesPanel.OnShareChange rereads a visible corporate holding. Publish
  // after marking the action applied; repeating an activation then sends none.
  if (shareChanges) {
    notifyCorporationShareChanges(
      corporationID,
      shareChanges.before,
      shareChanges.after,
      [corporationID],
    );
  }

  if (voteCase.voteType === voteItemUnlock && parameter > 0) {
    const allVoteCases = listVoteCasesByCorporation(corporationID);
    for (const otherVoteCase of allVoteCases) {
      if (otherVoteCase.voteType !== voteItemLockdown) {
        continue;
      }
      const otherAction = buildActionState(otherVoteCase);
      if (
        otherAction &&
        normalizePositiveInteger(otherAction.parameter, 0) === parameter &&
        normalizeInteger(otherAction.inEffect, 0) === 1
      ) {
        createOrUpdateActionState(corporationID, otherVoteCase.voteCaseID, (storedState) => ({
          ...storedState,
          actedUpon: 1,
          inEffect: 0,
          timeRescended: nowFiletime,
          expires: nowFiletime,
        }));
        removeLockedItemRecord(
          corporationID,
          normalizePositiveInteger(otherAction.parameter2, 0) || actionState.parameter2,
          parameter,
        );
      }
    }
  }

  return { success: true };
}

function buildVoteCaseAndOptionsForItem(corporationID, itemID) {
  const numericItemID = normalizePositiveInteger(itemID, 0) || 0;
  if (!numericItemID) {
    return null;
  }
  const item = findItemById(numericItemID);
  if (!item) {
    return null;
  }
  return {
    itemID: numericItemID,
    typeID: normalizePositiveInteger(item.typeID, 0) || 0,
    locationID: normalizePositiveInteger(item.locationID, 0) || 0,
  };
}

module.exports = {
  VOTES_TABLE,
  VOTECASE_STATUS_ALL,
  VOTECASE_STATUS_CLOSED,
  VOTECASE_STATUS_OPEN,
  voteCEO,
  voteWar,
  voteShares,
  voteKickMember,
  voteGeneral,
  voteItemLockdown,
  voteItemUnlock,
  buildActionState,
  buildVoteCaseAndOptionsForItem,
  canRunForCEO,
  canViewVotes,
  canVote,
  castVote,
  createVoteCase,
  freezeClosedVoteCases,
  getVoteCase,
  getVoteCaseStatus,
  listSanctionedActions,
  listVoteCaseOptions,
  listVoteCasesByCorporation,
  listVotesByVoteCase,
  activateSanctionedAction,
  updateVoteCase,
  _testing: {
    resetVoteTableCacheForTests,
    setNowFileTimeOverride,
    resetNowFileTimeOverride,
  },
};
