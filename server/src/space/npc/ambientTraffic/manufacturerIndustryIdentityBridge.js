"use strict";

// The ambient Manufacturer actor is the person.  The economy keeps its own
// row because jobs, skills and reservations are a different persistence
// concern, but that row is an extension of the actor and never another person.
//
// `pilotID` remains the legacy numeric character reference used by existing
// jobs and split-storage keys.  `manufacturerIdentityID` is the explicit link
// that makes the relationship durable.  It is deliberately derived from the
// persisted actor ID, not from a numeric ID range: numeric ranges are useful
// client compatibility details, not identity authority.

const idleState = require("../../../_secondary/manufacturerIdleState");
const { simNow } = require("./livingSimClock");

const IDENTITY_KIND = "living-universe-manufacturer";
const IDENTITY_REVISION = 1;
const IDENTITY_PREFIX = "manufacturer:";
const LEGACY_IDENTITY_PREFIX = "manufacturer:legacy-pilot:";
const PILOT_CHARACTER_ID_BASE = 2_120_000_000;
const UNKNOWN_OPERATIONAL_REASON = "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244";


function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function text(value) {
  return String(value == null ? "" : value).trim();
}

function isManufacturerRole(value) {
  return text(value).toLowerCase() === "manufacturer";
}

function isManufacturerActor(actor) {
  if (!actor || typeof actor !== "object") return false;
  // `role` is the individual pilot's canonical role. `roleAssignment` and
  // `coverageRoles` may describe a whole mixed flight whose first slot is the
  // Manufacturer position (for example Manufacturer + two haulers), so they
  // cannot promote every actor in that flight into a second Manufacturer.
  if (isManufacturerRole(actor.role)) return true;
  if (text(actor.role)) return false;
  if (!isManufacturerRole(actor.roleAssignment)) return false;
  const coverageRoles = Array.isArray(actor.coverageRoles)
    ? actor.coverageRoles.filter(Boolean)
    : [];
  return coverageRoles.length === 0 || coverageRoles.every(isManufacturerRole);
}

function isResearchSpecialization(value) {
  if (!value || typeof value !== "object") return false;
  if (value.researchSpecialization === true || value.researcherSpecialization === true) {
    return true;
  }
  const career = text(value.career).toLowerCase();
  if (career === "researcher" || career === "research") return true;
  const assignment = text(
    value.specialization || value.roleAssignment || value.currentAssignment,
  ).toLowerCase();
  return assignment === "researcher" || assignment === "research" ||
    assignment.includes("research");
}

function getActorID(value) {
  return text(value && value.actorID);
}

function getActorNumber(value) {
  const match = getActorID(value).match(/(\d+)$/);
  return match ? toPositiveInt(match[1], 0) : 0;
}

function getIdentityID(value) {
  if (!value || typeof value !== "object") return "";
  const actorID = getActorID(value);
  if (actorID && isManufacturerActor(value)) {
    // An actor's stable ID is authoritative even if a persisted projection on
    // that actor still carries an obsolete explicit identity field.
    return `${IDENTITY_PREFIX}${actorID}`;
  }
  for (const field of [
    "manufacturerIdentityID",
    "authoritativeManufacturerID",
    "manufacturerPilotID",
  ]) {
    const candidate = text(value[field]);
    if (candidate) return candidate;
  }
  const identityLink = value.identityLink;
  if (identityLink && typeof identityLink === "object") {
    const candidate = text(identityLink.manufacturerIdentityID);
    if (candidate) return candidate;
  }
  return actorID && (
    isManufacturerActor(value) ||
    value.identityKind === IDENTITY_KIND ||
    text(value.authoritativeActorID)
  ) ? `${IDENTITY_PREFIX}${actorID}` : "";
}

function getCharacterID(value) {
  if (!value || typeof value !== "object") return 0;
  const explicit = toPositiveInt(
    value.authoritativeCharacterID,
    toPositiveInt(
      value.characterID,
      toPositiveInt(
        value.pilot && value.pilot.characterID,
        toPositiveInt(value.pilotID, 0),
      ),
    ),
  );
  if (explicit > 0) return explicit;
  // Pilot presence is synchronized after the population is built.  The
  // directory and this bridge therefore share the same deterministic fallback
  // for a fresh Manufacturer actor, so the first economy pulse cannot omit
  // the actor merely because its presentation record has not been attached.
  const actorNumber = isManufacturerActor(value) ? getActorNumber(value) : 0;
  return actorNumber > 0 ? PILOT_CHARACTER_ID_BASE + actorNumber : 0;
}

