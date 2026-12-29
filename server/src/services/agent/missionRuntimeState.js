"use strict";

const { cloneValue: walkCloneValue } = require("../../common/clone");
const {
  toFiniteNumber,
} = require("../../common/numbers");

const path = require("path");
const { isDeepStrictEqual } = require("util");
const luObjectiveWreckItem = require("../../_secondary/luMissions/objectiveWreckItem");

// Phase 0 / 0.C: agent/mission state via an ownership-scoped repository.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const {
  isRetiredMissionTemplateIdentifier,
} = require(path.join(__dirname, "../../config/productionMissionPolicy"));
const {
  isRetiredOrdinaryEncounterMissionForAgent,
} = require(path.join(__dirname, "./missionAuthority"));
const { resolveItemByTypeID } = require("../inventory/itemTypeRegistry");
const { isBlueprintCopyRewardType } = require("../inventory/blueprintRewardState");
const { getAgentByID } = require("./agentAuthority");
const careerAgentMissions = require("./careerAgentMissions");
const repo = createTableRepository("service:agent", { strict: true });

const MISSION_RUNTIME_TABLE = "missionRuntimeState";
const REPLAY_DELAY_MS = 4 * 60 * 60 * 1000;
const OFFER_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const EPIC_ARC_REPLAY_DELAY_MS = 90 * 24 * 60 * 60 * 1000;
const BASIC_AGENT_TYPE_ID = 2;
// R&D agents. Their courier and mineral-acquisition missions count toward the
// storyline threshold exactly as an ordinary agent's do: "R&D missions are similar
// to normal courier/trade missions in they give you standings gain with the agent
// and the corporation, and they count towards the sixteen missions required for a
// storyline mission to be offered."
const RESEARCH_AGENT_TYPE_ID = 4;
const STORYLINE_QUALIFYING_AGENT_TYPE_IDS = [
  BASIC_AGENT_TYPE_ID,
  RESEARCH_AGENT_TYPE_ID,
];
const STORYLINE_THRESHOLD = 16;

function cloneValue(value) {
  return value === undefined ? JSON.parse(JSON.stringify(value)) : walkCloneValue(value);
}

function toPositiveInteger(value, fallback = 0) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }
  const normalized = Math.trunc(numericValue);
  return normalized > 0 ? normalized : fallback;
}

function toBoolean(value, fallback = false) {
  if (value === undefined || value === null) {
    return fallback;
  }
  return value === true;
}

function normalizeText(value, fallback = "") {
  const text = String(value || "").trim();
  return text.length > 0 ? text : fallback;
}

function normalizeMissionContentID(value, fallback = null) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }

  const text = normalizeText(value, "");
  if (!text) {
    return fallback;
  }
  if (/^-?\d+$/.test(text)) {
    return Number.parseInt(text, 10);
  }
  return text;
}

function isRetiredMissionIdentifier(value) {
  return isRetiredMissionTemplateIdentifier(value);
}

function isRetiredMissionRuntimeRecord(record = null) {
  if (!record || typeof record !== "object") {
    return false;
  }
  return [
    record.contentID,
    record.clientMissionID,
    record.missionID,
    record.missionTemplateID,
    record.dungeonTemplateID,
    record.generatedFromTemplateID,
    record.completedMissionID,
    record.lastContentID,
    record.lastMissionTemplateID,
  ].some(isRetiredMissionIdentifier);
}

function isRetiredActiveMissionRuntimeRecord(record = null, fallbackAgentID = 0) {
  if (isRetiredMissionRuntimeRecord(record)) {
    return true;
  }
  if (!record || typeof record !== "object") {
    return false;
  }
  const missionIdentifier = record.contentID ??
    record.clientMissionID ??
    record.missionID ??
    record.missionTemplateID;
  const agentID = toPositiveInteger(
    record.agentID,
    toPositiveInteger(fallbackAgentID, 0),
  );
  return isRetiredOrdinaryEncounterMissionForAgent(
    agentID,
    missionIdentifier,
    record,
  );
}

// Whether an epic arc mission status record, for the mission it is keyed by, names a
// retired mission.
function isRetiredEpicArcMissionStatus(statusRecord, missionID) {
  return isRetiredMissionIdentifier(missionID) ||
    isRetiredActiveMissionRuntimeRecord(
      { ...statusRecord, missionID },
      statusRecord && statusRecord.agentID,
    );
}

// How each storyline offer map decides that an offer is retired: a pending offer is
// still live, so it is checked as an active mission is.
const RETIRED_STORYLINE_OFFER_CHECKS = {
  pendingOffersByAgentID: isRetiredActiveMissionRuntimeRecord,
  declinedOffersByAgentID: isRetiredMissionRuntimeRecord,
  expiredOffersByAgentID: isRetiredMissionRuntimeRecord,
};

function cleanupRetiredMissionBookmarks(characterID, bookmarkIDs) {
  if (!(bookmarkIDs instanceof Set) || bookmarkIDs.size <= 0) {
    return;
  }
  const bookmarkRuntime = require(path.join(
    __dirname,
    "../bookmark/bookmarkRuntimeState",
  ));
  for (const bookmarkID of bookmarkIDs) {
    const bookmarkInfo = bookmarkRuntime.getBookmarkForCharacter(characterID, bookmarkID);
    if (!bookmarkInfo || !bookmarkInfo.folder) {
      continue;
    }
    try {
      bookmarkRuntime.deleteBookmarks(
        characterID,
        bookmarkInfo.folder.folderID,
        [bookmarkID],
      );
    } catch (_error) {
      // ignored: state migration must remain idempotent when a stale bookmark is already gone.
    }
  }
}

function normalizeOptionalInteger(value, fallback = null) {
  // None stays None: Number(null) is 0, which a standing transaction's int_1 would then carry to the client as a
  // mission name's message ID (eveFormat.FmtStandingTransaction: "[no messageID: 0]").
  if (value === null || value === undefined || value === "") {
    return fallback;
  }
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }
  return Math.trunc(numericValue);
}

function currentFileTimeString() {
  return (BigInt(Date.now()) * 10000n + 116444736000000000n).toString();
}

function futureFileTimeString(deltaMs = 0) {
  const safeDeltaMs = Math.max(0, Number(deltaMs) || 0);
  return (
    BigInt(Date.now() + safeDeltaMs) * 10000n + 116444736000000000n
  ).toString();
}

function normalizeMissionStandingEvent(record, fallback = {}) {
  const source =
    record && typeof record === "object"
      ? record
      : {};
  const normalized = {
    corporation: toFiniteNumber(source.corporation, toFiniteNumber(fallback.corporation, 0)),
    faction: toFiniteNumber(source.faction, toFiniteNumber(fallback.faction, 0)),
    agent: toFiniteNumber(source.agent, toFiniteNumber(fallback.agent, 0)),
    eventTypeID: normalizeOptionalInteger(
      source.eventTypeID,
      normalizeOptionalInteger(fallback.eventTypeID, null),
    ),
    applySocial:
      Object.prototype.hasOwnProperty.call(source, "applySocial")
        ? toBoolean(source.applySocial, false)
        : toBoolean(fallback.applySocial, false),
    msg: normalizeText(source.msg, normalizeText(fallback.msg, "")),
    messageHeader: normalizeText(
      source.messageHeader,
      normalizeText(fallback.messageHeader, ""),
    ),
    messageBody: normalizeText(
      source.messageBody,
      normalizeText(fallback.messageBody, ""),
    ),
    int_1:
      Object.prototype.hasOwnProperty.call(source, "int_1")
        ? normalizeOptionalInteger(source.int_1, null)
        : normalizeOptionalInteger(fallback.int_1, null),
    int_2:
      Object.prototype.hasOwnProperty.call(source, "int_2")
        ? normalizeOptionalInteger(source.int_2, null)
        : normalizeOptionalInteger(fallback.int_2, null),
    int_3:
      Object.prototype.hasOwnProperty.call(source, "int_3")
        ? normalizeOptionalInteger(source.int_3, null)
        : normalizeOptionalInteger(fallback.int_3, null),
  };
  const numericMetadata = ["notificationMin", "notificationMax"];
  for (const key of numericMetadata) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      normalized[key] = toFiniteNumber(source[key], 0);
    } else if (Object.prototype.hasOwnProperty.call(fallback, key)) {
      normalized[key] = toFiniteNumber(fallback[key], 0);
    }
  }
  if (Object.prototype.hasOwnProperty.call(source, "notificationGroup")) {
    normalized.notificationGroup = normalizeText(source.notificationGroup, "");
  } else if (Object.prototype.hasOwnProperty.call(fallback, "notificationGroup")) {
    normalized.notificationGroup = normalizeText(fallback.notificationGroup, "");
  }
  const derivedStandings = Array.isArray(source.derivedStandings)
    ? source.derivedStandings
    : Array.isArray(fallback.derivedStandings)
      ? fallback.derivedStandings
      : null;
  if (derivedStandings) {
    normalized.derivedStandings = derivedStandings
      .filter((entry) => entry && typeof entry === "object")
      .map((entry) => cloneValue(entry));
  }
  const extraStandings = Array.isArray(source.extraStandings)
    ? source.extraStandings
    : Array.isArray(fallback.extraStandings)
      ? fallback.extraStandings
      : null;
  if (extraStandings) {
    normalized.extraStandings = extraStandings
      .filter((entry) => entry && typeof entry === "object")
      .map((entry) => cloneValue(entry));
  }
  return normalized;
}

