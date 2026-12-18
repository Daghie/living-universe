"use strict";

const {
  cloneValue,
} = require("../../common/clone");

const path = require("path");

// Ownership repository (strict): mutations are limited to the tables
// tableOwnership.js assigns to "service:corporation"; reads pass through unrestricted.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const database = createTableRepository("service:corporation", { strict: true });
const {
  createUuidString,
  sliceWithPage,
  uuidStringToBuffer,
} = require(path.join(
  __dirname,
  "../../_secondary/express/gatewayServices/gatewayServiceHelpers",
));
const {
  CORP_ROLE_DIRECTOR,
  CORP_ROLE_PROJECT_MANAGER,
  getCorporationMemberRoleMask,
  normalizePositiveInteger,
} = require(path.join(__dirname, "./corporationRuntimeState"));

const TABLE_NAME = "corporationGoals";
const ROOT_VERSION = 1;
const ACTIVE_PROJECT_CAPACITY = 100;
const GOAL_STATE = Object.freeze({
  UNSPECIFIED: 0,
  ACTIVE: 1,
  CLOSED: 2,
  COMPLETED: 3,
  EXPIRED: 4,
});
const GOAL_PAYMENT_PERIOD = Object.freeze({
  UNSPECIFIED: 0,
  CONTRIBUTION: 1,
  COMPLETION: 2,
});

let cachedRoot = null;
let cachedIndexes = null;

function getCharacterRecord(characterID) {
  const characterState = require(path.join(
    __dirname,
    "../character/characterState",
  ));
  return characterState && typeof characterState.getCharacterRecord === "function"
    ? characterState.getCharacterRecord(characterID)
    : null;
}

function readRoot() {
  const result = database.read(TABLE_NAME, "/");
  const root = result?.data;
  if (result?.success !== true || !root || typeof root !== "object" || Array.isArray(root)) return null;
  const index = root.goalsByID;
  if (Object.hasOwn(root, "goalsByID") && (!index || typeof index !== "object" || Array.isArray(index))) return null;
  return root;
}

function buildDefaultRoot() {
  return {
    meta: {
      version: ROOT_VERSION,
      description: "DB-backed corporation goal runtime state.",
      updatedAt: new Date().toISOString(),
    },
    goalsByID: {},
  };
}

function ensureRoot() {
  if (cachedRoot) {
    return cachedRoot;
  }

  const current = readRoot();
  // An unavailable read can render an empty view, but never seed or replace
  // the goal table. The next call has to hydrate from the owner again.
  if (!current) return buildDefaultRoot();
  const next = buildDefaultRoot();
  next.meta =
    current.meta && typeof current.meta === "object"
      ? {
          ...next.meta,
          ...current.meta,
          version: ROOT_VERSION,
        }
      : next.meta;
  next.goalsByID =
    current.goalsByID && typeof current.goalsByID === "object"
      ? current.goalsByID
      : {};

  cachedRoot = next;
  if (current.meta !== next.meta || current.goalsByID !== next.goalsByID) {
    writeRoot(next);
  }
  return cachedRoot;
}

function writeRoot(root) {
  const nextRoot = {
    meta: {
      version: ROOT_VERSION,
      description: "DB-backed corporation goal runtime state.",
      updatedAt: new Date().toISOString(),
      ...(root && root.meta && typeof root.meta === "object" ? root.meta : {}),
      version: ROOT_VERSION,
    },
    goalsByID:
      root && root.goalsByID && typeof root.goalsByID === "object"
        ? root.goalsByID
        : {},
  };
  const result = database.write(TABLE_NAME, "/", nextRoot);
  if (!result.success) {
    return false;
  }
  cachedRoot = nextRoot;
  cachedIndexes = null;
  return true;
}

function nowMs() {
  return Date.now();
}

function normalizeTimestampMs(value, fallback = 0) {
  if (!value || typeof value !== "object") {
    return fallback;
  }
  const seconds = Number(value.seconds || 0);
  const nanos = Number(value.nanos || 0);
  if (!Number.isFinite(seconds) && !Number.isFinite(nanos)) {
    return fallback;
  }
  return Math.max(0, Math.trunc(seconds * 1000 + nanos / 1000000));
}

function normalizeOrganization(value, fallbackCharacterID = 0) {
  const organization = value && typeof value === "object" ? value : {};
  const corporationID = normalizePositiveInteger(
    organization.corporation && organization.corporation.sequential,
    null,
  );
  if (corporationID) {
    return {
      corporationID,
      characterID: null,
    };
  }
  const characterID = normalizePositiveInteger(
    organization.character && organization.character.sequential,
    fallbackCharacterID || null,
  );
  return {
    corporationID: null,
    characterID,
  };
}

function normalizeRewardPools(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((entry) => {
      const amount = entry?.isk?.amount ?? entry?.isk;
      const amountValue = Number(amount?.units) || 0;
      const nanos = Number(amount?.nanos) || 0;
      const period = Number(entry && entry.period) || GOAL_PAYMENT_PERIOD.UNSPECIFIED;
      if (!amountValue && !nanos && !period) {
        return null;
      }
      return {
        period,
        isk: {
          units: Math.max(0, Math.trunc(amountValue)),
          nanos,
        },
      };
    })
    .filter(Boolean);
}

function normalizeBooleanFlag(value, fallback = false) {
  if (value === undefined || value === null) {
    return fallback;
  }
  return Boolean(value);
}