function getPilotName(value) {
  if (!value || typeof value !== "object") return "";
  return text(
    value.name || value.characterName || value.pilot && value.pilot.characterName,
  );
}

function identityForActor(actor) {
  if (!isManufacturerActor(actor)) return null;
  const actorID = getActorID(actor);
  if (!actorID) return null;
  // The population actor is the authority. Identity fields on the actor are
  // persisted projections and may be stale after an interrupted migration;
  // trusting one here would make a bad projection authoritative on restart.
  const manufacturerIdentityID = `${IDENTITY_PREFIX}${actorID}`;
  return {
    identityKind: IDENTITY_KIND,
    identityRevision: IDENTITY_REVISION,
    manufacturerIdentityID,
    authoritativeManufacturerID: manufacturerIdentityID,
    authoritativeActorID: actorID,
    authoritativeCharacterID: getCharacterID(actor) || null,
  };
}

function ensureActorIdentity(actor) {
  const identity = identityForActor(actor);
  if (!identity) return { changed: false, identity: null };
  let changed = false;
  for (const [field, value] of Object.entries(identity)) {
    if (actor[field] !== value) {
      actor[field] = value;
      changed = true;
    }
  }
  return { changed, identity };
}

function listManufacturerActors(actors = []) {
  const list = Array.isArray(actors) ? actors : Object.values(actors || {});
  const byIdentity = new Map();
  for (const actor of list) {
    if (!isManufacturerActor(actor)) continue;
    const identity = identityForActor(actor);
    if (!identity || byIdentity.has(identity.manufacturerIdentityID)) continue;
    byIdentity.set(identity.manufacturerIdentityID, actor);
  }
  return [...byIdentity.values()];
}

function skillMapFromActor(actor) {
  const map = {};
  const skills = Array.isArray(actor && actor.pilotSkills) ? actor.pilotSkills : [];
  for (const skill of skills) {
    const typeID = toPositiveInt(skill && (skill.typeID || skill.skillTypeID), 0);
    const level = Math.max(0, Math.min(5, Math.trunc(Number(skill && skill.level) || 0)));
    if (typeID > 0 && level > 0) map[String(typeID)] = level;
  }
  return map;
}

function actorLinkMatchesRow(actor, row) {
  const identity = identityForActor(actor);
  if (!identity || !row || typeof row !== "object") return false;
  if (getIdentityID(row) === identity.manufacturerIdentityID) return true;
  if (
    text(row.authoritativeActorID) &&
    text(row.authoritativeActorID) === identity.authoritativeActorID
  ) {
    return true;
  }
  // A character ID is an exact identity assertion. It is not a range or a
  // prefix test, and only runs when both sides carry the character field.
  const actorCharacterID = identity.authoritativeCharacterID;
  const rowCharacterID = toPositiveInt(row.characterID, 0);
  return actorCharacterID > 0 && rowCharacterID > 0 && actorCharacterID === rowCharacterID;
}

function buildIntrinsicCapability(row) {
  const manufacturingSlots = toPositiveInt(row && row.manufacturingSlots, 0);
  const researchSlots = toPositiveInt(row && row.researchSlots, 0);
  // The base slot is the authored Manufacturer capability. Detailed skill
  // presentation can arrive later (and the versioned R&D policy fills that
  // projection), so missing presentation data must not turn a person into an
  // allegedly incapable worker.
  const manufacturingSkillsValid = manufacturingSlots > 0;
  const researchSkillsValid = researchSlots > 0;
  const manufacturingCapable = manufacturingSkillsValid;
  const researchCapable = researchSkillsValid;
  const identityID = getIdentityID(row) || null;
  return {
    allocated: true,
    intrinsic: true,
    capable: manufacturingCapable && researchCapable,
    identityID,
    manufacturing: {
      allocated: true,
      intrinsic: true,
      capable: manufacturingCapable,
      skillsValid: manufacturingSkillsValid,
      slots: manufacturingSlots,
      identityID,
      blocker: manufacturingCapable ? null : "NO_MANUFACTURING_SLOTS_OR_SKILLS",
    },
    research: {
      allocated: true,
      intrinsic: true,
      capable: researchCapable,
      skillsValid: researchSkillsValid,
      slots: researchSlots,
      identityID,
      blocker: researchCapable ? null : "NO_RESEARCH_SLOTS_OR_SKILLS",
    },
    manufacturingSlots,
    researchSlots,
  };
}

