"use strict";

const path = require("path");

const BaseService = require(path.join(__dirname, "../baseService"));
const log = require(path.join(__dirname, "../../utils/logger"));
const { getCharacterRecord } = require(path.join(
  __dirname,
  "../character/characterState",
));
const {
  buildKeyVal,
  buildList,
  currentFileTime,
} = require(path.join(__dirname, "../_shared/serviceHelpers"));

const { getCorporationRecord } = require("../corporation/corporationState");
const { buildCachedMethodCallResult } = require("../cache/objectCacheRuntime");
const authority = require("./factionWarfareAuthority");
const { buildZoneInfo } = require("./fwQueryPayloads");
const { buildDict, buildFiletimeLong } = require("../_shared/serviceHelpers");
const { resolveSessionCharacterID } = require("../_shared/sessionIdentity");
const { throwWrappedUserError } = require("../../common/machoErrors");
const organizationEnlistment = require("./organizationEnlistment");
const { SCENE_KIND_SOLAR_SYSTEM } = require("../../space/runtime/sceneIdentity");
const GROUP_CONTROL_BUNKER = 925;

function militiaRefusal(notify) {
  throwWrappedUserError("CustomNotify", { notify });
}


function resolveCharacterID(args, session) {
  return args?.length ? authority.positiveID(args[0]) || 0 : resolveSessionCharacterID(session);
}

function enlistmentOwner() { return require("../corporation/fwCharacterEnlistmentMgrService"); }

function resolveCorporationID(args, session) {
  if (args?.length) return authority.positiveID(args[0]) || 0;
  const character = require("../character/characterState").peekCharacterRecord(resolveSessionCharacterID(session));
  return character && !character.deletedAt && !character.isDeleted ? Number(character.corporationID) || 0 : 0;
}

function buildFactionStats() {
  const database = require("../../gameStore");
  const characters = database.read("characters", "/").data || {};
  const stats = Object.fromEntries(Object.keys(authority.MILITIAS).map(id => [id, {
    topCorporation: 0, topMemberCount: 0, militiaMembersCount: 0,
    corporationsCount: 0, systemsCount: 0, totalMembersCount: 0,
  }]));
  const corporations = new Map();
  for (const [key, character] of Object.entries(characters)) {
    const id = authority.positiveID(Number(key));
    if (!id || !character || character.deletedAt || character.isDeleted) continue;
    const faction = enlistmentOwner().getPersistedEnlistmentFactionID(id);
    const entry = stats[faction];
    if (!entry) continue;
    entry.totalMembersCount++;
    const corporationID = Number(character.corporationID) || 0;
    if (corporationID === authority.getMilitiaCorporationID(faction)) entry.militiaMembersCount++;
    if (enlistmentOwner().getPersistedCorporationFactionID(corporationID) !== faction) continue;
    const members = corporations.get(faction) || new Map();
    members.set(corporationID, (members.get(corporationID) || 0) + 1); corporations.set(faction, members);
  }
  for (const system of authority.listSystems()) stats[system.occupierID].systemsCount++;
  for (const [faction, members] of corporations) {
    const top = [...members].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
    Object.assign(stats[faction], { corporationsCount: members.size, topCorporation: top[0], topMemberCount: top[1] });
  }
  return buildDict(Object.entries(stats).map(([id, values]) => [Number(id), buildKeyVal(Object.entries(values))]));
}

function normalizePositiveInteger(value, fallback = null) {
  const numericValue = Number(value);
  return Number.isInteger(numericValue) && numericValue > 0
    ? numericValue
    : fallback;
}

function normalizeRank(value, fallback = null) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return fallback;
  }

  return Math.max(0, Math.min(9, Math.trunc(numericValue)));
}

function resolveWarFactionID(charData = {}) {
  return normalizePositiveInteger(
    (charData.characterID && enlistmentOwner().getPersistedEnlistmentFactionID(charData.characterID)) ??
      charData.warFactionID ?? charData.warfactionid,
    null,
  );
}