function normalizeMissionRewards(record) {
  const source =
    record && typeof record === "object"
      ? record
      : {};
  const normalizeRewardItemList = (value) => (
    Array.isArray(value)
      ? value
        .map((entry) => {
          if (!entry || typeof entry !== "object") {
            return null;
          }
          const typeID = toPositiveInteger(entry.typeID, 0);
          const quantity = Math.max(0, Math.trunc(toFiniteNumber(entry.quantity, 0)));
          const itemType = resolveItemByTypeID(typeID);
          const blueprintReward = isBlueprintCopyRewardType(itemType);
          // Accepted missions from before copy metadata was stored still have
          // their authored licensed runs in quantity.
          const blueprintRuns = blueprintReward && entry.original !== true
            ? toPositiveInteger(entry.blueprintRuns, quantity)
            : 0;
          return {
            typeID,
            quantity: blueprintRuns > 0 && !entry.blueprintRuns ? 1 : quantity,
            ...(blueprintRuns > 0 ? { blueprintRuns } : {}),
            ...(blueprintRuns > 0 && (entry.blueprintMaterialLevel !== undefined || entry.blueprintProductivityLevel !== undefined)
              ? { blueprintMaterialLevel: Math.max(0, Math.trunc(toFiniteNumber(entry.blueprintMaterialLevel, 0))),
                blueprintProductivityLevel: Math.max(0, Math.trunc(toFiniteNumber(entry.blueprintProductivityLevel, 0))) } : {}),
            ...(Number(itemType?.categoryID) === 9 && !blueprintRuns ? { original: true } : {}),
            extra: entry.extra === undefined ? null : cloneValue(entry.extra),
          };
        })
        .filter((entry) => entry && entry.typeID > 0 && entry.quantity > 0)
      : []
  );
  const rawStandings =
    source.rawStandings && typeof source.rawStandings === "object"
      ? {
          corporation: toFiniteNumber(source.rawStandings.corporation, 0),
          faction: toFiniteNumber(source.rawStandings.faction, 0),
          agent: toFiniteNumber(source.rawStandings.agent, 0),
        }
      : {
          corporation: 0,
          faction: 0,
          agent: 0,
        };
  const standingEvents =
    source.standingEvents && typeof source.standingEvents === "object"
      ? source.standingEvents
      : {};

  return {
    isk: Math.max(0, Math.round(toFiniteNumber(source.isk, 0))),
    bonusIsk: Math.max(0, Math.round(toFiniteNumber(source.bonusIsk, 0))),
    itemRewards: normalizeRewardItemList(source.itemRewards),
    bonusItemRewards: normalizeRewardItemList(source.bonusItemRewards),
    bonusTimeIntervalMinutes: Math.max(
      0,
      Math.round(toFiniteNumber(source.bonusTimeIntervalMinutes, 0)),
    ),
    loyaltyPoints: Math.max(0, Math.round(toFiniteNumber(source.loyaltyPoints, 0))),
    ...(source.tqOfferEvidence && /^[a-f0-9]{64}$/.test(source.tqOfferEvidence.captureID) ? {
      tqOfferEvidence: {
        captureID: source.tqOfferEvidence.captureID,
        source: Object.fromEntries(["offer", "objective", "briefing"].map((key) =>
          [key, toPositiveInteger(source.tqOfferEvidence.source?.[key], 0)])),
        validationTODO: normalizeText(source.tqOfferEvidence.validationTODO, ""),
      },
    } : {}),
    researchPoints: Math.max(0, Math.round(toFiniteNumber(source.researchPoints, 0))),
    rawStandings,
    standingEvents: {
      completed: normalizeMissionStandingEvent(standingEvents.completed, rawStandings),
      declined: normalizeMissionStandingEvent(
        standingEvents.declined || source.declinedRawStandings,
        {},
      ),
      failed: normalizeMissionStandingEvent(
        standingEvents.failed || source.failedRawStandings,
        {},
      ),
      offerExpired: normalizeMissionStandingEvent(
        standingEvents.offerExpired || source.offerExpiredRawStandings,
        {},
      ),
      bonus: normalizeMissionStandingEvent(
        standingEvents.bonus || source.bonusRawStandings,
        {},
      ),
    },
  };
}

function createDefaultState() {
  return {
    version: 1,
    nextMissionSequence: 1,
    charactersByID: {},
  };
}

function createDefaultCharacterState(characterID) {
  return {
    characterID: toPositiveInteger(characterID, 0),
    lastUpdatedAtMs: Date.now(),
    missionSelectionCursorByAgentID: {},
    lastOfferedMissionIDByAgentID: {},
    missionsByAgentID: {},
    declineTimersByAgentID: {},
    completedCareerAgentIDs: {},
    careerChainProgressByAgentID: {},
    epicArcProgress: createDefaultEpicArcProgress(),
    storylineProgress: createDefaultStorylineProgress(),
    history: [],
  };
}

function createDefaultEpicArcProgress() {
  return {
    version: 1,
    missionStatusByArcID: {},
    completedArcsByID: {},
  };
}

function createDefaultStorylineProgress() {
  return {
    version: 1,
    countersByFactionAndLevel: {},
    issuedMilestonesByCounterKey: {},
    pendingOffersByAgentID: {},
    declinedOffersByAgentID: {},
    expiredOffersByAgentID: {},
  };
}

function normalizeMissionRecord(record, agentID, fallbackMissionSequence) {
  if (!record || typeof record !== "object") {
    return null;
  }

  const normalizedAgentID = toPositiveInteger(
    record.agentID ?? agentID,
    toPositiveInteger(agentID, 0),
  );
  if (!normalizedAgentID) {
    return null;
  }

  const missionSequence = toPositiveInteger(
    record.missionSequence,
    toPositiveInteger(fallbackMissionSequence, 0),
  );
  const contentID = normalizeMissionContentID(
    record.contentID ?? record.clientMissionID ?? record.missionTemplateID,
    null,
  );
  const missionTemplateID = normalizeText(
    record.missionTemplateID ||
      (typeof record.contentID === "string" ? record.contentID : ""),
    "",
  );
  if (!missionSequence || contentID === null || !missionTemplateID) {
    return null;
  }

  return {
    missionSequence,
    agentID: normalizedAgentID,
    contentID,
    missionTemplateID,
    missionContentTemplateID: normalizeText(record.missionContentTemplateID, ""),
    missionNameID: toPositiveInteger(record.missionNameID, 0),
    missionPoolKey: normalizeText(record.missionPoolKey, ""),
    missionKind: normalizeText(record.missionKind, "encounter"),
    missionTypeLabel: normalizeText(
      record.missionTypeLabel,
      "UI/Agents/MissionTypes/Encounter",
    ),
    missionTitle: normalizeText(record.missionTitle, String(contentID)),
    importantMission: toBoolean(record.importantMission, false),
    runtimeStatus: normalizeText(record.runtimeStatus, "offered"),
    placeholder: toBoolean(record.placeholder, true),
    objectiveMode: normalizeText(record.objectiveMode, "dungeon"),
    objectiveCompleted: toBoolean(record.objectiveCompleted, false),
    gmCompleted: toBoolean(record.gmCompleted, false),
    remoteCompletable:
      record.remoteCompletable === undefined || record.remoteCompletable === null
        ? null
        : toBoolean(record.remoteCompletable, false),
    offeredAtFileTime: normalizeText(
      record.offeredAtFileTime,
      currentFileTimeString(),
    ),
    acceptedAtFileTime: record.acceptedAtFileTime
      ? normalizeText(record.acceptedAtFileTime, currentFileTimeString())
      : null,
    expiresAtFileTime: normalizeText(
      record.expiresAtFileTime,
      futureFileTimeString(OFFER_EXPIRY_MS),
    ),
    lastUpdatedAtMs: toFiniteNumber(record.lastUpdatedAtMs, Date.now()),
    dungeonTemplateID: normalizeText(record.dungeonTemplateID, ""),
    dungeonID: toPositiveInteger(record.dungeonID, 0) || null,
    dungeonInstanceID: toPositiveInteger(record.dungeonInstanceID, 0) || null,
    missionSiteID: toPositiveInteger(record.missionSiteID, 0) || null,
    missionSystemID: toPositiveInteger(record.missionSystemID, 0) || null,
    missionPosition:
      record.missionPosition && typeof record.missionPosition === "object"
        ? {
            x: toFiniteNumber(record.missionPosition.x, 0),
            y: toFiniteNumber(record.missionPosition.y, 0),
            z: toFiniteNumber(record.missionPosition.z, 0),
          }
        : null,
    bookmarkIDsByRole:
      record.bookmarkIDsByRole && typeof record.bookmarkIDsByRole === "object"
        ? Object.fromEntries(
            Object.entries(record.bookmarkIDsByRole)
              .map(([role, bookmarkID]) => [
                normalizeText(role, ""),
                toPositiveInteger(bookmarkID, 0) || null,
              ])
              .filter(([role, bookmarkID]) => role && bookmarkID),
          )
        : {},
    cargo:
      record.cargo && typeof record.cargo === "object"
        ? {
            typeID: toPositiveInteger(record.cargo.typeID, 0),
            quantity: Math.max(0, Math.trunc(toFiniteNumber(record.cargo.quantity, 0))),
            volume: Math.max(0, toFiniteNumber(record.cargo.volume, 0)),
            hasCargo: toBoolean(record.cargo.hasCargo, false),
            granted: toBoolean(record.cargo.granted, false),
            ...luObjectiveWreckItem.savedFields(record.cargo),
          }
        : null,
    pickupLocation:
      record.pickupLocation && typeof record.pickupLocation === "object"
        ? cloneValue(record.pickupLocation)
        : null,
    dropoffLocation:
      record.dropoffLocation && typeof record.dropoffLocation === "object"
        ? cloneValue(record.dropoffLocation)
        : null,
    rewards: normalizeMissionRewards(record.rewards),
  };
}