function getCharacterCorporationID(characterID) {
  const character = getCharacterRecord(characterID) || {};
  return normalizePositiveInteger(character.corporationID, null);
}

function canCharacterManageCorporationGoals(characterID, corporationID = null) {
  const numericCharacterID = normalizePositiveInteger(characterID, null);
  const numericCorporationID =
    normalizePositiveInteger(corporationID, null) ||
    getCharacterCorporationID(numericCharacterID);
  if (!numericCharacterID || !numericCorporationID) {
    return false;
  }
  const roles = getCorporationMemberRoleMask(numericCorporationID, numericCharacterID);
  return (
    (roles & CORP_ROLE_DIRECTOR) === CORP_ROLE_DIRECTOR ||
    (roles & CORP_ROLE_PROJECT_MANAGER) === CORP_ROLE_PROJECT_MANAGER
  );
}

function normalizeGoalRecord(goalID, value = {}) {
  const desiredProgress = Math.max(0, Number(value.desiredProgress || 0) || 0);
  const currentProgress = Math.max(0, Number(value.currentProgress || 0) || 0);
  let state = Number(value.state);
  if (!Number.isFinite(state)) {
    state = GOAL_STATE.ACTIVE;
  }
  const dueAtMs = Number(value.dueAtMs || 0) || 0;
  const finishedAtMs = Number(value.finishedAtMs || 0) || 0;
  const contributors =
    value.contributors && typeof value.contributors === "object"
      ? value.contributors
      : {};

  const normalized = {
    goalID: String(goalID || value.goalID || createUuidString()).toLowerCase(),
    corporationID: normalizePositiveInteger(value.corporationID, 0) || 0,
    createdByCharacterID:
      normalizePositiveInteger(value.createdByCharacterID, 0) || 0,
    assigner: normalizeOrganization(value.assigner, 0),
    assignee: normalizeOrganization(value.assignee, 0),
    createdAtMs: Math.max(0, Number(value.createdAtMs || 0) || 0),
    name: String(value.name || ""),
    description: String(value.description || ""),
    desiredProgress,
    currentProgress: Math.min(currentProgress, desiredProgress || currentProgress),
    career: Math.max(0, Number(value.career || 0) || 0),
    contributionConfig:
      value.contributionConfig && Buffer.isBuffer(value.contributionConfig)
        ? value.contributionConfig.toString("base64")
        : value.contributionConfig instanceof Uint8Array
        ? Buffer.from(value.contributionConfig).toString("base64")
        : typeof value.contributionConfig === "string"
        ? value.contributionConfig
        : "",
    dueAtMs,
    finishedAtMs,
    state,
    rewardPools: normalizeRewardPools(value.rewardPools),
    participationLimit:
      value.participationLimit === null || value.participationLimit === undefined
        ? null
        : Math.max(0, Number(value.participationLimit) || 0),
    contributionLimit:
      value.contributionLimit === null || value.contributionLimit === undefined
        ? null
        : Math.max(0, Number(value.contributionLimit) || 0),
    scalar:
      value.scalar === null || value.scalar === undefined
        ? null
        : Number(value.scalar),
    // Deliver Item target ({ typeID, officeID|null }), the ISK reward funding
    // ledger (corpGoalFunding.js), and whether ExpiredNotice went out.
    deliverItem:
      value.deliverItem && typeof value.deliverItem === "object"
        ? cloneValue(value.deliverItem)
        : null,
    funding:
      value.funding && typeof value.funding === "object"
        ? cloneValue(value.funding)
        : null,
    expiredNoticeSent: value.expiredNoticeSent === true,
    // Private immutable work outcomes share the progress row, so acceptance is
    // atomic. Retain them for the goal lifetime; no age/count eviction is safe.
    ...(Object.hasOwn(value, "workReceipts")
      ? { workReceipts: cloneValue(value.workReceipts) } : {}),
    contributors: Object.fromEntries(
      Object.entries(contributors).map(([characterID, summary]) => [
        String(normalizePositiveInteger(characterID, 0) || 0),
        {
          characterID: normalizePositiveInteger(
            summary && summary.characterID,
            normalizePositiveInteger(characterID, 0),
          ),
          progress: Math.max(0, Number(summary && summary.progress) || 0),
          rewardTotal: Math.max(0, Number(summary && summary.rewardTotal) || 0),
          rewardRedeemed: Math.max(
            0,
            Number(summary && summary.rewardRedeemed) || 0,
          ),
          contributedAtMs: Math.max(
            0,
            Number(summary && summary.contributedAtMs) || 0,
          ),
        },
      ]),
    ),
  };

  if (normalized.dueAtMs && normalized.state === GOAL_STATE.ACTIVE && normalized.dueAtMs < nowMs()) {
    normalized.state = GOAL_STATE.EXPIRED;
  }
  if (
    normalized.currentProgress >= normalized.desiredProgress &&
    normalized.desiredProgress > 0 &&
    normalized.state === GOAL_STATE.ACTIVE
  ) {
    normalized.state = GOAL_STATE.COMPLETED;
  }
  if (
    normalized.state === GOAL_STATE.COMPLETED &&
    !normalized.finishedAtMs
  ) {
    normalized.finishedAtMs = nowMs();
  }
  return normalized;
}

