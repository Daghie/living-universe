"use strict";

const path = require("path");

const BaseService = require(path.join(__dirname, "../baseService"));
const {
  buildFiletimeLong,
  buildList,
  currentFileTime,
  extractList,
} = require(path.join(__dirname, "../_shared/serviceHelpers"));
const {
  getCharacterRecord,
  updateCharacterRecord,
} = require(path.join(__dirname, "../character/characterState"));
const {
  getCorporationRecord,
} = require(path.join(__dirname, "./corporationState"));
const {
  normalizePositiveInteger,
  updateCorporationRuntime,
  getCorporationRuntime,
} = require(path.join(__dirname, "./corporationRuntimeState"));
const {
  getPersistedCorporationAuthority,
} = require(path.join(__dirname, "./corporationAuthority"));
const {
  throwWrappedUserError,
} = require(path.join(__dirname, "../../common/machoErrors"));

const { FILETIME_TICKS_PER_DAY, isEnlistmentOnCooldown } = require("../faction/factionWarfareAuthority");
const { organizationStatus, JOINING } = require("../faction/organizationEnlistment");
// The four empire militias plus Guristas Pirates and Angel Cartel.
const ENLISTMENT_FACTION_IDS = new Set([500001, 500002, 500003, 500004, 500010, 500011]);

function getPersistedCorporationFactionID(corporationID) {
  const authority = require("../faction/factionWarfareAuthority");
  if (!authority.positiveID(corporationID)) return null;
  const corporation = getCorporationRecord(corporationID);
  if (!corporation || corporation.deleted) return null;
  const enrollment = organizationStatus(corporationID);
  if (enrollment) return enrollment.status === JOINING ? null : enrollment.factionID;
  return authority.getFactionIDForMilitiaCorporationID(corporationID);
}

function resolveCharacterID(session) {
  return Number(session && (session.characterID || session.charid)) || 0;
}

function resolveCorporationID(session) {
  const character = require("../character/characterState").peekCharacterRecord(resolveCharacterID(session));
  return character && !character.deletedAt && !character.isDeleted ? Number(character.corporationID) || 0 : 0;
}

function pushWarFactionSessionChange(session, nextWarFactionID) {
  if (!session || typeof session.sendSessionChange !== "function") {
    return;
  }
  const previousWarFactionID = session.warFactionID ?? session.warfactionid ?? null;
  if (previousWarFactionID === nextWarFactionID) {
    return;
  }
  session.warFactionID = nextWarFactionID;
  session.warfactionid = nextWarFactionID;
  session.sendSessionChange({
    warfactionid: [previousWarFactionID, nextWarFactionID],
  });
  if (session._space) {
    const scene = require("../../space/runtime").getSceneForSession(session);
    const entities = scene ? [...scene.dynamicEntities.values()].filter(entity =>
      entity.session === session || entity.kind === "drone" && Number(entity.ownerID) === resolveCharacterID(session)) : [];
    for (const entity of entities) entity.warFactionID = nextWarFactionID;
    if (entities.length) scene.broadcastSlimItemChanges(entities);
  }
}

function requireCorporationEnlistmentPolicyAuthority(session) {
  const authority = getPersistedCorporationAuthority(session);
  if (!authority || (!authority.isCEO && !authority.isDirector)) {
    throwWrappedUserError("CrpAccessDenied", {
      reason: [101, "UI/Corporations/AccessRestrictions/InsufficientRoles"],
    });
  }
  return authority;
}

class FwCharacterEnlistmentMgrService extends BaseService {
  constructor() {
    super("fwCharacterEnlistmentMgr");
  }

  Handle_GetMyEnlistment(args, session) {
    const characterID = resolveCharacterID(session);
    const corporationID = resolveCorporationID(session);
    const characterRecord = getCharacterRecord(characterID) || {};
    const directFactionID =
      normalizePositiveInteger(characterRecord.directFactionID, null) || null;
    const corpFactionID = getPersistedCorporationFactionID(corporationID);
    return [
      directFactionID || corpFactionID || null,
      directFactionID,
      organizationStatus(corporationID)?.factionID || corpFactionID,
    ];
  }

  Handle_GetCorpAllowedEnlistmentFactions(args) {
    const corporationID = args && args.length > 0 ? Number(args[0]) || 0 : 0;
    const runtime = getCorporationRuntime(corporationID) || {};
    // A corporation whose directors never set the list allows every militia (Tranquility: a corporation made a
    // moment earlier answers [500001, 500002, 500003, 500004, 500010, 500011]; WhiteListInfo: "By default they are all
    // switched on"). The stored list counts once SetMyCorpAllowedEnlistmentFactions wrote it, even empty.
    if (!(runtime.fw && runtime.fw.allowedEnlistmentFactionsSet === true)) return buildList([...ENLISTMENT_FACTION_IDS]);
    return buildList(runtime.fw.allowedEnlistmentFactions || []);
  }

