"use strict";

const database = require("../../gameStore");
const { throwWrappedUserError } = require("../../common/machoErrors");
const { currentFileTime } = require("../_shared/serviceHelpers");
const { FILETIME_TICKS_PER_DAY, getMilitiaCorporationID, normalizeDateTaken, TABLE } = require("./factionWarfareAuthority");
const { getAllianceCorporationIDs, getAllianceRecord, getCharacterIDsInCorporation, getCorporationRecord } = require("../corporation/corporationState");
const { hasAllianceDepartureAfter } = require("../corporation/allianceViewState");

const PATH = "/organizationEnlistments";
const WARNING_PATH = "/membershipWarnings";
const JOINING = 0;
const ACTIVE = 1;
const LEAVING = 2;

function readAll() {
  return database.read(TABLE, PATH).data || {};
}

function persist(previous, next, path = PATH) {
  const result = database.write(TABLE, path, next);
  if (!result?.success) throw new Error(result?.errorMsg || "ORGANIZATION_ENLISTMENT_WRITE_FAILED");
  try {
    const saved = database.flushTableSync(TABLE);
    if (!saved?.success) throw new Error(saved?.errorMsg || "ORGANIZATION_ENLISTMENT_FLUSH_FAILED");
  } catch (error) {
    database.write(TABLE, path, previous);
    throw error;
  }
}

function organizationStatus(corporationID) {
  const corporation = getCorporationRecord(corporationID);
  if (!corporation || corporation.deleted || corporation.isNPC) return null;
  const allianceID = Number(corporation.allianceID) || null;
  const owner = allianceID ? getAllianceRecord(allianceID) : corporation;
  if (!owner || owner.deleted) return null;
  const managed = database.read(TABLE, `${PATH}/${allianceID || corporationID}`).data;
  if (managed) return managed;
  const legacyOwner = getMilitiaCorporationID(Number(owner.warFactionID || owner.factionID)) ? owner : corporation;
  const factionID = Number(legacyOwner.warFactionID || legacyOwner.factionID);
  return getMilitiaCorporationID(factionID) ? {
    factionID, status: ACTIVE, startDate: normalizeDateTaken(legacyOwner.factionalWarStartDate || legacyOwner.fw?.startDate),
  } : null;
}

function getAllianceEnlistmentFactionID(alliance) {
  if (!alliance || alliance.deleted) return null;
  const enrollment = database.read(TABLE, `${PATH}/${alliance.allianceID}`).data;
  const factionID = enrollment ? enrollment.factionID : Number(alliance.warFactionID || alliance.factionID);
  return getMilitiaCorporationID(factionID) ? factionID : null;
}

function listLowStandingMembers(corporationID, factionID) {
  const { getCharacterRawStanding } = require("../character/standingRuntime");
  return getCharacterIDsInCorporation(corporationID).filter(id => getCharacterRawStanding(id, factionID) < -5);
}

function getCorporationFactionStanding(corporationID, factionID) {
  return require("../character/standingRuntime").listCorporationStandings(corporationID)
    .find(row => row.fromID === factionID)?.standing ?? 0;
}

function canCorporationJoinMilitiaAlliance(corporationID, alliance) {
  const factionID = getAllianceEnlistmentFactionID(alliance);
  return !factionID || listLowStandingMembers(corporationID, factionID).length === 0;
}

function publish(ownerID, entry) {
  const corporationIDs = entry.alliance ? getAllianceCorporationIDs(ownerID) : [ownerID];
  const affected = new Set(corporationIDs);
  const { invalidateCachedMethodCall } = require("../cache/objectCacheRuntime");
  for (const corporationID of affected) {
    invalidateCachedMethodCall({ serviceName: "facWarMgr", method: "GetCorpFactionalWarStatus", args: [], session: { corpid: corporationID } });
    for (const method of ["GetCorpFactionalWarStatus", "GetCorporationWarFactionID"]) {
      invalidateCachedMethodCall({ serviceName: "facWarMgr", method, args: [corporationID] });
    }
  }
  const enlistment = new (require("../corporation/fwCharacterEnlistmentMgrService"))();
  for (const session of require("../chat/sessionRegistry").getSessions()) {
    const character = require("../character/characterState").peekCharacterRecord(Number(session.characterID || session.charid));
    if (!character || !affected.has(Number(character.corporationID))) continue;
    try {
      const state = enlistment.Handle_GetMyEnlistment([], session);
      require("../corporation/fwCharacterEnlistmentMgrService").pushWarFactionSessionChange(session, state[0]);
      session.sendNotification("OnEnlistmentStateUpdated", "charid", state);
    } catch (error) {
      require("../../utils/logger").warn(`[FW] Could not send enlistment update: ${error.message}`);
    }
  }
}