function buildIndexes() {
  if (cachedIndexes) {
    return cachedIndexes;
  }
  const root = ensureRoot();
  const byCorporation = new Map();
  const byCharacter = new Map();
  const allGoals = new Map();

  for (const [goalID, rawGoal] of Object.entries(root.goalsByID || {})) {
    const goal = normalizeGoalRecord(goalID, rawGoal);
    allGoals.set(goal.goalID, goal);
    if (!byCorporation.has(goal.corporationID)) {
      byCorporation.set(goal.corporationID, []);
    }
    byCorporation.get(goal.corporationID).push(goal);
    for (const summary of Object.values(goal.contributors || {})) {
      const characterID = normalizePositiveInteger(summary.characterID, 0);
      if (!characterID) {
        continue;
      }
      if (!byCharacter.has(characterID)) {
        byCharacter.set(characterID, []);
      }
      byCharacter.get(characterID).push(goal);
    }
  }

  for (const goals of byCorporation.values()) {
    goals.sort((left, right) => right.createdAtMs - left.createdAtMs);
  }
  for (const goals of byCharacter.values()) {
    goals.sort((left, right) => right.createdAtMs - left.createdAtMs);
  }

  const indexes = {
    allGoals,
    byCorporation,
    byCharacter,
  };
  if (cachedRoot) cachedIndexes = indexes;
  return indexes;
}

// Goals are written by path, never by mutating the root and writing it back:
// the root's goalsByID is gameStore's own cached object, so a mutated root
// compares equal to the cache and the table is never marked dirty.
function persistGoal(goal) {
  const root = ensureRoot();
  const record = cloneValue(goal);
  const result = database.write(TABLE_NAME, `/goalsByID/${goal.goalID}`, record);
  // Refused saves must abort callers before progress notices or reward movement.
  if (!result || result.success !== true) {
    const error = new Error("Corporation goal could not be saved.");
    error.code = "CORP_GOAL_WRITE_FAILED";
    throw error;
  }
  root.goalsByID[goal.goalID] = record;
  cachedIndexes = null;
  return goal;
}

function removeGoal(goalID) {
  const root = ensureRoot();
  const key = String(goalID || "").toLowerCase();
  if (root.goalsByID && root.goalsByID[key]) {
    database.remove(TABLE_NAME, `/goalsByID/${key}`);
    delete root.goalsByID[key];
    cachedIndexes = null;
  }
}

function ownerGoal(goalID) {
  return buildIndexes().allGoals.get(String(goalID || "").toLowerCase()) || null;
}

function publicGoal(goal) {
  if (!goal) return null;
  const { workReceipts, ...visible } = goal;
  return cloneValue(visible);
}

function getGoal(goalID) {
  return publicGoal(ownerGoal(goalID));
}

// Release of a manufacturing claim needs affirmative absence, rather than
// the public list's empty view when its source could not be read.
function readGoalStatus(goalID) {
  const key = String(goalID || "").toLowerCase();
  if (!key || key.includes("/")) return { success: false, errorMsg: "CORP_GOAL_LOOKUP_INVALID" };
  const read = database.read(TABLE_NAME, `/goalsByID/${key}`);
  if (read?.success === true) {
    const row = read.data;
    if (!row || typeof row !== "object" || Array.isArray(row)) return { success: false, errorMsg: "CORP_GOAL_LOOKUP_INVALID" };
    return { success: true, found: true, data: publicGoal(normalizeGoalRecord(key, row)) };
  }
  if (read?.errorMsg === "ENTRY_NOT_FOUND") {
    const index = database.read(TABLE_NAME, "/goalsByID");
    if (index?.success === true && index.data && typeof index.data === "object" &&
        !Array.isArray(index.data) && !Object.hasOwn(index.data, key)) {
      return { success: true, found: false, data: null };
    }
    return { success: false, errorMsg: index?.errorMsg || "CORP_GOAL_LOOKUP_INVALID" };
  }
  return { success: false, errorMsg: read?.errorMsg || "CORP_GOAL_LOOKUP_FAILED" };
}

function listAllGoals() {
  return [...buildIndexes().allGoals.values()].map(publicGoal);
}

function getGoalsForCorporation(corporationID) {
  return (buildIndexes().byCorporation.get(Number(corporationID) || 0) || []).map(publicGoal);
}

function getCapacityInfo(corporationID) {
  const goals = getGoalsForCorporation(corporationID);
  const count = goals.filter((goal) => goal.state === GOAL_STATE.ACTIVE).length;
  return {
    count,
    capacity: ACTIVE_PROJECT_CAPACITY,
  };
}

// eve_public.goal.ContributionConfiguration, as the client builds it in
// corporation/client/goals/goalMessengerUtil.py:285 construct_deliver_item_proto:
// field 2 deliver_item { repeated 1 method { 1 delivered_item_type { 1 sequential },
// 2 free_office | 3 office { 1 sequential } } }. Only the first method is used,
// exactly as the client reads it back (_find_contribution_method_id).
function readProtoFields(buffer) {
  const fields = [];
  let offset = 0;
  const readVarint = () => {
    let result = 0;
    let multiplier = 1;
    for (;;) {
      if (offset >= buffer.length) {
        throw new Error("TRUNCATED");
      }
      const byte = buffer[offset];
      offset += 1;
      result += (byte & 0x7f) * multiplier;
      if (byte < 0x80) {
        return result;
      }
      multiplier *= 128;
    }
  };
  while (offset < buffer.length) {
    const key = readVarint();
    const fieldNumber = Math.floor(key / 8);
    const wireType = key % 8;
    if (wireType === 0) {
      fields.push({ fieldNumber, value: readVarint() });
    } else if (wireType === 2) {
      const length = readVarint();
      fields.push({ fieldNumber, value: buffer.subarray(offset, offset + length) });
      offset += length;
    } else if (wireType === 5) {
      offset += 4;
    } else if (wireType === 1) {
      offset += 8;
    } else {
      throw new Error("UNSUPPORTED_WIRE_TYPE");
    }
  }
  return fields;
}