function buildIndustryWorkAvailability(row, stationByID) {
  const stationID = toPositiveInt(row && row.stationID, 0);
  if (!stationID) {
    return {
      allocated: true,
      available: false,
      usable: false,
      operational: false,
      schedulerEligible: false,
      status: "unavailable",
      blocker: "NO_REAL_PRODUCTION_STATION_OR_WORK_PATH",
    };
  }
  const station = stationByID && typeof stationByID.get === "function"
    ? stationByID.get(stationID)
    : null;
  if (!station) {
    return {
      allocated: true,
      available: false,
      usable: false,
      operational: false,
      schedulerEligible: false,
      status: "unavailable",
      blocker: "PRODUCTION_STATION_NOT_IN_CATALOG",
    };
  }
  const production = station.production && typeof station.production === "object"
    ? Object.keys(station.production)
    : [];
  if (production.length <= 0) {
    return {
      allocated: true,
      available: false,
      usable: false,
      operational: false,
      schedulerEligible: false,
      status: "unavailable",
      blocker: "NO_PRODUCTION_QUEUE_OR_FACILITY_AT_STATION",
    };
  }
  return {
    allocated: true,
    available: true,
    usable: true,
    // Facility eligibility is unchanged. Display reasons are evidence recorded
    // by the scheduler, never a guess from the facility catalog.
    operational: false,
    schedulerEligible: true,
    status: "unknown",
    blocker: idleState.workBlocker(row),
    stationID,
  };
}

// "Operational" is a claim about running work, not about a facility. Evidence
// that qualifies it is a running line ("active") or, from the role-work
// contract, an authorized ready Manufacturer ("idle_ready"); "operational" is
// the older spelling of the same claim. A facility-backed row whose work
// contract is still unresolved (#244) carries operational:false and stays unknown.
const OPERATIONAL_WORK_STATUSES = new Set(["operational", "active", "idle_ready"]);

function isWorkOperational(availability) {
  return Boolean(availability && availability.operational === true &&
    OPERATIONAL_WORK_STATUSES.has(text(availability.status)) &&
    availability.blocker !== UNKNOWN_OPERATIONAL_REASON);
}

// Kept as the legacy bridge name for callers that only need the old shape.
// It now describes industry work availability; intrinsic capability is in
// buildIntrinsicCapability and row.intrinsicCapability.
function buildCapability(row, stationByID) {
  return buildIndustryWorkAvailability(row, stationByID);
}

function isIndustryWorkSchedulable(row) {
  if (row && (row.retirementOperationID || row.capsuleerRecovery)) return false;
  const availability = row && (
    row.industryWorkAvailability || row.workAvailability || row.productionWorkAvailability
  );
  return Boolean(availability && availability.schedulerEligible === true);
}

function skillLevelFromMap(skills, typeID) {
  return Math.max(0, Math.min(5, Math.trunc(Number(skills && skills[String(typeID)]) || 0)));
}

function stateValue(actor, previous, fields, fallback = null) {
  for (const field of fields) {
    if (actor && actor[field] !== undefined) return cloneValue(actor[field]);
    if (previous && previous[field] !== undefined) return cloneValue(previous[field]);
  }
  return fallback;
}