function normalizeHistoryEntry(entry) {
  if (!entry || typeof entry !== "object") {
    return null;
  }

  const agentID = toPositiveInteger(entry.agentID, 0);
  const missionSequence = toPositiveInteger(entry.missionSequence, 0);
  const contentID = normalizeMissionContentID(
    entry.contentID ?? entry.clientMissionID ?? entry.missionTemplateID,
    null,
  );
  const missionTemplateID = normalizeText(
    entry.missionTemplateID ||
      (typeof entry.contentID === "string" ? entry.contentID : ""),
    "",
  );
  if (!agentID || !missionSequence || contentID === null || !missionTemplateID) {
    return null;
  }

  return {
    missionSequence,
    agentID,
    contentID,
    missionTemplateID,
    runtimeStatus: normalizeText(entry.runtimeStatus, "completed"),
    completedAtFileTime: normalizeText(
      entry.completedAtFileTime,
      currentFileTimeString(),
    ),
    lastUpdatedAtMs: toFiniteNumber(entry.lastUpdatedAtMs, Date.now()),
  };
}

function normalizeEpicArcStatusRecord(record, fallbackMissionID = 0) {
  const source = record && typeof record === "object" ? record : {};
  const missionID = normalizeMissionContentID(
    source.missionID ?? source.contentID ?? fallbackMissionID,
    null,
  );
  if (missionID === null) {
    return null;
  }

  return {
    missionID,
    acceptedDate: normalizeText(
      source.acceptedDate ?? source.acceptedAtFileTime,
      "",
    ),
    completedDate: normalizeText(
      source.completedDate ?? source.completedAtFileTime,
      "",
    ),
    quitDate: normalizeText(
      source.quitDate ?? source.declinedAtFileTime ?? source.quitAtFileTime,
      "",
    ),
    nameID: toPositiveInteger(source.nameID ?? source.missionNameID, 0) || null,
    agentID: toPositiveInteger(source.agentID, 0) || null,
    missionSequence: toPositiveInteger(source.missionSequence, 0) || null,
    missionTemplateID: normalizeText(source.missionTemplateID, ""),
    lastUpdatedAtMs: toFiniteNumber(source.lastUpdatedAtMs, 0) || null,
  };
}

function normalizeEpicArcCompletionRecord(record, fallbackArcID = 0) {
  const source = record && typeof record === "object" ? record : {};
  const epicArcID = toPositiveInteger(
    source.epicArcID ?? source.arcID ?? fallbackArcID,
    0,
  );
  if (!epicArcID) {
    return null;
  }

  return {
    epicArcID,
    completedMissionID: normalizeMissionContentID(source.completedMissionID, null),
    completedAtFileTime: normalizeText(source.completedAtFileTime, ""),
    replayUntilFileTime: normalizeText(source.replayUntilFileTime, ""),
    agentID: toPositiveInteger(source.agentID, 0) || null,
    missionSequence: toPositiveInteger(source.missionSequence, 0) || null,
    missionTemplateID: normalizeText(source.missionTemplateID, ""),
    lastUpdatedAtMs: toFiniteNumber(source.lastUpdatedAtMs, 0) || null,
  };
}

function normalizeEpicArcStatusMap(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const result = {};
  for (const [arcKey, missionMap] of Object.entries(source)) {
    const epicArcID = toPositiveInteger(arcKey, 0);
    if (!epicArcID || !missionMap || typeof missionMap !== "object") {
      continue;
    }
    const normalizedMissionMap = {};
    for (const [missionKey, statusRecord] of Object.entries(missionMap)) {
      const normalizedStatus = normalizeEpicArcStatusRecord(statusRecord, missionKey);
      if (!normalizedStatus) {
        continue;
      }
      normalizedMissionMap[String(normalizedStatus.missionID)] = normalizedStatus;
    }
    if (Object.keys(normalizedMissionMap).length > 0) {
      result[String(epicArcID)] = normalizedMissionMap;
    }
  }
  return result;
}

function normalizeEpicArcCompletionMap(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const result = {};
  for (const [arcKey, completionRecord] of Object.entries(source)) {
    const normalizedCompletion = normalizeEpicArcCompletionRecord(
      completionRecord,
      arcKey,
    );
    if (!normalizedCompletion) {
      continue;
    }
    result[String(normalizedCompletion.epicArcID)] = normalizedCompletion;
  }
  return result;
}

function normalizeEpicArcProgress(progress) {
  const source =
    progress && typeof progress === "object" && !Array.isArray(progress)
      ? progress
      : {};
  const normalized = createDefaultEpicArcProgress();
  normalized.version = toPositiveInteger(source.version, 0) || 1;
  normalized.missionStatusByArcID = normalizeEpicArcStatusMap(
    source.missionStatusByArcID,
  );
  normalized.completedArcsByID = normalizeEpicArcCompletionMap(
    source.completedArcsByID,
  );
  return normalized;
}

function ensureEpicArcProgress(characterState) {
  if (!characterState || typeof characterState !== "object") {
    return null;
  }
  characterState.epicArcProgress = normalizeEpicArcProgress(
    characterState.epicArcProgress,
  );
  return characterState.epicArcProgress;
}

function getStorylineCounterKey(factionID, missionLevel) {
  const normalizedFactionID = toPositiveInteger(factionID, 0);
  const normalizedMissionLevel = toPositiveInteger(missionLevel, 0);
  return normalizedFactionID && normalizedMissionLevel
    ? `${normalizedFactionID}:${normalizedMissionLevel}`
    : "";
}

function normalizeStorylineCounter(record, fallbackKey = "") {
  const source = record && typeof record === "object" ? record : {};
  const [fallbackFactionID, fallbackMissionLevel] = String(fallbackKey || "")
    .split(":")
    .map((entry) => toPositiveInteger(entry, 0));
  const factionID = toPositiveInteger(source.factionID, fallbackFactionID || 0);
  const missionLevel = toPositiveInteger(
    source.missionLevel ?? source.level,
    fallbackMissionLevel || 0,
  );
  const counterKey = getStorylineCounterKey(factionID, missionLevel);
  if (!counterKey) {
    return null;
  }

  return {
    factionID,
    missionLevel,
    completedCount: Math.max(0, toPositiveInteger(source.completedCount, 0)),
    lastMissionSequence: toPositiveInteger(source.lastMissionSequence, 0) || null,
    lastAgentID: toPositiveInteger(source.lastAgentID, 0) || null,
    lastSolarSystemID: toPositiveInteger(source.lastSolarSystemID, 0) || null,
    lastContentID: normalizeMissionContentID(source.lastContentID, null),
    lastMissionTemplateID: normalizeText(source.lastMissionTemplateID, ""),
    lastCompletedAtFileTime: normalizeText(source.lastCompletedAtFileTime, ""),
    lastUpdatedAtMs: toFiniteNumber(source.lastUpdatedAtMs, 0) || null,
  };
}

function normalizeStorylineOfferRecord(record, fallbackAgentID = 0) {
  const source = record && typeof record === "object" ? record : {};
  const agentID = toPositiveInteger(source.agentID, toPositiveInteger(fallbackAgentID, 0));
  if (!agentID) {
    return null;
  }
  return {
    agentID,
    counterKey: normalizeText(source.counterKey, ""),
    factionID: toPositiveInteger(source.factionID, 0) || null,
    missionLevel: toPositiveInteger(source.missionLevel ?? source.level, 0) || null,
    missionSequence: toPositiveInteger(source.missionSequence, 0) || null,
    issuedCompletedCount: Math.max(0, toPositiveInteger(source.issuedCompletedCount, 0)),
    contentID: normalizeMissionContentID(source.contentID, null),
    missionTemplateID: normalizeText(source.missionTemplateID, ""),
    status: normalizeText(source.status, "pending"),
    offeredAtFileTime: normalizeText(source.offeredAtFileTime, ""),
    expiresAtFileTime: normalizeText(source.expiresAtFileTime, ""),
    declinedAtFileTime: normalizeText(source.declinedAtFileTime, ""),
    expiredAtFileTime: normalizeText(source.expiredAtFileTime, ""),
    closedAtFileTime: normalizeText(source.closedAtFileTime, ""),
    lastUpdatedAtMs: toFiniteNumber(source.lastUpdatedAtMs, 0) || null,
  };
}

function normalizeStorylineOfferMap(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const result = {};
  for (const [agentKey, record] of Object.entries(source)) {
    const normalizedOffer = normalizeStorylineOfferRecord(record, agentKey);
    if (!normalizedOffer) {
      continue;
    }
    result[String(normalizedOffer.agentID)] = normalizedOffer;
  }
  return result;
}

function normalizeStorylineMilestoneMap(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const result = {};
  for (const [counterKey, record] of Object.entries(source)) {
    const normalizedCounterKey = normalizeText(counterKey, "");
    if (!normalizedCounterKey) {
      continue;
    }
    if (record && typeof record === "object" && !Array.isArray(record)) {
      result[normalizedCounterKey] = {
        counterKey: normalizedCounterKey,
        issuedCompletedCount: Math.max(
          0,
          toPositiveInteger(record.issuedCompletedCount, 0),
        ),
        issuedAtFileTime: normalizeText(record.issuedAtFileTime, ""),
        agentID: toPositiveInteger(record.agentID, 0) || null,
        missionSequence: toPositiveInteger(record.missionSequence, 0) || null,
        contentID: normalizeMissionContentID(record.contentID, null),
        missionTemplateID: normalizeText(record.missionTemplateID, ""),
        lastUpdatedAtMs: toFiniteNumber(record.lastUpdatedAtMs, 0) || null,
      };
      continue;
    }
    const issuedCompletedCount = Math.max(0, toPositiveInteger(record, 0));
    if (issuedCompletedCount > 0) {
      result[normalizedCounterKey] = {
        counterKey: normalizedCounterKey,
        issuedCompletedCount,
        issuedAtFileTime: "",
        agentID: null,
        missionSequence: null,
        contentID: null,
        missionTemplateID: "",
        lastUpdatedAtMs: null,
      };
    }
  }
  return result;
}

