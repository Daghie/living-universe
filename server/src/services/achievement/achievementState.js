"use strict";

const {
  cloneValue,
} = require("../../common/clone");

const { EventEmitter } = require("events");
const path = require("path");

const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const {
  getAchievementById,
  getCategoryById,
  getRewardById,
  getTitleById,
  normalizeUUID,
  peekAchievementById,
  peekAchievementIdsByMethodId,
  peekContributionMethodById,
  peekMilestoneCategories,
} = require("./achievementAuthority");

const TABLE_NAME = "achievements";
const ROOT_VERSION = 1;
const CHECKLIST_ACHIEVEMENT_METHOD_ID = "5f290484-2864-5562-ab89-3e4f89e81464";
const events = new EventEmitter();
const repo = createTableRepository("service:achievement", { strict: true });

// Events follow the owner write. A listener (the gateway's notice publisher) that throws must not turn that
// committed change into an error for the code that reported it, skip the listeners after it, or skip the
// follow-on work of the same recording (the "Complete Achievements" contribution of a completion). Each
// listener runs alone; a failure is logged.
function reportListenerFailure(name, error) {
  try {
    require("../../utils/logger").warn(
      `[Achievement] a listener of "${name}" failed: ${error && error.message || error}`,
    );
  } catch (_) { /* logging must not fail the recording either */ }
}

function emitNotice(name, payload) {
  for (const listener of events.rawListeners(name)) {
    try {
      const outcome = listener.call(events, payload);
      if (outcome && typeof outcome.then === "function") {
        outcome.then(undefined, (error) => reportListenerFailure(name, error));
      }
    } catch (error) {
      reportListenerFailure(name, error);
    }
  }
}

function positiveInteger(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

function nonNegativeInteger(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.trunc(numeric) : fallback;
}

function isEnabled() {
  return String(process.env.ELYSIAN_EVE_NATIVE_ACHIEVEMENTS_ENABLED || "true")
    .trim()
    .toLowerCase() !== "false";
}

function defaultCharacterState(characterID) {
  return {
    version: 1,
    characterID,
    achievementsById: {},
    categoryScoresById: {},
    // Category milestones reached: { [categoryID]: { [milestoneID]: { reachedAtMs } } }.
    categoryMilestonesById: {},
    totalScore: 0,
    unclaimedSourcesByKey: {},
    claimedRewardKeys: {},
    ownedTitleIds: [],
    equippedTitleId: null,
    legacyTracker: {
      completedByAchievementId: {},
      eventCountsByName: {},
      hasEverWarped: false,
    },
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  };
}

function readCheckpoint(pathSuffix) {
  let result;
  try { result = repo.read(TABLE_NAME, pathSuffix); }
  catch (error) { return { success: false, errorMsg: error.message || "ACHIEVEMENT_READ_FAILED" }; }
  if (!result?.success) {
    return ["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"].includes(result?.errorMsg)
      ? { success: true, pathSuffix, exists: false }
      : (result || { success: false, errorMsg: "ACHIEVEMENT_READ_FAILED" });
  }
  // The repository exposes its cached row. Keep an independent actor preimage
  // for rollback and never copy any other character's receipt history.
  return { success: true, pathSuffix, exists: true, data: cloneValue(result.data) };
}

function flushCheckpoint() {
  try { return repo.flushTableSync(TABLE_NAME) || { success: false, errorMsg: "ACHIEVEMENT_FLUSH_FAILED" }; }
  catch (error) { return { success: false, errorMsg: error.message || "ACHIEVEMENT_FLUSH_FAILED" }; }
}

function rollbackCheckpoints(previous, { deferSave = false } = {}) {
  const errors = [];
  for (const checkpoint of [...previous].reverse()) {
    try {
      const result = checkpoint.exists
        ? repo.write(TABLE_NAME, checkpoint.pathSuffix, cloneValue(checkpoint.data), { force: true })
        : repo.remove(TABLE_NAME, checkpoint.pathSuffix);
      if (!result?.success && result?.errorMsg !== "ENTRY_NOT_FOUND") {
        errors.push(result?.errorMsg || "ACHIEVEMENT_ROLLBACK_FAILED");
      }
    } catch (error) { errors.push(error.message || "ACHIEVEMENT_ROLLBACK_FAILED"); }
  }
  // A failed fence may have committed before its acknowledgement was lost.
  // Restore the durable preimage too; an unsuccessful rollback stays ambiguous.
  if (!deferSave) {
    const flushed = flushCheckpoint();
    if (!flushed.success) errors.push(flushed.errorMsg || "ACHIEVEMENT_ROLLBACK_FLUSH_FAILED");
  }
  return { success: errors.length === 0, durable: !deferSave && errors.length === 0, errors };
}

function writeCharacterCheckpoint(previous, next, { deferSave = false } = {}) {
  const version = readCheckpoint("/version");
  if (!version.success) return version;
  const changes = [{ previous, data: next }];
  if (!version.exists || version.data !== ROOT_VERSION) changes.push({ previous: version, data: ROOT_VERSION });
  const touched = [];
  let failure;
  for (const change of changes) {
    touched.push(change.previous);
    try {
      const written = repo.write(TABLE_NAME, change.previous.pathSuffix, change.data);
      if (!written?.success) { failure = written || { success: false, errorMsg: "WRITE_ERROR" }; break; }
    } catch (error) { failure = { success: false, errorMsg: error.message || "WRITE_ERROR" }; break; }
  }
  if (!failure) {
    if (deferSave) return { success: true };
    const flushed = flushCheckpoint();
    if (flushed.success) return { success: true };
    failure = flushed;
  }
  const rollback = rollbackCheckpoints(touched, { deferSave });
  return { ...failure, success: false, rollback, ambiguous: !rollback.success };
}

function normalizeStringList(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value === undefined || value === null ? "" : value).trim())
    .filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
}

function defaultAchievementState() {
  return {
    progressValue: 0,
    checklistValuesByType: {},
    hiddenUniqueValuesByType: {},
    reachedMilestonesById: {},
    completedAtMs: 0,
    updatedAtMs: 0,
  };
}

function normalizeAchievementState(value) {
  const source = value && typeof value === "object" ? value : {};
  const normalizeValueMap = (map) => Object.fromEntries(
    Object.entries(map && typeof map === "object" ? map : {})
      .map(([key, values]) => [String(key), normalizeStringList(values)])
      .filter(([key]) => key),
  );
  return {
    progressValue: nonNegativeInteger(source.progressValue),
    checklistValuesByType: normalizeValueMap(source.checklistValuesByType),
    hiddenUniqueValuesByType: normalizeValueMap(source.hiddenUniqueValuesByType),
    reachedMilestonesById: Object.fromEntries(
      Object.entries(source.reachedMilestonesById || {})
        .map(([id, entry]) => [normalizeUUID(id), {
          reachedAtMs: nonNegativeInteger(entry && entry.reachedAtMs),
          categoryPointsAwarded: nonNegativeInteger(entry && entry.categoryPointsAwarded),
        }])
        .filter(([id]) => id),
    ),
    completedAtMs: nonNegativeInteger(source.completedAtMs),
    updatedAtMs: nonNegativeInteger(source.updatedAtMs),
  };
}