  Handle_SetMyCorpAllowedEnlistmentFactions(args, session) {
    const authority = requireCorporationEnlistmentPolicyAuthority(session);
    const corporationID = authority.corporationID;
    // The client sends a Python list or set; the marshal decoder turns only
    // tuples into JS arrays, so read it with extractList.
    const factions = [...new Set(
      extractList(args && args[0])
        .map((entry) => normalizePositiveInteger(entry, null))
        .filter((factionID) => ENLISTMENT_FACTION_IDS.has(factionID)),
    )];
    const written = updateCorporationRuntime(corporationID, (runtime) => {
      runtime.fw.allowedEnlistmentFactions = factions;
      runtime.fw.allowedEnlistmentFactionsSet = true;
      return runtime;
    });
    if (!written?.success)
      throwWrappedUserError("CustomNotify", { notify: "The direct enlistment settings could not be saved." });
    return buildList(factions);
  }

  Handle_GetMyDirectEnlistmentCooldownTimestamp(args, session) {
    const characterRecord = getCharacterRecord(resolveCharacterID(session)) || {};
    return buildFiletimeLong(characterRecord.directEnlistmentCooldownTimestamp || "0");
  }

  // New in 24.02 (fwEnlistmentSvc.GetEnlistmentTimestamp): when the pilot's direct
  // enlistment began, as a filetime. The client asks only while directly enlisted.
  // An enlistment made before this was recorded is dated now, once, and keeps that date.
  Handle_GetMyDirectEnlistmentDate(args, session) {
    const characterID = resolveCharacterID(session);
    const characterRecord = getCharacterRecord(characterID) || {};
    let started = characterRecord.directEnlistmentStartTimestamp;
    if (!started && characterRecord.directFactionID) {
      started = currentFileTime().toString();
      updateCharacterRecord(characterID, (record) => ({ ...record, directEnlistmentStartTimestamp: started }));
    }
    return buildFiletimeLong(started || "0");
  }

  Handle_CreateMyDirectEnlistment(args, session) {
    return this.createDirectEnlistment(args, session, false);
  }

  createDirectEnlistment(args, session, administrative = false) {
    const factionID = normalizePositiveInteger(args && args[0], null);
    const characterID = resolveCharacterID(session);
    if (!(characterID > 0) || !factionID) {
      return null;
    }
    if (!ENLISTMENT_FACTION_IDS.has(factionID)) {
      throwWrappedUserError("CustomNotify", { notify: "That faction does not support militia enlistment." });
    }
    const previous = getCharacterRecord(characterID);
    if (!previous || previous.deletedAt || previous.isDeleted) {
      return null;
    }
    const directFactionID = normalizePositiveInteger(previous.directFactionID, null);
    if (directFactionID === factionID) {
      if (administrative) {
        pushWarFactionSessionChange(session, factionID);
        session.sendNotification?.("OnEnlistmentStateUpdated", "charid", this.Handle_GetMyEnlistment([], session));
      }
      return null;
    }
    if (directFactionID) {
      throwWrappedUserError("CustomNotify", { notify: "Retire from your current direct enlistment before joining another militia." });
    }
    if (organizationStatus(previous.corporationID)?.factionID ||
        (getCorporationRecord(previous.corporationID)?.isNPC &&
          getPersistedCorporationFactionID(previous.corporationID))) {
      throwWrappedUserError("CustomNotify", { notify: "Your corporation or alliance already has a militia affiliation or an application pending." });
    }
    if (!administrative && previous && isEnlistmentOnCooldown(previous, currentFileTime())) {
      throwWrappedUserError("CustomNotify", { notify: "Your militia enlistment cooldown is still active." });
    }
    const allowedFactions = extractList(this.Handle_GetCorpAllowedEnlistmentFactions([previous.corporationID]));
    if (!administrative && !getCorporationRecord(previous.corporationID)?.isNPC && !allowedFactions.includes(factionID)) {
      throwWrappedUserError("CustomNotify", { notify: "Your corporation does not allow direct enlistment in that militia." });
    }
    if (!administrative && !require("../faction/factionWarfareAuthority").canEnlistAtStation(session, factionID)) {
      throwWrappedUserError("CustomNotify", { notify: "Dock at a station that offers enlistment for this faction." });
    }
    const rawStanding = require("../character/standingRuntime").getCharacterRawStanding(characterID, factionID);
    if (!administrative && rawStanding < -0.0001) {
      throwWrappedUserError("CustomNotify", { notify: `Your raw faction standing (${rawStanding.toFixed(4)}) is below -0.0001. Skill-adjusted standings do not qualify for enlistment.` });
    }
    const enlistedAtMs = Math.max(1, Math.trunc(require("../../space/runtime/runtimeClock").getWallclockNowMs()));
    const written = updateCharacterRecord(characterID, (record) => ({
      ...record,
      warFactionID: factionID,
      directFactionID: factionID,
      directEnlistmentStartTimestamp: currentFileTime().toString(),
      directEnlistmentCooldownTimestamp: "0",
    }));
    if (!written?.success)
      throwWrappedUserError("CustomNotify", { notify: "Failed to save militia enlistment." });
    let flushed;
    try { flushed = require("../../gameStore").flushTableSync("characters"); }
    catch (_) { flushed = { success: false }; }
    if (!flushed?.success) {
      updateCharacterRecord(characterID, () => previous);
      throwWrappedUserError("CustomNotify", { notify: "Failed to save militia enlistment." });
    }
    // "Enlist in Factional Warfare": the enlistment is saved, so it counts. Joining the militia the pilot is
    // already directly enlisted in changes nothing and is not an enlistment.
    if (normalizePositiveInteger(previous && previous.directFactionID, null) !== factionID) {
      try {
        require("../achievement/achievementRuntime").recordFwEnlistment(characterID, { factionID, enlistedAtMs });
      } catch (error) {
        require("../../utils/logger").warn(`[Achievement] militia enlistment not recorded: ${error.message}`);
      }
    }
    pushWarFactionSessionChange(session, factionID);
    session.sendNotification?.("OnEnlistmentStateUpdated", "charid", this.Handle_GetMyEnlistment([], session));
    return null;
  }

