"use strict";

const path = require("path");

const BaseService = require(path.join(__dirname, "../baseService"));
const log = require(path.join(__dirname, "../../utils/logger"));
const {
  buildDict,
  buildList,
} = require(path.join(__dirname, "../_shared/serviceHelpers"));
const {
  getCharacterTutorialSnapshot,
} = require(path.join(__dirname, "../npe/tutorialRuntime"));

const CATEGORY_STATE_LOCKED = 20;
const auditEvents = [];

// What a character who has done nothing yet is told: every operation of the
// categories the client's operation trees hold, each at state 0, each of its
// tasks at state 10 with no progress. The list is Tranquility's 24.02 answer
// (operationsProgressCatalog.json). The 3396210 answer listed five categories and
// 29 operations under category 2126; the 24.02 answer adds category 31 and has
// 305 operations under 2126.
const PROGRESS_CATALOG = require(path.join(__dirname, "./operationsProgressCatalog.json"));
const GOLDEN_LOGIN_CHARACTER_PROGRESS_ENTRIES = Object.entries(PROGRESS_CATALOG.categories)
  .map(([categoryID, operations]) => [
    Number(categoryID),
    operations.map(([operationID, taskIDs]) => [
      operationID,
      0,
      taskIDs.map((taskID) => [taskID, 10, 0]),
    ]),
  ]);

function getCharacterID(session) {
  return Number(
    session &&
      (
        session.characterID ||
        session.charid ||
        session.characterId
      ),
  ) || 0;
}

function cloneArgs(args) {
  return Array.isArray(args) ? args.slice() : [];
}

function cloneProgressValue(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => cloneProgressValue(entry));
  }
  return value;
}

function cloneProgressEntries(entries) {
  return Array.isArray(entries)
    ? entries.map(([categoryID, operations]) => [
        categoryID,
        cloneProgressValue(operations),
      ])
    : [];
}

function normalizeProgressEntries(source, fallbackEntries) {
  if (source && source.type === "dict" && Array.isArray(source.entries)) {
    return cloneProgressEntries(source.entries);
  }
  if (source instanceof Map) {
    return cloneProgressEntries(Array.from(source.entries()));
  }
  if (Array.isArray(source)) {
    return cloneProgressEntries(source);
  }
  if (source && typeof source === "object") {
    return Object.entries(source).map(([key, value]) => [
      Number.isFinite(Number(key)) ? Number(key) : key,
      cloneProgressValue(value),
    ]);
  }
  return cloneProgressEntries(fallbackEntries);
}

function recordAuditEvent(kind, args = [], session = null, kwargs = null) {
  auditEvents.push({
    kind,
    args: cloneArgs(args),
    kwargs: kwargs || null,
    characterID: getCharacterID(session) || null,
    timestamp: Date.now(),
  });
}

function resolveCharacterID(args, session) {
  const directArg = Array.isArray(args) ? Number(args[0]) : NaN;
  if (Number.isFinite(directArg) && Math.trunc(directArg) > 0) {
    return Math.trunc(directArg);
  }
  return Number(session && (session.charid || session.characterID || 0)) || 0;
}

function resolveOperationProgressState(args, session) {
  const characterID = resolveCharacterID(args, session);
  let characterRecord = null;
  if (characterID) {
    const {
      getCharacterRecord,
    } = require(path.join(__dirname, "./characterState"));
    characterRecord = getCharacterRecord(characterID);
  }
  return (
    (session && (session.operationProgress || session.operationsProgress)) ||
    (
      characterRecord &&
      (characterRecord.operationProgress || characterRecord.operationsProgress)
    ) ||
    null
  );
}

class OperationsManagerService extends BaseService {
  constructor() {
    super("operationsManager");
  }

  Handle_can_character_play_the_tutorial(args, session) {
    log.debug("[OperationsManager] can_character_play_the_tutorial called");
    return getCharacterTutorialSnapshot(resolveCharacterID(args, session))
      .operationsAvailable;
  }

  Handle_get_tutorial_state(args, session) {
    return getCharacterTutorialSnapshot(resolveCharacterID(args, session))
      .tutorialState;
  }

  Handle_is_main_tutorial_finished(args, session) {
    return getCharacterTutorialSnapshot(resolveCharacterID(args, session))
      .isMainTutorialFinished;
  }

  Handle_has_skipped_tutorial(args, session) {
    return getCharacterTutorialSnapshot(resolveCharacterID(args, session))
      .hasSkippedTutorial;
  }

  Handle_get_character_progress(args, session) {
    recordAuditEvent("get_character_progress", args, session);
    return buildDict(
      normalizeProgressEntries(
        resolveOperationProgressState(args, session),
        GOLDEN_LOGIN_CHARACTER_PROGRESS_ENTRIES,
      ),
    );
  }

  Handle_get_active_category_id(args, session) {
    return null;
  }

  Handle_start_site(args, session) {
    recordAuditEvent("start_site", args, session);
    return null;
  }
  async afterCallResponse(method, session, context = {}) {
    if (method !== "start_site") return;
    try { await require("../npe/airNpeRuntime").startSite(session, context.args?.[0], context.args?.[1]); }
    catch (error) { log.warn(`[OperationsManager] AIR site start failed: ${error.message}`); }
  }

  Handle_process_client_event(args, session, kwargs) {
    recordAuditEvent("process_client_event", args, session, kwargs);
    return null;
  }

  Handle_activate_operation_in_solar_system(args, session) {
    recordAuditEvent("activate_operation_in_solar_system", args, session);
    return false;
  }

  Handle_block_task(args, session) {
    recordAuditEvent("block_task", args, session);
    return null;
  }

  Handle_complete_category_for_character(args, session) {
    recordAuditEvent("complete_category_for_character", args, session);
    return false;
  }

  Handle_get_category_state(args, session) {
    recordAuditEvent("get_category_state", args, session);
    return CATEGORY_STATE_LOCKED;
  }

  Handle_get_mission_avoidance_systems(args, session) {
    recordAuditEvent("get_mission_avoidance_systems", args, session);
    return buildList([]);
  }

  Handle_get_operations_completed_at_least_once(args, session) {
    recordAuditEvent("get_operations_completed_at_least_once", args, session);
    return buildList([]);
  }

  Handle_is_category_complete(args, session) {
    recordAuditEvent("is_category_complete", args, session);
    return false;
  }

  Handle_skip_task(args, session) {
    recordAuditEvent("skip_task", args, session);
    return false;
  }

  Handle_unblock_task(args, session) {
    recordAuditEvent("unblock_task", args, session);
    return null;
  }

  Handle_cancel_current_treatment_operation(args, session) {
    recordAuditEvent("cancel_current_treatment_operation", args, session);
    return null;
  }
}

OperationsManagerService._testing = {
  getAuditEvents() {
    return auditEvents.slice();
  },
  resetForTests() {
    auditEvents.length = 0;
  },
  constants: {
    CATEGORY_STATE_LOCKED,
  },
  GOLDEN_LOGIN_CHARACTER_PROGRESS_ENTRIES,
};

module.exports = OperationsManagerService;