function normalizeStorylineProgress(progress) {
  const source =
    progress && typeof progress === "object" && !Array.isArray(progress)
      ? progress
      : {};
  const normalized = createDefaultStorylineProgress();
  normalized.version = toPositiveInteger(source.version, 0) || 1;

  const counters =
    source.countersByFactionAndLevel &&
    typeof source.countersByFactionAndLevel === "object" &&
    !Array.isArray(source.countersByFactionAndLevel)
      ? source.countersByFactionAndLevel
      : {};
  for (const [counterKey, counter] of Object.entries(counters)) {
    const normalizedCounter = normalizeStorylineCounter(counter, counterKey);
    if (!normalizedCounter) {
      continue;
    }
    normalized.countersByFactionAndLevel[
      getStorylineCounterKey(normalizedCounter.factionID, normalizedCounter.missionLevel)
    ] = normalizedCounter;
  }

  normalized.issuedMilestonesByCounterKey = normalizeStorylineMilestoneMap(
    source.issuedMilestonesByCounterKey,
  );
  normalized.pendingOffersByAgentID = normalizeStorylineOfferMap(
    source.pendingOffersByAgentID,
  );
  normalized.declinedOffersByAgentID = normalizeStorylineOfferMap(
    source.declinedOffersByAgentID,
  );
  normalized.expiredOffersByAgentID = normalizeStorylineOfferMap(
    source.expiredOffersByAgentID,
  );
  return normalized;
}

function ensureStorylineProgress(characterState) {
  if (!characterState || typeof characterState !== "object") {
    return null;
  }
  characterState.storylineProgress = normalizeStorylineProgress(
    characterState.storylineProgress,
  );
  return characterState.storylineProgress;
}

function isStorylineQualifyingNormalMission(agentRecord, missionRecord) {
  if (!agentRecord || !missionRecord) {
    return false;
  }
  return (
    STORYLINE_QUALIFYING_AGENT_TYPE_IDS.includes(
      toPositiveInteger(agentRecord.agentTypeID, 0),
    ) &&
    agentRecord.importantMission !== true &&
    missionRecord.importantMission !== true &&
    toPositiveInteger(agentRecord.factionID, 0) > 0 &&
    toPositiveInteger(agentRecord.level, 0) > 0
  );
}

function recordStorylineQualifyingCompletion(
  characterState,
  agentRecord,
  missionRecord,
  options = {},
) {
  if (!isStorylineQualifyingNormalMission(agentRecord, missionRecord)) {
    return {
      recorded: false,
      reason: "not-qualifying-normal-mission",
    };
  }

  const factionID = toPositiveInteger(agentRecord.factionID, 0);
  const missionLevel = toPositiveInteger(agentRecord.level, 0);
  const counterKey = getStorylineCounterKey(factionID, missionLevel);
  const storylineProgress = ensureStorylineProgress(characterState);
  if (!storylineProgress || !counterKey) {
    return {
      recorded: false,
      reason: "invalid-counter-key",
    };
  }

  const previousCounter = normalizeStorylineCounter(
    storylineProgress.countersByFactionAndLevel[counterKey],
    counterKey,
  ) || {
    factionID,
    missionLevel,
    completedCount: 0,
    lastMissionSequence: null,
    lastAgentID: null,
    lastSolarSystemID: null,
    lastContentID: null,
    lastMissionTemplateID: "",
    lastCompletedAtFileTime: "",
    lastUpdatedAtMs: null,
  };
  const completedCount = previousCounter.completedCount + 1;
  const completedAtFileTime = normalizeText(
    options.completedAtFileTime,
    currentFileTimeString(),
  );
  const nowMs = toFiniteNumber(options.nowMs, Date.now());
  const updatedCounter = {
    factionID,
    missionLevel,
    completedCount,
    lastMissionSequence: toPositiveInteger(missionRecord.missionSequence, 0) || null,
    lastAgentID: toPositiveInteger(agentRecord.agentID, 0) || null,
    lastSolarSystemID: toPositiveInteger(agentRecord.solarSystemID, 0) || null,
    lastContentID: normalizeMissionContentID(missionRecord.contentID, null),
    lastMissionTemplateID: normalizeText(missionRecord.missionTemplateID, ""),
    lastCompletedAtFileTime: completedAtFileTime,
    lastUpdatedAtMs: nowMs,
  };
  storylineProgress.countersByFactionAndLevel[counterKey] = updatedCounter;

  const milestoneNumber = Math.floor(completedCount / STORYLINE_THRESHOLD);
  const reachedMilestone =
    completedCount > 0 && completedCount % STORYLINE_THRESHOLD === 0;

  return {
    recorded: true,
    counterKey,
    factionID,
    missionLevel,
    completedCount,
    milestoneNumber,
    reachedMilestone,
    nextMilestoneAt:
      reachedMilestone
        ? completedCount + STORYLINE_THRESHOLD
        : (milestoneNumber + 1) * STORYLINE_THRESHOLD,
    counter: cloneValue(updatedCounter),
  };
}

function getIssuedStorylineMilestoneRecord(characterState, counterKey) {
  const storylineProgress = ensureStorylineProgress(characterState);
  const normalizedCounterKey = normalizeText(counterKey, "");
  if (!storylineProgress || !normalizedCounterKey) {
    return null;
  }
  return storylineProgress.issuedMilestonesByCounterKey[normalizedCounterKey] || null;
}

function hasStorylineMilestoneBeenIssued(characterState, counterKey, completedCount) {
  const issuedRecord = getIssuedStorylineMilestoneRecord(characterState, counterKey);
  const normalizedCompletedCount = Math.max(0, toPositiveInteger(completedCount, 0));
  return Boolean(
    issuedRecord &&
      normalizedCompletedCount > 0 &&
      toPositiveInteger(issuedRecord.issuedCompletedCount, 0) >= normalizedCompletedCount,
  );
}

function markStorylineMilestoneIssued(characterState, milestoneRecord = {}, options = {}) {
  const storylineProgress = ensureStorylineProgress(characterState);
  const counterKey = normalizeText(
    milestoneRecord.counterKey ||
      getStorylineCounterKey(milestoneRecord.factionID, milestoneRecord.missionLevel),
    "",
  );
  if (!storylineProgress || !counterKey) {
    return {
      recorded: false,
      reason: "invalid-counter-key",
    };
  }

  const issuedCompletedCount = Math.max(
    0,
    toPositiveInteger(
      milestoneRecord.issuedCompletedCount ?? milestoneRecord.completedCount,
      0,
    ),
  );
  if (
    issuedCompletedCount <= 0 ||
    issuedCompletedCount % STORYLINE_THRESHOLD !== 0
  ) {
    return {
      recorded: false,
      reason: "not-storyline-milestone",
    };
  }

  const existingRecord = normalizeStorylineMilestoneMap({
    [counterKey]: storylineProgress.issuedMilestonesByCounterKey[counterKey],
  })[counterKey];
  if (
    existingRecord &&
    toPositiveInteger(existingRecord.issuedCompletedCount, 0) >= issuedCompletedCount
  ) {
    return {
      recorded: false,
      reason: "already-issued",
      milestone: cloneValue(existingRecord),
    };
  }

  const issuedRecord = {
    counterKey,
    issuedCompletedCount,
    issuedAtFileTime: normalizeText(
      milestoneRecord.issuedAtFileTime || options.issuedAtFileTime,
      currentFileTimeString(),
    ),
    agentID: toPositiveInteger(milestoneRecord.agentID, 0) || null,
    missionSequence: toPositiveInteger(milestoneRecord.missionSequence, 0) || null,
    contentID: normalizeMissionContentID(milestoneRecord.contentID, null),
    missionTemplateID: normalizeText(milestoneRecord.missionTemplateID, ""),
    lastUpdatedAtMs: toFiniteNumber(options.nowMs, Date.now()),
  };
  storylineProgress.issuedMilestonesByCounterKey[counterKey] = issuedRecord;
  return {
    recorded: true,
    counterKey,
    issuedCompletedCount,
    milestone: cloneValue(issuedRecord),
  };
}

function recordPendingStorylineOffer(characterState, offerRecord = {}, options = {}) {
  const storylineProgress = ensureStorylineProgress(characterState);
  if (!storylineProgress) {
    return {
      recorded: false,
      reason: "invalid-character-state",
    };
  }

  const pendingOfferRecord = {
    ...offerRecord,
    status: "pending",
    offeredAtFileTime:
      offerRecord.offeredAtFileTime ||
      options.offeredAtFileTime ||
      currentFileTimeString(),
    expiresAtFileTime:
      offerRecord.expiresAtFileTime ||
      options.expiresAtFileTime ||
      "",
    lastUpdatedAtMs: toFiniteNumber(options.nowMs, Date.now()),
  };
  if (isRetiredActiveMissionRuntimeRecord(pendingOfferRecord, offerRecord.agentID)) {
    return {
      recorded: false,
      reason: "retired-mission-record",
    };
  }
  const normalizedOffer = normalizeStorylineOfferRecord(pendingOfferRecord);
  if (!normalizedOffer) {
    return {
      recorded: false,
      reason: "invalid-offer-record",
    };
  }

  const agentKey = String(normalizedOffer.agentID);
  const existingOfferRecord = storylineProgress.pendingOffersByAgentID[agentKey];
  if (existingOfferRecord) {
    const existingOffer = normalizeStorylineOfferRecord(
      existingOfferRecord,
      normalizedOffer.agentID,
    );
    return {
      recorded: false,
      reason: "already-pending",
      offer: cloneValue(existingOffer),
    };
  }

  storylineProgress.pendingOffersByAgentID[agentKey] = normalizedOffer;
  return {
    recorded: true,
    agentID: normalizedOffer.agentID,
    offer: cloneValue(normalizedOffer),
  };
}