function decodeDeliverItemConfig(contributionConfigBase64) {
  try {
    const buffer = Buffer.from(String(contributionConfigBase64 || ""), "base64");
    const deliverItem = readProtoFields(buffer).find((field) => field.fieldNumber === 2);
    if (!deliverItem || !Buffer.isBuffer(deliverItem.value)) {
      return null;
    }
    const method = readProtoFields(deliverItem.value).find((field) => field.fieldNumber === 1);
    if (!method || !Buffer.isBuffer(method.value)) {
      return null;
    }
    const methodFields = readProtoFields(method.value);
    const sequentialOf = (fieldNumber) => {
      const field = methodFields.find((entry) => entry.fieldNumber === fieldNumber);
      if (!field || !Buffer.isBuffer(field.value)) {
        return 0;
      }
      const sequential = readProtoFields(field.value).find((entry) => entry.fieldNumber === 1);
      return sequential ? Number(sequential.value) || 0 : 0;
    };
    const typeID = sequentialOf(1);
    if (!typeID) {
      return null;
    }
    return { typeID, officeID: sequentialOf(3) || null };
  } catch (error) {
    return null;
  }
}

function createGoal(characterID, payload = {}, options = {}) {
  const corporationID = getCharacterCorporationID(characterID);
  if (!canCharacterManageCorporationGoals(characterID, corporationID)) {
    return {
      success: false,
      errorMsg: "CANNOT_MANAGE_GOALS",
    };
  }
  const capacity = getCapacityInfo(corporationID);
  if (capacity.count >= capacity.capacity) {
    return {
      success: false,
      errorMsg: "GOAL_CAPACITY_REACHED",
    };
  }
  // A reward-bearing project requires a wallet reservation before publication;
  // corpGoalFunding.createFundedGoalAsync makes it and passes options.funding.
  if (payload.reward_pools?.length > 0 && !options.funding) {
    return {
      success: false,
      statusCode: 501,
      errorMsg: "unable to reserve backing asset for the rewards specified",
    };
  }

  const goalID = createUuidString();
  const createdAtMs = nowMs();
  const contributionConfig =
    payload.contribution_configuration &&
    (Buffer.isBuffer(payload.contribution_configuration) ||
      payload.contribution_configuration instanceof Uint8Array)
      ? Buffer.from(payload.contribution_configuration).toString("base64")
      : "";
  const goal = normalizeGoalRecord(goalID, {
    goalID,
    corporationID,
    createdByCharacterID: characterID,
    assigner: { corporationID },
    assignee: { corporationID },
    createdAtMs,
    name: payload.name || "",
    description: payload.description || "",
    desiredProgress: Number(payload.desired_progress || 0) || 0,
    currentProgress: 0,
    career: Number(payload.career || 0) || 0,
    contributionConfig,
    deliverItem: decodeDeliverItemConfig(contributionConfig),
    rewardPools: options.funding ? payload.reward_pools : [],
    funding: options.funding || null,
    dueAtMs: payload.timestamp ? normalizeTimestampMs(payload.timestamp, 0) : 0,
    finishedAtMs: 0,
    state: GOAL_STATE.ACTIVE,
    participationLimit: Object.hasOwn(payload, "limit") && payload.limit != null
      ? Number(payload.limit) || 0
      : null,
    contributionLimit:
      Object.hasOwn(payload, "contribution_limit") && payload.contribution_limit != null
        ? Number(payload.contribution_limit) || 0
        : null,
    scalar:
      Object.hasOwn(payload, "scalar") && payload.scalar != null
        ? Number(payload.scalar)
        : null,
    contributors: {},
  });
  persistGoal(goal);
  return {
    success: true,
    data: cloneValue(goal),
  };
}

function updateGoalRecord(goalID, updater) {
  const current = ownerGoal(goalID);
  if (!current) return null;
  const original = ensureRoot().goalsByID[current.goalID];
  const next = normalizeGoalRecord(goalID, updater(cloneValue(current)) || current);
  // An updater may call another owner operation. Never overwrite its accepted
  // progress/receipt with this older snapshot when it returns.
  if (ensureRoot().goalsByID[current.goalID] !== original) {
    const error = new Error("Corporation goal changed during its update");
    error.code = "CORP_GOAL_STALE_UPDATE";
    throw error;
  }
  persistGoal(next);
  return next;
}

function updateGoalState(goalID, updater) {
  return publicGoal(updateGoalRecord(goalID, (draft) => {
    const visible = publicGoal(draft);
    const next = { ...(updater(visible) || visible) };
    // Public/funding updates cannot discard or rewrite private accepted work.
    if (Object.hasOwn(draft, "workReceipts")) next.workReceipts = draft.workReceipts;
    else delete next.workReceipts;
    return next;
  }));
}