function resolveCurrentRank(charData = {}, fallback = null) {
  const directCandidates = [
    charData.facWarCurrentRank,
    charData.currentRank,
    charData.factionRank,
    charData.factionWarRank,
    charData.militiaRank,
    charData.warFactionRank,
  ];

  for (const candidate of directCandidates) {
    const normalized = normalizeRank(candidate, null);
    if (normalized !== null) {
      return normalized;
    }
  }

  if (charData.facWar && typeof charData.facWar === "object") {
    const nestedRank = normalizeRank(charData.facWar.currentRank, null);
    if (nestedRank !== null) {
      return nestedRank;
    }
  }

  if (charData.rankInfo && typeof charData.rankInfo === "object") {
    const nestedRank = normalizeRank(charData.rankInfo.currentRank, null);
    if (nestedRank !== null) {
      return nestedRank;
    }
  }

  return fallback;
}

function buildRankInfoPayload(characterID, factionID, currentRank) {
  return buildKeyVal([
    ["characterID", characterID || null],
    ["factionID", factionID],
    ["warFactionID", factionID],
    ["currentRank", currentRank],
  ]);
}

function normalizeRankOverviewEntry(entry, fallbackFactionID) {
  if (!entry || typeof entry !== "object") {
    return null;
  }

  const factionID = normalizePositiveInteger(
    entry.factionID ?? entry.warFactionID,
    fallbackFactionID,
  );
  const currentRank = normalizeRank(entry.currentRank, null);
  if (!factionID || currentRank === null) {
    return null;
  }

  return { factionID, currentRank };
}

function buildRankOverviewPayload(characterID, charData, session) {
  const factionID = resolveWarFactionID(charData, session);
  if (!factionID) {
    return buildList([]);
  }

  const sourceCandidates = [
    charData.facWarRankOverview,
    charData.rankOverview,
    charData.characterRankOverview,
    charData.factionRankOverview,
  ];
  const overviewSource = sourceCandidates.find(Array.isArray);
  const normalizedEntries = [];

  if (overviewSource) {
    for (const entry of overviewSource) {
      const normalized = normalizeRankOverviewEntry(entry, factionID);
      if (normalized) {
        normalizedEntries.push(normalized);
      }
    }
  } else {
    const currentRank = resolveCurrentRank(charData, 0);
    if (currentRank > 0) {
      normalizedEntries.push({ factionID, currentRank });
    }
  }

  return buildList(
    normalizedEntries.map((entry) =>
      buildRankInfoPayload(characterID, entry.factionID, entry.currentRank)
    ),
  );
}

function buildSingleRankInfo(characterID, charData, session) {
  const factionID = resolveWarFactionID(charData, session);
  if (!factionID) {
    return null;
  }

  return buildRankInfoPayload(
    characterID,
    factionID,
    resolveCurrentRank(charData, 0),
  );
}

class FacWarMgrService extends BaseService {
  constructor() {
    super("facWarMgr");
  }

  Handle_GetCorporationWarFactionID(args) {
    const corporationID = authority.positiveID(args && args[0]) || 0;
    const factionID = enlistmentOwner().getPersistedCorporationFactionID(corporationID);
    // Applying and accepting a corp invite.txt 355-373: run-cached, via a shared CachedObject; 0 when unaffiliated.
    return buildCachedMethodCallResult(factionID || 0, {
      serviceName: "facWarMgr", method: "GetCorporationWarFactionID", args: [corporationID],
      versionCheck: "run", proxyCache: true,
    });
  }

  Handle_GetCharacterEnrolledFaction(args, session) {
    const characterID = resolveCharacterID(args, session);
    return characterID ? enlistmentOwner().getPersistedEnlistmentFactionID(characterID) : null;
  }

  Handle_GetFactionMilitiaCorporation(args) {
    return authority.getMilitiaCorporationID(authority.positiveID(args?.[0]));
  }