function transitionPendingStorylineOffer(
  characterState,
  agentID,
  status,
  options = {},
) {
  const normalizedAgentID = toPositiveInteger(agentID, 0);
  const normalizedStatus = normalizeText(status, "");
  if (!normalizedAgentID || !["declined", "expired"].includes(normalizedStatus)) {
    return {
      transitioned: false,
      reason: "invalid-transition",
    };
  }

  const storylineProgress = ensureStorylineProgress(characterState);
  const pendingOfferRecord =
    storylineProgress &&
    storylineProgress.pendingOffersByAgentID[String(normalizedAgentID)];
  if (!storylineProgress || !pendingOfferRecord) {
    return {
      transitioned: false,
      reason: "pending-offer-not-found",
    };
  }
  const pendingOffer = normalizeStorylineOfferRecord(
    pendingOfferRecord,
    normalizedAgentID,
  );

  delete storylineProgress.pendingOffersByAgentID[String(normalizedAgentID)];
  const closedAtFileTime = normalizeText(
    options.closedAtFileTime,
    currentFileTimeString(),
  );
  const transitionedOffer = normalizeStorylineOfferRecord({
    ...pendingOffer,
    status: normalizedStatus,
    closedAtFileTime,
    declinedAtFileTime:
      normalizedStatus === "declined"
        ? closedAtFileTime
        : pendingOffer.declinedAtFileTime,
    expiredAtFileTime:
      normalizedStatus === "expired"
        ? closedAtFileTime
        : pendingOffer.expiredAtFileTime,
    lastUpdatedAtMs: toFiniteNumber(options.nowMs, Date.now()),
  }, normalizedAgentID);

  const targetMap =
    normalizedStatus === "declined"
      ? storylineProgress.declinedOffersByAgentID
      : storylineProgress.expiredOffersByAgentID;
  targetMap[String(normalizedAgentID)] = transitionedOffer;
  return {
    transitioned: true,
    agentID: normalizedAgentID,
    status: normalizedStatus,
    offer: cloneValue(transitionedOffer),
  };
}

function expirePendingStorylineOffers(characterState, options = {}) {
  const storylineProgress = ensureStorylineProgress(characterState);
  if (!storylineProgress) {
    return [];
  }

  const nowFileTime = normalizeText(
    options.nowFileTime || options.closedAtFileTime,
    currentFileTimeString(),
  );
  let nowBigInt;
  try {
    nowBigInt = BigInt(nowFileTime);
  } catch (_error) {
    // ignored: an unreadable current time closes nothing (empty list)
    return [];
  }

  const expiredOffers = [];
  for (const [agentKey, offerRecord] of Object.entries(
    storylineProgress.pendingOffersByAgentID,
  )) {
    const normalizedOffer = normalizeStorylineOfferRecord(offerRecord, agentKey);
    if (!normalizedOffer || !normalizedOffer.expiresAtFileTime) {
      continue;
    }
    let expiresBigInt;
    try {
      expiresBigInt = BigInt(normalizedOffer.expiresAtFileTime);
    } catch (_error) {
      continue;
    }
    if (expiresBigInt > nowBigInt) {
      continue;
    }
    const transitionResult = transitionPendingStorylineOffer(
      characterState,
      normalizedOffer.agentID,
      "expired",
      {
        closedAtFileTime: nowFileTime,
        nowMs: options.nowMs,
      },
    );
    if (transitionResult.transitioned) {
      expiredOffers.push(transitionResult.offer);
    }
  }
  return expiredOffers;
}

function normalizeLastOfferedMissionIDMap(value, excludedAgentIDs) {
  const result = {};
  for (const [key, missionValue] of Object.entries(value && typeof value === "object" && !Array.isArray(value) ? value : {})) {
    const agentID = toPositiveInteger(key, 0);
    const missionID = toPositiveInteger(missionValue, 0);
    if (agentID && missionID && !excludedAgentIDs.has(agentID)) result[agentID] = missionID;
  }
  return result;
}