function closeGoal(goalID, characterID) {
  const goal = getGoal(goalID);
  if (!goal) {
    return { success: false, errorMsg: "GOAL_NOT_FOUND" };
  }
  if (!canCharacterManageCorporationGoals(characterID, goal.corporationID)) {
    return { success: false, errorMsg: "CANNOT_MANAGE_GOALS" };
  }
  const next = updateGoalState(goalID, (draft) => {
    draft.state = GOAL_STATE.CLOSED;
    if (!draft.finishedAtMs) {
      draft.finishedAtMs = nowMs();
    }
    return draft;
  });
  return { success: true, data: next };
}

function deleteGoal(goalID, characterID) {
  const goal = getGoal(goalID);
  if (!goal) {
    return { success: false, errorMsg: "GOAL_NOT_FOUND" };
  }
  if (!canCharacterManageCorporationGoals(characterID, goal.corporationID)) {
    return { success: false, errorMsg: "CANNOT_MANAGE_GOALS" };
  }
  if (goal.currentProgress > 0 ||
      Object.values(goal.contributors).some((entry) => entry.rewardTotal > entry.rewardRedeemed)) {
    return { success: false, errorMsg: "GOAL_HAS_PROGRESS_OR_REWARDS" };
  }
  removeGoal(goalID);
  return { success: true };
}

function setGoalCurrentProgress(goalID, currentProgress, newProgress, characterID) {
  const goal = getGoal(goalID);
  if (!goal) {
    return { success: false, errorMsg: "GOAL_NOT_FOUND" };
  }
  if (!canCharacterManageCorporationGoals(characterID, goal.corporationID)) {
    return { success: false, errorMsg: "CANNOT_MANAGE_GOALS" };
  }
  // The client offers Set Progress only on manual projects
  // (corporation/client/goals/goalsUtil.py:43, goalDetailsCont.py:85). A
  // Deliver Item project counts its own progress; lowering it by hand would
  // let members earn more reward units than the reservation backs.
  if (goal.deliverItem) {
    return { success: false, errorMsg: "GOAL_NOT_MANUAL" };
  }
  const next = updateGoalState(goalID, (draft) => {
    const requestedCurrent = Math.max(0, Number(currentProgress || 0) || 0);
    const requestedNew = Math.max(0, Number(newProgress || 0) || 0);
    if (draft.currentProgress === requestedCurrent || requestedCurrent === 0) {
      draft.currentProgress = Math.min(
        requestedNew,
        draft.desiredProgress || requestedNew,
      );
    }
    if (
      draft.currentProgress >= draft.desiredProgress &&
      draft.desiredProgress > 0
    ) {
      draft.state = GOAL_STATE.COMPLETED;
      if (!draft.finishedAtMs) {
        draft.finishedAtMs = nowMs();
      }
    }
    return draft;
  });
  return {
    success: true,
    data: next,
  };
}

// What one character may still add to an active goal: the goal's remaining
// progress, capped by the per-contributor participation limit. Mirrors the
// client's Goal.get_my_remaining_progress (corporation/client/goals/goal.py:218).
function getRemainingContributionForCharacter(goal, characterID) {
  if (!goal || goal.state !== GOAL_STATE.ACTIVE) {
    return 0;
  }
  let remaining = Math.max(0, goal.desiredProgress - goal.currentProgress);
  if (normalizeRewardPools(goal.rewardPools).length > 0) {
    // The reservation backs desiredProgress reward units in total, so never
    // let earned units pass it, whatever currentProgress says.
    const earned = Object.values(goal.contributors || {}).reduce(
      (sum, entry) => sum + (Number(entry && entry.rewardTotal) || 0),
      0,
    );
    remaining = Math.min(remaining, Math.max(0, goal.desiredProgress - earned));
  }
  // The client reads a limit of 0 as no limit (goal.py:218 tests it for truth).
  if (!goal.participationLimit) {
    return remaining;
  }
  const contributor =
    goal.contributors[String(normalizePositiveInteger(characterID, 0) || 0)] || null;
  const myProgress = Number(contributor && contributor.progress) || 0;
  return Math.min(remaining, Math.max(0, goal.participationLimit - myProgress));
}

// Credits automatic progress (a delivery) to one contributor. A reward-bearing
// goal also earns the contributor one reward unit per progress unit; those
// units are what RedeemMyRewards pays out (rewardTotal - rewardRedeemed).
function contributionWork(goal, characterID, requested, options) {
  if (!options || !Object.hasOwn(options, "work")) return null;
  const work = options.work;
  if (!work || typeof work !== "object" || Array.isArray(work) ||
      typeof work.key !== "string" || !work.key || typeof work.sourceKey !== "string" || !work.sourceKey ||
      !["manufacture", "deliver"].includes(work.kind) ||
      !(Number.isSafeInteger(work.sourceID) && work.sourceID > 0 || typeof work.sourceID === "string" && work.sourceID.length > 0) ||
      !Number.isSafeInteger(work.typeID) || work.typeID <= 0 ||
      work.corporationID !== goal.corporationID || !characterID || !Number.isSafeInteger(requested) || requested <= 0) {
    return { errorMsg: "CORP_GOAL_WORK_INVALID" };
  }
  return { key: work.key, fingerprint: { goalID: goal.goalID, corporationID: goal.corporationID, characterID,
    requested, kind: work.kind, sourceID: work.sourceID, sourceKey: work.sourceKey, typeID: work.typeID } };
}

function receiptFromGoal(goal, key) {
  if (!goal || typeof goal !== "object" || Array.isArray(goal)) return { errorMsg: "CORP_GOAL_WORK_INVALID_STATE" };
  if (!Object.hasOwn(goal, "workReceipts")) return { found: false };
  const rows = goal.workReceipts;
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) return { errorMsg: "CORP_GOAL_WORK_INVALID_STATE" };
  // A present null/false/0 entry is invalid evidence, never fresh work.
  return Object.hasOwn(rows, key) ? { found: true, receipt: rows[key] } : { found: false };
}