// An achievement is finished once every milestone is reached. The last milestone is the last thing the client
// draws progress against: it reads the progress as min(progress, last target)
// (achievement_system/client/ui/controller/achievement_entry.py), asks the server again when an achievement
// completes, and draws a checklist's items only from the items the achievement names. Nothing about a
// finished achievement moves any more, so the server stops counting it (see recordContribution).
function isFinishedAchievement(achievement, state) {
  const milestones = achievement && Array.isArray(achievement.milestones) ? achievement.milestones : [];
  return milestones.length > 0 && milestones.every((milestone) =>
    Boolean(state.reachedMilestonesById[normalizeUUID(milestone && milestone.id)]));
}

// The unique values (one receipt per kill, outcome or event) exist to count each event once. A finished
// achievement counts no more events, so its receipts are dropped when the record is read or written. Stores
// written before this rule hold lists of tens of thousands of them; they shrink the next time the pilot's
// record is written. The progress, reached milestones, claims and checklist items stay as they were.
function dropFinishedReceipts(achievementsById) {
  for (const [id, state] of Object.entries(achievementsById)) {
    if (Object.keys(state.hiddenUniqueValuesByType).length > 0
      && isFinishedAchievement(peekAchievementById(id), state)) {
      state.hiddenUniqueValuesByType = {};
    }
  }
  return achievementsById;
}

function normalizeCharacterState(value, characterID) {
  const source = value && typeof value === "object" ? value : defaultCharacterState(characterID);
  return {
    ...defaultCharacterState(characterID),
    ...source,
    version: 1,
    characterID,
    achievementsById: dropFinishedReceipts(Object.fromEntries(
      Object.entries(source.achievementsById || {})
        .map(([id, state]) => [normalizeUUID(id), normalizeAchievementState(state)])
        .filter(([id]) => id),
    )),
    categoryScoresById: Object.fromEntries(
      Object.entries(source.categoryScoresById || {})
        .map(([id, score]) => [normalizeUUID(id), nonNegativeInteger(score)])
        .filter(([id]) => id),
    ),
    categoryMilestonesById: Object.fromEntries(
      Object.entries(source.categoryMilestonesById && typeof source.categoryMilestonesById === "object"
        ? source.categoryMilestonesById
        : {})
        .map(([categoryID, byMilestone]) => [normalizeUUID(categoryID), Object.fromEntries(
          Object.entries(byMilestone && typeof byMilestone === "object" ? byMilestone : {})
            .map(([milestoneID, entry]) => [normalizeUUID(milestoneID), {
              reachedAtMs: nonNegativeInteger(entry && entry.reachedAtMs),
            }])
            .filter(([milestoneID]) => milestoneID),
        )])
        .filter(([categoryID, byMilestone]) => categoryID && Object.keys(byMilestone).length > 0),
    ),
    totalScore: nonNegativeInteger(source.totalScore),
    unclaimedSourcesByKey: source.unclaimedSourcesByKey && typeof source.unclaimedSourcesByKey === "object"
      ? cloneValue(source.unclaimedSourcesByKey)
      : {},
    claimedRewardKeys: source.claimedRewardKeys && typeof source.claimedRewardKeys === "object"
      ? cloneValue(source.claimedRewardKeys)
      : {},
    ownedTitleIds: normalizeStringList(source.ownedTitleIds)
      .map(normalizeUUID)
      .filter(Boolean),
    equippedTitleId: normalizeUUID(source.equippedTitleId) || null,
    legacyTracker: {
      completedByAchievementId: Object.fromEntries(
        Object.entries(source.legacyTracker && source.legacyTracker.completedByAchievementId || {})
          .map(([id, value]) => [String(positiveInteger(id)), String(value || "")])
          .filter(([id, value]) => id !== "0" && /^\d+$/.test(value)),
      ),
      eventCountsByName: Object.fromEntries(
        Object.entries(source.legacyTracker && source.legacyTracker.eventCountsByName || {})
          .map(([name, value]) => [String(name || "").trim(), nonNegativeInteger(value)])
          .filter(([name]) => name),
      ),
      hasEverWarped: Boolean(source.legacyTracker && source.legacyTracker.hasEverWarped),
    },
  };
}

function getCharacterState(characterID) {
  const numericCharacterID = positiveInteger(characterID);
  if (!numericCharacterID) {
    return null;
  }
  const checkpoint = readCheckpoint(`/characters/${numericCharacterID}`);
  return checkpoint.success ? normalizeCharacterState(checkpoint.data, numericCharacterID) : null;
}

function updateCharacterState(characterID, updater) {
  const numericCharacterID = positiveInteger(characterID);
  if (!numericCharacterID || typeof updater !== "function") {
    return { success: false, errorMsg: "INVALID_CHARACTER" };
  }
  const previous = readCheckpoint(`/characters/${numericCharacterID}`);
  if (!previous.success) return previous;
  const current = normalizeCharacterState(previous.data, numericCharacterID);
  const updated = updater(cloneValue(current));
  const next = normalizeCharacterState(updated, numericCharacterID);
  next.updatedAtMs = Date.now();
  const result = writeCharacterCheckpoint(previous, next);
  return result && result.success
    ? { success: true, data: cloneValue(next) }
    : (result || { success: false, errorMsg: "WRITE_ERROR" });
}

function getProgressMode(achievement) {
  const method = peekContributionMethodById(
    achievement && achievement.contribution && achievement.contribution.method_id,
  );
  return String(method && method.progress && method.progress.progress_type || "CUMULATIVE").toUpperCase();
}

function getTargetParameter(achievement) {
  const method = peekContributionMethodById(
    achievement && achievement.contribution && achievement.contribution.method_id,
  );
  return String(method && method.progress && method.progress.target_parameter || "").trim();
}

function getProgressCount(achievement, state) {
  const mode = getProgressMode(achievement);
  if (mode === "SET" || mode === "CHECKLIST") {
    const parameter = getTargetParameter(achievement);
    return normalizeStringList(state.checklistValuesByType[parameter]).length;
  }
  return nonNegativeInteger(state.progressValue);
}

// The native definition asset uses an int64 extension for targets that do not
// fit the legacy 32-bit field.  Keep the full target for server-side reward
// eligibility; the client reads the matching int64 from the binary asset.
function getMilestoneTarget(milestone) {
  const rawTarget = milestone && milestone.raw_cumulated_target;
  const numericRawTarget = Number(rawTarget);
  if (
    rawTarget !== undefined &&
    rawTarget !== null &&
    String(rawTarget).trim() !== "" &&
    Number.isSafeInteger(numericRawTarget) &&
    numericRawTarget >= 0
  ) {
    return numericRawTarget;
  }
  return nonNegativeInteger(milestone && milestone.cumulated_target);
}