  Handle_RemoveMyDirectEnlistment(args, session) {
    const characterID = resolveCharacterID(session);
    if (!(characterID > 0)) {
      return null;
    }
    const previous = getCharacterRecord(characterID);
    if (!previous || previous.deletedAt || previous.isDeleted ||
        !normalizePositiveInteger(previous.directFactionID, null)) {
      return null;
    }
    const corpFactionID = getPersistedCorporationFactionID(previous.corporationID);
    const cooldownTimestamp = (currentFileTime() + FILETIME_TICKS_PER_DAY).toString();
    const written = updateCharacterRecord(characterID, (record) => ({
      ...record,
      warFactionID: corpFactionID,
      directFactionID: null,
      directEnlistmentStartTimestamp: null,
      directEnlistmentCooldownTimestamp: cooldownTimestamp,
    }));
    if (!written?.success)
      throwWrappedUserError("CustomNotify", { notify: "Failed to save militia retirement." });
    let flushed;
    try { flushed = require("../../gameStore").flushTableSync("characters"); }
    catch (_) { flushed = { success: false }; }
    if (!flushed?.success) {
      updateCharacterRecord(characterID, () => previous);
      throwWrappedUserError("CustomNotify", { notify: "Failed to save militia retirement." });
    }
    pushWarFactionSessionChange(session, corpFactionID);
    session.sendNotification?.("OnEnlistmentStateUpdated", "charid", this.Handle_GetMyEnlistment([], session));
    return null;
  }
}

FwCharacterEnlistmentMgrService.getPersistedEnlistmentFactionID = function(characterID, record) {
  const character = record === undefined ? require("../character/characterState").peekCharacterRecord(characterID) : record;
  if (!character || character.deletedAt || character.isDeleted) return null;
  const factions = [500001, 500002, 500003, 500004, 500010, 500011];
  const directFactionID = normalizePositiveInteger(character.directFactionID, null);
  if (factions.includes(directFactionID)) return directFactionID;
  const corporationFaction = getPersistedCorporationFactionID(character.corporationID);
  if (organizationStatus(character.corporationID)) return corporationFaction;
  const explicit = normalizePositiveInteger(character.warFactionID ?? character.warfactionid, null);
  return corporationFaction || (factions.includes(explicit) ? explicit : null);
};
FwCharacterEnlistmentMgrService.getPersistedCorporationFactionID = getPersistedCorporationFactionID;
FwCharacterEnlistmentMgrService.pushWarFactionSessionChange = pushWarFactionSessionChange;
module.exports = FwCharacterEnlistmentMgrService;