function normalizeLastOfferedMissionIDs(characterState, retiredAgentIDs) {
  const result = normalizeLastOfferedMissionIDMap(
    characterState.lastOfferedMissionIDByAgentID,
    retiredAgentIDs,
  );
  // Migrate older saves. Normalized history is newest first; current offers
  // take priority. The map survives the bounded history filling with other agents.
  for (const row of [...Object.values(characterState.missionsByAgentID), ...characterState.history]) {
    const agentID = toPositiveInteger(row?.agentID, 0);
    const missionID = toPositiveInteger(row?.contentID, 0);
    if (agentID && missionID && !result[agentID] && !retiredAgentIDs.has(agentID)) result[agentID] = missionID;
  }
  characterState.lastOfferedMissionIDByAgentID = result;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Normalized history: valid entries, newest first, not yet capped.
function normalizeHistory(history) {
  return (Array.isArray(history) ? history : [])
    .map((entry) => normalizeHistoryEntry(entry))
    .filter(Boolean)
    .sort((left, right) => right.missionSequence - left.missionSequence);
}

// Removes every retired mission record a character holds, and clears a storyline
// counter's last mission when that mission is retired. Returns how many it removed
// or cleared. It runs only in the startup reconcile: nothing during play builds a
// retired record. Offers draw only allowed content and refuse a record this would
// remove (agentMissionRuntime's buildMissionRecord), and the epic arc and storyline
// writers refuse one themselves.
function scrubRetiredMissionRecords(characterState) {
  let removed = 0;
  const missionsByAgentID = characterState.missionsByAgentID;
  if (missionsByAgentID && typeof missionsByAgentID === "object") {
    for (const [agentKey, missionRecord] of Object.entries(missionsByAgentID)) {
      if (
        missionRecord &&
        typeof missionRecord === "object" &&
        isRetiredActiveMissionRuntimeRecord(missionRecord, agentKey)
      ) {
        delete missionsByAgentID[agentKey];
        removed += 1;
      }
    }
  }

  if (Array.isArray(characterState.history)) {
    const keptHistory = characterState.history.filter(
      (entry) => !isRetiredMissionRuntimeRecord(entry),
    );
    removed += characterState.history.length - keptHistory.length;
    characterState.history = keptHistory;
  }

  const storylineProgress = isPlainObject(characterState.storylineProgress)
    ? characterState.storylineProgress
    : null;
  if (storylineProgress) {
    for (const [mapName, isRetiredOffer] of Object.entries(RETIRED_STORYLINE_OFFER_CHECKS)) {
      const offerMap = storylineProgress[mapName];
      if (!isPlainObject(offerMap)) {
        continue;
      }
      for (const [agentKey, offerRecord] of Object.entries(offerMap)) {
        if (isRetiredOffer(offerRecord, agentKey)) {
          delete offerMap[agentKey];
          removed += 1;
        }
      }
    }
    const issuedMilestones = storylineProgress.issuedMilestonesByCounterKey;
    if (isPlainObject(issuedMilestones)) {
      for (const [counterKey, milestoneRecord] of Object.entries(issuedMilestones)) {
        if (isRetiredMissionRuntimeRecord(milestoneRecord)) {
          delete issuedMilestones[counterKey];
          removed += 1;
        }
      }
    }
    const counters = storylineProgress.countersByFactionAndLevel;
    if (isPlainObject(counters)) {
      for (const counterRecord of Object.values(counters)) {
        if (
          counterRecord &&
          typeof counterRecord === "object" &&
          (isRetiredMissionIdentifier(counterRecord.lastContentID) ||
            isRetiredMissionIdentifier(counterRecord.lastMissionTemplateID))
        ) {
          counterRecord.lastContentID = null;
          counterRecord.lastMissionTemplateID = "";
          removed += 1;
        }
      }
    }
  }

  const epicArcProgress = isPlainObject(characterState.epicArcProgress)
    ? characterState.epicArcProgress
    : null;
  if (epicArcProgress) {
    const missionStatusByArcID = epicArcProgress.missionStatusByArcID;
    for (const missionMap of Object.values(
      isPlainObject(missionStatusByArcID) ? missionStatusByArcID : {},
    )) {
      if (!missionMap || typeof missionMap !== "object") {
        continue;
      }
      for (const [missionKey, statusRecord] of Object.entries(missionMap)) {
        const source = statusRecord && typeof statusRecord === "object" ? statusRecord : {};
        const missionID = normalizeMissionContentID(
          source.missionID ?? source.contentID ?? missionKey,
          null,
        );
        if (missionID !== null && isRetiredEpicArcMissionStatus(source, missionID)) {
          delete missionMap[missionKey];
          removed += 1;
        }
      }
    }
    const completedArcsByID = epicArcProgress.completedArcsByID;
    if (isPlainObject(completedArcsByID)) {
      for (const [arcKey, completionRecord] of Object.entries(completedArcsByID)) {
        if (isRetiredMissionRuntimeRecord(completionRecord)) {
          delete completedArcsByID[arcKey];
          removed += 1;
        }
      }
    }
  }
  return removed;
}

// Startup repairs: the repairs of a stored character that depend on the mission
// policy, the content packs and the agent catalogue. Those are fixed for the life of
// the process, so a character needs them once per start, before
// normalizeCharacterStateOnWrite. Returns { retiredRecordsRemoved }: the retired
// records it removed or cleared, plus the retired agents' cursors and decline timers.
function repairCharacterStateForStartup(state, characterState, characterID) {
  const retiredMissionAgentIDs = new Set();
  const retiredMissionBookmarkIDs = new Set();
  const collectRetiredMissionAgentID = (record, fallbackAgentID = 0, forceRetired = false) => {
    if (!forceRetired && !isRetiredMissionRuntimeRecord(record)) {
      return;
    }
    const agentID = toPositiveInteger(
      record && (record.agentID ?? record.lastAgentID),
      toPositiveInteger(fallbackAgentID, 0),
    );
    if (agentID > 0) {
      retiredMissionAgentIDs.add(agentID);
    }
  };
  for (const [agentKey, missionRecord] of Object.entries(
    characterState.missionsByAgentID || {},
  )) {
    const isRetiredActiveMission = isRetiredActiveMissionRuntimeRecord(
      missionRecord,
      agentKey,
    );
    if (isRetiredActiveMission) {
      for (const bookmarkID of Object.values(
        missionRecord &&
          missionRecord.bookmarkIDsByRole &&
          typeof missionRecord.bookmarkIDsByRole === "object"
          ? missionRecord.bookmarkIDsByRole
          : {},
      )) {
        const normalizedBookmarkID = toPositiveInteger(bookmarkID, 0);
        if (normalizedBookmarkID > 0) {
          retiredMissionBookmarkIDs.add(normalizedBookmarkID);
        }
      }
    }
    collectRetiredMissionAgentID(missionRecord, agentKey, isRetiredActiveMission);
  }
  for (const historyEntry of Array.isArray(characterState.history) ? characterState.history : []) {
    collectRetiredMissionAgentID(historyEntry);
  }
  const storylineProgress = characterState.storylineProgress;
  for (const [mapName, isRetiredOffer] of Object.entries(RETIRED_STORYLINE_OFFER_CHECKS)) {
    const offerMap = storylineProgress && storylineProgress[mapName];
    for (const [agentKey, offerRecord] of Object.entries(
      offerMap && typeof offerMap === "object" ? offerMap : {},
    )) {
      collectRetiredMissionAgentID(offerRecord, agentKey, isRetiredOffer(offerRecord, agentKey));
    }
  }
  const issuedMilestones = storylineProgress &&
    storylineProgress.issuedMilestonesByCounterKey;
  for (const milestoneRecord of Object.values(
    issuedMilestones && typeof issuedMilestones === "object" ? issuedMilestones : {},
  )) {
    collectRetiredMissionAgentID(milestoneRecord);
  }
  const storylineCounters = storylineProgress &&
    storylineProgress.countersByFactionAndLevel;
  for (const counterRecord of Object.values(
    storylineCounters && typeof storylineCounters === "object" ? storylineCounters : {},
  )) {
    collectRetiredMissionAgentID(counterRecord);
  }
  const epicArcProgress = characterState.epicArcProgress;
  const missionStatusByArcID = epicArcProgress && epicArcProgress.missionStatusByArcID;
  for (const missionMap of Object.values(
    missionStatusByArcID && typeof missionStatusByArcID === "object"
      ? missionStatusByArcID
      : {},
  )) {
    for (const [missionKey, statusRecord] of Object.entries(
      missionMap && typeof missionMap === "object" ? missionMap : {},
    )) {
      collectRetiredMissionAgentID(
        statusRecord,
        0,
        isRetiredActiveMissionRuntimeRecord(
          {
            ...statusRecord,
            missionID: (statusRecord && statusRecord.missionID) ?? missionKey,
          },
          statusRecord && statusRecord.agentID,
        ),
      );
    }
  }
  const completedArcsByID = epicArcProgress && epicArcProgress.completedArcsByID;
  for (const completionRecord of Object.values(
    completedArcsByID && typeof completedArcsByID === "object"
      ? completedArcsByID
      : {},
  )) {
    collectRetiredMissionAgentID(completionRecord);
  }

  let retiredRecordsRemoved = scrubRetiredMissionRecords(characterState);
  cleanupRetiredMissionBookmarks(characterID, retiredMissionBookmarkIDs);

  // A retired agent's cursor and decline timer go with its missions.
  for (const mapName of ["missionSelectionCursorByAgentID", "declineTimersByAgentID"]) {
    const agentMap = characterState[mapName];
    if (!agentMap || typeof agentMap !== "object") {
      continue;
    }
    for (const agentID of retiredMissionAgentIDs) {
      if (Object.hasOwn(agentMap, String(agentID))) {
        delete agentMap[String(agentID)];
        retiredRecordsRemoved += 1;
      }
    }
  }

  // The last-offered migration reads the rows as normalisation leaves them (current
  // offers, then history newest first) and runs before the history cap drops old rows.
  const offeredRows = {
    lastOfferedMissionIDByAgentID: characterState.lastOfferedMissionIDByAgentID,
    missionsByAgentID: Object.entries(
      characterState.missionsByAgentID && typeof characterState.missionsByAgentID === "object"
        ? characterState.missionsByAgentID
        : {},
    )
      .map(([agentKey, missionRecord]) =>
        normalizeMissionRecord(missionRecord, agentKey, state.nextMissionSequence))
      .filter(Boolean),
    history: normalizeHistory(characterState.history),
  };
  normalizeLastOfferedMissionIDs(offeredRows, retiredMissionAgentIDs);
  characterState.lastOfferedMissionIDByAgentID = offeredRows.lastOfferedMissionIDByAgentID;

  return { retiredRecordsRemoved };
}

// Whether a stored decline timer still runs at nowFileTime (a BigInt file time). A
// timer that cannot be read counts as ended.
function isDeclineTimerRunning(replayUntilFileTime, nowFileTime) {
  const text = normalizeText(replayUntilFileTime, "");
  if (!text) {
    return false;
  }
  try {
    return BigInt(text) > nowFileTime;
  } catch (_error) {
    // ignored: an unreadable timer has ended
    return false;
  }
}

// Removes the decline timers that have ended from a copy of a character handed to a
// reader. The stored timers stay until that character's next write purges them.
function dropEndedDeclineTimers(characterState) {
  const declineTimers = characterState && characterState.declineTimersByAgentID;
  if (!isPlainObject(declineTimers)) {
    return characterState;
  }
  const nowFileTime = BigInt(currentFileTimeString());
  for (const [agentKey, replayUntilFileTime] of Object.entries(declineTimers)) {
    if (!isDeclineTimerRunning(replayUntilFileTime, nowFileTime)) {
      delete declineTimers[agentKey];
    }
  }
  return characterState;
}

// Keeps state.nextMissionSequence above one stored mission sequence.
function raiseNextMissionSequenceAbove(state, missionSequence) {
  state.nextMissionSequence = Math.max(
    toPositiveInteger(state.nextMissionSequence, 1),
    toPositiveInteger(missionSequence, 0) + 1,
  );
}

// Keeps state.nextMissionSequence above every mission sequence a stored character
// holds, in its active missions and its history, read as stored.
function raiseNextMissionSequenceAboveCharacter(state, characterState) {
  if (!isPlainObject(characterState)) {
    return;
  }
  const missions = isPlainObject(characterState.missionsByAgentID)
    ? Object.values(characterState.missionsByAgentID)
    : [];
  const history = Array.isArray(characterState.history) ? characterState.history : [];
  for (const record of [...missions, ...history]) {
    if (isPlainObject(record)) {
      raiseNextMissionSequenceAbove(state, record.missionSequence);
    }
  }
}

// On-write normalisation: the invariants every stored character keeps (default
// maps, the record whitelists and keys, history order and cap, chain progress, the
// mission sequence counter above every stored sequence). It also purges expired
// decline timers. It needs nothing that changes while the server runs.
function normalizeCharacterStateOnWrite(state, characterState, characterID) {
  characterState.characterID = characterID;
  if (
    !characterState.missionSelectionCursorByAgentID ||
    typeof characterState.missionSelectionCursorByAgentID !== "object"
  ) {
    characterState.missionSelectionCursorByAgentID = {};
  }
  if (
    !characterState.missionsByAgentID ||
    typeof characterState.missionsByAgentID !== "object"
  ) {
    characterState.missionsByAgentID = {};
  }
  if (
    !characterState.declineTimersByAgentID ||
    typeof characterState.declineTimersByAgentID !== "object"
  ) {
    characterState.declineTimersByAgentID = {};
  }
  if (
    !characterState.completedCareerAgentIDs ||
    typeof characterState.completedCareerAgentIDs !== "object"
  ) {
    characterState.completedCareerAgentIDs = {};
  }
  ensureEpicArcProgress(characterState);
  ensureStorylineProgress(characterState);
  if (!Array.isArray(characterState.history)) {
    characterState.history = [];
  }

  for (const [agentKey, missionRecord] of Object.entries(characterState.missionsByAgentID)) {
    const normalizedMissionRecord = normalizeMissionRecord(
      missionRecord,
      agentKey,
      state.nextMissionSequence,
    );
    if (!normalizedMissionRecord) {
      delete characterState.missionsByAgentID[agentKey];
      continue;
    }
    characterState.missionsByAgentID[String(normalizedMissionRecord.agentID)] =
      normalizedMissionRecord;
    if (String(normalizedMissionRecord.agentID) !== String(agentKey)) {
      delete characterState.missionsByAgentID[agentKey];
    }
    raiseNextMissionSequenceAbove(state, normalizedMissionRecord.missionSequence);
  }

  const now = BigInt(currentFileTimeString());
  for (const [agentKey, replayUntilFileTime] of Object.entries(
    characterState.declineTimersByAgentID,
  )) {
    const normalizedAgentID = toPositiveInteger(agentKey, 0);
    if (!normalizedAgentID || !isDeclineTimerRunning(replayUntilFileTime, now)) {
      delete characterState.declineTimersByAgentID[agentKey];
      continue;
    }
    const normalizedReplayUntilFileTime = normalizeText(replayUntilFileTime, "");
    characterState.declineTimersByAgentID[String(normalizedAgentID)] =
      normalizedReplayUntilFileTime;
    if (String(normalizedAgentID) !== String(agentKey)) {
      delete characterState.declineTimersByAgentID[agentKey];
    }
  }

  for (const [agentKey, completed] of Object.entries(
    characterState.completedCareerAgentIDs,
  )) {
    const normalizedAgentID = toPositiveInteger(agentKey, 0);
    if (!normalizedAgentID || completed !== true) {
      delete characterState.completedCareerAgentIDs[agentKey];
      continue;
    }
    characterState.completedCareerAgentIDs[String(normalizedAgentID)] = true;
    if (String(normalizedAgentID) !== String(agentKey)) {
      delete characterState.completedCareerAgentIDs[agentKey];
    }
  }

  characterState.history = normalizeHistory(characterState.history);
  for (const entry of characterState.history) {
    raiseNextMissionSequenceAbove(state, entry.missionSequence);
  }
  careerAgentMissions.reconcileChainProgress(characterState, getAgentByID);
  characterState.lastOfferedMissionIDByAgentID = normalizeLastOfferedMissionIDMap(
    characterState.lastOfferedMissionIDByAgentID,
    new Set(),
  );
  characterState.history = characterState.history.slice(0, 128);

  return characterState;
}

// The startup repair of one stored character: the startup repairs, then the on-write
// normalisation. Returns what repairCharacterStateForStartup returns.
function reconcileStoredCharacter(state, characterState, characterID) {
  const repair = repairCharacterStateForStartup(state, characterState, characterID);
  normalizeCharacterStateOnWrite(state, characterState, characterID);
  return repair;
}

// A detached copy of the whole table with the root defaults filled in. It repairs no
// character and writes nothing: the startup reconcile repairs saved characters, and
// every mutation normalises the character it changes.
function readDetachedState() {
  const result = repo.read(MISSION_RUNTIME_TABLE, "/");
  const state =
    result.success && isPlainObject(result.data)
      ? cloneValue(result.data)
      : createDefaultState();
  if (toPositiveInteger(state.version, 0) !== 1) {
    state.version = 1;
  }
  if (toPositiveInteger(state.nextMissionSequence, 0) <= 0) {
    state.nextMissionSequence = 1;
  }
  if (!isPlainObject(state.charactersByID)) {
    state.charactersByID = {};
  }
  return state;
}

// The error a refused game store write or remove reports.
function writeErrorMessage(writeResult) {
  return (writeResult && writeResult.errorMsg) || "WRITE_FAILED";
}

function persistState(state) {
  return repo.write(MISSION_RUNTIME_TABLE, "/", state);
}

// The whole table. For startup and settlement recovery only: those passes run once
// and need every character. Every other reader uses getCharacterStateSnapshot.
function getStateSnapshot() {
  const state = readDetachedState();
  for (const characterState of Object.values(state.charactersByID)) {
    dropEndedDeclineTimers(characterState);
  }
  return state;
}

// "<characterID>:<missionSequence>" for every mission a character holds. Read in place,
// without a copy of the table. Null when the table could not be read, so that a caller which
// removes what no mission names does not take a failed read for a table without missions.
function listStoredMissionOperationIDs() {
  const result = repo.read(MISSION_RUNTIME_TABLE, "/");
  if (!result || result.success !== true) {
    return result && result.errorMsg === "ENTRY_NOT_FOUND" ? [] : null;
  }
  if (!result.data || typeof result.data !== "object") {
    return null;
  }
  const operationIDs = [];
  for (const [characterID, character] of Object.entries(result.data.charactersByID || {})) {
    for (const mission of Object.values((character && character.missionsByAgentID) || {})) {
      const missionSequence = toPositiveInteger(mission && mission.missionSequence, 0);
      if (missionSequence > 0) {
        operationIDs.push(`${characterID}:${missionSequence}`);
      }
    }
  }
  return operationIDs;
}

// Reads one stored path of one character from the game store, without repair and
// without writing. The game store hands back its cached object, so callers clone
// what they return.
function readCharacterPath(normalizedCharacterID, subPath = "") {
  const result = repo.read(
    MISSION_RUNTIME_TABLE,
    `/charactersByID/${normalizedCharacterID}${subPath}`,
  );
  return result && result.success ? result.data : undefined;
}

// A copy of a stored character's state, or the default state when none is stored.
function cloneStoredCharacterOrDefault(stored, normalizedCharacterID) {
  return isPlainObject(stored)
    ? cloneValue(stored)
    : createDefaultCharacterState(normalizedCharacterID);
}

// One character's mission state. A character with no stored state reads as the
// default state, which is not stored. Decline timers that have ended are left out.
function getCharacterStateSnapshot(characterID) {
  const normalizedCharacterID = toPositiveInteger(characterID, 0);
  if (!normalizedCharacterID) {
    return null;
  }
  return dropEndedDeclineTimers(cloneStoredCharacterOrDefault(
    readCharacterPath(normalizedCharacterID),
    normalizedCharacterID,
  ));
}

// One character's mission with one agent, or null when there is none.
function getMissionRecordSnapshot(characterID, agentID) {
  const normalizedCharacterID = toPositiveInteger(characterID, 0);
  const normalizedAgentID = toPositiveInteger(agentID, 0);
  if (!normalizedCharacterID || !normalizedAgentID) {
    return null;
  }
  const stored = readCharacterPath(
    normalizedCharacterID,
    `/missionsByAgentID/${normalizedAgentID}`,
  );
  return isPlainObject(stored) ? cloneValue(stored) : null;
}

// The file time until which one agent's decline timer runs for one character, or ""
// when there is none, or null when the character ID is not one. An expired timer
// still stored reads as absent: the next write of that character purges it.
function getDeclineTimerFileTime(characterID, agentID) {
  const normalizedCharacterID = toPositiveInteger(characterID, 0);
  if (!normalizedCharacterID) {
    return null;
  }
  const normalizedAgentID = toPositiveInteger(agentID, 0);
  if (!normalizedAgentID) {
    return "";
  }
  const replayUntilFileTime = readCharacterPath(
    normalizedCharacterID,
    `/declineTimersByAgentID/${normalizedAgentID}`,
  );
  return isDeclineTimerRunning(replayUntilFileTime, BigInt(currentFileTimeString()))
    ? normalizeText(replayUntilFileTime, "")
    : "";
}

// Runs the mutator on a detached copy of the whole table, lets normalizeAfter
// normalise what the mutator changed, and writes the table back. Refused writes must
// not leak completion or career evidence through the gameStore cache by reference.
function commitStateMutation(mutator, normalizeAfter) {
  const state = readDetachedState();
  const result = typeof mutator === "function" ? mutator(state) : state;
  normalizeAfter(state);
  const writeResult = persistState(state);
  if (!writeResult.success) {
    return {
      success: false,
      errorMsg: writeErrorMessage(writeResult),
    };
  }
  return {
    success: true,
    data: cloneValue(result),
  };
}

// Whole-table mutation. For startup and settlement recovery only: every other change
// goes through mutateCharacterState, which saves one character. Every character the
// mutator changes is normalised before the write.
function mutateState(mutator) {
  const storedRead = repo.read(MISSION_RUNTIME_TABLE, "/charactersByID");
  const storedCharacters =
    storedRead.success && isPlainObject(storedRead.data) ? storedRead.data : {};
  return commitStateMutation(mutator, (state) => {
    if (!isPlainObject(state.charactersByID)) {
      return;
    }
    for (const [characterKey, characterState] of Object.entries(state.charactersByID)) {
      const characterID = toPositiveInteger(characterKey, 0);
      if (
        !characterID ||
        String(characterID) !== characterKey ||
        !isPlainObject(characterState) ||
        isDeepStrictEqual(characterState, storedCharacters[characterKey])
      ) {
        continue;
      }
      normalizeCharacterStateOnWrite(state, characterState, characterID);
    }
  });
}

function writeMissionStatePath(pathArg, value) {
  const writeResult = repo.write(MISSION_RUNTIME_TABLE, pathArg, value);
  if (!writeResult || writeResult.success !== true) {
    throw new Error(writeErrorMessage(writeResult));
  }
}

// The shared mission sequence counter as stored: the next number to hand out.
function readNextMissionSequence() {
  const result = repo.read(MISSION_RUNTIME_TABLE, "/nextMissionSequence");
  return toPositiveInteger(result && result.success ? result.data : 0, 0) || 1;
}

const MISSION_SEQUENCE_WRITE_FAILED = "MISSION_SEQUENCE_WRITE_FAILED";

// Saves the shared mission sequence counter. A counter that cannot be saved throws
// MISSION_SEQUENCE_WRITE_FAILED; inside mutateCharacterState that refuses the whole
// change.
function saveNextMissionSequence(nextMissionSequence) {
  const writeResult = repo.write(
    MISSION_RUNTIME_TABLE,
    "/nextMissionSequence",
    nextMissionSequence,
  );
  if (!writeResult || writeResult.success !== true) {
    const error = new Error(writeErrorMessage(writeResult));
    error.code = MISSION_SEQUENCE_WRITE_FAILED;
    throw error;
  }
}

// Hands out the next mission sequence number, shared by every character, and saves
// the advanced counter before returning it, so a number is never handed out twice,
// even when the change that asked for it is then refused.
function allocateMissionSequence() {
  const missionSequence = readNextMissionSequence();
  saveNextMissionSequence(missionSequence + 1);
  return missionSequence;
}

// Normalises a character for saving, against the stored mission sequence counter,
// and saves the counter when the character holds a sequence at or above it.
function normalizeCharacterAndCounterOnWrite(characterState, normalizedCharacterID) {
  const storedNextMissionSequence = readNextMissionSequence();
  const sequence = { nextMissionSequence: storedNextMissionSequence };
  normalizeCharacterStateOnWrite(sequence, characterState, normalizedCharacterID);
  if (sequence.nextMissionSequence > storedNextMissionSequence) {
    saveNextMissionSequence(sequence.nextMissionSequence);
  }
}

// Mutates one character and saves only that character's path. The mutator receives
// a normalised copy of the stored character (the default state when none is
// stored); a new mission takes its sequence from allocateMissionSequence. The
// character is normalised again after the mutator and stamped with the time of this
// change. Whenever normalising raises the shared counter (a record holding a
// sequence at or above it), the counter's own path is saved too: before the mutator
// runs, so the allocator never hands out a number the character already holds.
function mutateCharacterState(characterID, mutator) {
  const normalizedCharacterID = toPositiveInteger(characterID, 0);
  if (!normalizedCharacterID) {
    return { success: true, data: null };
  }
  const characterState = cloneStoredCharacterOrDefault(
    readCharacterPath(normalizedCharacterID),
    normalizedCharacterID,
  );

  let result;
  try {
    normalizeCharacterAndCounterOnWrite(characterState, normalizedCharacterID);
    characterState.lastUpdatedAtMs = Date.now();
    result = typeof mutator === "function"
      ? mutator(characterState)
      : characterState;
    normalizeCharacterAndCounterOnWrite(characterState, normalizedCharacterID);
  } catch (error) {
    if (error && error.code === MISSION_SEQUENCE_WRITE_FAILED) {
      return { success: false, errorMsg: error.message };
    }
    throw error;
  }
  const writeResult = repo.write(
    MISSION_RUNTIME_TABLE,
    `/charactersByID/${normalizedCharacterID}`,
    characterState,
  );
  if (!writeResult || writeResult.success !== true) {
    return {
      success: false,
      errorMsg: writeErrorMessage(writeResult),
    };
  }
  return {
    success: true,
    data: cloneValue(result),
  };
}

// Removes one character's mission state; a character with none stored is already
// reset.
function resetCharacterState(characterID) {
  const normalizedCharacterID = toPositiveInteger(characterID, 0);
  if (
    !normalizedCharacterID ||
    readCharacterPath(normalizedCharacterID) === undefined
  ) {
    return { success: true, data: true };
  }
  const removeResult = repo.remove(
    MISSION_RUNTIME_TABLE,
    `/charactersByID/${normalizedCharacterID}`,
  );
  if (!removeResult || removeResult.success !== true) {
    return {
      success: false,
      errorMsg: writeErrorMessage(removeResult),
    };
  }
  return { success: true, data: true };
}

// Runs once at startup, before anything reads mission state: applies the startup
// repairs and the on-write normalisation to every stored character, and writes only
// the characters (and root fields) that change. A character that fails is left as
// stored and reported; the rest are still repaired. Returns a summary for the caller
// to log.
function reconcileSavedMissionState() {
  const summary = {
    charactersChecked: 0,
    charactersRepaired: 0,
    retiredRecordsRemoved: 0,
    failedCharacters: [],
  };
  const readResult = repo.read(MISSION_RUNTIME_TABLE, "/");
  const root =
    readResult.success && readResult.data && typeof readResult.data === "object"
      ? readResult.data
      : null;
  if (!root) {
    writeMissionStatePath("/", createDefaultState());
    return summary;
  }

  if (toPositiveInteger(root.version, 0) !== 1) {
    writeMissionStatePath("/version", 1);
  }
  if (!root.charactersByID || typeof root.charactersByID !== "object") {
    writeMissionStatePath("/charactersByID", {});
  }
  const sequence = {
    nextMissionSequence: toPositiveInteger(root.nextMissionSequence, 0) || 1,
  };

  for (const characterKey of Object.keys(root.charactersByID || {})) {
    const characterID = toPositiveInteger(characterKey, 0);
    if (!characterID || String(characterID) !== characterKey) {
      continue;
    }
    summary.charactersChecked += 1;
    const stored = root.charactersByID[characterKey];
    // Read as stored, so a character whose repair fails still keeps its numbers
    // from being handed out again.
    raiseNextMissionSequenceAboveCharacter(sequence, stored);
    try {
      const characterState = cloneStoredCharacterOrDefault(stored, characterID);
      const { retiredRecordsRemoved } = reconcileStoredCharacter(
        sequence,
        characterState,
        characterID,
      );
      if (isDeepStrictEqual(characterState, stored)) {
        continue;
      }
      writeMissionStatePath(`/charactersByID/${characterKey}`, characterState);
      summary.charactersRepaired += 1;
      summary.retiredRecordsRemoved += retiredRecordsRemoved;
    } catch (error) {
      summary.failedCharacters.push({
        characterID,
        error: error && error.message ? error.message : String(error),
      });
    }
  }

  if (sequence.nextMissionSequence !== root.nextMissionSequence) {
    saveNextMissionSequence(sequence.nextMissionSequence);
  }
  return summary;
}

function recordEpicArcMissionStatus(characterState, statusRecord = {}, options = {}) {
  const source =
    statusRecord && typeof statusRecord === "object" && !Array.isArray(statusRecord)
      ? statusRecord
      : {};
  const epicArcProgress = ensureEpicArcProgress(characterState);
  const epicArcID = toPositiveInteger(source.epicArcID, 0);
  const missionID = normalizeMissionContentID(source.missionID, null);
  if (!epicArcProgress || !epicArcID || missionID === null) {
    return {
      recorded: false,
      reason: "invalid-epic-arc-status",
    };
  }

  const arcKey = String(epicArcID);
  const missionKey = String(missionID);
  const existingStatus =
    epicArcProgress.missionStatusByArcID[arcKey] &&
    epicArcProgress.missionStatusByArcID[arcKey][missionKey];
  const statusSource = {
    ...(existingStatus || {}),
    ...source,
    missionID,
    lastUpdatedAtMs: toFiniteNumber(options.nowMs, Date.now()),
  };
  const normalizedStatus = isRetiredEpicArcMissionStatus(statusSource, missionID)
    ? null
    : normalizeEpicArcStatusRecord(statusSource, missionID);
  if (!normalizedStatus) {
    return {
      recorded: false,
      reason: "retired-mission-record",
    };
  }

  if (!epicArcProgress.missionStatusByArcID[arcKey]) {
    epicArcProgress.missionStatusByArcID[arcKey] = {};
  }
  epicArcProgress.missionStatusByArcID[arcKey][missionKey] = normalizedStatus;
  return {
    recorded: true,
    epicArcID,
    missionID,
    status: cloneValue(normalizedStatus),
  };
}

function recordEpicArcCompletion(characterState, completionRecord = {}, options = {}) {
  const epicArcProgress = ensureEpicArcProgress(characterState);
  const epicArcID = toPositiveInteger(completionRecord.epicArcID, 0);
  if (!epicArcProgress || !epicArcID) {
    return {
      recorded: false,
      reason: "invalid-epic-arc-completion",
    };
  }

  const completedAtFileTime = normalizeText(
    completionRecord.completedAtFileTime,
    currentFileTimeString(),
  );
  const replayUntilFileTime = normalizeText(
    completionRecord.replayUntilFileTime,
    futureFileTimeString(EPIC_ARC_REPLAY_DELAY_MS),
  );
  const completionSource = {
    ...completionRecord,
    epicArcID,
    completedAtFileTime,
    replayUntilFileTime,
    lastUpdatedAtMs: toFiniteNumber(options.nowMs, Date.now()),
  };
  const normalizedCompletion = isRetiredMissionRuntimeRecord(completionSource)
    ? null
    : normalizeEpicArcCompletionRecord(completionSource, epicArcID);
  if (!normalizedCompletion) {
    return {
      recorded: false,
      reason: "retired-mission-record",
    };
  }
  epicArcProgress.completedArcsByID[String(epicArcID)] = normalizedCompletion;
  return {
    recorded: true,
    epicArcID,
    completion: cloneValue(normalizedCompletion),
  };
}

function getEpicArcReplayBlock(characterState, epicArcID, options = {}) {
  const epicArcProgress = ensureEpicArcProgress(characterState);
  const normalizedArcID = toPositiveInteger(epicArcID, 0);
  if (!epicArcProgress || !normalizedArcID) {
    return null;
  }

  const completion = normalizeEpicArcCompletionRecord(
    epicArcProgress.completedArcsByID[String(normalizedArcID)],
    normalizedArcID,
  );
  if (!completion || !completion.replayUntilFileTime) {
    return null;
  }

  let replayUntil;
  let nowFileTime;
  try {
    replayUntil = BigInt(completion.replayUntilFileTime);
    nowFileTime = BigInt(
      normalizeText(options.nowFileTime, currentFileTimeString()),
    );
  } catch (_error) {
    // ignored: an unreadable replay window means no replay (null)
    return null;
  }

  if (replayUntil <= nowFileTime) {
    return null;
  }
  return {
    ...cloneValue(completion),
    remainingFileTimeTicks: (replayUntil - nowFileTime).toString(),
  };
}

module.exports = {
  // One character at a time.
  getCharacterStateSnapshot,
  getMissionRecordSnapshot,
  getDeclineTimerFileTime,
  mutateCharacterState,
  allocateMissionSequence,
  resetCharacterState,
  // Startup and settlement recovery only.
  reconcileSavedMissionState,
  getStateSnapshot,
  listStoredMissionOperationIDs,
  mutateState,
  // Constants and rules callers apply to one character's state.
  OFFER_EXPIRY_MS,
  REPLAY_DELAY_MS,
  STORYLINE_THRESHOLD,
  createDefaultEpicArcProgress,
  currentFileTimeString,
  futureFileTimeString,
  getEpicArcReplayBlock,
  getStorylineCounterKey,
  isRetiredActiveMissionRuntimeRecord,
  isStorylineQualifyingNormalMission,
  markStorylineMilestoneIssued,
  normalizeEpicArcProgress,
  recordEpicArcCompletion,
  recordEpicArcMissionStatus,
  recordStorylineQualifyingCompletion,
  transitionPendingStorylineOffer,
};