function isAvailable(achievement, nowMs) {
  if (!achievement || achievement.archived === true) {
    return false;
  }
  const release = nonNegativeInteger(achievement.release_date_unix_ms);
  const expiry = nonNegativeInteger(achievement.expiration_date_unix_ms);
  return (!release || nowMs >= release) && (!expiry || nowMs <= expiry);
}

function normalizeValueMap(value) {
  return Object.fromEntries(Object.entries(value && typeof value === "object" ? value : {})
    .map(([key, entries]) => [String(key).trim(), normalizeStringList(entries)])
    .filter(([key, entries]) => key && entries.length > 0));
}

// An event can name values by the method's parameter key (valuesByKey[key][valueType]). The 24.02
// catalogue needs that: Destroy Non-Capsuleers has both "npc_type" (the victim's ship type) and
// "ship_type_piloted" (the killer's ship type or class), and both take the value type ship_type.
// A parameter with no values under its own key falls back to the values of the matcher's value type.
// The definition's matcher objects are cached and never change, so each one's value set is built once.
const expectedValuesByMatcher = new WeakMap();
function expectedMatcherValues(matcher) {
  if (!matcher || typeof matcher !== "object") {
    return new Set();
  }
  let expected = expectedValuesByMatcher.get(matcher);
  if (!expected) {
    expected = new Set(normalizeStringList(matcher.values));
    expectedValuesByMatcher.set(matcher, expected);
  }
  return expected;
}

function matcherMatches(valuesByType, matcher, valuesByKeyForParameter = null) {
  const valueType = String(matcher && matcher.value_type || "").trim();
  const values = (valuesByKeyForParameter && valuesByKeyForParameter[valueType]) || valuesByType[valueType] || [];
  const expected = expectedMatcherValues(matcher);
  return values.some((value) => expected.has(value));
}

function normalizeValuesByKey(value) {
  return Object.fromEntries(Object.entries(value && typeof value === "object" ? value : {})
    .map(([key, byType]) => [String(key).trim(), normalizeValueMap(byType)])
    .filter(([key]) => key));
}

function contributionMatches(achievement, valuesByType, valuesByKey = {}) {
  const parameters = Array.isArray(achievement && achievement.contribution && achievement.contribution.parameters)
    ? achievement.contribution.parameters
    : [];
  return parameters.every((parameter) => {
    const matchers = Array.isArray(parameter && parameter.matchers) ? parameter.matchers : [];
    const keyed = valuesByKey[String(parameter && parameter.key || "").trim()] || null;
    return matchers.length === 0 || matchers.some((matcher) => matcherMatches(valuesByType, matcher, keyed));
  });
}

function sourceKey(sourceKind, sourceID, milestoneID) {
  return `${sourceKind}:${normalizeUUID(sourceID)}:${normalizeUUID(milestoneID)}`;
}

function rewardKey(sourceKind, sourceID, milestoneID, rewardID) {
  return `${sourceKey(sourceKind, sourceID, milestoneID)}:${normalizeUUID(rewardID)}`;
}

// sourceKind is "achievement" or "category": the client reads both kinds from the unclaimed reward list
// (GetUnclaimedResponse.Reward.achievement_source / category_source) and claims them by the same source.
function enqueueMilestoneRewards(characterState, sourceKind, sourceID, milestone, nowMs) {
  const key = sourceKey(sourceKind, sourceID, milestone && milestone.id);
  const entry = characterState.unclaimedSourcesByKey[key] || {
    sourceKind,
    sourceID: normalizeUUID(sourceID),
    milestoneID: normalizeUUID(milestone && milestone.id),
    rewardIds: [],
    createdAtMs: nowMs,
  };
  for (const reward of Array.isArray(milestone && milestone.rewards) ? milestone.rewards : []) {
    const rewardID = normalizeUUID(reward && reward.id);
    if (rewardID && !characterState.claimedRewardKeys[rewardKey(sourceKind, sourceID, milestone.id, rewardID)]) {
      entry.rewardIds.push(rewardID);
    }
  }
  entry.rewardIds = normalizeStringList(entry.rewardIds);
  if (entry.rewardIds.length > 0) {
    characterState.unclaimedSourcesByKey[key] = entry;
  }
}

function applyMilestones(characterState, achievement, state, nowMs, newlyReached) {
  for (const milestone of Array.isArray(achievement.milestones) ? achievement.milestones : []) {
    const milestoneID = normalizeUUID(milestone && milestone.id);
    if (!milestoneID || state.reachedMilestonesById[milestoneID]) {
      continue;
    }
    if (getProgressCount(achievement, state) < getMilestoneTarget(milestone)) {
      continue;
    }
    const categoryPoints = nonNegativeInteger(milestone && milestone.category_points);
    state.reachedMilestonesById[milestoneID] = {
      reachedAtMs: nowMs,
      categoryPointsAwarded: categoryPoints,
    };
    for (const categoryID of Array.isArray(achievement.category_path_ids) ? achievement.category_path_ids : []) {
      const normalizedCategoryID = normalizeUUID(categoryID);
      if (!normalizedCategoryID) {
        continue;
      }
      characterState.categoryScoresById[normalizedCategoryID] = nonNegativeInteger(
        characterState.categoryScoresById[normalizedCategoryID],
      ) + categoryPoints;
    }
    characterState.totalScore += categoryPoints;
    enqueueMilestoneRewards(characterState, "achievement", achievement.id, milestone, nowMs);
    newlyReached.push(milestoneID);
  }
}

// When a category milestone was reached, worked out from the achievement milestones the character holds:
// the moment their points first add up to the target. Used when a milestone is found after the fact
// (characters whose progress predates category milestones); without a usable history it is nowMs.
function reconstructCategoryMilestoneReachedAtMs(characterState, categoryID, target, nowMs) {
  const earned = [];
  for (const [id, entry] of Object.entries(characterState.achievementsById)) {
    const definition = getAchievementById(id);
    if (!(Array.isArray(definition && definition.category_path_ids) ? definition.category_path_ids : [])
      .some((pathID) => normalizeUUID(pathID) === categoryID)) {
      continue;
    }
    for (const reached of Object.values(normalizeAchievementState(entry).reachedMilestonesById)) {
      earned.push([reached.reachedAtMs, reached.categoryPointsAwarded]);
    }
  }
  earned.sort((left, right) => left[0] - right[0]);
  let total = 0;
  for (const [reachedAtMs, points] of earned) {
    total += points;
    if (total >= target) {
      return reachedAtMs > 0 ? reachedAtMs : nowMs;
    }
  }
  return nowMs;
}

