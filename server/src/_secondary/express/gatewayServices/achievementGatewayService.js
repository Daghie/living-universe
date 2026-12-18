"use strict";

const path = require("path");

const sessionRegistry = require(path.join(__dirname, "../../../services/chat/sessionRegistry"));
const {
  ROLE_QA,
  normalizeRoleValue,
} = require(path.join(__dirname, "../../../services/account/accountRoleProfiles"));
const {
  buildClientCdnUrl,
} = require(path.join(__dirname, "../../../services/_shared/clientCdnUrl"));
const {
  encodePayload,
  getActiveCharacterID,
  normalizePageRequest,
  timestampFromMs,
  uuidBufferToString,
  uuidStringToBuffer,
} = require("./gatewayServiceHelpers");
const {
  ACHIEVEMENT_CDN_PATH,
  CHARACTER_TITLE_CDN_PATH,
  getAchievementAsset,
  getAchievementAssetMetadata,
  getAchievementById,
  getCharacterTitleAsset,
  getCharacterTitleAssetMetadata,
  getContributionMethodById,
} = require(path.join(__dirname, "../../../services/achievement/achievementAuthority"));
const achievementState = require(path.join(
  __dirname,
  "../../../services/achievement/achievementState",
));
const {
  getAchievementGatewayProtoRoot,
} = require(path.join(__dirname, "../../../services/achievement/achievementGatewayProto"));

const REQUEST_TYPE_ALIASES = Object.freeze({
  "eve_public.achievement.definition.api.cdn.requests_pb2.GetLatestRequest": "eve_public.achievement.definition.api.cdn.GetLatestRequest",
  "eve_public.achievement.reward.api.requests_pb2.GetUnclaimedRequest": "eve_public.achievement.reward.api.GetUnclaimedRequest",
  "eve_public.achievement.reward.api.requests_pb2.ClaimRequest": "eve_public.achievement.reward.api.ClaimRequest",
  "eve_public.achievement.api.requests_pb2.GetRequest": "eve_public.achievement.api.GetRequest",
  "eve_public.achievement.category.api.requests_pb2.GetRequest": "eve_public.achievement.category.api.GetRequest",
  "eve_public.achievement.category.api.admin.requests_pb2.ResetRequest": "eve_public.achievement.category.api.admin.ResetRequest",
  "eve_public.achievement.api.admin.requests_pb2.ResetAllRequest": "eve_public.achievement.api.admin.ResetAllRequest",
  "eve_public.achievement.api.admin.requests_pb2.ResetRequest": "eve_public.achievement.api.admin.ResetRequest",
  "eve_public.achievement.showcase.api.requests_pb2.GetCharacterScoreRequest": "eve_public.achievement.showcase.api.GetCharacterScoreRequest",
  "eve_public.cosmetic.character.title.definition.api.requests_pb2.GetLatestRequest": "eve_public.cosmetic.character.title.definition.api.GetLatestRequest",
  "eve_public.cosmetic.character.title.api.requests_pb2.GetOwnedRequest": "eve_public.cosmetic.character.title.api.GetOwnedRequest",
  "eve_public.cosmetic.character.title.api.requests_pb2.GetEquippedForCharacterRequest": "eve_public.cosmetic.character.title.api.GetEquippedForCharacterRequest",
  "eve_public.cosmetic.character.title.api.requests_pb2.EquipRequest": "eve_public.cosmetic.character.title.api.EquipRequest",
  "eve_public.cosmetic.character.title.api.requests_pb2.UnequipRequest": "eve_public.cosmetic.character.title.api.UnequipRequest",
});

const HANDLED_REQUEST_TYPES = Object.freeze([
  "eve_public.achievement.definition.api.cdn.GetLatestRequest",
  "eve_public.achievement.reward.api.GetUnclaimedRequest",
  "eve_public.achievement.reward.api.ClaimRequest",
  "eve_public.achievement.api.GetRequest",
  "eve_public.achievement.category.api.GetRequest",
  "eve_public.achievement.category.api.admin.ResetRequest",
  "eve_public.achievement.api.admin.ResetAllRequest",
  "eve_public.achievement.api.admin.ResetRequest",
  "eve_public.achievement.showcase.api.GetCharacterScoreRequest",
  "eve_public.cosmetic.character.title.definition.api.GetLatestRequest",
  "eve_public.cosmetic.character.title.api.GetOwnedRequest",
  "eve_public.cosmetic.character.title.api.GetEquippedForCharacterRequest",
  "eve_public.cosmetic.character.title.api.EquipRequest",
  "eve_public.cosmetic.character.title.api.UnequipRequest",
]);