function settleDue(now = currentFileTime()) {
  const before = readAll();
  const next = { ...before };
  const changed = [];
  for (const [id, entry] of Object.entries(before)) {
    if (!entry.transitionDate || BigInt(entry.transitionDate) > now) continue;
    next[id] = entry.status === JOINING
      ? { ...entry, status: ACTIVE, startDate: entry.transitionDate, transitionDate: null }
      : { ...entry, factionID: null, status: null, startDate: null, transitionDate: null };
    changed.push(id);
  }
  if (!changed.length) return;
  persist(next);
  for (const id of changed) publish(Number(id), next[id]);
}

function reconcileMemberStandings(nowMs = Date.now()) {
  const { peekCharacterRecord } = require("../character/characterState");
  const { getCharacterRawStanding } = require("../character/standingRuntime");
  const { createNotification } = require("../notifications/notificationState");
  const { getNextClusterDowntimeAtMs } = require("../_shared/clusterDowntime");
  const downtime = require("../../config").clusterDowntimeStarts;
  const filetime = ms => BigInt(Math.trunc(ms)) * 10000n + 116444736000000000n;
  const now = filetime(nowMs);
  const warnings = database.read(TABLE, WARNING_PATH).data || {};
  const next = {};
  const expired = [];
  const trackWarning = (key, membershipKey, factionID, reason, notify) => {
    const previous = warnings[key];
    let warning = previous?.membershipKey === membershipKey && previous.factionID === factionID ? previous : {
      factionID, reason, membershipKey, warnedAt: null,
      deadline: filetime(getNextClusterDowntimeAtMs(nowMs, downtime)).toString(),
    };
    if (!warning.warnedAt && now >= BigInt(warning.deadline)) {
      const warnedAt = notify(warning.deadline);
      if (warnedAt) warning = { ...warning, warnedAt, deadline: (BigInt(warnedAt) + FILETIME_TICKS_PER_DAY).toString() };
    }
    next[key] = warning;
    return Boolean(warning.warnedAt && now >= BigInt(warning.deadline));
  };
  const sendWarning = (characterID, typeID, entry, data, idempotencyKey) => {
    const result = createNotification(characterID, {
      typeID, senderID: getMilitiaCorporationID(entry.factionID), requireDurable: true,
      created: now.toString(), idempotencyKey, data: { ...data, factionID: entry.factionID },
    });
    return result.success ? result.created : null;
  };
  for (const [ownerID, entry] of Object.entries(readAll())) {
    if (![ACTIVE, LEAVING].includes(entry.status) || !entry.factionID) continue;
    const corporationIDs = entry.alliance ? getAllianceCorporationIDs(Number(ownerID)) : [Number(ownerID)];
    for (const corporationID of corporationIDs) {
      const corporation = getCorporationRecord(corporationID);
      if (!corporation || corporation.isNPC || corporation.deleted ||
          Number(corporation.allianceID || 0) !== (entry.alliance ? Number(ownerID) : 0)) continue;
      if (getCorporationFactionStanding(corporationID, entry.factionID) < -0.0001) {
        const key = `corporation:${corporationID}`;
        const membershipKey = [ownerID, corporationID, entry.startDate].join(":");
        const due = trackWarning(key, membershipKey, entry.factionID, "organization_aggregate_standing", boundary => {
          const recipients = entry.alliance
            ? [...new Set(corporationIDs.map(id => Number(getCorporationRecord(id)?.ceoID)).filter(Boolean))]
            : [Number(corporation.ceoID)].filter(Boolean);
          const deliveries = recipients.map(id => sendWarning(id, entry.alliance ? 96 : 62, entry,
            { corpID: corporationID, ...(entry.alliance ? { allianceID: Number(ownerID) } : {}) },
            `fw-aggregate:${membershipKey}:${entry.factionID}:${boundary}`));
          if (!deliveries.length || deliveries.some(value => !value)) return null;
          return deliveries.reduce((latest, timestamp) => BigInt(latest) > BigInt(timestamp) ? latest : timestamp);
        });
        if (due) expired.push({ corporation, ownerID, entry, removeOrganization: true });
      }
      for (const characterID of getCharacterIDsInCorporation(corporationID)) {
        const character = peekCharacterRecord(characterID);
        if (!character || character.deletedAt || character.isDeleted || getCharacterRawStanding(characterID, entry.factionID) >= -5) continue;
        const membershipKey = [ownerID, corporationID, entry.startDate, character.startDateTime, character.allianceMemberStartDate].join(":");
        const due = trackWarning(characterID, membershipKey, entry.factionID, "organization_member_standing", boundary =>
          sendWarning(characterID, 63, entry, { corpID: corporationID },
            `fw-standing:${characterID}:${membershipKey}:${entry.factionID}:${boundary}`));
        if (due) {
          expired.push({ characterID, corporation, ownerID, entry, removeOrganization: Number(corporation.ceoID) === characterID });
        }
      }
    }
  }
  if (JSON.stringify(warnings) !== JSON.stringify(next)) persist(next, WARNING_PATH);
  expired.sort((left, right) => Number(right.removeOrganization) - Number(left.removeOrganization));
  for (const { characterID, corporation, ownerID, entry, removeOrganization } of expired) {
    const before = readAll();
    if (!before[ownerID]?.factionID) continue;
    if (removeOrganization) {
      const neutral = { ...entry, factionID: null, status: null, startDate: null, transitionDate: null };
      persist({ ...before, [ownerID]: neutral });
      publish(Number(ownerID), neutral);
    } else {
      const result = require("../corporation/corpRegistryRuntime").removeMilitiaMember(characterID, corporation.corporationID);
      if (!result.success) throw new Error(result.errorMsg || "FW_MEMBER_REMOVAL_FAILED");
    }
  }
}