// A category milestone is reached once the category's score (the category points of the achievement
// milestones reached under it, summed up the category path; see applyMilestones) is at least the
// milestone's target. The client reads it that way: its Career Overview draws a milestone as reached
// from the reached list the server sends, and sorts the milestones by target
// (category/attributes.py _sort_milestones). The score is never capped here, because the client caps
// what it draws (category.py get_progress_and_target_values takes min(score, target)).
// Reaching one queues the milestone's rewards as an unclaimed source of kind "category". Rewards already
// claimed from the source are never queued again, as for achievement milestones.
function applyCategoryMilestones(characterState, nowMs, reachedOut, options = {}) {
  for (const category of peekMilestoneCategories()) {
    const categoryID = normalizeUUID(category.id);
    const score = nonNegativeInteger(characterState.categoryScoresById[categoryID]);
    const milestones = [...category.milestones]
      .sort((left, right) => nonNegativeInteger(left.cumulated_target) - nonNegativeInteger(right.cumulated_target));
    for (const milestone of milestones) {
      const milestoneID = normalizeUUID(milestone && milestone.id);
      const target = nonNegativeInteger(milestone && milestone.cumulated_target);
      const held = characterState.categoryMilestonesById[categoryID];
      if (!milestoneID || (held && held[milestoneID]) || score < target) {
        continue;
      }
      const reachedAtMs = options.reconstruct
        ? reconstructCategoryMilestoneReachedAtMs(characterState, categoryID, target, nowMs)
        : nowMs;
      characterState.categoryMilestonesById[categoryID] = {
        ...(held || {}),
        [milestoneID]: { reachedAtMs },
      };
      enqueueMilestoneRewards(characterState, "category", categoryID, milestone, reachedAtMs);
      reachedOut.push({ categoryID, milestoneID });
    }
  }
}

function emitCategoryMilestonesReached(characterID, reachedList) {
  for (const entry of reachedList) {
    emitNotice("category-milestone-reached", {
      characterID,
      categoryID: entry.categoryID,
      milestoneID: entry.milestoneID,
    });
  }
}

// Finds category milestones the character has already earned but that were never recorded: the score of
// a character whose progress predates category milestones is already high enough. Every read of category
// state or of the unclaimed reward list runs it first. It works the change out on a copy and writes only
// when a milestone is found, so a character with nothing to find costs one read.
function reconcileCategoryMilestones(characterID) {
  const numericCharacterID = positiveInteger(characterID);
  if (!numericCharacterID || !isEnabled()) {
    return { success: true, data: { changed: false, reached: [] } };
  }
  reconcileCompletionChecklists(numericCharacterID);
  const current = getCharacterState(numericCharacterID);
  if (!current) {
    return { success: true, data: { changed: false, reached: [] } };
  }
  const nowMs = Date.now();
  const probe = [];
  applyCategoryMilestones(cloneValue(current), nowMs, probe, { reconstruct: true });
  if (probe.length === 0) {
    return { success: true, data: { changed: false, reached: [] } };
  }
  const reached = [];
  const result = updateCharacterState(numericCharacterID, (characterState) => {
    applyCategoryMilestones(characterState, nowMs, reached, { reconstruct: true });
    return characterState;
  });
  if (!result.success) {
    return result;
  }
  emitCategoryMilestonesReached(numericCharacterID, reached);
  return { success: true, data: { changed: reached.length > 0, reached } };
}

// "Complete Achievements" checklists are fed when an achievement completes (see recordContribution). A
// completion that happened while a checklist naming it was not available (the checklist is released later, as
// Head of the Class was, or the pilot's progress predates the catalogue) never reached it, and no later event
// would add it. This finds those completions in the pilot's own state and records them as the completion
// would have. It writes nothing when no checklist is missing a completed achievement.
function reconcileCompletionChecklists(characterID) {
  const numericCharacterID = positiveInteger(characterID);
  if (!numericCharacterID || !isEnabled()) {
    return;
  }
  const checklistIDs = peekAchievementIdsByMethodId(CHECKLIST_ACHIEVEMENT_METHOD_ID);
  const state = checklistIDs.length > 0 ? getCharacterState(numericCharacterID) : null;
  if (!state) {
    return;
  }
  const completed = new Set(Object.entries(state.achievementsById)
    .filter(([, entry]) => entry.completedAtMs > 0)
    .map(([id]) => id));
  if (completed.size === 0) {
    return;
  }
  const nowMs = Date.now();
  const missing = new Set();
  for (const checklistID of checklistIDs) {
    const checklist = peekAchievementById(checklistID);
    if (!isAvailable(checklist, nowMs)
      || (state.achievementsById[checklist.id] && isFinishedAchievement(checklist, state.achievementsById[checklist.id]))) {
      continue;
    }
    const parameter = getTargetParameter(checklist);
    const held = new Set(state.achievementsById[checklist.id]
      && state.achievementsById[checklist.id].checklistValuesByType[parameter] || []);
    for (const contributionParameter of checklist.contribution.parameters || []) {
      for (const matcher of contributionParameter.matchers || []) {
        for (const id of expectedMatcherValues(matcher)) {
          if (matcher.value_type === parameter && completed.has(id) && !held.has(id)) {
            missing.add(id);
          }
        }
      }
    }
  }
  // One completion per record: a checklist stores every value of a record, so a batch would also store
  // the ones this checklist does not name.
  for (const achievementID of missing) {
    recordContribution(numericCharacterID, CHECKLIST_ACHIEVEMENT_METHOD_ID, {
      delta: 1,
      valuesByType: { achievement: [achievementID] },
      nowMs,
    });
  }
}

function completeIfReady(achievement, state, nowMs) {
  if (!state.completedAtMs && isFinishedAchievement(achievement, state)) {
    state.completedAtMs = nowMs;
    return true;
  }
  return false;
}

// A player corporation's synthetic member, acting through a stand-in session
// (services/_shared/syntheticPilotStandIn), is answered for here.
let syntheticPilotStandIn = null;
function standIn() {
  if (!syntheticPilotStandIn) syntheticPilotStandIn = require("../_shared/syntheticPilotStandIn");
  return syntheticPilotStandIn;
}