// An unclaimed reward row carries an expiry date in 24.02 (GetUnclaimedResponse.Reward.expiry_date); the
// client reads the field on every row (request_messenger.py get_unclaimed_rewards_request) but nothing it
// shows uses it. The emulator has no reward expiry rule, so every row says "does not expire": the last
// second a 32-bit time can hold. The value TQ sends is a server rule the client does not define.
const REWARD_NO_EXPIRY_SECONDS = 2147483647;

const CLAIM_STATUS_BY_ERROR = Object.freeze({
  REWARD_SOURCE_NOT_FOUND: 404,
  // The client maps 410 to RewardAlreadyClaimedError and treats it as a double click that already worked.
  REWARD_ALREADY_CLAIMED: 410,
  INVALID_REWARD_SELECTION: 400,
});

let noticesInstalled = false;
let noticePublisher = null;

function canonicalRequestType(requestTypeName) {
  return REQUEST_TYPE_ALIASES[requestTypeName] || requestTypeName;
}

function decodePayload(messageType, requestEnvelope) {
  return messageType.decode(Buffer.from(
    requestEnvelope && requestEnvelope.payload && requestEnvelope.payload.value
      ? requestEnvelope.payload.value
      : Buffer.alloc(0),
  ));
}

function ok(responseTypeName, responseType, payload = {}) {
  return {
    statusCode: 200,
    statusMessage: "",
    responseTypeName,
    responsePayloadBuffer: encodePayload(responseType, payload),
  };
}

function error(responseTypeName, statusCode, statusMessage = "") {
  return {
    statusCode,
    statusMessage,
    responseTypeName,
    responsePayloadBuffer: Buffer.alloc(0),
  };
}

function identifier(uuid) {
  return { uuid: uuidStringToBuffer(uuid) };
}

function uuidFromIdentifier(value) {
  return uuidBufferToString(value && value.uuid);
}

function buildChecklist(valuesByType) {
  return {
    values: Object.entries(valuesByType || {})
      .map(([valueType, values]) => ({
        value_type: valueType,
        values: Array.isArray(values) ? values : [],
      }))
      .filter((entry) => entry.value_type && entry.values.length > 0),
  };
}

// Tranquility answers an achievement the pilot has never progressed with 404, and the client reads that as no
// progress (24.02 login recording: 404 for every untouched achievement, 200 only for the few with progress).
function achievementStateIsUntouched(state) {
  return !(state.completedAtMs > 0)
    && !(Number(state.progressValue) > 0)
    && Object.keys(state.reachedMilestonesById || {}).length === 0
    && !Object.values(state.checklistValuesByType || {}).some((values) => Array.isArray(values) && values.length > 0);
}

function buildAchievementPayload(characterID, achievementID) {
  const achievement = getAchievementById(achievementID);
  const state = achievementState.getAchievementState(characterID, achievementID);
  if (!achievement || !state || achievementStateIsUntouched(state)) {
    return null;
  }
  const method = getContributionMethodById(
    achievement.contribution && achievement.contribution.method_id,
  );
  const mode = String(method && method.progress && method.progress.progress_type || "CUMULATIVE").toUpperCase();
  const payload = {
    reached_milestones: Object.entries(state.reachedMilestonesById || {})
      .sort((left, right) => Number(left[1].reachedAtMs) - Number(right[1].reachedAtMs))
      .map(([milestoneID, reached]) => ({
        milestone: identifier(milestoneID),
        reached_date: timestampFromMs(reached.reachedAtMs),
        category_points_awarded: Number(reached.categoryPointsAwarded || 0),
      })),
  };
  if (state.completedAtMs > 0) {
    payload.completed_date = timestampFromMs(state.completedAtMs);
  } else {
    payload.not_completed = true;
  }
  if (mode === "SET" || mode === "CHECKLIST") {
    payload.checklist = buildChecklist(state.checklistValuesByType);
  } else {
    payload.progress_value = state.progressValue;
  }
  return payload;
}

function buildRewardPayload(entry) {
  const payload = {
    unclaimed_rewards: (entry.rewardIds || []).map(identifier),
    expiry_date: { seconds: REWARD_NO_EXPIRY_SECONDS, nanos: 0 },
  };
  if (entry.sourceKind === "category") {
    payload.category_source = {
      category: identifier(entry.sourceID),
      milestone: identifier(entry.milestoneID),
    };
  } else {
    payload.achievement_source = {
      achievement: identifier(entry.sourceID),
      milestone: identifier(entry.milestoneID),
    };
  }
  return payload;
}