function checkStandings(corporationIDs, factionID, alliance) {
  const { getCharacterRawStanding } = require("../character/standingRuntime");
  const weakCorporations = [];
  for (const corporationID of corporationIDs) {
    const requiredStanding = -5;
    const low = listLowStandingMembers(corporationID, factionID);
    if (low.length) {
      const characterStandingsList = low.map(id => `${id} - ${getCharacterRawStanding(id, factionID).toFixed(4)}`).join("\n");
      throwWrappedUserError(alliance ? "DeniedAllianceWithCorpMemberWithTooLowStanding" : "DeniedMemberWithTooLowStanding", {
        corporation: getCorporationRecord(corporationID)?.corporationName, requiredStanding, characterStandingsList,
      });
    }
    const currentStanding = getCorporationFactionStanding(corporationID, factionID);
    if (currentStanding >= -0.0001) continue;
    if (!alliance) throwWrappedUserError("DeniedLowStanding", { currentStanding, requiredStanding: -0.0001 });
    weakCorporations.push(`${getCorporationRecord(corporationID)?.corporationName} - ${currentStanding.toFixed(4)}`);
  }
  if (weakCorporations.length) throwWrappedUserError("DeniedLowAllianceStanding", { requiredStanding: -0.0001, corpList: weakCorporations.join("\n") });
}

function change(args, session, alliance, action) {
  const { getAllianceExecutorDirectorAuthority, getPersistedCorporationAuthority } = require("../corporation/corporationAuthority");
  const actor = alliance ? getAllianceExecutorDirectorAuthority(session) : getPersistedCorporationAuthority(session);
  if (!actor?.isDirector) throwWrappedUserError("DeniedDirectorOnly");
  if (!alliance && actor.corporation.allianceID) throwWrappedUserError("DeniedInAlliance");

  const factionID = args?.[0];
  if (!getMilitiaCorporationID(factionID)) throwWrappedUserError("DeniedJoinNotWarFaction");
  const now = currentFileTime();
  settleDue(now);
  const ownerID = alliance ? actor.allianceID : actor.corporationID;
  const enrollment = organizationStatus(actor.corporationID);
  const status = enrollment?.status ?? null;
  const sameFaction = enrollment?.factionID === factionID;
  const reject = (key) => throwWrappedUserError(key + (alliance ? "Alliance" : ""));
  let entry;

  if (action === "join") {
    if (status !== null) reject(["DeniedJoinPending", "DeniedJoinActive", "DeniedJoinLeaving"][status]);
    if (require("../corporation/fwCharacterEnlistmentMgrService").getPersistedEnlistmentFactionID(actor.characterID)) {
      throwWrappedUserError("CustomNotify", { notify: "You are already enlisted in a militia." });
    }
    if (!alliance && require("../corporation/allianceApplicationState").listCorporationAllianceApplications(ownerID).length) {
      throwWrappedUserError("DeniedInAlliance");
    }
    if (!alliance && hasAllianceDepartureAfter(ownerID, now - FILETIME_TICKS_PER_DAY)) {
      throwWrappedUserError("DeniedRecentlyInAlliance");
    }
    checkStandings(alliance ? getAllianceCorporationIDs(ownerID) : [ownerID], factionID, alliance);
    entry = { alliance, factionID, status: JOINING, startDate: null, transitionDate: (now + FILETIME_TICKS_PER_DAY).toString() };
  } else if (action === "leave") {
    if (!sameFaction || status === null) reject("DeniedLeaveNotMember");
    if (status === JOINING) reject("DeniedLeavePending");
    if (status === LEAVING) reject("DeniedLeaveLeaving");
    entry = { ...enrollment, alliance, status: LEAVING, transitionDate: (now + FILETIME_TICKS_PER_DAY).toString() };
  } else if (action === "withdrawJoin") {
    if (!sameFaction || status !== JOINING) throwWrappedUserError("DeniedNotJoining");
    entry = { alliance, factionID: null, status: null, startDate: null, transitionDate: null };
  } else {
    if (!sameFaction || status !== LEAVING) reject("DeniedStaynotLeaving");
    entry = { ...enrollment, status: ACTIVE, transitionDate: null };
  }

  const before = readAll();
  persist({ ...before, [ownerID]: entry });
  publish(ownerID, entry);
  return null;
}

module.exports = { organizationStatus, canCorporationJoinMilitiaAlliance, change, settleDue, reconcileMemberStandings, JOINING };