  // facWarSvc.JoinFactionAsCharacter sends the faction as its only argument.
  Handle_JoinFactionAsCharacter(args, session) {
    const factionID = authority.positiveID(args?.[0]);
    const militiaCorporationID = authority.getMilitiaCorporationID(factionID);
    const characterID = resolveSessionCharacterID(session);
    const character = getCharacterRecord(characterID);
    if (!militiaCorporationID || !character || character.deletedAt || character.isDeleted) {
      militiaRefusal("Militia enlistment is unavailable.");
    }
    const corporationID = Number(character.corporationID);
    const currentFactionID = enlistmentOwner().getPersistedEnlistmentFactionID(characterID);
    if (corporationID === militiaCorporationID && currentFactionID === factionID) return null;
    if (currentFactionID) militiaRefusal("You are already enlisted in a militia.");
    if (!authority.canEnlistAtStation(session, factionID)) militiaRefusal("Dock at a station that offers enlistment for this faction.");
    if (authority.isEnlistmentOnCooldown(character, currentFileTime())) {
      militiaRefusal("Your militia enlistment cooldown is still active.");
    }
    const standing = require("../character/standingRuntime").getCharacterRawStanding(characterID, factionID);
    if (standing < -0.0001) militiaRefusal("Your standing with this faction is too low to enlist.");

    const CorpRegistry = require("../corporation/corpRegistryRuntime");
    if (!getCorporationRecord(corporationID)?.isNPC) {
      const [canLeave, message, details] = new CorpRegistry().Handle_CanLeaveCurrentCorporation([], {
        ...session, corporationID, corpid: corporationID,
      });
      if (!canLeave) throwWrappedUserError(message || "CrpAccessDenied", Object.fromEntries(details?.entries || []));
    }
    const result = CorpRegistry.moveCharacterToCorporation(characterID, corporationID, militiaCorporationID);
    if (!result?.success) militiaRefusal("Failed to save militia enlistment.");
    const enlistedAtMs = getCharacterRecord(characterID)?.careerFwEnlistment?.enlistedAtMs;
    try { require("../achievement/achievementRuntime").recordFwEnlistment(characterID, { factionID, enlistedAtMs }); }
    catch (error) { log.warn(`[Achievement] militia enlistment not recorded: ${error.message}`); }
    return null;
  }

  Handle_GetCorpFactionalWarStatus(args, session) {
    const corporationID = resolveCorporationID(args, session);
    const enrollment = organizationEnlistment.organizationStatus(corporationID);
    const factionID = enrollment ? enrollment.factionID : enlistmentOwner().getPersistedCorporationFactionID(corporationID);
    const corporation = corporationID ? getCorporationRecord(corporationID) : null;
    const rawDate = enrollment ? enrollment.startDate : corporation?.factionalWarStartDate || corporation?.fw?.startDate;
    const date = authority.normalizeDateTaken(rawDate);
    const startDate = factionID && date ? buildFiletimeLong(date) : null;
    const result = buildKeyVal([["status", enrollment ? enrollment.status : factionID ? 1 : null], ["factionID", factionID], ["startDate", startDate]]);
    const explicit = Boolean(args?.length);
    return buildCachedMethodCallResult(result, {
      serviceName: this.name, method: "GetCorpFactionalWarStatus", args: explicit ? [corporationID] : [],
      versionCheck: "15 seconds", sessionInfo: explicit ? null : "corpid",
      sessionInfoValue: explicit ? undefined : corporationID,
    });
  }

  Handle_JoinFactionAsCorporation(args, session) { return organizationEnlistment.change(args, session, false, "join"); }
  Handle_JoinFactionAsAlliance(args, session) { return organizationEnlistment.change(args, session, true, "join"); }
  Handle_LeaveFactionAsCorporation(args, session) { return organizationEnlistment.change(args, session, false, "leave"); }
  Handle_LeaveFactionAsAlliance(args, session) { return organizationEnlistment.change(args, session, true, "leave"); }
  Handle_WithdrawJoinFactionAsCorporation(args, session) { return organizationEnlistment.change(args, session, false, "withdrawJoin"); }
  Handle_WithdrawJoinFactionAsAlliance(args, session) { return organizationEnlistment.change(args, session, true, "withdrawJoin"); }
  Handle_WithdrawLeaveFactionAsCorporation(args, session) { return organizationEnlistment.change(args, session, false, "withdrawLeave"); }
  Handle_WithdrawLeaveFactionAsAlliance(args, session) { return organizationEnlistment.change(args, session, true, "withdrawLeave"); }

  Handle_GetStats_FactionInfo() {
    return buildCachedMethodCallResult(buildFactionStats(), {
      serviceName: this.name, method: "GetStats_FactionInfo", versionCheck: "1 minute",
    });
  }