// ClaimRequest.reward_selection: all_rewards (or nothing chosen) claims every unclaimed reward of the
// source; selected_rewards claims only the listed ones. Returns null for an all_rewards that is false.
function extractRewardSelection(decoded) {
  if (decoded && decoded.selected_rewards) {
    return { rewardIds: (decoded.selected_rewards.rewards || []).map(uuidFromIdentifier) };
  }
  if (decoded && decoded.reward_selection === "all_rewards" && decoded.all_rewards !== true) {
    return null;
  }
  return {};
}

function hasQaRole(characterID) {
  const session = sessionRegistry.findSessionByCharacterID(characterID);
  return (normalizeRoleValue(session && session.role, 0n) & ROLE_QA) !== 0n;
}

function extractRewardSource(decoded) {
  if (decoded && decoded.achievement_source) {
    return {
      sourceKind: "achievement",
      sourceID: uuidFromIdentifier(decoded.achievement_source.achievement),
      milestoneID: uuidFromIdentifier(decoded.achievement_source.milestone),
    };
  }
  if (decoded && decoded.category_source) {
    return {
      sourceKind: "category",
      sourceID: uuidFromIdentifier(decoded.category_source.category),
      milestoneID: uuidFromIdentifier(decoded.category_source.milestone),
    };
  }
  return null;
}

function getAchievementCdnAsset(routePath) {
  if (routePath === ACHIEVEMENT_CDN_PATH) {
    return { buffer: getAchievementAsset(), contentType: "application/octet-stream" };
  }
  if (routePath === CHARACTER_TITLE_CDN_PATH) {
    return { buffer: getCharacterTitleAsset(), contentType: "application/octet-stream" };
  }
  return null;
}

function installNoticeBridges(types) {
  if (noticesInstalled) {
    return;
  }
  noticesInstalled = true;
  const publish = (typeName, messageType, payload, characterID) => {
    if (typeof noticePublisher === "function" && characterID > 0) {
      noticePublisher(typeName, encodePayload(messageType, payload), { character: characterID });
    }
  };
  achievementState.events.on("achievement-progressed", (event) => {
    const achievement = getAchievementById(event.achievementID);
    const method = getContributionMethodById(achievement && achievement.contribution && achievement.contribution.method_id);
    const mode = String(method && method.progress && method.progress.progress_type || "CUMULATIVE").toUpperCase();
    publish("eve_public.achievement.api.ProgressedNotice", types.achievementProgressedNotice, {
      achievement: identifier(event.achievementID),
      ...(mode === "SET" || mode === "CHECKLIST"
        ? { items: buildChecklist(event.checklistValuesByType) }
        : { value: event.progressValue }),
    }, event.characterID);
  });
  achievementState.events.on("achievement-completed", (event) => {
    publish("eve_public.achievement.api.CompletedNotice", types.achievementCompletedNotice, {
      achievement: identifier(event.achievementID),
    }, event.characterID);
  });
  achievementState.events.on("achievement-milestone-reached", (event) => {
    publish("eve_public.achievement.milestone.api.ReachedNotice", types.achievementMilestoneReachedNotice, {
      achievement: identifier(event.achievementID),
      milestone: identifier(event.milestoneID),
    }, event.characterID);
  });
  achievementState.events.on("category-progressed", (event) => {
    publish("eve_public.achievement.category.api.ProgressedNotice", types.categoryProgressedNotice, {
      category: identifier(event.categoryID),
      score: event.score,
    }, event.characterID);
  });
  // The client's Career Overview listens for this to refresh the category's state, its unclaimed rewards
  // and the milestone marker (notice_listener.py _on_category_milestone_reached).
  achievementState.events.on("category-milestone-reached", (event) => {
    publish("eve_public.achievement.category.milestone.api.ReachedNotice", types.categoryMilestoneReachedNotice, {
      category: identifier(event.categoryID),
      milestone: identifier(event.milestoneID),
    }, event.characterID);
  });
  achievementState.events.on("title-granted", (event) => {
    publish("eve_public.cosmetic.character.title.api.GrantedNotice", types.titleGrantedNotice, {
      title: identifier(event.titleID),
    }, event.characterID);
  });
  achievementState.events.on("title-revoked", (event) => {
    publish("eve_public.cosmetic.character.title.api.RevokedNotice", types.titleRevokedNotice, {
      title: identifier(event.titleID),
    }, event.characterID);
  });
  achievementState.events.on("title-set", (event) => {
    publish("eve_public.cosmetic.character.title.api.SetNotice", types.titleSetNotice, {
      character: { sequential: event.characterID },
      ...(event.titleID ? { title: identifier(event.titleID) } : { no_title: true }),
    }, event.characterID);
  });
}