function recordContribution(characterID, methodID, contribution = {}) {
  // A served synthetic member has no character record for the progress to sync onto.
  if (standIn().skipsCharacterRecordWrite(characterID, "achievementState.recordContribution")) {
    return { success: true, data: { changed: false, notices: [], skipped: "synthetic-pilot" } };
  }
  const numericCharacterID = positiveInteger(characterID);
  const normalizedMethodID = normalizeUUID(methodID);
  if (!numericCharacterID || !normalizedMethodID || !isEnabled()) {
    return { success: true, data: { changed: false } };
  }
  const candidates = peekAchievementIdsByMethodId(normalizedMethodID);
  if (candidates.length === 0) {
    return { success: true, data: { changed: false } };
  }
  const valuesByType = normalizeValueMap(contribution.valuesByType);
  const valuesByKey = normalizeValuesByKey(contribution.valuesByKey);
  const delta = nonNegativeInteger(contribution.delta);
  const uniqueValueType = String(contribution.uniqueValueType || "").trim();
  const nowMs = nonNegativeInteger(contribution.nowMs, Date.now()) || Date.now();
  const deferSave = contribution.deferSave === true;
  // The change is worked out in apply(); notices collects what a pass changed.
  const apply = (characterState, notices, categoryReached = []) => {
    for (const achievementID of candidates) {
      const achievement = peekAchievementById(achievementID);
      if (!isAvailable(achievement, nowMs) || !contributionMatches(achievement, valuesByType, valuesByKey)) {
        continue;
      }
      const held = characterState.achievementsById[achievement.id];
      // A finished achievement counts nothing more: not the progress, not the unique values (one receipt per
      // event), not a checklist's values. The client caps what it draws at the last milestone's target.
      if (held && isFinishedAchievement(achievement, held)) {
        continue;
      }
      const state = normalizeAchievementState(held || defaultAchievementState());
      const before = getProgressCount(achievement, state);
      const mode = getProgressMode(achievement);
      if (mode === "SET" || mode === "CHECKLIST") {
        const parameter = getTargetParameter(achievement);
        const values = valuesByType[parameter] || [];
        state.checklistValuesByType[parameter] = normalizeStringList([
          ...(state.checklistValuesByType[parameter] || []),
          ...values,
        ]);
      } else if (delta > 0) {
        if (uniqueValueType) {
          const priorValues = state.hiddenUniqueValuesByType[uniqueValueType] || [];
          const nextValues = normalizeStringList([
            ...priorValues,
            ...(valuesByType[uniqueValueType] || []),
          ]);
          const addedCount = nextValues.length - priorValues.length;
          if (addedCount <= 0) {
            continue;
          }
          state.hiddenUniqueValuesByType[uniqueValueType] = nextValues;
          state.progressValue += delta * addedCount;
        } else {
          state.progressValue += delta;
        }
      }
      const after = getProgressCount(achievement, state);
      if (after === before) {
        continue;
      }
      const reached = [];
      applyMilestones(characterState, achievement, state, nowMs, reached);
      const completed = completeIfReady(achievement, state, nowMs);
      state.updatedAtMs = nowMs;
      characterState.achievementsById[achievement.id] = state;
      notices.push({
        achievementID: achievement.id,
        progressValue: state.progressValue,
        checklistValuesByType: cloneValue(state.checklistValuesByType),
        reached,
        completed,
      });
    }
    if (notices.length > 0) {
      applyCategoryMilestones(characterState, nowMs, categoryReached);
    }
    return characterState;
  };
  const previous = readCheckpoint(`/characters/${numericCharacterID}`);
  if (!previous.success) return previous;
  const notices = [];
  const categoryReached = [];
  const current = normalizeCharacterState(previous.data, numericCharacterID);
  apply(current, notices, categoryReached);
  if (notices.length === 0) {
    return { success: true, data: { changed: false, notices } };
  }
  const next = normalizeCharacterState(current, numericCharacterID);
  next.updatedAtMs = Date.now();
  const result = writeCharacterCheckpoint(previous, next, { deferSave });
  if (!result.success) return result;
  const progressedCategories = new Set();
  for (const notice of notices) {
    if (notice.reached.length > 0) {
      for (const id of getAchievementById(notice.achievementID).category_path_ids || []) {
        progressedCategories.add(normalizeUUID(id));
      }
    }
  }
  // Publish the committed scores before completion propagation can earn an
  // additional checklist milestone in the same category.
  for (const categoryID of progressedCategories) {
    emitNotice("category-progressed", {
      characterID: numericCharacterID,
      categoryID,
      score: nonNegativeInteger(next.categoryScoresById[categoryID]),
    });
  }
  emitCategoryMilestonesReached(numericCharacterID, categoryReached);
  for (const notice of notices) {
    emitNotice("achievement-progressed", { characterID: numericCharacterID, ...notice, deferSave });
    for (const milestoneID of notice.reached) {
      emitNotice("achievement-milestone-reached", {
        characterID: numericCharacterID,
        achievementID: notice.achievementID,
        milestoneID,
      });
    }
    if (notice.completed) {
      emitNotice("achievement-completed", {
        characterID: numericCharacterID,
        achievementID: notice.achievementID,
      });
      // Completion-checklist achievements consume authoritative completion
      // transitions, never client-reported progress.  Their SET/CHECKLIST
      // storage makes repeated delivery harmless.
      recordContribution(numericCharacterID, CHECKLIST_ACHIEVEMENT_METHOD_ID, {
        delta: 1,
        valuesByType: { achievement: [notice.achievementID] },
        nowMs,
        deferSave,
      });
    }
  }
  return { success: true, data: { changed: notices.length > 0, notices } };
}

// True when a contribution with these values would count toward this achievement (the same matching
// recordContribution uses). The career save upgrade uses it to fill the mission set achievements.
function achievementAcceptsValues(achievementID, valuesByType = {}, valuesByKey = {}) {
  const achievement = peekAchievementById(normalizeUUID(achievementID));
  return Boolean(achievement) &&
    contributionMatches(achievement, normalizeValueMap(valuesByType), normalizeValuesByKey(valuesByKey));
}

function findImportedMilestone(sourceKind, sourceID, milestoneID) {
  const id = normalizeUUID(sourceID), wanted = normalizeUUID(milestoneID);
  const source = sourceKind === "achievement" ? peekAchievementById(id)
    : sourceKind === "category" ? peekMilestoneCategories().find((category) => normalizeUUID(category.id) === id)
      : null;
  return (source && Array.isArray(source.milestones) ? source.milestones : [])
    .find((milestone) => normalizeUUID(milestone && milestone.id) === wanted) || null;
}