  // facWarSvc combines these native replies into its per-scope statistics tables.
  Handle_GetStats_TopAndAllKillsAndVPs() { return require("./fwStatistics").topAndAll(); }
  Handle_GetStats_Character(_args, session) { return require("./fwStatistics").statsFor("character", session); }
  Handle_GetStats_Corp(_args, session) { return require("./fwStatistics").statsFor("corporation", session); }
  Handle_GetStats_Alliance(_args, session) { return require("./fwStatistics").statsFor("alliance", session); }
  Handle_GetStats_Militia() { return require("./fwStatistics").militia(); }

  Handle_GetSolarSystemLPs(args, session) {
    const systemID = authority.positiveID(args?.length ? args[0] : session?.solarsystemid2 || session?.solarsystemid);
    return authority.getSystem(systemID)?.systemLP || 0;
  }

  Handle_GetSolarSystemLPsEx(args, session) { return this.Handle_GetSolarSystemLPs(args, session); }
  Handle_GetFacWarZoneInfo(args) { return buildZoneInfo(authority.positiveID(args?.[0])); }

  Handle_GetControlBunkerIDInSystem(args, session) {
    // The Agency's 24.02 detail panel asks for the local hub, then resolves
    // the slim item in its own ballpark before adding the row.
    if (args?.length || !resolveSessionCharacterID(session) || !session?._space) return null;
    const scene = require("../../space/runtime").getSceneForSession(session);
    if (scene?.sceneKind !== SCENE_KIND_SOLAR_SYSTEM) return null;
    const hub = scene.getVisibleEntitiesForSession(session).find((entity) =>
      entity.groupID === GROUP_CONTROL_BUNKER && authority.positiveID(entity.itemID));
    return hub?.itemID ?? null;
  }

  Handle_GetMyCharacterRankOverview(args, session) {
    const characterID = resolveCharacterID(args, session);
    const charData = characterID ? getCharacterRecord(characterID) || {} : {};
    const result = buildRankOverviewPayload(characterID, charData, session);

    log.debug(
      `[FacWarMgr] GetMyCharacterRankOverview(charID=${characterID}) -> ${result.items.length}`,
    );

    return result;
  }

  Handle_GetCharacterRankOverview(args, session) {
    const characterID = resolveCharacterID(args, session);
    const charData = characterID ? getCharacterRecord(characterID) || {} : {};
    const result = buildRankOverviewPayload(characterID, charData, session);

    log.debug(
      `[FacWarMgr] GetCharacterRankOverview(charID=${characterID}) -> ${result.items.length}`,
    );

    return result;
  }

  Handle_GetMyCharacterRankInfo(args, session) {
    const characterID = resolveCharacterID(args, session);
    const charData = characterID ? getCharacterRecord(characterID) || {} : {};
    const result = buildSingleRankInfo(characterID, charData, session);

    log.debug(
      `[FacWarMgr] GetMyCharacterRankInfo(charID=${characterID}) -> ${result ? "rank" : "none"}`,
    );

    return result;
  }

  Handle_GetCharacterRankInfo(args, session) {
    const characterID = resolveCharacterID(args, session);
    const charData = characterID ? getCharacterRecord(characterID) || {} : {};
    const result = buildSingleRankInfo(characterID, charData, session);

    log.debug(
      `[FacWarMgr] GetCharacterRankInfo(charID=${characterID}) -> ${result ? "rank" : "none"}`,
    );

    return result;
  }
}

// Admission reads persisted membership only. UI projections above retain their
// existing session fallback, but a client's session claim grants no capability.
FacWarMgrService.getPersistedCaptureFaction = function(characterID) {
  const character = require("../character/characterState").peekCharacterRecord(characterID);
  if (!character || character.deletedAt || character.isDeleted) return null;
  const factionID = require("../corporation/fwCharacterEnlistmentMgrService")
    .getPersistedEnlistmentFactionID(characterID);
  if ([500001, 500002, 500003, 500004].includes(factionID)) return 500018;
  return [500010, 500011].includes(factionID) ? factionID : null;
};
module.exports = FacWarMgrService;