function getTypes() {
  const root = getAchievementGatewayProtoRoot();
  const lookup = (name) => root.lookupType(name);
  return {
    achievementCdnResponse: lookup("eve_public.achievement.definition.api.cdn.GetLatestResponse"),
    rewardGetRequest: lookup("eve_public.achievement.reward.api.GetUnclaimedRequest"),
    rewardGetResponse: lookup("eve_public.achievement.reward.api.GetUnclaimedResponse"),
    rewardClaimRequest: lookup("eve_public.achievement.reward.api.ClaimRequest"),
    rewardClaimResponse: lookup("eve_public.achievement.reward.api.ClaimResponse"),
    achievementGetRequest: lookup("eve_public.achievement.api.GetRequest"),
    achievementGetResponse: lookup("eve_public.achievement.api.GetResponse"),
    categoryGetRequest: lookup("eve_public.achievement.category.api.GetRequest"),
    categoryGetResponse: lookup("eve_public.achievement.category.api.GetResponse"),
    categoryResetRequest: lookup("eve_public.achievement.category.api.admin.ResetRequest"),
    categoryResetResponse: lookup("eve_public.achievement.category.api.admin.ResetResponse"),
    adminResetAllResponse: lookup("eve_public.achievement.api.admin.ResetAllResponse"),
    adminResetRequest: lookup("eve_public.achievement.api.admin.ResetRequest"),
    adminResetResponse: lookup("eve_public.achievement.api.admin.ResetResponse"),
    scoreGetRequest: lookup("eve_public.achievement.showcase.api.GetCharacterScoreRequest"),
    scoreGetResponse: lookup("eve_public.achievement.showcase.api.GetCharacterScoreResponse"),
    titleCdnResponse: lookup("eve_public.cosmetic.character.title.definition.api.GetLatestResponse"),
    titleOwnedRequest: lookup("eve_public.cosmetic.character.title.api.GetOwnedRequest"),
    titleOwnedResponse: lookup("eve_public.cosmetic.character.title.api.GetOwnedResponse"),
    titleEquippedRequest: lookup("eve_public.cosmetic.character.title.api.GetEquippedForCharacterRequest"),
    titleEquippedResponse: lookup("eve_public.cosmetic.character.title.api.GetEquippedForCharacterResponse"),
    titleEquipRequest: lookup("eve_public.cosmetic.character.title.api.EquipRequest"),
    titleEquipResponse: lookup("eve_public.cosmetic.character.title.api.EquipResponse"),
    titleUnequipResponse: lookup("eve_public.cosmetic.character.title.api.UnequipResponse"),
    achievementProgressedNotice: lookup("eve_public.achievement.api.ProgressedNotice"),
    achievementCompletedNotice: lookup("eve_public.achievement.api.CompletedNotice"),
    achievementMilestoneReachedNotice: lookup("eve_public.achievement.milestone.api.ReachedNotice"),
    categoryProgressedNotice: lookup("eve_public.achievement.category.api.ProgressedNotice"),
    categoryMilestoneReachedNotice: lookup("eve_public.achievement.category.milestone.api.ReachedNotice"),
    titleGrantedNotice: lookup("eve_public.cosmetic.character.title.api.GrantedNotice"),
    titleRevokedNotice: lookup("eve_public.cosmetic.character.title.api.RevokedNotice"),
    titleSetNotice: lookup("eve_public.cosmetic.character.title.api.SetNotice"),
  };
}

