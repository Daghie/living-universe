"use strict";

const fs = require("fs");
const path = require("path");
const {
  listAgents,
} = require(path.join(__dirname, "../../../services/agent/agentAuthority"));
const {
  deterministicShuffle,
} = require(path.join(__dirname, "./livingDeterminism"));
const roleTaxonomy = require(path.join(__dirname, "../governance/roleTaxonomy"));
const syntheticPilotAuthority = require(path.join(
  __dirname,
  "../../../services/_shared/syntheticPilotAuthority",
));

// The V24 client recognizes generation-3 player owners only in
// 2,100,000,000..2,129,999,999. Keep the synthetic population inside that
// range so cfg.eveowners and GetOwnerLogo treat every identity as a character.
const PILOT_CHARACTER_ID_BASE = 2_120_000_000;
const LEGACY_PILOT_CHARACTER_ID_BASE = 2_140_000_000;
const OWNER_TYPE_ID = 1373;
const DEFAULT_CORPORATION_ID = 1000035;
const DEFAULT_FACTION_ID = 500001;
const PILOT_NAME_REVISION = 2;
const PILOT_AFFILIATION_REVISION = 1;
// Written into every identity for older readers. A face is no longer chosen by this
// number: once portraitLocked is true the face is final, so a bump can never re-roll it.
const PILOT_PORTRAIT_REVISION = 1;
const DEFAULT_PILOT_SOURCE_ID = "default";
// Agents whose CCP portrait is a real face, by "gender/raceID". Shipped in the release
// (made once with a probe of the image server, see docs/BOT-PORTRAITS.md), so the pool
// needs neither the network nor the agent authority at run time.
const PORTRAIT_POOL_PATH = path.join(__dirname, "livingPortraitAgentPool.json");
const ASSIGNED_PORTRAITS_FILE = "assigned-portraits.json";

const GIVEN_NAMES = Object.freeze([
  "Aki", "Akio", "Arata", "Aya", "Chiyo", "Daichi", "Eiko", "Emi",
  "Gen", "Hana", "Haruki", "Hikaru", "Hiro", "Isamu", "Jun", "Kaede",
  "Kaito", "Kana", "Kei", "Kenji", "Kira", "Mai", "Makoto", "Mina",
  "Naoki", "Rei", "Ren", "Riku", "Sora", "Taro", "Yuna", "Yuri",
]);

const FAMILY_NAMES = Object.freeze([
  "Akamatsu", "Arikoma", "Daitoh", "Fujimo", "Hakatain", "Haranen", "Ishukone", "Isuruku",
  "Kaikka", "Kaalaki", "Katsuragi", "Kigurosaka", "Kisune", "Kobayashi", "Korachi", "Lai Dai",
  "Maaten", "Mitsuda", "Nakamuta", "Noh", "Okusaika", "Onikori", "Otsada", "Raata",
  "Sakoda", "Seituoda", "Sukuuvestaa", "Tash Murkon", "Tennen", "Tovil", "Wiyrkomi", "Ytiri",
]);

let portraitAgentPool = null;
let portraitPoolIsShipped = false;
let portraitBuckets = new Map();
// CCP's agents are 3,0xx,xxx. LU adds its own at 3,990,000 and up; those have no face of their own.
// A face outside this range (a player's character, say) is never given to a pilot.
const PORTRAIT_AGENT_ID_MIN = 3_000_000;
const PORTRAIT_AGENT_ID_MAX = 3_899_999;
// How many pilots wear each face, counting only final (locked) faces, and the face each
// actor was counted for, so counting the same actor again changes nothing.
const portraitUseByAgentID = new Map();
const portraitCountedByActorID = new Map();
const portraitActorByCharacterID = new Map();
let publishedAssignedPortraits = null;
let nameAuthorityCache = null;
const pilotsByCharacterID = new Map();
const pilotsBySystemID = new Map();
const pilotSourceByCharacterID = new Map();
// Moves whenever a pilot is added, removed or renamed, and only then. The
// client's people search (services/_shared/syntheticPilotNameIndex) keeps a
// name index keyed on it, so a pilot moving or docking -- which rewrites its
// record every pulse -- never costs a rebuild of that index.
let pilotNamesRevision = 0;