function persistedWork(goalID, key) {
  const read = database.readPersisted(TABLE_NAME, "/goalsByID/" + goalID);
  if (!read || read.success !== true) {
    return read && read.errorMsg === "ENTRY_NOT_FOUND" ? { found: false }
      : { errorMsg: read && read.errorMsg || "READ_PERSISTED_UNSUPPORTED" };
  }
  return receiptFromGoal(read.data, key);
}

function workResult(goal, work, receipt, replayed) {
  if (!receipt || JSON.stringify(receipt.fingerprint) !== JSON.stringify(work.fingerprint) ||
      !Number.isSafeInteger(receipt.credited) || receipt.credited < 0 || receipt.credited > work.fingerprint.requested ||
      !Number.isFinite(receipt.previousProgress) || receipt.previousProgress < 0 ||
      receipt.currentProgress !== receipt.previousProgress + receipt.credited ||
      typeof receipt.completed !== "boolean" || !Number.isFinite(receipt.atMs)) {
    return { success: false, errorMsg: "CORP_GOAL_WORK_CONFLICT" };
  }
  const saved = persistedWork(goal.goalID, work.key);
  const durable = saved.found === true && JSON.stringify(saved.receipt) === JSON.stringify(receipt);
  if (saved.errorMsg === "CORP_GOAL_WORK_INVALID_STATE" || saved.found === true && !durable) {
    return { success: false, errorMsg: "CORP_GOAL_WORK_DURABLE_CONFLICT" };
  }
  let durabilityError = saved.errorMsg || null;
  if (!durable) {
    try {
      // A budgeted kick, not a wait for this shared table to become clean.
      // Exact SQL receipt equality is the oracle in both direct/queued modes.
      const kicked = database.flushTableAsync(TABLE_NAME, { queue: true, syncFallback: false, budgeted: true });
      if (!kicked || kicked.success !== true) durabilityError = kicked && kicked.errorMsg || "FLUSH_PENDING";
    } catch (error) { durabilityError = error.message; }
  }
  return { success: true, data: { goal: publicGoal(goal), credited: receipt.credited,
    previousProgress: receipt.previousProgress, currentProgress: receipt.currentProgress, completed: receipt.completed,
    replayed, durable, pending: !durable, durabilityError } };
}

function recordGoalContribution(goalID, characterID, units, options = {}) {
  const numericCharacterID = normalizePositiveInteger(characterID, 0);
  const requested = Math.max(0, Math.trunc(Number(units) || 0));
  const goal = ownerGoal(goalID);
  if (!goal) return { success: false, errorMsg: "GOAL_NOT_FOUND" };
  const work = contributionWork(goal, numericCharacterID, requested, options);
  if (work && work.errorMsg) return { success: false, errorMsg: work.errorMsg };
  if (work) {
    const recorded = receiptFromGoal(goal, work.key);
    if (recorded.errorMsg) return { success: false, errorMsg: recorded.errorMsg };
    if (recorded.found) {
      // Replay before ACTIVE, funding and remaining-limit checks.
      return workResult(goal, work, recorded.receipt, true);
    }
    const admissionSnapshot = ensureRoot().goalsByID[goal.goalID];
    const saved = persistedWork(goal.goalID, work.key);
    // Selected persistence reads can reenter an owner. The freshness check
    // covers preflight too, before updateGoalRecord takes its own snapshot.
    if (ensureRoot().goalsByID[goal.goalID] !== admissionSnapshot) {
      return { success: false, errorMsg: "CORP_GOAL_STALE_UPDATE" };
    }
    if (saved.found || saved.errorMsg) {
      return { success: false, errorMsg: saved.found ? "CORP_GOAL_WORK_STALE_OWNER" : saved.errorMsg };
    }
    if (goal.funding && goal.funding.state === "reserving") return { success: false, errorMsg: "GOAL_FUNDING_RESERVING" };
    const accepted = Math.min(requested, getRemainingContributionForCharacter(goal, numericCharacterID));
    // Keyed physical work is whole units. Legacy unkeyed updates retain their
    // literal behavior, but invalid keyed outcomes must refuse BEFORE a write.
    if (!Number.isSafeInteger(goal.currentProgress) || !Number.isSafeInteger(goal.desiredProgress) ||
        !Number.isSafeInteger(accepted) || accepted < 0 || !Number.isSafeInteger(goal.currentProgress + accepted)) {
      return { success: false, errorMsg: "CORP_GOAL_WORK_INVALID_OUTCOME" };
    }
  }
  let credited = 0;
  let previousProgress = 0;
  const next = updateGoalRecord(goalID, (draft) => {
    previousProgress = draft.currentProgress;
    credited = Math.min(
      requested,
      getRemainingContributionForCharacter(draft, numericCharacterID),
    );
    if (!numericCharacterID || credited <= 0) {
      if (work) draft.workReceipts = { ...draft.workReceipts, [work.key]: {
        fingerprint: work.fingerprint, credited: 0, previousProgress, currentProgress: draft.currentProgress, completed: false, atMs: nowMs(),
      } };
      return draft;
    }
    const key = String(numericCharacterID);
    const contributor = draft.contributors[key] || {
      characterID: numericCharacterID,
      progress: 0,
      rewardTotal: 0,
      rewardRedeemed: 0,
      contributedAtMs: 0,
    };
    contributor.progress += credited;
    if (normalizeRewardPools(draft.rewardPools).length > 0) {
      contributor.rewardTotal += credited;
    }
    contributor.contributedAtMs = nowMs();
    draft.contributors[key] = contributor;
    draft.currentProgress += credited;
    if (work) draft.workReceipts = { ...draft.workReceipts, [work.key]: {
      fingerprint: work.fingerprint, credited, previousProgress, currentProgress: draft.currentProgress,
      completed: credited > 0 && draft.desiredProgress > 0 && draft.currentProgress >= draft.desiredProgress, atMs: nowMs(),
    } };
    return draft;
  });
  if (!next) {
    return { success: false, errorMsg: "GOAL_NOT_FOUND" };
  }
  if (work) return workResult(next, work, next.workReceipts[work.key], false);
  return {
    success: true,
    data: {
      goal: publicGoal(next),
      credited,
      previousProgress,
      currentProgress: next.currentProgress,
      completed: credited > 0 && next.state === GOAL_STATE.COMPLETED,
    },
  };
}