// The one-time import of the retired 24.01 AIR career goals into the 24.02 Career Program achievements, run by
// the offline save upgrade (gameStore/careerSaveRetirement.js) on a saved achievements value. It returns the new
// value, or null when the import changes nothing, and changes nothing else:
//   plan.claimedMilestones       milestones whose career reward was already paid; their rewards are marked
//                                claimed first, so reaching the milestone never offers them again
//   plan.progressByAchievementID a counting achievement's progress is raised to at least this value
//   plan.valuesByAchievementID   a set achievement gains these values ({ parameter: [values] })
// Milestones, category points, category milestones and completion follow, as for a live contribution.
function importCareerProgram(value, characterID, plan = {}, nowMs = Date.now()) {
  const state = normalizeCharacterState(cloneValue(value), positiveInteger(characterID));
  const before = JSON.stringify(state);
  for (const { sourceKind, sourceID, milestoneID } of plan.claimedMilestones || []) {
    const milestone = findImportedMilestone(sourceKind, sourceID, milestoneID);
    if (!milestone) continue;
    for (const reward of Array.isArray(milestone.rewards) ? milestone.rewards : []) {
      const rewardID = normalizeUUID(reward && reward.id);
      const key = rewardID && rewardKey(sourceKind, sourceID, milestone.id, rewardID);
      if (key && !state.claimedRewardKeys[key]) state.claimedRewardKeys[key] = { claimedAtMs: nowMs };
    }
    // A milestone reached before the import may already list these rewards as unclaimed.
    const pendingKey = sourceKey(sourceKind, sourceID, milestone.id);
    const pending = state.unclaimedSourcesByKey[pendingKey];
    if (pending) {
      pending.rewardIds = normalizeStringList(pending.rewardIds).filter((rewardID) =>
        !state.claimedRewardKeys[rewardKey(sourceKind, sourceID, milestone.id, rewardID)]);
      if (pending.rewardIds.length === 0) delete state.unclaimedSourcesByKey[pendingKey];
    }
  }
  const touched = new Map();
  const touch = (achievementID) => {
    const achievement = peekAchievementById(normalizeUUID(achievementID));
    if (!achievement || !isAvailable(achievement, nowMs)) return null;
    const held = state.achievementsById[achievement.id];
    if (held && isFinishedAchievement(achievement, held)) return null;
    const entry = normalizeAchievementState(held || defaultAchievementState());
    state.achievementsById[achievement.id] = entry;
    if (!touched.has(achievement.id)) touched.set(achievement.id, { achievement, held, was: JSON.stringify(entry) });
    return { achievement, entry };
  };
  for (const [achievementID, progress] of Object.entries(plan.progressByAchievementID || {})) {
    const target = touch(achievementID);
    if (!target || ["SET", "CHECKLIST"].includes(getProgressMode(target.achievement))) continue;
    target.entry.progressValue = Math.max(target.entry.progressValue, nonNegativeInteger(progress));
  }
  for (const [achievementID, valuesByType] of Object.entries(plan.valuesByAchievementID || {})) {
    const target = touch(achievementID);
    if (!target || !["SET", "CHECKLIST"].includes(getProgressMode(target.achievement))) continue;
    const parameter = getTargetParameter(target.achievement);
    target.entry.checklistValuesByType[parameter] = normalizeStringList([
      ...(target.entry.checklistValuesByType[parameter] || []),
      ...normalizeStringList(valuesByType && valuesByType[parameter]),
    ]);
  }
  for (const [achievementID, { achievement, held, was }] of touched) {
    const entry = state.achievementsById[achievementID];
    applyMilestones(state, achievement, entry, nowMs, []);
    completeIfReady(achievement, entry, nowMs);
    if (JSON.stringify(entry) !== was) entry.updatedAtMs = nowMs;
    else if (held) state.achievementsById[achievementID] = held;
    else delete state.achievementsById[achievementID];
  }
  applyCategoryMilestones(state, nowMs, []);
  if (JSON.stringify(state) === before) return null;
  state.updatedAtMs = nowMs;
  return normalizeCharacterState(state, positiveInteger(characterID));
}

function getAchievementState(characterID, achievementID) {
  const achievement = getAchievementById(achievementID);
  if (achievement) {
    reconcileCompletionChecklists(characterID);
  }
  const state = getCharacterState(characterID);
  if (!achievement || !state) {
    return null;
  }
  const achievementState = normalizeAchievementState(
    state.achievementsById[achievement.id] || defaultAchievementState(),
  );
  return {
    achievementID: achievement.id,
    completedAtMs: achievementState.completedAtMs,
    progressValue: achievementState.progressValue,
    checklistValuesByType: cloneValue(achievementState.checklistValuesByType),
    reachedMilestonesById: cloneValue(achievementState.reachedMilestonesById),
  };
}

function getCategoryState(characterID, categoryID) {
  const category = getCategoryById(categoryID);
  if (!category) {
    return null;
  }
  reconcileCategoryMilestones(characterID);
  const state = getCharacterState(characterID);
  if (!state) {
    return null;
  }
  const reached = state.categoryMilestonesById[category.id] || {};
  return {
    categoryID: category.id,
    score: nonNegativeInteger(state.categoryScoresById[category.id]),
    reachedMilestones: Object.entries(reached)
      .map(([milestoneID, entry]) => ({ milestoneID, reachedAtMs: nonNegativeInteger(entry && entry.reachedAtMs) }))
      .sort((left, right) => left.reachedAtMs - right.reachedAtMs || left.milestoneID.localeCompare(right.milestoneID)),
  };
}

function getCharacterScore(characterID) {
  const state = getCharacterState(characterID);
  return state ? nonNegativeInteger(state.totalScore) : 0;
}

function getUnclaimedRewardSources(characterID) {
  reconcileCategoryMilestones(characterID);
  const state = getCharacterState(characterID);
  if (!state) {
    return [];
  }
  return Object.values(state.unclaimedSourcesByKey)
    .filter((entry) => Array.isArray(entry && entry.rewardIds) && entry.rewardIds.length > 0)
    .sort((left, right) => nonNegativeInteger(left.createdAtMs) - nonNegativeInteger(right.createdAtMs))
    .map(cloneValue);
}

// Category scores and the total are sums of the milestone points of the achievements that remain.
function rebuildScores(state) {
  state.categoryScoresById = {};
  state.totalScore = 0;
  for (const [id, entry] of Object.entries(state.achievementsById)) {
    const definition = getAchievementById(id);
    const normalized = normalizeAchievementState(entry);
    for (const milestone of Object.values(normalized.reachedMilestonesById)) {
      for (const categoryID of Array.isArray(definition && definition.category_path_ids) ? definition.category_path_ids : []) {
        const normalizedCategoryID = normalizeUUID(categoryID);
        state.categoryScoresById[normalizedCategoryID] = nonNegativeInteger(
          state.categoryScoresById[normalizedCategoryID],
        ) + nonNegativeInteger(milestone.categoryPointsAwarded);
      }
      state.totalScore += nonNegativeInteger(milestone.categoryPointsAwarded);
    }
  }
}

function dropUnclaimedSources(state, keyPrefix) {
  for (const key of Object.keys(state.unclaimedSourcesByKey)) {
    if (key.startsWith(keyPrefix)) {
      delete state.unclaimedSourcesByKey[key];
    }
  }
}