function createAchievementGatewayService(context = {}) {
  const types = getTypes();
  noticePublisher = typeof context.publishGatewayNotice === "function"
    ? context.publishGatewayNotice
    : null;
  installNoticeBridges(types);

  return {
    name: "achievements",
    handledRequestTypes: [...HANDLED_REQUEST_TYPES, ...Object.keys(REQUEST_TYPE_ALIASES)],
    getEmptySuccessResponseType() {
      return null;
    },
    handleRequest(rawRequestTypeName, requestEnvelope) {
      const requestTypeName = canonicalRequestType(rawRequestTypeName);
      if (!HANDLED_REQUEST_TYPES.includes(requestTypeName)) {
        return null;
      }
      const activeCharacterID = getActiveCharacterID(requestEnvelope);

      if (requestTypeName === "eve_public.achievement.definition.api.cdn.GetLatestRequest") {
        const metadata = getAchievementAssetMetadata();
        return ok("eve_public.achievement.definition.api.cdn.GetLatestResponse", types.achievementCdnResponse, {
          checkpoint: { url: buildClientCdnUrl(metadata.path), version: metadata.version, crc: { crc: metadata.crc } },
        });
      }
      if (requestTypeName === "eve_public.cosmetic.character.title.definition.api.GetLatestRequest") {
        const metadata = getCharacterTitleAssetMetadata();
        return ok("eve_public.cosmetic.character.title.definition.api.GetLatestResponse", types.titleCdnResponse, {
          checkpoint: { url: buildClientCdnUrl(metadata.path), version: metadata.version, crc: { crc: metadata.crc } },
        });
      }
      if (requestTypeName === "eve_public.achievement.api.GetRequest") {
        const decoded = decodePayload(types.achievementGetRequest, requestEnvelope);
        const payload = buildAchievementPayload(activeCharacterID, uuidFromIdentifier(decoded.achievement));
        return payload
          ? ok("eve_public.achievement.api.GetResponse", types.achievementGetResponse, payload)
          : error("eve_public.achievement.api.GetResponse", 404);
      }
      if (requestTypeName === "eve_public.achievement.category.api.GetRequest") {
        const decoded = decodePayload(types.categoryGetRequest, requestEnvelope);
        const category = achievementState.getCategoryState(activeCharacterID, uuidFromIdentifier(decoded.category));
        // Like an achievement, a category with no score and no milestone is a 404 on Tranquility.
        return category && (category.score > 0 || (category.reachedMilestones || []).length > 0)
          ? ok("eve_public.achievement.category.api.GetResponse", types.categoryGetResponse, {
            score: category.score,
            reached_milestones: (category.reachedMilestones || []).map((reached) => ({
              milestone: identifier(reached.milestoneID),
              reached_date: timestampFromMs(reached.reachedAtMs),
            })),
          })
          // The client reads a 404 on category state as no progress (request_messenger.py).
          : error("eve_public.achievement.category.api.GetResponse", 404);
      }
      if (requestTypeName === "eve_public.achievement.category.api.admin.ResetRequest") {
        if (!hasQaRole(activeCharacterID)) {
          return error("eve_public.achievement.category.api.admin.ResetResponse", 403, "QA role required");
        }
        const decoded = decodePayload(types.categoryResetRequest, requestEnvelope);
        const result = achievementState.resetCategory(activeCharacterID, uuidFromIdentifier(decoded.category));
        return result.success
          ? ok("eve_public.achievement.category.api.admin.ResetResponse", types.categoryResetResponse)
          : error(
            "eve_public.achievement.category.api.admin.ResetResponse",
            result.errorMsg === "CATEGORY_NOT_FOUND" ? 404 : 500,
            result.errorMsg || "category reset failed",
          );
      }
      if (requestTypeName === "eve_public.achievement.api.admin.ResetAllRequest") {
        if (!hasQaRole(activeCharacterID)) {
          return error("eve_public.achievement.api.admin.ResetAllResponse", 403, "QA role required");
        }
        const result = achievementState.resetAll(activeCharacterID);
        return result.success
          ? ok("eve_public.achievement.api.admin.ResetAllResponse", types.adminResetAllResponse)
          : error("eve_public.achievement.api.admin.ResetAllResponse", 500, result.errorMsg || "reset failed");
      }
      if (requestTypeName === "eve_public.achievement.api.admin.ResetRequest") {
        if (!hasQaRole(activeCharacterID)) {
          return error("eve_public.achievement.api.admin.ResetResponse", 403, "QA role required");
        }
        const decoded = decodePayload(types.adminResetRequest, requestEnvelope);
        const result = achievementState.resetAchievement(activeCharacterID, uuidFromIdentifier(decoded.achievement));
        return result.success
          ? ok("eve_public.achievement.api.admin.ResetResponse", types.adminResetResponse)
          : error(
            "eve_public.achievement.api.admin.ResetResponse",
            result.errorMsg === "ACHIEVEMENT_NOT_FOUND" ? 404 : 500,
            result.errorMsg || "achievement reset failed",
          );
      }
      if (requestTypeName === "eve_public.achievement.showcase.api.GetCharacterScoreRequest") {
        const decoded = decodePayload(types.scoreGetRequest, requestEnvelope);
        const requestedCharacterID = Number(decoded.character && decoded.character.sequential) || activeCharacterID;
        return ok("eve_public.achievement.showcase.api.GetCharacterScoreResponse", types.scoreGetResponse, {
          score: achievementState.getCharacterScore(requestedCharacterID),
        });
      }
      if (requestTypeName === "eve_public.achievement.reward.api.GetUnclaimedRequest") {
        const decoded = decodePayload(types.rewardGetRequest, requestEnvelope);
        const page = normalizePageRequest(decoded.page, 100);
        const sources = achievementState.getUnclaimedRewardSources(activeCharacterID);
        const items = sources.slice(page.offset, page.offset + page.size);
        const nextOffset = page.offset + page.size;
        return ok("eve_public.achievement.reward.api.GetUnclaimedResponse", types.rewardGetResponse, {
          rewards: items.map(buildRewardPayload),
          next_page: { token: nextOffset < sources.length ? String(nextOffset) : "" },
        });
      }
      if (requestTypeName === "eve_public.achievement.reward.api.ClaimRequest") {
        const decoded = decodePayload(types.rewardClaimRequest, requestEnvelope);
        const source = extractRewardSource(decoded);
        const selection = extractRewardSelection(decoded);
        if (!source || !activeCharacterID || !selection) {
          return error("eve_public.achievement.reward.api.ClaimResponse", 400, "invalid reward source");
        }
        return achievementState.claimRewards(activeCharacterID, source, selection).then((result) =>
          result && result.success
            ? ok("eve_public.achievement.reward.api.ClaimResponse", types.rewardClaimResponse)
            : error(
              "eve_public.achievement.reward.api.ClaimResponse",
              CLAIM_STATUS_BY_ERROR[result && result.errorMsg] || 409,
              result && result.errorMsg || "reward claim failed",
            ));
      }
      if (requestTypeName === "eve_public.cosmetic.character.title.api.GetOwnedRequest") {
        const decoded = decodePayload(types.titleOwnedRequest, requestEnvelope);
        const page = normalizePageRequest(decoded.page, 100);
        const titles = achievementState.getOwnedTitles(activeCharacterID);
        const items = titles.slice(page.offset, page.offset + page.size);
        const nextOffset = page.offset + page.size;
        return ok("eve_public.cosmetic.character.title.api.GetOwnedResponse", types.titleOwnedResponse, {
          titles: items.map(identifier),
          next_page: { token: nextOffset < titles.length ? String(nextOffset) : "" },
        });
      }
      if (requestTypeName === "eve_public.cosmetic.character.title.api.GetEquippedForCharacterRequest") {
        const decoded = decodePayload(types.titleEquippedRequest, requestEnvelope);
        const characterID = Number(decoded.character && decoded.character.sequential) || activeCharacterID;
        const titleID = achievementState.getEquippedTitle(characterID);
        return ok("eve_public.cosmetic.character.title.api.GetEquippedForCharacterResponse", types.titleEquippedResponse,
          titleID ? { title: identifier(titleID) } : { no_title: true });
      }
      if (requestTypeName === "eve_public.cosmetic.character.title.api.EquipRequest") {
        const decoded = decodePayload(types.titleEquipRequest, requestEnvelope);
        const result = achievementState.equipTitle(activeCharacterID, uuidFromIdentifier(decoded.title));
        return result.success
          ? ok("eve_public.cosmetic.character.title.api.EquipResponse", types.titleEquipResponse)
          : error("eve_public.cosmetic.character.title.api.EquipResponse", 409, result.errorMsg || "title equip failed");
      }
      if (requestTypeName === "eve_public.cosmetic.character.title.api.UnequipRequest") {
        const result = achievementState.unequipTitle(activeCharacterID);
        return result.success
          ? ok("eve_public.cosmetic.character.title.api.UnequipResponse", types.titleUnequipResponse)
          : error("eve_public.cosmetic.character.title.api.UnequipResponse", 400, result.errorMsg || "title unequip failed");
      }
      return null;
    },
  };
}

module.exports = {
  HANDLED_REQUEST_TYPES,
  createAchievementGatewayService,
  getAchievementCdnAsset,
};