function buildPilotRow(actor, existing = null, options = {}) {
  const identity = identityForActor(actor);
  if (!identity) return null;
  const previous = existing && typeof existing === "object" ? existing : {};
  const characterID = identity.authoritativeCharacterID || getCharacterID(previous);
  const pilotID = toPositiveInt(previous.pilotID, characterID);
  if (!pilotID) return null;
  const pilot = actor && actor.pilot && typeof actor.pilot === "object"
    ? actor.pilot
    : {};
  const actorSkills = skillMapFromActor(actor);
  const researchSpecialization = isResearchSpecialization(previous) ||
    isResearchSpecialization(actor);
  const row = {
    ...cloneValue(previous),
    ...identity,
    actorID: identity.authoritativeActorID,
    pilotID,
    characterID: characterID || pilotID,
    name: text(previous.name) || text(pilot.characterName) || getPilotName(actor),
    corporationID: toPositiveInt(previous.corporationID, toPositiveInt(actor.corporationID, 0)),
    stationID: toPositiveInt(previous.stationID, toPositiveInt(actor.homeStationID, 0)),
    systemID: toPositiveInt(previous.systemID, toPositiveInt(actor.homeSystemID || actor.currentSystemID, 0)),
    factionID: toPositiveInt(previous.factionID, toPositiveInt(actor.factionID, 0)),
    operatingFactionID: toPositiveInt(
      previous.operatingFactionID,
      toPositiveInt(actor.factionID, 0),
    ),
    raceID: toPositiveInt(previous.raceID, toPositiveInt(actor.raceID, 0)),
    career: "manufacturer",
    role: "manufacturer",
    identityStatus: "authoritative",
    identitySource: "living-universe-manufacturer-actor",
    countsAsPopulation: true,
    researchSpecialization,
    skills: Object.keys(previous.skills || {}).length > 0
      ? cloneValue(previous.skills)
      : actorSkills,
    currentAssignment: stateValue(actor, previous, ["currentAssignment", "assignment"], null),
    assignmentState: stateValue(actor, previous, ["assignmentState", "workState"], "unassigned"),
    reservationState: stateValue(actor, previous,
      ["reservationState", "reservationStatus"], "none"),
    reservationID: stateValue(actor, previous,
      ["reservationID", "productionReservationID", "researchReservationID"], null),
    activeWorkID: stateValue(actor, previous,
      ["activeWorkID", "industryJobID", "researchJobID"], null),
    stockReservationID: stateValue(actor, previous, ["stockReservationID"], null),
    stockDrawn: stateValue(actor, previous, ["stockDrawn"], false),
    capsuleerRecovery: cloneValue(actor.capsuleerRecovery || null),
    manufacturerResearchTravel: cloneValue(actor.manufacturerResearchTravel || null),
    retirementOperationID: stateValue(actor, previous, ["retirementOperationID"], null),
  };
  idleState.normalize(row);
  const skills = row.skills || actorSkills;
  const manufacturingSlots = 1 + skillLevelFromMap(skills, 3387) +
    skillLevelFromMap(skills, 24625);
  const researchSlots = 1 + skillLevelFromMap(skills, 3406) +
    skillLevelFromMap(skills, 24624);
  row.manufacturingSlots = Math.max(
    manufacturingSlots,
    toPositiveInt(previous.manufacturingSlots, 0),
  );
  row.researchSlots = Math.max(
    researchSlots,
    toPositiveInt(previous.researchSlots, 0),
  );
  const stationByID = options.stationByID;
  row.intrinsicCapability = buildIntrinsicCapability(row);
  row.productionCapability = {
    ...row.intrinsicCapability.manufacturing,
    identityID: identity.manufacturerIdentityID,
  };
  row.productionCapable = row.intrinsicCapability.manufacturing.capable;
  row.productionCapabilityBlocker = row.productionCapability.blocker;
  row.researchCapability = {
    ...row.intrinsicCapability.research,
    specialization: researchSpecialization,
    identityID: identity.manufacturerIdentityID,
  };
  row.researchCapable = row.intrinsicCapability.research.capable;
  row.researchCapacity = row.researchCapability;
  row.industryWorkAvailability = buildIndustryWorkAvailability(row, stationByID);
  if (row.pirateWorkplaceAssignment?.status === "waiting") {
    row.industryWorkAvailability = { ...row.industryWorkAvailability, schedulerEligible: false,
      blocker: "WORKPLACE_MOVE_WAITING_FOR_CURRENT_WORK" };
  }
  if (row.manufacturerWorkplaceInheritancePending === true) {
    row.industryWorkAvailability = { ...row.industryWorkAvailability, schedulerEligible: false,
      blocker: "WORKPLACE_INHERITANCE_SOURCE_MISSING" };
  }
  row.workAvailability = row.industryWorkAvailability;
  row.workAvailabilityBlocker = row.industryWorkAvailability.blocker;
  return row;
}

function buildLegacyIdentity(row) {
  const pilotID = getCharacterID(row);
  return pilotID > 0 ? `${LEGACY_IDENTITY_PREFIX}${pilotID}` : "";
}

function isMigrationPending(row) {
  return Boolean(row && (
    row.identityStatus === "migration-pending" ||
    row.countsAsPopulation === false
  ));
}

function isAuthoritativeRow(row) {
  return Boolean(row && !isMigrationPending(row) && row.identityStatus !== "projection");
}