function listGoalIDsForCorporation(corporationID) {
  return getGoalsForCorporation(corporationID).map((goal) => goal.goalID);
}

function listActiveGoalIDsForCorporation(corporationID, page) {
  const activeGoals = getGoalsForCorporation(corporationID).filter(
    (goal) => goal.state === GOAL_STATE.ACTIVE,
  );
  return sliceWithPage(activeGoals, page);
}

function listInactiveGoalIDsForCorporation(corporationID, timespan, page) {
  const startAtMs = normalizeTimestampMs(timespan && timespan.start_time, 0);
  const durationMs =
    timespan && timespan.duration && typeof timespan.duration === "object"
      ? Math.max(
          0,
          Math.trunc(
            Number(timespan.duration.seconds || 0) * 1000 +
              Number(timespan.duration.nanos || 0) / 1000000,
          ),
        )
      : 0;
  const endAtMs = startAtMs && durationMs ? startAtMs + durationMs : 0;
  const filtered = getGoalsForCorporation(corporationID).filter((goal) => {
    if (goal.state === GOAL_STATE.ACTIVE) {
      return false;
    }
    const finishedAtMs = Number(goal.finishedAtMs || goal.createdAtMs || 0) || 0;
    if (!startAtMs || !endAtMs) {
      return true;
    }
    return finishedAtMs >= startAtMs && finishedAtMs <= endAtMs;
  });
  return sliceWithPage(filtered, page);
}

function buildContributorSummary(goal, contributor) {
  if (!goal || !contributor) {
    return null;
  }
  return {
    contributor: {
      sequential: Number(contributor.characterID || 0),
    },
    progress: Number(contributor.progress || 0),
    goal: {
      uuid: contributor.goalUUIDBuffer || null,
    },
    earnings:
      contributor.rewardTotal > 0
        ? [
            {
              quantity: {
                total: Number(contributor.rewardTotal || 0),
                redeemed: Number(contributor.rewardRedeemed || 0),
              },
            },
          ]
        : [],
  };
}

function listContributorSummariesForGoal(goalID, page) {
  const goal = getGoal(goalID);
  if (!goal) {
    return sliceWithPage([], page);
  }
  const contributors = Object.values(goal.contributors || {})
    .map((entry) => ({
      ...entry,
      goalID,
    }))
    .sort((left, right) => right.progress - left.progress);
  return sliceWithPage(contributors, page);
}

function getContributorSummaryForGoal(goalID, characterID) {
  const goal = getGoal(goalID);
  if (!goal) {
    return null;
  }
  return cloneValue(
    goal.contributors[String(normalizePositiveInteger(characterID, 0) || 0)] || null,
  );
}

function listContributorSummariesForCharacter(characterID, timespan, page) {
  const goals = (buildIndexes().byCharacter.get(Number(characterID) || 0) || []).map(publicGoal);
  const contributorKey = String(normalizePositiveInteger(characterID, 0) || 0);
  const startAtMs = normalizeTimestampMs(timespan && timespan.start_time, 0);
  const durationMs =
    timespan && timespan.duration && typeof timespan.duration === "object"
      ? Math.max(
          0,
          Math.trunc(
            Number(timespan.duration.seconds || 0) * 1000 +
              Number(timespan.duration.nanos || 0) / 1000000,
          ),
        )
      : 0;
  const endAtMs = startAtMs && durationMs ? startAtMs + durationMs : 0;

  const summaries = goals
    .map((goal) => {
      const contributor = goal.contributors[contributorKey] || null;
      if (!contributor) {
        return null;
      }
      if (startAtMs && endAtMs) {
        const contributedAtMs = Number(contributor.contributedAtMs || 0) || 0;
        if (contributedAtMs < startAtMs || contributedAtMs > endAtMs) {
          return null;
        }
      }
      return {
        ...contributor,
        goalID: goal.goalID,
      };
    })
    .filter(Boolean)
    .sort((left, right) => (right.contributedAtMs || 0) - (left.contributedAtMs || 0));

  return sliceWithPage(summaries, page);
}