// After a QA reset the category scores fall. A category milestone whose score is below its target is no
// longer reached: it leaves the reached list and its unclaimed rewards go. Rewards already claimed stay
// claimed, so reaching the milestone again does not pay them twice.
function pruneCategoryMilestones(state) {
  for (const [categoryID, reachedByMilestone] of Object.entries(state.categoryMilestonesById)) {
    const category = getCategoryById(categoryID);
    const score = nonNegativeInteger(state.categoryScoresById[categoryID]);
    for (const milestoneID of Object.keys(reachedByMilestone)) {
      const milestone = (category && Array.isArray(category.milestones) ? category.milestones : [])
        .find((candidate) => normalizeUUID(candidate && candidate.id) === milestoneID);
      if (!milestone || score < nonNegativeInteger(milestone.cumulated_target)) {
        delete reachedByMilestone[milestoneID];
        dropUnclaimedSources(state, sourceKey("category", categoryID, milestoneID));
      }
    }
    if (Object.keys(reachedByMilestone).length === 0) {
      delete state.categoryMilestonesById[categoryID];
    }
  }
}

function resetAchievement(characterID, achievementID) {
  const achievement = getAchievementById(achievementID);
  if (!achievement) {
    return { success: false, errorMsg: "ACHIEVEMENT_NOT_FOUND" };
  }
  return updateCharacterState(characterID, (state) => {
    delete state.achievementsById[achievement.id];
    dropUnclaimedSources(state, `achievement:${achievement.id}:`);
    rebuildScores(state);
    pruneCategoryMilestones(state);
    return state;
  });
}

// QA reset of a category (24.02 category.api.admin.ResetRequest): every achievement filed under the
// category or below it starts again, and the rewards waiting for the category or those achievements go.
// Rewards already claimed stay claimed, as they do for resetAchievement.
function resetCategory(characterID, categoryID) {
  const category = getCategoryById(categoryID);
  if (!category) {
    return { success: false, errorMsg: "CATEGORY_NOT_FOUND" };
  }
  return updateCharacterState(characterID, (state) => {
    for (const id of Object.keys(state.achievementsById)) {
      const definition = getAchievementById(id);
      const path = Array.isArray(definition && definition.category_path_ids) ? definition.category_path_ids : [];
      if (path.some((pathID) => normalizeUUID(pathID) === category.id)) {
        delete state.achievementsById[id];
        dropUnclaimedSources(state, `achievement:${id}:`);
      }
    }
    dropUnclaimedSources(state, `category:${category.id}:`);
    rebuildScores(state);
    pruneCategoryMilestones(state);
    return state;
  });
}

function resetAll(characterID) {
  const numericCharacterID = positiveInteger(characterID);
  return updateCharacterState(numericCharacterID, () => defaultCharacterState(numericCharacterID));
}

function getOwnedTitles(characterID) {
  const state = getCharacterState(characterID);
  return state ? [...state.ownedTitleIds] : [];
}

function getEquippedTitle(characterID) {
  const state = getCharacterState(characterID);
  return state && state.equippedTitleId ? state.equippedTitleId : null;
}

function grantTitle(characterID, titleID, options = {}) {
  const normalizedTitleID = normalizeUUID(titleID);
  if (!normalizedTitleID || !getTitleById(normalizedTitleID)) {
    return { success: false, errorMsg: "TITLE_NOT_FOUND" };
  }
  let granted = false;
  const result = updateCharacterState(characterID, (state) => {
    granted = !state.ownedTitleIds.includes(normalizedTitleID);
    state.ownedTitleIds = normalizeStringList([...state.ownedTitleIds, normalizedTitleID]);
    return state;
  });
  if (result.success && granted) {
    emitNotice("title-granted", {
      characterID: positiveInteger(characterID),
      titleID: normalizedTitleID,
      reason: String(options.reason || "grant"),
    });
  }
  return result;
}

function revokeTitle(characterID, titleID, options = {}) {
  const normalizedTitleID = normalizeUUID(titleID);
  if (!normalizedTitleID) {
    return { success: false, errorMsg: "TITLE_NOT_FOUND" };
  }
  let revoked = false;
  let unset = false;
  const result = updateCharacterState(characterID, (state) => {
    revoked = state.ownedTitleIds.includes(normalizedTitleID);
    unset = state.equippedTitleId === normalizedTitleID;
    state.ownedTitleIds = state.ownedTitleIds.filter((id) => id !== normalizedTitleID);
    if (unset) {
      state.equippedTitleId = null;
    }
    return state;
  });
  const numericCharacterID = positiveInteger(characterID);
  if (result.success && revoked) {
    emitNotice("title-revoked", {
      characterID: numericCharacterID,
      titleID: normalizedTitleID,
      reason: String(options.reason || "revoke"),
    });
  }
  if (result.success && unset) {
    emitNotice("title-set", { characterID: numericCharacterID, titleID: null });
  }
  return result;
}

function equipTitle(characterID, titleID) {
  const normalizedTitleID = normalizeUUID(titleID);
  if (!normalizedTitleID || !getTitleById(normalizedTitleID)) {
    return { success: false, errorMsg: "TITLE_NOT_FOUND" };
  }
  let owned = false;
  const result = updateCharacterState(characterID, (state) => {
    owned = state.ownedTitleIds.includes(normalizedTitleID);
    if (owned) {
      state.equippedTitleId = normalizedTitleID;
    }
    return state;
  });
  if (!result.success) {
    return result;
  }
  if (!owned) {
    return { success: false, errorMsg: "TITLE_NOT_OWNED" };
  }
  emitNotice("title-set", {
    characterID: positiveInteger(characterID),
    titleID: normalizedTitleID,
  });
  return result;
}

function unequipTitle(characterID) {
  const result = updateCharacterState(characterID, (state) => {
    state.equippedTitleId = null;
    return state;
  });
  if (result.success) {
    emitNotice("title-set", { characterID: positiveInteger(characterID), titleID: null });
  }
  return result;
}

function normalizeTrackerEntries(value, keyNormalizer, valueNormalizer) {
  const entries = value && value.type === "dict" && Array.isArray(value.entries)
    ? value.entries
    : (value && typeof value === "object" && !Array.isArray(value)
      ? Object.entries(value)
      : []);
  return Object.fromEntries(entries
    .map(([key, entry]) => [keyNormalizer(key), valueNormalizer(entry)])
    .filter(([key]) => key));
}

function getLegacyTrackerState(characterID) {
  const state = getCharacterState(characterID);
  return state ? cloneValue(state.legacyTracker) : null;
}

function updateLegacyTracker(characterID, completedDict, eventDict) {
  return updateCharacterState(characterID, (state) => {
    state.legacyTracker.completedByAchievementId = normalizeTrackerEntries(
      completedDict,
      (key) => String(positiveInteger(key) || ""),
      (value) => String(value && value.value !== undefined ? value.value : value || ""),
    );
    state.legacyTracker.eventCountsByName = normalizeTrackerEntries(
      eventDict,
      (key) => String(key || "").trim(),
      (value) => nonNegativeInteger(value && value.value !== undefined ? value.value : value),
    );
    return state;
  });
}