function rowPreference(row) {
  if (!row || typeof row !== "object") return 0;
  const authoritative = row.identityStatus === "authoritative" &&
    row.countsAsPopulation !== false;
  const pending = isMigrationPending(row);
  const hasActiveProjection = Boolean(
    row.activeWorkID || row.reservationID || row.researchReservation ||
    row.researchPresence || row.activeJourney || row.manufacturingJourney ||
    row.researchJourney || row.projectReservation,
  );
  return (authoritative ? 32 : 0) +
    (row.identitySource === "living-universe-manufacturer-actor" ? 8 : 0) +
    (row.countsAsPopulation === false ? -16 : 0) +
    (pending ? -4 : 0) +
    (row.identityDuplicateOf ? -4 : 2) +
    (hasActiveProjection ? 4 : 0) +
    (row.manufacturerResearchSkillProfile ? 1 : 0) +
    (row.lastAssignedAtMs ? 1 : 0);
}

function rowStableKey(row) {
  if (!row || typeof row !== "object") return "";
  const pilotID = toPositiveInt(row.pilotID, 0);
  const characterID = toPositiveInt(row.characterID, 0);
  return [
    pilotID > 0 ? String(pilotID).padStart(16, "0") : "~",
    characterID > 0 ? String(characterID).padStart(16, "0") : "~",
    getIdentityID(row),
    text(row.name),
  ].join("\u0000");
}

function compareRows(left, right) {
  const preferenceDelta = rowPreference(left) - rowPreference(right);
  if (preferenceDelta !== 0) return preferenceDelta;
  return rowStableKey(right).localeCompare(rowStableKey(left));
}

function preferredRow(current, candidate) {
  if (!current) return candidate || null;
  if (!candidate) return current;
  return compareRows(candidate, current) > 0 ? candidate : current;
}

function uniqueRows(rows = [], options = {}) {
  const byIdentity = new Map();
  const duplicates = [];
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row !== "object") continue;
    // Legacy pilot ID is the existing row authority. Character ID is a
    // compatibility alias only: old fixtures and saved rows can reuse a
    // character-shaped value while their pilot references remain distinct.
    const legacyID = text(row.pilotID) || text(row.characterID) || getCharacterID(row);
    const identity = getIdentityID(row) ||
      (legacyID ? `legacy-pilot:${legacyID}` : `legacy-row:${index}`);
    if (!identity) continue;
    const previous = byIdentity.get(identity);
    if (!previous || compareRows(row, previous) > 0) {
      if (previous) duplicates.push(previous);
      byIdentity.set(identity, row);
    } else {
      duplicates.push(row);
    }
  }
  if (options.includeDuplicates === true) {
    return { rows: [...byIdentity.values()], duplicates };
  }
  return { rows: [...byIdentity.values()], duplicates };
}

function linkReferenceRow(row, rowByPilotID, rowByCharacterID, rowByIdentity) {
  if (!row || typeof row !== "object") return false;
  let identity = getIdentityID(row);
  // A stale explicit value must not block recovery through the legacy exact
  // pilot/character reference. Only accept an existing link as authoritative;
  // otherwise the migration below can replace it with the current actor link.
  if (!rowByIdentity.has(identity)) identity = "";
  if (!identity) {
    const candidateIDs = [row.pilotID, row.personID, row.workerID, row.characterID]
      .map(value => toPositiveInt(value, 0))
      .filter(Boolean);
    const linked = candidateIDs
      .map(candidateID => rowByPilotID.get(candidateID) || rowByCharacterID.get(candidateID))
      .find(Boolean) || null;
    identity = linked ? getIdentityID(linked) : "";
  }
  if (!identity || !rowByIdentity.has(identity)) return false;
  let changed = false;
  for (const field of ["manufacturerIdentityID", "authoritativeManufacturerID"]) {
    if (row[field] !== identity) {
      row[field] = identity;
      changed = true;
    }
  }
  return changed;
}

// The three lookups a reference is linked through, built from the rows. Split
// out of linkStateReferences (L6, #48) so a sync can tell whether they changed
// without walking the economy.
function buildReferenceMaps(rows) {
  const rowByPilotID = new Map();
  const rowByCharacterID = new Map();
  const rowByIdentity = new Map();
  // Pending projections are evidence to preserve, not a competing authority.
  // A stale identity on one of those rows must not make a reference bypass the
  // current actor-linked row.
  for (const row of rows) {
    if (!isAuthoritativeRow(row)) continue;
    const identity = getIdentityID(row);
    if (identity) {
      rowByIdentity.set(identity, preferredRow(rowByIdentity.get(identity), row));
    }
  }
  for (const row of rows) {
    const pilotID = toPositiveInt(row && row.pilotID, 0);
    const characterID = toPositiveInt(row && row.characterID, 0);
    const identity = getIdentityID(row);
    const canonical = identity && rowByIdentity.get(identity)
      ? rowByIdentity.get(identity)
      : row;
    if (pilotID > 0 && identity) {
      rowByPilotID.set(pilotID, preferredRow(rowByPilotID.get(pilotID), canonical));
    }
    if (characterID > 0 && identity) {
      rowByCharacterID.set(
        characterID,
        preferredRow(rowByCharacterID.get(characterID), canonical),
      );
    }
  }
  return { rowByPilotID, rowByCharacterID, rowByIdentity };
}