function notePilotName(previous, next) {
  if (!previous || !next || previous.characterName !== next.characterName) {
    pilotNamesRevision += 1;
  }
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function toPositiveInteger(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function normalizeSourceID(value) {
  const normalized = String(value || "").trim();
  return normalized || DEFAULT_PILOT_SOURCE_ID;
}

function rebuildPilotsBySystem() {
  pilotsBySystemID.clear();
  for (const pilot of pilotsByCharacterID.values()) {
    if (!pilot.localVisible || toPositiveInteger(pilot.solarSystemID, 0) <= 0) {
      continue;
    }
    if (!pilotsBySystemID.has(pilot.solarSystemID)) {
      pilotsBySystemID.set(pilot.solarSystemID, []);
    }
    pilotsBySystemID.get(pilot.solarSystemID).push(pilot);
  }
  for (const pilots of pilotsBySystemID.values()) {
    pilots.sort((left, right) => left.characterID - right.characterID);
  }
}

function getActorNumber(actor, fallbackIndex = 0) {
  const match = String(actor && actor.actorID || "").match(/(\d+)$/);
  return toPositiveInteger(match && match[1], toPositiveInteger(fallbackIndex, 1));
}

function isPortraitAgentID(agentID) {
  return agentID >= PORTRAIT_AGENT_ID_MIN && agentID <= PORTRAIT_AGENT_ID_MAX;
}

function loadPortraitAgentPool() {
  if (portraitAgentPool) {
    return portraitAgentPool;
  }
  const buckets = new Map();
  const unique = new Set();
  try {
    const shipped = JSON.parse(fs.readFileSync(PORTRAIT_POOL_PATH, "utf8"));
    for (const [key, agentIDs] of Object.entries(shipped && shipped.buckets || {})) {
      if (!/^[01]\/\d+$/.test(key) || !Array.isArray(agentIDs)) {
        continue;
      }
      const ids = agentIDs
        .map((agentID) => toPositiveInteger(agentID, 0))
        .filter((agentID) => isPortraitAgentID(agentID) && !unique.has(agentID));
      for (const agentID of ids) {
        unique.add(agentID);
      }
      buckets.set(key, ids);
      const genderKey = key.slice(0, 1);
      buckets.set(genderKey, (buckets.get(genderKey) || []).concat(ids));
    }
  } catch (error) {
    // Falls back to the few agents below; those faces are never made final.
  }
  portraitPoolIsShipped = unique.size > 0;
  portraitBuckets = buckets;
  portraitAgentPool = portraitPoolIsShipped
    ? [...unique].sort((left, right) => left - right)
    : [3008416, 3008417, 3008418, 3008419, 3008420, 3008421, 3008422, 3008423];
  return portraitAgentPool;
}

function mixPortraitTieBreak(characterID, agentID) {
  let hash = Math.imul((characterID ^ 0x9e3779b9) >>> 0, 0x85ebca6b) ^ agentID;
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

// The same gender and race first, then the same gender, then anyone. Inside the
// group the face worn by the fewest pilots wins; ties go to a hash of the pilot ID,
// so pilots spread over the pool instead of queueing on its first entries.
function choosePortraitSource(characterID, gender, raceID) {
  loadPortraitAgentPool();
  const candidates = [`${gender}/${raceID}`, `${gender}`]
    .map((key) => portraitBuckets.get(key))
    .find((agentIDs) => agentIDs && agentIDs.length > 0) || portraitAgentPool;
  let best = 0;
  let bestUse = Infinity;
  let bestTie = Infinity;
  for (const agentID of candidates) {
    const use = portraitUseByAgentID.get(agentID) || 0;
    if (use > bestUse) {
      continue;
    }
    const tie = mixPortraitTieBreak(characterID, agentID);
    if (use < bestUse || tie < bestTie) {
      best = agentID;
      bestUse = use;
      bestTie = tie;
    }
  }
  return best;
}

// A final face counts once per actor, however often its identity is read.
function countFinalPortrait(actor, identity) {
  if (!identity || identity.portraitLocked !== true) {
    return;
  }
  const actorID = String(actor && actor.actorID || identity.characterID);
  const agentID = toPositiveInteger(identity.portraitSourceCharacterID, 0);
  if (portraitCountedByActorID.get(actorID) === agentID) {
    return;
  }
  const previous = portraitCountedByActorID.get(actorID);
  if (previous) {
    portraitUseByAgentID.set(previous, Math.max(0, (portraitUseByAgentID.get(previous) || 0) - 1));
  }
  portraitCountedByActorID.set(actorID, agentID);
  portraitActorByCharacterID.set(toPositiveInteger(identity.characterID, 0), actorID);
  portraitUseByAgentID.set(agentID, (portraitUseByAgentID.get(agentID) || 0) + 1);
}

// A pilot that is gone no longer wears its face. A pilot that comes back is counted again
// the next time it is read, so this only frees faces nobody wears any more.
function uncountPortrait(characterID) {
  const actorID = portraitActorByCharacterID.get(characterID);
  if (actorID === undefined) {
    return;
  }
  portraitActorByCharacterID.delete(characterID);
  const agentID = portraitCountedByActorID.get(actorID);
  portraitCountedByActorID.delete(actorID);
  if (agentID) {
    portraitUseByAgentID.set(agentID, Math.max(0, (portraitUseByAgentID.get(agentID) || 0) - 1));
  }
}

// A face is final when it was chosen from the shipped pool (or was already final) and is a
// real agent. A saved pilot without that gets exactly one new face, then it is locked.
function hasFinalPortrait(identity) {
  const agentID = toPositiveInteger(identity && identity.portraitSourceCharacterID, 0);
  return Boolean(identity) && identity.portraitLocked === true && isPortraitAgentID(agentID);
}

function buildNameAuthority() {
  if (nameAuthorityCache) {
    return nameAuthorityCache;
  }
  const givenNames = new Set();
  const familyNames = new Set();
  try {
    for (const agent of listAgents()) {
      const parts = String(agent && agent.ownerName || "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const givenName = String(parts[0] || "").trim();
      const familyName = parts.slice(1).join(" ").trim();
      if (givenName.length >= 2 && givenName.length <= 20) {
        givenNames.add(givenName);
      }
      if (familyName.length >= 2 && familyName.length <= 24) {
        familyNames.add(familyName);
      }
    }
  } catch (error) {
    // The compact fallback remains available in reduced/static-data installs.
  }
  const resolvedGivenNames = givenNames.size >= 400
    ? [...givenNames]
    : [...GIVEN_NAMES];
  const resolvedFamilyNames = familyNames.size >= 400
    ? [...familyNames]
    : [...FAMILY_NAMES];
  // A pilot already carrying PILOT_NAME_REVISION keeps the name it was given,
  // so reordering these pools only reaches pilots minted from here on.
  nameAuthorityCache = {
    givenNames: deterministicShuffle(resolvedGivenNames, "pilot-given-names"),
    familyNames: deterministicShuffle(resolvedFamilyNames, "pilot-family-names"),
  };
  return nameAuthorityCache;
}

function buildPilotName(actorNumber) {
  const zeroBased = Math.max(0, actorNumber - 1);
  const authority = buildNameAuthority();
  const givenName = authority.givenNames[zeroBased % authority.givenNames.length];
  const familyName = authority.familyNames[
    (zeroBased * 3_571 + 911) % authority.familyNames.length
  ];
  const maxFamilyLength = Math.max(2, 36 - givenName.length);
  return `${givenName} ${familyName.slice(0, maxFamilyLength)}`;
}

function buildCreatedAt(actorNumber) {
  const dayOffset = Math.max(0, actorNumber - 1) % 3650;
  return new Date(Date.UTC(2016, 0, 1 + dayOffset, 12, 0, 0)).toISOString();
}

function buildStablePilotIdentity(actor, actorNumber, profile = {}) {
  loadPortraitAgentPool();
  const role = String(actor && actor.role || "traffic");
  const existing = actor && actor.pilot && typeof actor.pilot === "object"
    ? actor.pilot
    : {};
  const zeroBased = Math.max(0, actorNumber - 1);
  const existingCharacterID = toPositiveInteger(existing.characterID, 0);
  const isLegacyOutOfRangeCharacterID = (
    existingCharacterID > LEGACY_PILOT_CHARACTER_ID_BASE &&
    existingCharacterID <= LEGACY_PILOT_CHARACTER_ID_BASE + 5_000
  );
  const gender = Number(existing.gender) === 0 || Number(existing.gender) === 1
    ? Number(existing.gender)
    : zeroBased % 2;
  const existingNameRevision = toPositiveInteger(existing.nameRevision, 0);
  const existingAffiliationRevision = toPositiveInteger(existing.affiliationRevision, 0);
  const assignedCorporationID = toPositiveInteger(
    actor && actor.corporationID,
    toPositiveInteger(profile && profile.corporationID, DEFAULT_CORPORATION_ID),
  );
  const assignedFactionID = toPositiveInteger(
    actor && actor.factionID,
    toPositiveInteger(profile && profile.factionID, DEFAULT_FACTION_ID),
  );
  const assignedRaceID = toPositiveInteger(
    actor && actor.raceID,
    toPositiveInteger(profile && profile.raceID, 1),
  );
  const assignedAllianceID = toPositiveInteger(
    actor && actor.allianceID,
    toPositiveInteger(profile && profile.allianceID, 0),
  );
  const assignedWarFactionID = toPositiveInteger(
    actor && actor.warFactionID,
    toPositiveInteger(profile && profile.warFactionID, 0),
  );
  const hasAuthoredCorporationID =
    toPositiveInteger(actor && actor.corporationID, 0) > 0;
  const hasAuthoredAllianceID = Boolean(
    actor && Object.prototype.hasOwnProperty.call(actor, "allianceID"),
  );
  const hasAuthoredWarFactionID = Boolean(
    actor && Object.prototype.hasOwnProperty.call(actor, "warFactionID"),
  );
  const hasAuthoredFactionID =
    toPositiveInteger(actor && actor.factionID, 0) > 0;
  const hasAuthoredRaceID =
    toPositiveInteger(actor && actor.raceID, 0) > 0;
  const raceID = !hasAuthoredRaceID &&
    existingAffiliationRevision >= PILOT_AFFILIATION_REVISION
    ? toPositiveInteger(existing.raceID, assignedRaceID)
    : assignedRaceID;
  const assignedTitle = role === "highsec_pirate" && String(actor && actor.factionName || "").trim()
    ? `${String(actor.factionName).trim()} Roaming Pilot`
    : roleTaxonomy.getRoleTitle(role);
  const characterID = isLegacyOutOfRangeCharacterID
    ? PILOT_CHARACTER_ID_BASE + actorNumber
    : toPositiveInteger(existingCharacterID, PILOT_CHARACTER_ID_BASE + actorNumber);
  const keepPortrait = hasFinalPortrait(existing);
  const portraitSourceCharacterID = keepPortrait
    ? toPositiveInteger(existing.portraitSourceCharacterID, 0)
    : choosePortraitSource(characterID, gender, raceID);
  return {
    characterID,
    characterName: existingNameRevision >= PILOT_NAME_REVISION
      ? String(existing.characterName || buildPilotName(actorNumber))
      : buildPilotName(actorNumber),
    nameRevision: PILOT_NAME_REVISION,
    gender,
    typeID: toPositiveInteger(existing.typeID, OWNER_TYPE_ID),
    raceID,
    bloodlineID: toPositiveInteger(existing.bloodlineID, 1),
    ancestryID: toPositiveInteger(existing.ancestryID, 1),
    schoolID: toPositiveInteger(existing.schoolID, 11),
    // The saved actor owns employment. If an older row only has the private
    // affiliation, preserve it instead of adopting a changed profile employer.
    corporationID: hasAuthoredCorporationID
      ? assignedCorporationID
      : toPositiveInteger(existing.corporationID, assignedCorporationID),
    allianceID: hasAuthoredAllianceID
      ? assignedAllianceID
      : toPositiveInteger(existing.allianceID, assignedAllianceID),
    warFactionID: hasAuthoredWarFactionID
      ? assignedWarFactionID
      : toPositiveInteger(existing.warFactionID, assignedWarFactionID),
    factionID: hasAuthoredFactionID
      ? assignedFactionID
      : toPositiveInteger(existing.factionID, assignedFactionID),
    affiliationRevision: PILOT_AFFILIATION_REVISION,
    securityStatus: Number.isFinite(Number(existing.securityStatus))
      ? Number(existing.securityStatus)
      : Number(profile && profile.securityStatus || 0),
    createDateTime: String(existing.createDateTime || buildCreatedAt(actorNumber)),
    portraitSourceCharacterID,
    // Final once it comes from the shipped pool: this release gives every pilot one face,
    // and nothing ever chooses again. Without the pool file the stand-in stays unlocked.
    portraitLocked: keepPortrait || portraitPoolIsShipped,
    portraitRevision: PILOT_PORTRAIT_REVISION,
    title: String(existing.title || assignedTitle),
  };
}

function hasCurrentStablePilotIdentity(actor) {
  const identity = actor && actor.pilot;
  if (!identity || typeof identity !== "object") {
    return false;
  }
  if (
    toPositiveInteger(identity.characterID, 0) <= 0 ||
    (Number(identity.characterID) > LEGACY_PILOT_CHARACTER_ID_BASE &&
      Number(identity.characterID) <= LEGACY_PILOT_CHARACTER_ID_BASE + 5_000) ||
    !String(identity.characterName || "").trim() ||
    toPositiveInteger(identity.nameRevision, 0) < PILOT_NAME_REVISION ||
    toPositiveInteger(identity.affiliationRevision, 0) < PILOT_AFFILIATION_REVISION ||
    toPositiveInteger(identity.portraitSourceCharacterID, 0) <= 0 ||
    // Not final yet: it gets its one face now, unless the pool file is missing.
    (!hasFinalPortrait(identity) && loadPortraitAgentPool() && portraitPoolIsShipped)
  ) {
    return false;
  }
  const authoredAffiliations = [
    ["corporationID", "corporationID", false],
    ["allianceID", "allianceID", true],
    ["warFactionID", "warFactionID", true],
    ["factionID", "factionID", false],
    ["raceID", "raceID", false],
  ];
  return authoredAffiliations.every(([actorField, identityField, zeroIsAuthored]) => {
    if (
      zeroIsAuthored &&
      actor &&
      Object.prototype.hasOwnProperty.call(actor, actorField)
    ) {
      return toPositiveInteger(actor[actorField], 0) ===
        toPositiveInteger(identity[identityField], 0);
    }
    const authoredValue = toPositiveInteger(actor[actorField], 0);
    return authoredValue <= 0 ||
      authoredValue === toPositiveInteger(identity[identityField], 0);
  });
}

function resolvePilotCapabilities(actor) {
  const authored = Array.isArray(actor && actor.capabilities)
    ? actor.capabilities.map((entry) => String(entry || "").trim()).filter(Boolean)
    : [];
  const role = roleTaxonomy.resolveRole(actor && actor.role);
  return [...new Set(
    authored.length > 0 ? authored : roleTaxonomy.getRoleCapabilities(role),
  )];
}

function buildPilotRecord(actor, identity, options = {}) {
  const role = String(actor && actor.role || "traffic");
  const factionID = toPositiveInteger(identity.factionID, 0) || null;
  const capabilities = resolvePilotCapabilities(actor);
  const presence = options.presence && typeof options.presence === "object"
    ? options.presence
    : {};
  const solarSystemID = toPositiveInteger(
    presence.solarSystemID,
    toPositiveInteger(actor && actor.currentSystemID, 0),
  );
  const stationID = toPositiveInteger(presence.stationID, 0) || null;
  const localVisible = presence.localVisible !== false && solarSystemID > 0;
  const assignment = String(
    presence.assignment || actor && actor.currentAssignment || role,
  ).trim() || role;
  return {
    characterID: identity.characterID,
    characterName: identity.characterName,
    ownerNameID: null,
    typeID: identity.typeID,
    gender: identity.gender,
    raceID: identity.raceID,
    bloodlineID: identity.bloodlineID,
    ancestryID: identity.ancestryID,
    schoolID: identity.schoolID,
    corporationID: identity.corporationID,
    allianceID: identity.allianceID || null,
    warFactionID: identity.warFactionID || null,
    militiaFactionID: identity.warFactionID || null,
    factionID,
    empireID: factionID,
    securityStatus: identity.securityStatus,
    securityRating: identity.securityStatus,
    createDateTime: identity.createDateTime,
    startDateTime: identity.createDateTime,
    solarSystemID,
    stationID,
    homeStationID: toPositiveInteger(actor && actor.homeStationID, 0) || null,
    homeStationName: String(actor && actor.homeStationName || ""),
    homeSolarSystemID: toPositiveInteger(actor && actor.homeSystemID, 0) || null,
    homeSolarSystemName: String(actor && actor.homeSystemName || ""),
    homeCorporationID: toPositiveInteger(actor && actor.corporationID, identity.corporationID),
    homeCorporationName: String(actor && actor.corporationName || ""),
    homeFactionID: toPositiveInteger(actor && actor.factionID, identity.factionID),
    homeFactionName: String(actor && actor.factionName || ""),
    description: `${identity.title}. Qualified for ${capabilities.join(", ")}; currently assigned to ${assignment}.`,
    title: identity.title,
    shortName: "none",
    bounty: 0,
    portraitSourceCharacterID: identity.portraitSourceCharacterID,
    syntheticNpcPilot: true,
    loginDisabled: true,
    accountID: 0,
    actorID: String(actor && actor.actorID || ""),
    role,
    capabilities,
    currentAssignment: assignment,
    presenceState: String(presence.state || (stationID ? "docked" : "in_space")),
    localVisible,
    corporationChatVisible: presence.corporationChatVisible === true,
    pilotSourceID: normalizeSourceID(options.sourceID),
  };
}

function prepareActorIdentity(actor, fallbackIndex, options) {
  if (hasCurrentStablePilotIdentity(actor)) {
    countFinalPortrait(actor, actor.pilot);
    return { identity: actor.pilot, changed: false };
  }
  const profile = typeof options.getProfile === "function"
    ? options.getProfile(actor.profileID, actor) || {} : {};
  actor.pilot = cloneValue(buildStablePilotIdentity(actor, getActorNumber(actor, fallbackIndex), profile));
  countFinalPortrait(actor, actor.pilot);
  return { identity: actor.pilot, changed: true };
}

// Saved final faces first, so a pilot given a face earlier in the list cannot take one
// that a later pilot already wears.
function countSavedPortraits(actors) {
  for (const actor of actors) {
    // Any saved final face counts, whatever else about the identity is out of date.
    if (hasFinalPortrait(actor.pilot)) {
      countFinalPortrait(actor, actor.pilot);
    }
  }
}

// Assign presentation identities without publishing directory or Local records.
// Startup saves these actors before syncActors makes their presence observable.
function prepareActorIdentities(actors = [], options = {}) {
  const list = (Array.isArray(actors) ? actors : Object.values(actors || {}))
    .filter((actor) => actor && typeof actor === "object")
    .sort((left, right) => getActorNumber(left, 1) - getActorNumber(right, 1));
  countSavedPortraits(list);
  const changedActorIDs = [];
  for (const [index, actor] of list.entries()) {
    if (prepareActorIdentity(actor, index + 1, options).changed) changedActorIDs.push(actor.actorID);
  }
  return { changedActorIDs };
}

function syncActors(actors = [], options = {}) {
  const sourceID = normalizeSourceID(options.sourceID);
  const list = (Array.isArray(actors) ? actors : Object.values(actors || {}))
    .filter((actor) => actor && typeof actor === "object")
    .sort((left, right) => getActorNumber(left, 1) - getActorNumber(right, 1));
  countSavedPortraits(list);
  const nextByCharacterID = new Map();
  let identitiesChanged = false;

  for (let index = 0; index < list.length; index += 1) {
    const actor = list[index];
    const prepared = prepareActorIdentity(actor, index + 1, options);
    const identity = prepared.identity;
    identitiesChanged ||= prepared.changed;
    const record = buildPilotRecord(actor, identity, {
      sourceID,
      presence: typeof options.resolvePresence === "function"
        ? options.resolvePresence(actor) || {}
        : {},
    });
    nextByCharacterID.set(record.characterID, record);
  }

  const removedCharacterIDs = [];
  for (const [characterID, existingSourceID] of pilotSourceByCharacterID) {
    if (existingSourceID !== sourceID || nextByCharacterID.has(characterID)) {
      continue;
    }
    pilotsByCharacterID.delete(characterID);
    pilotSourceByCharacterID.delete(characterID);
    uncountPortrait(characterID);
    removedCharacterIDs.push(characterID);
    pilotNamesRevision += 1;
  }
  for (const [characterID, pilot] of nextByCharacterID) {
    notePilotName(pilotsByCharacterID.get(characterID), pilot);
    pilotsByCharacterID.set(characterID, pilot);
    pilotSourceByCharacterID.set(characterID, sourceID);
  }
  rebuildPilotsBySystem();

  return {
    sourceID,
    identitiesChanged,
    pilots: [...nextByCharacterID.values()].map(cloneValue),
    removedCharacterIDs,
  };
}

function syncActorChanges(actors = [], options = {}) {
  const sourceID = normalizeSourceID(options.sourceID);
  const list = (Array.isArray(actors) ? actors : Object.values(actors || {}))
    .filter((actor) => actor && typeof actor === "object");
  const changedCharacterIDs = new Set();
  const affectedSystemIDs = new Set();
  const changedVisiblePilotsBySystemID = new Map();
  const changedPilots = [];
  let identitiesChanged = false;

  for (let index = 0; index < list.length; index += 1) {
    const actor = list[index];
    const prepared = prepareActorIdentity(actor, index + 1, options);
    const identity = prepared.identity;
    identitiesChanged ||= prepared.changed;
    const record = buildPilotRecord(actor, identity, {
      sourceID,
      presence: typeof options.resolvePresence === "function"
        ? options.resolvePresence(actor) || {}
        : {},
    });
    const previous = pilotsByCharacterID.get(record.characterID) || null;
    pilotSourceByCharacterID.set(record.characterID, sourceID);
    if (previous && previous.localVisible && previous.solarSystemID > 0) {
      affectedSystemIDs.add(previous.solarSystemID);
    }
    if (record.localVisible && record.solarSystemID > 0) {
      affectedSystemIDs.add(record.solarSystemID);
    }
    if (previous && JSON.stringify(previous) === JSON.stringify(record)) {
      continue;
    }
    notePilotName(previous, record);
    pilotsByCharacterID.set(record.characterID, record);
    changedCharacterIDs.add(record.characterID);
    changedPilots.push(cloneValue(record));
    if (record.localVisible && record.solarSystemID > 0) {
      if (!changedVisiblePilotsBySystemID.has(record.solarSystemID)) {
        changedVisiblePilotsBySystemID.set(record.solarSystemID, []);
      }
      changedVisiblePilotsBySystemID.get(record.solarSystemID).push(record);
    }
  }

  if (changedCharacterIDs.size > 0) {
    for (const systemID of affectedSystemIDs) {
      const nextPilots = (pilotsBySystemID.get(systemID) || [])
        .filter((pilot) => !changedCharacterIDs.has(pilot.characterID));
      nextPilots.push(...(changedVisiblePilotsBySystemID.get(systemID) || []));
      nextPilots.sort((left, right) => left.characterID - right.characterID);
      if (nextPilots.length > 0) {
        pilotsBySystemID.set(systemID, nextPilots);
      } else {
        pilotsBySystemID.delete(systemID);
      }
    }
  }

  return {
    sourceID,
    identitiesChanged,
    pilots: changedPilots,
    affectedSystemIDs: [...affectedSystemIDs],
  };
}

function getPilotRecord(characterID) {
  const pilot = pilotsByCharacterID.get(toPositiveInteger(characterID, 0));
  return pilot ? cloneValue(pilot) : null;
}

// "Is this character one of ours, and locked out of login?" -- the question the
// skills service and the research bridge both ask before refusing a write. It
// lives here because this module owns the record both of them were reading.
// Note this is not the same question `livingWorldReset.isSyntheticPilotID` asks:
// that one answers from the ID range alone, because a reset runs while this
// directory is being torn down and rebuilt.
function isSyntheticPilot(characterID) {
  const pilot = pilotsByCharacterID.get(toPositiveInteger(characterID, 0));
  return Boolean(pilot && pilot.syntheticNpcPilot === true && pilot.loginDisabled === true);
}

// Per solar system: [Local-visible pilots, docked ones]. Counts only, no record is cloned (listPilots
// clones every record, 200-300 ms at 20k pilots); the map statistics read this (#391).
function countPilotsBySystem() {
  const counts = new Map();
  for (const pilot of pilotsByCharacterID.values()) {
    const systemID = toPositiveInteger(pilot.solarSystemID, 0);
    if (pilot.localVisible === false || systemID <= 0) continue;
    let row = counts.get(systemID);
    if (!row) counts.set(systemID, row = [0, 0]);
    row[0] += 1;
    if (pilot.presenceState === "docked" || pilot.stationID) row[1] += 1;
  }
  return counts;
}

function listPilots() {
  return [...pilotsByCharacterID.values()].map(cloneValue);
}

// Name and ID only, for the people search's index: listPilots clones every
// whole record, which is the cost the index exists to avoid.
function listPilotNames() {
  const names = [];
  for (const pilot of pilotsByCharacterID.values()) {
    names.push({ characterID: pilot.characterID, characterName: pilot.characterName });
  }
  return names;
}

// Which agent's face each pilot wears, for the image process: it serves the
// portraits but runs on its own and has no pilots in its copy of this module.
function listPortraitSources() {
  const sources = {};
  for (const pilot of pilotsByCharacterID.values()) {
    sources[pilot.characterID] = pilot.portraitSourceCharacterID;
  }
  return sources;
}

// The agents whose faces pilots wear, for a portrait download tool. Written next to the
// portraits (a derived list, not a save), and only when it changed.
function publishAssignedPortraitAgents() {
  const agentIDs = [...new Set(
    [...pilotsByCharacterID.values()]
      .map((pilot) => toPositiveInteger(pilot.portraitSourceCharacterID, 0))
      .filter(isPortraitAgentID),
  )].sort((left, right) => left - right);
  const body = `${JSON.stringify({ version: 1, agentIDs })}\n`;
  if (body === publishedAssignedPortraits) {
    return agentIDs.length;
  }
  const { resolveRuntimeImagesDir } = require(path.join(__dirname, "../../../gameStore/storeRoot"));
  const target = path.join(resolveRuntimeImagesDir(), "Character", ASSIGNED_PORTRAITS_FILE);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(`${target}.tmp`, body);
  fs.renameSync(`${target}.tmp`, target);
  publishedAssignedPortraits = body;
  return agentIDs.length;
}

// b30 hireling pass: the character IDs one source holds, read from the source index,
// with no record cloned. listPilots clones every record (above) and the hireling pass
// used it every 5 s only to find its own few pilots among every Living Universe pilot.
function listCharacterIDsBySource(sourceID) {
  const wanted = normalizeSourceID(sourceID);
  const characterIDs = [];
  for (const [characterID, pilotSourceID] of pilotSourceByCharacterID) {
    if (pilotSourceID === wanted) characterIDs.push(characterID);
  }
  return characterIDs;
}

function getPilotNamesRevision() {
  return pilotNamesRevision;
}

function removePilots(characterIDs = [], options = {}) {
  const sourceID = options.sourceID === undefined
    ? null
    : normalizeSourceID(options.sourceID);
  const removed = [];
  for (const value of Array.isArray(characterIDs) ? characterIDs : [characterIDs]) {
    const characterID = toPositiveInteger(value, 0);
    if (!characterID || !pilotsByCharacterID.has(characterID)) {
      continue;
    }
    if (
      sourceID &&
      pilotSourceByCharacterID.get(characterID) !== sourceID
    ) {
      continue;
    }
    const pilot = pilotsByCharacterID.get(characterID);
    pilotsByCharacterID.delete(characterID);
    pilotSourceByCharacterID.delete(characterID);
    uncountPortrait(characterID);
    removed.push(cloneValue(pilot));
  }
  if (removed.length > 0) {
    pilotNamesRevision += 1;
    rebuildPilotsBySystem();
  }
  return {
    sourceID,
    removed,
    removedCharacterIDs: removed.map((pilot) => pilot.characterID),
  };
}

function getPortraitSourceCharacterID(characterID) {
  const pilot = pilotsByCharacterID.get(toPositiveInteger(characterID, 0));
  return pilot ? toPositiveInteger(pilot.portraitSourceCharacterID, 0) : 0;
}

function clear(options = {}) {
  if (options && options.sourceID !== undefined) {
    const sourceID = normalizeSourceID(options.sourceID);
    const characterIDs = [...pilotSourceByCharacterID]
      .filter(([, pilotSourceID]) => pilotSourceID === sourceID)
      .map(([characterID]) => characterID);
    return removePilots(characterIDs, { sourceID });
  }
  const removed = [...pilotsByCharacterID.values()].map(cloneValue);
  pilotsByCharacterID.clear();
  pilotsBySystemID.clear();
  pilotSourceByCharacterID.clear();
  portraitUseByAgentID.clear();
  portraitCountedByActorID.clear();
  portraitActorByCharacterID.clear();
  pilotNamesRevision += 1;
  return {
    sourceID: null,
    removed,
    removedCharacterIDs: removed.map((pilot) => pilot.characterID),
  };
}

module.exports = {
  PILOT_CHARACTER_ID_BASE,
  PILOT_AFFILIATION_REVISION,
  DEFAULT_PILOT_SOURCE_ID,
  PILOT_NAME_REVISION,
  PILOT_PORTRAIT_REVISION,
  clear,
  countPilotsBySystem,
  getPilotNamesRevision,
  getPilotRecord,
  getPortraitSourceCharacterID,
  isSyntheticPilot,
  listCharacterIDsBySource,
  listPilotNames,
  listPilots,
  listPortraitSources,
  publishAssignedPortraitAgents,
  loadPortraitAgentPool,
  removePilots,
  prepareActorIdentities,
  syncActorChanges,
  syncActors,
  _testing: {
    buildPilotRecord,
    buildPilotName,
    buildNameAuthority,
    buildStablePilotIdentity,
    getActorNumber,
    resolvePilotCapabilities,
  },
};

// Registered here, at load, rather than at Living Universe bootstrap, and that
// is the whole safety argument: a synthetic pilot lives in this module's own
// map, so there is no moment in which one exists and the predicate answering
// for it is missing. A bootstrap step could be forgotten or ordered wrongly;
// loading the module that holds the pilots cannot be.
//
// One registration, into the neutral authority under services/_shared/. Every
// stock service that used to require this module by path now asks that one --
// including the research seam under services/agent/, which forwards to it.
syntheticPilotAuthority.registerPilotDirectory(module.exports);
// #391: the map statistics (a stock service) read the per-system count through this registration.
require("../../../services/map/livingMapActivity").registerPilotCounter(countPilotsBySystem);