function recordLegacyWarp(characterID) {
  return updateCharacterState(characterID, (state) => {
    state.legacyTracker.hasEverWarped = true;
    return state;
  });
}

function hasEverWarped(characterID) {
  const state = getCharacterState(characterID);
  return Boolean(state && state.legacyTracker && state.legacyTracker.hasEverWarped);
}

function rewardPayload(reward) {
  const kind = String(reward && reward.payload_type || "").trim().toUpperCase();
  if (kind === "ITEM") {
    return {
      kind: "item",
      typeID: positiveInteger(reward.type_id),
      quantity: Math.max(1, nonNegativeInteger(reward.amount, 1)),
    };
  }
  if (kind === "SP") {
    return {
      kind: "skill_points",
      points: positiveInteger(reward.amount),
    };
  }
  // ISK rewards arrive with the 24.02 catalogue (IskReward in the client's reward payloads).
  if (kind === "ISK") {
    return {
      kind: "isk",
      amount: positiveInteger(reward.amount),
    };
  }
  if (kind === "TITLE") {
    return {
      kind: "character_title",
      titleID: normalizeUUID(reward.title_id),
    };
  }
  return null;
}

// options.rewardIds: the rewards the client chose (24.02 ClaimRequest.selected_rewards). Without it every
// unclaimed reward of the source is claimed (all_rewards). A chosen reward that was already claimed from
// this source is REWARD_ALREADY_CLAIMED (the client reads that as a double click and carries on); one
// that this source never offered is INVALID_REWARD_SELECTION.
async function claimRewards(characterID, source, options = {}) {
  const numericCharacterID = positiveInteger(characterID);
  const sourceKind = String(source && source.sourceKind || "").trim();
  const sourceID = normalizeUUID(source && source.sourceID);
  const milestoneID = normalizeUUID(source && source.milestoneID);
  const key = sourceKey(sourceKind, sourceID, milestoneID);
  if (sourceKind === "category") {
    reconcileCategoryMilestones(numericCharacterID);
  }
  const state = getCharacterState(numericCharacterID);
  const entry = state && state.unclaimedSourcesByKey[key];
  const selection = Array.isArray(options && options.rewardIds)
    ? normalizeStringList(options.rewardIds.map(normalizeUUID))
    : null;
  const wasClaimed = (rewardID) => Boolean(
    state && state.claimedRewardKeys[rewardKey(sourceKind, sourceID, milestoneID, rewardID)],
  );
  if (!entry) {
    const sourcePrefix = `${key}:`;
    const everClaimed = state && Object.keys(state.claimedRewardKeys).some((claimKey) => claimKey.startsWith(sourcePrefix));
    return { success: false, errorMsg: everClaimed ? "REWARD_ALREADY_CLAIMED" : "REWARD_SOURCE_NOT_FOUND" };
  }
  let rewardIDsToClaim = normalizeStringList(entry.rewardIds);
  if (selection) {
    if (selection.length === 0) {
      return { success: false, errorMsg: "INVALID_REWARD_SELECTION" };
    }
    const offered = new Set(rewardIDsToClaim);
    const unknown = selection.filter((rewardID) => !offered.has(rewardID) && !wasClaimed(rewardID));
    if (unknown.length > 0) {
      return { success: false, errorMsg: "INVALID_REWARD_SELECTION" };
    }
    rewardIDsToClaim = selection.filter((rewardID) => offered.has(rewardID));
    if (rewardIDsToClaim.length === 0) {
      return { success: false, errorMsg: "REWARD_ALREADY_CLAIMED" };
    }
  }

  const { grantFulfillmentToCharacter } = require(path.join(
    __dirname,
    "../newEdenStore/storeFulfillment",
  ));
  const claimedRewardIDs = [];
  for (const rewardID of rewardIDsToClaim) {
    const claimKey = rewardKey(sourceKind, sourceID, milestoneID, rewardID);
    if (state.claimedRewardKeys[claimKey]) {
      claimedRewardIDs.push(rewardID);
      continue;
    }
    const payload = rewardPayload(getRewardById(rewardID));
    if (!payload || (
      payload.kind !== "character_title" && !payload.typeID && !payload.points && !payload.amount
    )) {
      return { success: false, errorMsg: "UNSUPPORTED_REWARD" };
    }
    const idempotencyKey = `achievement:${numericCharacterID}:${claimKey}`;
    let grantResult;
    if (payload.kind === "character_title") {
      grantResult = grantTitle(numericCharacterID, payload.titleID, { reason: `achievement:${rewardID}` });
    } else if (payload.kind === "isk") {
      // The wallet command's idempotency key makes a retried claim credit once.
      const walletState = require(path.join(__dirname, "../account/walletState"));
      grantResult = await walletState.adjustCharacterBalanceAsync(
        numericCharacterID,
        payload.amount,
        {
          idempotencyKey,
          referenceID: numericCharacterID,
          description: "Achievement reward",
          requireExactCredit: true,
          entryTypeID: walletState.JOURNAL_ENTRY_TYPE.CAREER_PROGRAM_PAYOUT,
        },
        { source: "achievement-reward", commandID: `${idempotencyKey}:isk` },
      );
    } else {
      grantResult = await grantFulfillmentToCharacter(numericCharacterID, payload, 1, {
        idempotencyKey,
        reason: `Achievement reward ${rewardID}`,
      });
    }
    if (!grantResult || grantResult.success !== true) {
      return grantResult || { success: false, errorMsg: "REWARD_GRANT_FAILED" };
    }
    const checkpoint = updateCharacterState(numericCharacterID, (current) => {
      current.claimedRewardKeys[claimKey] = { claimedAtMs: Date.now() };
      const currentEntry = current.unclaimedSourcesByKey[key];
      if (currentEntry) {
        currentEntry.rewardIds = currentEntry.rewardIds.filter((id) => id !== rewardID);
        if (currentEntry.rewardIds.length === 0) {
          delete current.unclaimedSourcesByKey[key];
        }
      }
      return current;
    });
    if (!checkpoint.success) {
      return checkpoint;
    }
    claimedRewardIDs.push(rewardID);
  }
  return { success: true, data: { rewardIDs: claimedRewardIDs } };
}

module.exports = {
  TABLE_NAME,
  events,
  achievementAcceptsValues,
  importCareerProgram,
  getAchievementState,
  getCategoryState,
  getCharacterScore,
  getCharacterState,
  getEquippedTitle,
  getLegacyTrackerState,
  getOwnedTitles,
  getUnclaimedRewardSources,
  grantTitle,
  hasEverWarped,
  isEnabled,
  claimRewards,
  equipTitle,
  reconcileCategoryMilestones,
  recordContribution,
  recordLegacyWarp,
  revokeTitle,
  resetAchievement,
  resetAll,
  resetCategory,
  unequipTitle,
  updateLegacyTracker,
};