// What linking would write is a function of these maps alone: the identity set,
// and for each pilot / character ID the identity it resolves to. Same signature,
// same links -- a walk with an unchanged signature can only find new references.
function referenceMapsSignature(maps) {
  const parts = [[...maps.rowByIdentity.keys()].join(",")];
  for (const [id, row] of maps.rowByPilotID) parts.push(`p${id}>${getIdentityID(row)}`);
  for (const [id, row] of maps.rowByCharacterID) parts.push(`c${id}>${getIdentityID(row)}`);
  return parts.join("\n");
}

function linkStateReferences(economyState, rows, maps = buildReferenceMaps(rows)) {
  linkWalks += 1;
  const { rowByPilotID, rowByCharacterID, rowByIdentity } = maps;
  const visited = new WeakSet();
  const linkTree = value => {
    if (!value || typeof value !== "object" || visited.has(value)) return false;
    visited.add(value);
    let changed = linkReferenceRow(value, rowByPilotID, rowByCharacterID, rowByIdentity);
    for (const child of Object.values(value)) {
      if (child && typeof child === "object") changed = linkTree(child) || changed;
    }
    return changed;
  };
  let changed = false;
  const collectionNames = [
    "industryJobs", "projects", "industryProjects", "researchProjects",
    "reservations", "industryReservations", "researchReservations",
    "manufacturerResearchWorkflows", "researchState", "journeys", "missionJourneys",
    "workforceJourneys", "jobs", "procurementOrders", "campaignDemands", "salvageJobs",
  ];
  for (const collectionName of collectionNames) {
    const collection = economyState && economyState[collectionName];
    if (!collection || typeof collection !== "object") continue;
    for (const row of Object.values(collection)) {
      if (linkTree(row)) changed = true;
    }
  }
  return changed;
}

// L6 (#48): the reference-walk memo, per economy state object (a reset or a
// restart is a new object, so a new state always walks first). Holds one small
// record per state; a dropped state takes its entry with it.
const LINK_SWEEP_INTERVAL_MS = 5 * 60_000;
const lastLinkWalkByState = new WeakMap();
let linkWalks = 0;

// JSON.stringify(left) === JSON.stringify(right), without building either string.
// The sync compared every Manufacturer row as two JSON strings on every economy
// wake; this answers the same question and stops at the first difference. Same
// rules as JSON: toJSON is honoured, undefined / functions / symbols are left out
// of objects and are null in arrays, non-finite numbers are null, key ORDER
// counts. tests/manufacturerIndustryIdentityBridge.test.js ("L6: jsonEqual ...") holds it to JSON.stringify.
function jsonComparable(value, key) {
  if (value && typeof value.toJSON === "function") return value.toJSON(key);
  return value;
}