function listRewardGoalIDsForCharacter(characterID, page) {
  const goals = (buildIndexes().byCharacter.get(Number(characterID) || 0) || []).map(publicGoal);
  const rewards = goals.filter((goal) => {
    const contributor =
      goal.contributors[String(normalizePositiveInteger(characterID, 0) || 0)] || null;
    if (!contributor) {
      return false;
    }
    return Number(contributor.rewardTotal || 0) > Number(contributor.rewardRedeemed || 0);
  });
  return sliceWithPage(rewards, page);
}

function redeemRewardsForGoal(goalID, characterID) {
  const goal = getGoal(goalID);
  if (!goal) {
    return { success: false, errorMsg: "GOAL_NOT_FOUND" };
  }
  const contributor = getContributorSummaryForGoal(goalID, characterID);
  if (!contributor) {
    return { success: true, data: null };
  }
  updateGoalState(goalID, (draft) => {
    const key = String(normalizePositiveInteger(characterID, 0) || 0);
    const summary = draft.contributors[key];
    if (summary) {
      summary.rewardRedeemed = Number(summary.rewardTotal || 0);
    }
    return draft;
  });
  return { success: true };
}

function goalToPayload(goal) {
  const numericGoal = goal || {};
  const payload = {
    created: timestampFromMs(numericGoal.createdAtMs),
    user_input_name: String(numericGoal.name || ""),
    user_input_description: String(numericGoal.description || ""),
    creator: {
      sequential: Number(numericGoal.createdByCharacterID || 0),
    },
    progress: {
      desired: Number(numericGoal.desiredProgress || 0),
      current: Number(numericGoal.currentProgress || 0),
    },
    state: Number(numericGoal.state || GOAL_STATE.UNSPECIFIED),
    contribution_config: Buffer.from(
      String(numericGoal.contributionConfig || ""),
      "base64",
    ),
    career: Number(numericGoal.career || 0),
    payment: normalizeRewardPools(numericGoal.rewardPools).map((pool) => ({
      // The client builds uuid.UUID(bytes=payment.asset.uuid)
      // (goalMessengerUtil.py:722 format_payments), so it must be 16 bytes.
      asset: {
        uuid: uuidStringToBuffer(
          (numericGoal.funding && numericGoal.funding.assetID) || numericGoal.goalID,
        ),
      },
      period: Number(pool.period || GOAL_PAYMENT_PERIOD.UNSPECIFIED),
      benefactor: {
        corporation: {
          sequential: Number(numericGoal.corporationID || 0),
        },
      },
      // Reward units the pool backs: one per unit of desired progress.
      capacity: {
        original: Number(numericGoal.desiredProgress || 0),
        remaining: Math.max(
          0,
          Number(numericGoal.desiredProgress || 0) -
            Number(numericGoal.currentProgress || 0),
        ),
      },
      unit: {
        amount: {
          units: Number(pool.isk && pool.isk.units ? pool.isk.units : 0),
          nanos: Number(pool.isk && pool.isk.nanos ? pool.isk.nanos : 0),
        },
      },
    })),
    assigner: {
      corporation: {
        sequential: Number(numericGoal.corporationID || 0),
      },
    },
    assignee: {
      corporation: {
        sequential: Number(numericGoal.corporationID || 0),
      },
    },
  };

  if (numericGoal.finishedAtMs) {
    payload.finished = timestampFromMs(numericGoal.finishedAtMs);
  } else {
    payload.not_finished = true;
  }
  if (numericGoal.dueAtMs) {
    payload.due = timestampFromMs(numericGoal.dueAtMs);
  } else {
    payload.no_due_timestamp = true;
  }
  if (numericGoal.participationLimit === null || numericGoal.participationLimit === undefined) {
    payload.unlimited = true;
  } else {
    payload.limit = Number(numericGoal.participationLimit || 0);
  }
  if (numericGoal.contributionLimit === null || numericGoal.contributionLimit === undefined) {
    payload.contribution_unlimited = true;
  } else {
    payload.contribution_limit = Number(numericGoal.contributionLimit || 0);
  }
  if (numericGoal.scalar === null || numericGoal.scalar === undefined) {
    payload.default = true;
  } else {
    payload.scalar = Number(numericGoal.scalar || 0);
  }
  return payload;
}

function timestampFromMs(value) {
  const numericValue = Number(value || 0);
  if (!Number.isFinite(numericValue) || numericValue <= 0) {
    return {
      seconds: 0,
      nanos: 0,
    };
  }
  const wholeMilliseconds = Math.trunc(numericValue);
  return {
    seconds: Math.floor(wholeMilliseconds / 1000),
    nanos: (wholeMilliseconds % 1000) * 1000000,
  };
}

module.exports = {
  ACTIVE_PROJECT_CAPACITY,
  GOAL_PAYMENT_PERIOD,
  GOAL_STATE,
  canCharacterManageCorporationGoals,
  createGoal,
  getCapacityInfo,
  getCharacterCorporationID,
  getContributorSummaryForGoal,
  getGoal,
  getGoalsForCorporation,
  goalToPayload,
  closeGoal,
  deleteGoal,
  listActiveGoalIDsForCorporation,
  listContributorSummariesForCharacter,
  listContributorSummariesForGoal,
  listGoalIDsForCorporation,
  listInactiveGoalIDsForCorporation,
  listRewardGoalIDsForCharacter,
  redeemRewardsForGoal,
  setGoalCurrentProgress,
  decodeDeliverItemConfig,
  getRemainingContributionForCharacter,
  listAllGoals,
  normalizeRewardPools,
  readGoalStatus,
  recordGoalContribution,
  removeGoal,
  updateGoalState,
};