function jsonOmitted(value) {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function jsonEqualValue(left, right) {
  if (typeof left === "number" && !Number.isFinite(left)) left = null;
  if (typeof right === "number" && !Number.isFinite(right)) right = null;
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  const leftArray = Array.isArray(left);
  if (leftArray !== Array.isArray(right)) return false;
  if (leftArray) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      let a = jsonComparable(left[index], String(index));
      let b = jsonComparable(right[index], String(index));
      if (jsonOmitted(a)) a = null;
      if (jsonOmitted(b)) b = null;
      if (!jsonEqualValue(a, b)) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  let i = 0;
  let j = 0;
  for (;;) {
    let a;
    while (i < leftKeys.length && jsonOmitted(a = jsonComparable(left[leftKeys[i]], leftKeys[i]))) i += 1;
    let b;
    while (j < rightKeys.length && jsonOmitted(b = jsonComparable(right[rightKeys[j]], rightKeys[j]))) j += 1;
    const leftDone = i >= leftKeys.length;
    const rightDone = j >= rightKeys.length;
    if (leftDone || rightDone) return leftDone && rightDone;
    if (leftKeys[i] !== rightKeys[j] || !jsonEqualValue(a, b)) return false;
    i += 1;
    j += 1;
  }
}

function jsonEqual(left, right) {
  let a = jsonComparable(left, "");
  let b = jsonComparable(right, "");
  if (jsonOmitted(a) || jsonOmitted(b)) return jsonOmitted(a) && jsonOmitted(b);
  return jsonEqualValue(a, b);
}

function syncAuthoritativeManufacturers(economyState, actors = [], options = {}) {
  if (!economyState || typeof economyState !== "object") {
    return { changed: false, authoritative: 0, created: 0, linked: 0, preserved: 0 };
  }
  if (!economyState.industryPilots || typeof economyState.industryPilots !== "object") {
    economyState.industryPilots = {};
  }
  const stationByID = options.stationByID || new Map();
  const manufacturerActors = listManufacturerActors(actors);
  const existingRows = Object.values(economyState.industryPilots).filter(Boolean);
  const rowsByIdentity = new Map();
  const rowsByCharacterID = new Map();
  for (const row of existingRows) {
    const identity = getIdentityID(row);
    if (identity) {
      rowsByIdentity.set(identity, preferredRow(rowsByIdentity.get(identity), row));
    }
    const characterID = toPositiveInt(row.characterID, 0);
    if (characterID > 0) {
      rowsByCharacterID.set(
        characterID,
        preferredRow(rowsByCharacterID.get(characterID), row),
      );
    }
  }
  let changed = false;
  let created = 0;
  let linked = 0;
  const currentIdentityIDs = new Set();
  const identityByCharacterID = new Map();
  const authoritativeRows = [];
  for (const actor of manufacturerActors) {
    const ensured = ensureActorIdentity(actor);
    if (ensured.changed) changed = true;
    const identity = ensured.identity;
    currentIdentityIDs.add(identity.manufacturerIdentityID);
    if (identity.authoritativeCharacterID) {
      identityByCharacterID.set(identity.authoritativeCharacterID, identity);
    }
    let existing = rowsByIdentity.get(identity.manufacturerIdentityID) || null;
    if (!existing && identity.authoritativeCharacterID) {
      existing = rowsByCharacterID.get(identity.authoritativeCharacterID) || null;
    }
    const row = buildPilotRow(actor, existing, { stationByID });
    if (!row) continue;
    const key = String(row.pilotID);
    const before = economyState.industryPilots[key];
    if (!before) created += 1;
    if (before && (
      !getIdentityID(before) ||
      before !== existing ||
      before.identityStatus !== "authoritative"
    )) linked += 1;
    if (!jsonEqual(before, row)) changed = true;
    economyState.industryPilots[key] = row;
    rowsByIdentity.set(identity.manufacturerIdentityID, row);
    if (row.characterID) rowsByCharacterID.set(row.characterID, row);
    authoritativeRows.push(row);
  }

  let preserved = 0;
  let duplicateCount = 0;
  const canonicalByIdentity = new Map(
    authoritativeRows.map((row) => [getIdentityID(row), row]),
  );
  // L6 (#48): a Set, not authoritativeRows.includes() per row -- that was
  // industry pilots x Manufacturers on every economy wake.
  const authoritativeSet = new Set(authoritativeRows);
  for (const row of Object.values(economyState.industryPilots)) {
    if (!row || authoritativeSet.has(row)) continue;
    const existingIdentity = getIdentityID(row);
    const characterIdentity = identityByCharacterID.get(toPositiveInt(row.characterID, 0));
    const identity = currentIdentityIDs.has(existingIdentity)
      ? existingIdentity
      : characterIdentity && characterIdentity.manufacturerIdentityID;
    const linkedToCurrentActor = Boolean(identity);
    if (linkedToCurrentActor) {
      const canonical = canonicalByIdentity.get(identity);
      if (!canonical || canonical === row) continue;
      if (existingIdentity !== identity) {
        if (existingIdentity && !row.legacyManufacturerIdentityID) {
          row.legacyManufacturerIdentityID = existingIdentity;
        }
        row.manufacturerIdentityID = identity;
        row.authoritativeManufacturerID = identity;
        changed = true;
      }
      if (row.identityStatus !== "migration-pending" ||
          row.countsAsPopulation !== false ||
          row.identityDuplicateOf !== canonical.pilotID) {
        row.identityStatus = "migration-pending";
        row.identityMigrationPending = true;
        row.countsAsPopulation = false;
        row.identityDuplicateOf = canonical.pilotID;
        row.duplicateOfManufacturerIdentityID = identity;
        row.migrationReason = "duplicate-industry-row-for-authoritative-manufacturer";
        changed = true;
      }
      preserved += 1;
      duplicateCount += 1;
      continue;
    }
    if (row.identityStatus !== "migration-pending" || row.countsAsPopulation !== false) {
      row.identityStatus = "migration-pending";
      row.identityMigrationPending = true;
      row.countsAsPopulation = false;
      row.migrationReason = "legacy-industry-worker-has-no-explicit-manufacturer-actor-link";
      changed = true;
    }
    preserved += 1;
  }
  // L6 (#48): the deep walk over every economy collection was 68-158 ms and ran
  // on every economy wake (12-18 a minute). Links are a function of the
  // reference maps (see referenceMapsSignature), and the producers of new work
  // write the identity themselves, so the walk runs when the maps changed, on
  // the first sync of a state, and as a repair sweep every LINK_SWEEP_INTERVAL_MS.
  //
  // THE ONE BEHAVIOUR CHANGE: a NEW row that names a pilot but carries no identity,
  // added while the maps are unchanged, is linked at the next sweep -- up to
  // LINK_SWEEP_INTERVAL_MS later -- where it used to be linked at the next wake.
  // Industry jobs, the one collection a game consumer reads the link from
  // (_secondary/manufacturerIdleState.js), are written with it at creation
  // (livingEconomyIndustry.js); the other collections' links are read only by the
  // Monitor and the inspector.
  const pilotRows = Object.values(economyState.industryPilots).filter(Boolean);
  const maps = buildReferenceMaps(pilotRows);
  const signature = referenceMapsSignature(maps);
  const nowForWalk = toPositiveInt(options.nowMs, simNow());
  const lastWalk = lastLinkWalkByState.get(economyState);
  if (!lastWalk || lastWalk.signature !== signature || nowForWalk < lastWalk.atMs ||
      nowForWalk - lastWalk.atMs >= LINK_SWEEP_INTERVAL_MS) {
    const linkChanged = linkStateReferences(economyState, pilotRows, maps);
    changed ||= linkChanged;
    lastLinkWalkByState.set(economyState, { signature, atMs: nowForWalk });
  }
  const unique = uniqueRows(authoritativeRows);
  const previousBridge = economyState.manufacturerIdentityBridge &&
    typeof economyState.manufacturerIdentityBridge === "object"
    ? economyState.manufacturerIdentityBridge
    : null;
  const bridgeCountsChanged = !previousBridge ||
    previousBridge.authoritativeCount !== unique.rows.length ||
    previousBridge.preservedMigrationPending !== preserved ||
    previousBridge.duplicateCount !== duplicateCount;
  const bridgeStateChanged = bridgeCountsChanged || changed;
  const lastReconciledAtMs = bridgeStateChanged
    ? toPositiveInt(options.nowMs, simNow())
    : toPositiveInt(previousBridge.lastReconciledAtMs, simNow());
  const nextBridge = {
    identityKind: IDENTITY_KIND,
    identityRevision: IDENTITY_REVISION,
    authoritative: true,
    authoritativeCount: unique.rows.length,
    created: bridgeStateChanged ? created : previousBridge.created,
    linked: bridgeStateChanged ? linked : previousBridge.linked,
    preservedMigrationPending: preserved,
    duplicateCount,
    lastReconciledAtMs,
  };
  if (!jsonEqual(previousBridge, nextBridge)) changed = true;
  economyState.manufacturerIdentityBridge = nextBridge;
  return {
    changed,
    authoritative: unique.rows.length,
    created,
    linked,
    preserved,
    duplicates: duplicateCount,
    rows: unique.rows,
  };
}

module.exports = {
  IDENTITY_KIND,
  IDENTITY_PREFIX,
  IDENTITY_REVISION,
  UNKNOWN_OPERATIONAL_REASON,
  actorLinkMatchesRow,
  buildCapability,
  buildIndustryWorkAvailability,
  isWorkOperational,
  buildIntrinsicCapability,
  buildLegacyIdentity,
  buildPilotRow,
  ensureActorIdentity,
  getActorID,
  getCharacterID,
  getIdentityID,
  getPilotName,
  isAuthoritativeRow,
  isIndustryWorkSchedulable,
  isManufacturerActor,
  isMigrationPending,
  isResearchSpecialization,
  linkStateReferences,
  listManufacturerActors,
  skillMapFromActor,
  syncAuthoritativeManufacturers,
  uniqueRows,
  toPositiveInt,
  _testing: {
    jsonEqual,
    linkWalks: () => linkWalks,
    LINK_SWEEP_INTERVAL_MS,
    compareRows,
    identityForActor,
    preferredRow,
    rowPreference,
  },
};
