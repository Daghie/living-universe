"use strict";

// One population meaning for the runtime, the stopped-server reader and the
// census command.  Actors are authoritative people.  Economy rows are joined
// to those people and never counted as a second population.

const factionPlacement = require("./livingFactionPlacementPolicy");
const { simNow } = require("./livingSimClock");
const manufacturerIdentity = require("./manufacturerIndustryIdentityBridge");
const roleWorkContracts = require("./livingRoleWorkContracts");

const ROLE_TO_BLOCK = Object.freeze({
  shuttle: "travel",
  courier: "travel",
  hauler: "hauling_market",
  market_operator: "hauling_market",
  manufacturer: "manufacturer",
  miner: "mining_support_salvage",
  mining_support: "mining_support_salvage",
  salvager: "mining_support_salvage",
  escort: "combat",
  police: "combat",
  highsec_pirate: "combat",
  combat: "combat",
});

const FORMATION_SIZES = Object.freeze({
  escort: 3,
  police: 3,
  highsec_pirate: 4,
  combat: 3,
});

const FORMATION_FAMILIES = Object.freeze({
  escort: "convoy",
  police: "police",
  highsec_pirate: "pirate",
  combat: "police",
});

const SALVAGE_FORMATION = Object.freeze({
  role: "salvage",
  family: "salvage",
  roles: Object.freeze(["salvager", "escort", "escort"]),
});

const UNKNOWN_OPERATIONAL_REASON = "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244";

function toPositiveInt(value, fallback = 0) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : fallback;
}

function toFiniteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function text(value, fallback = "") {
  const result = String(value == null ? "" : value).trim();
  return result || fallback;
}

function entriesOf(value) {
  if (Array.isArray(value)) {
    return value.map((row, index) => [String(index), row]);
  }
  return value && typeof value === "object" ? Object.entries(value) : [];
}

// The census is an operation-scoped read. Build the source indexes once, then
// let the actor/flight joins below answer all of their questions from those
// arrays and maps. The caller's operation ends when summarizePopulation
// returns; this is deliberately not a retained cache.
function buildOperationIndex(options = {}) {
  const state = options.state && typeof options.state === "object" ? options.state : {};
  const actorEntries = entriesOf(options.actors !== undefined ? options.actors : state.actors);
  const flightEntries = entriesOf(options.flights !== undefined ? options.flights : state.flights);
  const actors = actorEntries.map(([, actor]) => actor);
  const flights = flightEntries.map(([, flight]) => flight);
  const actorsByID = new Map();
  const flightsByID = new Map();
  for (const [key, actor] of actorEntries) {
    if (!actor || typeof actor !== "object") continue;
    const actorID = manufacturerIdentity.getActorID(actor) || String(key);
    actorsByID.set(actorID, actor);
  }
  for (const [key, flight] of flightEntries) {
    if (!flight || typeof flight !== "object") continue;
    const flightID = text(flight.flightID, String(key));
    flightsByID.set(flightID, flight);
  }
  return {
    actors,
    flights,
    actorsByID,
    flightsByID,
    tableReads: { actors: 1, flights: 1 },
  };
}

function bump(map, key, amount = 1) {
  const normalized = text(key, "unknown");
  map[normalized] = (map[normalized] || 0) + amount;
}

function cloneRecord(value) {
  if (!value || typeof value !== "object") return {};
  return { ...value };
}

function roleOf(actor) {
  const explicit = text(actor && actor.role).toLowerCase();
  if (explicit) return explicit;
  if (manufacturerIdentity.isManufacturerActor(actor)) return "manufacturer";
  return text(actor && actor.roleAssignment, "unknown").toLowerCase();
}

function factionIDOf(value) {
  return toPositiveInt(
    value && (value.factionID || value.operatingFactionID || value.homeFactionID),
    0,
  );
}

function corporationIDOf(value) {
  return toPositiveInt(
    value && (value.corporationID || value.homeCorporationID),
    0,
  );
}

function characterIDOf(value) {
  return manufacturerIdentity.getCharacterID(value);
}

function identityAliases(value) {
  const aliases = new Set();
  const identity = manufacturerIdentity.getIdentityID(value);
  const actorID = manufacturerIdentity.getActorID(value);
  const authoritativeActorID = text(value && value.authoritativeActorID);
  const characterID = characterIDOf(value);
  const pilotID = toPositiveInt(value && value.pilotID, 0);
  if (identity) {
    aliases.add(`identity:${identity}`);
    aliases.add(identity);
  }
  if (actorID) aliases.add(`actor:${actorID}`);
  if (authoritativeActorID) aliases.add(`actor:${authoritativeActorID}`);
  if (characterID) aliases.add(`character:${characterID}`);
  if (pilotID) aliases.add(`pilot:${pilotID}`);
  return [...aliases];
}

function personKey(actor, index) {
  const identity = manufacturerIdentity.getIdentityID(actor);
  if (identity) return `manufacturer:${identity}`;
  const actorID = manufacturerIdentity.getActorID(actor);
  return actorID ? `actor:${actorID}` : `actor-row:${index}`;
}

function personFromActor(actor, index) {
  const role = roleOf(actor);
  const factionID = factionIDOf(actor);
  const corporationID = corporationIDOf(actor);
  return {
    key: personKey(actor, index),
    actor,
    actorID: manufacturerIdentity.getActorID(actor) || null,
    role,
    factionID,
    factionName: text(actor && (actor.factionName || actor.homeFactionName),
      factionID ? String(factionID) : "unknown"),
    corporationID,
    corporationName: text(
      actor && (actor.corporationName || actor.homeCorporationName),
      corporationID ? String(corporationID) : "unknown",
    ),
    identityID: manufacturerIdentity.getIdentityID(actor) || null,
    worker: null,
  };
}

function workerRowsOf(workforce) {
  if (!workforce || typeof workforce !== "object") return [];
  if (Array.isArray(workforce.identityRows)) return workforce.identityRows;
  if (Array.isArray(workforce.rows)) return workforce.rows;
  if (Array.isArray(workforce.workers)) return workforce.workers;
  return [];
}

function workerPreference(row) {
  const authoritative = row && row.identityStatus === "authoritative" &&
    row.countsAsPopulation !== false;
  const pending = manufacturerIdentity.isMigrationPending(row);
  return (authoritative ? 32 : 0) +
    (pending ? -16 : 0) +
    (row && row.usableIndustryWork === true ? 4 : 0) +
    (row && row.intrinsicManufacturingCapable === true ? 2 : 0) +
    toPositiveInt(row && (row.manufacturingSlots ||
      row.intrinsicCapability && row.intrinsicCapability.manufacturingSlots ||
      row.productionCapability && row.productionCapability.slots), 0);
}

function preferWorker(candidate, current) {
  if (!current) return true;
  const candidateAuthoritative = candidate && candidate.identityStatus === "authoritative" &&
    candidate.countsAsPopulation !== false;
  const currentAuthoritative = current.identityStatus === "authoritative" &&
    current.countsAsPopulation !== false;
  if (candidateAuthoritative !== currentAuthoritative) return candidateAuthoritative;
  const candidatePending = manufacturerIdentity.isMigrationPending(candidate);
  const currentPending = manufacturerIdentity.isMigrationPending(current);
  if (candidatePending !== currentPending) return !candidatePending;
  const preferenceDelta = workerPreference(candidate) - workerPreference(current);
  if (preferenceDelta !== 0) return preferenceDelta > 0;
  const candidateKey = [candidate && candidate.pilotID || "", characterIDOf(candidate),
    manufacturerIdentity.getIdentityID(candidate), text(candidate && candidate.name)].join("\u0000");
  const currentKey = [current.pilotID || "", characterIDOf(current),
    manufacturerIdentity.getIdentityID(current), text(current.name)].join("\u0000");
  return candidateKey.localeCompare(currentKey) < 0;
}

function intrinsicCapabilityFor(row, actor) {
  if (row && row.intrinsicCapability && typeof row.intrinsicCapability === "object") {
    return row.intrinsicCapability;
  }
  const manufacturingSlots = toPositiveInt(
    row && row.manufacturingSlots,
    toPositiveInt(actor && actor.manufacturingSlots, 1),
  );
  const researchSlots = toPositiveInt(
    row && (row.researchSlots || row.researchCapability && row.researchCapability.slots),
    toPositiveInt(actor && actor.researchSlots, 1),
  );
  return manufacturerIdentity.buildIntrinsicCapability({
    ...(row || {}),
    manufacturingSlots,
    researchSlots,
  });
}

function industryWorkAvailabilityFor(row, actor) {
  if (row && row.industryWorkAvailability &&
      typeof row.industryWorkAvailability === "object") {
    return row.industryWorkAvailability;
  }
  if (row && row.workAvailability && typeof row.workAvailability === "object") {
    return row.workAvailability;
  }
  if (!row) {
    return {
      allocated: true,
      available: false,
      usable: false,
      operational: false,
      schedulerEligible: false,
      status: "unavailable",
      blocker: "MANUFACTURER_WORKFORCE_PROJECTION_MISSING",
    };
  }
  return manufacturerIdentity.buildIndustryWorkAvailability({ ...row, ...actor });
}

function joinManufacturerRows(people, actors, workforce, pendingMigration, work) {
  const peopleByAlias = new Map();
  for (const person of people.values()) {
    if (!person.identityID && roleOf(person.actor) !== "manufacturer") continue;
    for (const alias of identityAliases(person.actor)) {
      if (!peopleByAlias.has(alias)) peopleByAlias.set(alias, person);
    }
    if (person.identityID) peopleByAlias.set(`identity:${person.identityID}`, person);
  }

  const rowsByIdentity = new Map();
  const pendingDuplicateRows = new Set();
  const reportedPendingRows = new Set();
  let duplicateRows = 0;
  for (const row of workerRowsOf(workforce)) {
    if (!row || typeof row !== "object") continue;
    const identity = manufacturerIdentity.getIdentityID(row);
    const legacyPilotID = toPositiveInt(row.pilotID, 0);
    const legacyCharacterID = characterIDOf(row);
    const key = identity
      ? `identity:${identity}`
      : legacyPilotID > 0
        ? `legacy-pilot:${legacyPilotID}`
        : legacyCharacterID > 0
          ? `legacy-character:${legacyCharacterID}`
          : identityAliases(row).find(Boolean) || `worker-row:${rowsByIdentity.size}`;
    const previous = rowsByIdentity.get(key);
    if (previous) {
      duplicateRows += 1;
      if (manufacturerIdentity.isMigrationPending(row)) pendingDuplicateRows.add(row);
      if (manufacturerIdentity.isMigrationPending(previous)) pendingDuplicateRows.add(previous);
      if (preferWorker(row, previous)) rowsByIdentity.set(key, row);
      continue;
    }
    rowsByIdentity.set(key, row);
  }

  const recordPendingRow = (row, person = null) => {
    if (!manufacturerIdentity.isMigrationPending(row) || reportedPendingRows.has(row)) return;
    reportedPendingRows.add(row);
    pendingMigration.push({
      identityID: manufacturerIdentity.getIdentityID(row) || (person && person.identityID) || null,
      pilotID: toPositiveInt(row.pilotID, 0) || null,
      characterID: characterIDOf(row) || null,
      reason: person
        ? "MIGRATION_PENDING_INDUSTRY_PROJECTION"
        : "MIGRATION_PENDING_LEGACY_INDUSTRY_ROW",
    });
  };

  for (const row of rowsByIdentity.values()) {
    work.workforceRowsVisited += 1;
    const aliases = identityAliases(row);
    const person = aliases.map(alias => peopleByAlias.get(alias)).find(Boolean) || null;
    const identity = manufacturerIdentity.getIdentityID(row) || null;
    if (!person) {
      if (manufacturerIdentity.isMigrationPending(row)) {
        recordPendingRow(row);
      } else {
        pendingMigration.push({
          identityID: identity,
          pilotID: toPositiveInt(row.pilotID, 0) || null,
          characterID: characterIDOf(row) || null,
          reason: "INDUSTRY_MANUFACTURER_NO_AUTHORITATIVE_ACTOR",
        });
      }
      continue;
    }
    if (preferWorker(row, person.worker)) {
      person.worker = row;
    }
    recordPendingRow(row, person);
  }
  for (const row of [...pendingDuplicateRows].sort((left, right) => {
    const leftKey = `${manufacturerIdentity.getIdentityID(left)}\u0000${left.pilotID || ""}`;
    const rightKey = `${manufacturerIdentity.getIdentityID(right)}\u0000${right.pilotID || ""}`;
    return leftKey.localeCompare(rightKey);
  })) {
    const person = identityAliases(row).map(alias => peopleByAlias.get(alias)).find(Boolean) || null;
    recordPendingRow(row, person);
  }
  work.workforceIndexBuilds += 1;
  return duplicateRows;
}

function addActualBucket(bucket, person) {
  const role = person.role;
  const block = ROLE_TO_BLOCK[role] || "unknown";
  bump(bucket.roles, role);
  bump(bucket.blocks, block);
  const factionKey = String(person.factionID || "unknown");
  const faction = bucket.factions[factionKey] || {
    factionID: person.factionID,
    factionName: person.factionName,
    total: 0,
    blocks: {},
    roles: {},
    corporations: {},
  };
  faction.total += 1;
  bump(faction.blocks, block);
  bump(faction.roles, role);
  const corporationKey = String(person.corporationID || "unknown");
  faction.corporations[corporationKey] = (faction.corporations[corporationKey] || 0) + 1;
  bucket.factions[factionKey] = faction;

  const corporation = bucket.corporations[corporationKey] || {
    corporationID: person.corporationID,
    corporationName: person.corporationName,
    total: 0,
    factions: {},
    roles: {},
  };
  corporation.total += 1;
  corporation.factions[factionKey] = (corporation.factions[factionKey] || 0) + 1;
  bump(corporation.roles, role);
  bucket.corporations[corporationKey] = corporation;
  bump(bucket.factionsByName, person.factionName);
  bump(bucket.corporationsByName, person.corporationName);
}

function actualPresence(people, flights, options = {}) {
  const presence = { inSpace: 0, physical: 0, virtual: 0, docked: 0, unassigned: 0 };
  const systems = new Set();
  const actorReadModel = {
    actorCount: people.size,
    roles: {},
    factions: {},
    corporations: {},
    homeStations: {},
    systems: {},
    pilotPresence: {},
    capableWorkforce: {},
  };
  let hostilePeople = 0;
  for (const person of people.values()) {
    const actor = person.actor || {};
    bump(actorReadModel.roles, String(actor.role || person.role || "unknown"));
    bump(actorReadModel.factions, String(actor.factionName || "unknown"));
    bump(actorReadModel.corporations, String(actor.corporationName || "unknown"));
    bump(actorReadModel.homeStations, String(actor.homeStationID || "unknown"));
    // An actor row read straight from the save (the Monitor's offline census) leaves out a
    // currentSystemID that equals its flight's (b29 L11 lever A): then the flight's is the actor's.
    const censusFlight = actor.currentSystemID ? null : flights instanceof Map
      ? flights.get(String(actor.flightID || "")) || null
      : flights && flights[String(actor.flightID || "")] || null;
    bump(actorReadModel.systems, String(actor.currentSystemID || censusFlight?.currentSystemID || "unknown"));
    const capabilities = Array.isArray(actor.capabilities)
      ? actor.capabilities
      : typeof options.buildCapabilities === "function"
        ? options.buildCapabilities(actor.role)
        : [];
    for (const capability of capabilities || []) bump(actorReadModel.capableWorkforce, capability);
    const flightID = String(actor.flightID || "");
    const flight = flights instanceof Map
      ? flights.get(flightID) || null
      : flights && flights[flightID] || null;
    const fallbackState = !flight
      ? "offline"
      : String(flight.phase || "") === "docked" && flight.materialized !== true
        ? "docked_offline"
        : flight.materialized === true
          ? "in_space_materialized"
          : "in_space_virtual";
    const resolvedPresence = typeof options.resolveActorPresence === "function"
      ? options.resolveActorPresence(actor)
      : null;
    bump(actorReadModel.pilotPresence,
      text(resolvedPresence && resolvedPresence.state, fallbackState));
    if (!flight) {
      presence.unassigned += 1;
      continue;
    }
    const docked = String(flight.phase || "") === "docked" && flight.materialized !== true;
    const physical = flight.materialized === true;
    if (docked) presence.docked += 1;
    else {
      presence.inSpace += 1;
      if (physical) presence.physical += 1;
      else presence.virtual += 1;
      systems.add(String(flight.currentSystemID || actor.currentSystemID || "unknown"));
      const explicitConflict = Boolean(
        flight.encounterID ||
        (Array.isArray(flight.explicitConflictFactionIDs) && flight.explicitConflictFactionIDs.length) ||
        (Array.isArray(flight.explicitConflictCorporationIDs) && flight.explicitConflictCorporationIDs.length) ||
        (Array.isArray(flight.hostileFactionIDs) && flight.hostileFactionIDs.length) ||
        (Array.isArray(flight.hostileCorporationIDs) && flight.hostileCorporationIDs.length),
      );
      if (explicitConflict) hostilePeople += 1;
    }
  }
  actorReadModel.localPilotCount = (actorReadModel.pilotPresence.in_space_materialized || 0) +
    (actorReadModel.pilotPresence.in_space_virtual || 0);
  actorReadModel.availablePilots = actorReadModel.pilotPresence.docked_offline || 0;
  const result = {
    ...presence,
    systemsWithTraffic: systems.size,
    hostilePeople,
  };
  Object.defineProperty(result, "actorReadModel", {
    value: actorReadModel,
    enumerable: false,
  });
  return result;
}

function buildTarget(populationTarget, allocation) {
  const source = allocation && typeof allocation === "object" ? allocation : {};
  const coverage = source.coverage && typeof source.coverage === "object"
    ? source.coverage : source;
  const requestedTarget = toPositiveInt(
    coverage.target || source.target || populationTarget,
    0,
  );
  let policy = null;
  try {
    policy = factionPlacement.populationFactionRoleTargets(requestedTarget);
  } catch (_error) {
    policy = null;
  }
  const target = requestedTarget || toPositiveInt(policy && policy.target, 0);
  const blocks = cloneRecord(coverage.blocks || policy && policy.blocks);
  const roles = cloneRecord(coverage.roleTargets || coverage.roles || policy && policy.roles);
  const policyFactionRows = policy && policy.factions || {};
  const sourceFactionRows = coverage.factionTargets || coverage.factions || {};
  const factionCells = new Map(
    (Array.isArray(coverage.roleCells) ? coverage.roleCells : [])
      .map(cell => [`${cell.factionID}:${cell.role}`, cell]),
  );
  const factions = {};
  const corporations = {};
  for (const factionID of factionPlacement.ACTIVE_FACTION_IDS) {
    const key = String(factionID);
    const policyRow = policyFactionRows[key] || policyFactionRows[factionID] || {};
    const sourceRow = sourceFactionRows[key] || sourceFactionRows[factionID] || {};
    const rowRoles = {};
    for (const role of factionPlacement.ROLE_SET || Object.keys(roles)) {
      const targetActors = toPositiveInt(
        sourceRow[role] !== undefined ? sourceRow[role] : policyRow[role],
        0,
      );
      rowRoles[role] = targetActors;
      const cell = factionCells.get(`${factionID}:${role}`);
      const policyForRole = factionPlacement.rolePolicy(factionID, role);
      const corporationID = toPositiveInt(
        cell && cell.corporationID,
        toPositiveInt(policyForRole && policyForRole.corporationID, 0),
      );
      const corporationName = text(
        cell && cell.corporationName,
        corporationID ? String(corporationID) : "unknown",
      );
      const corporationKey = String(corporationID || "unknown");
      const corporation = corporations[corporationKey] || {
        corporationID,
        corporationName,
        targetPeople: 0,
        factions: {},
        roles: {},
      };
      corporation.targetPeople += targetActors;
      corporation.factions[key] = (corporation.factions[key] || 0) + targetActors;
      bump(corporation.roles, role, targetActors);
      corporations[corporationKey] = corporation;
    }
    const factionBlockRow = coverage.factionBlocks?.[key] || policy && policy.factionBlocks?.[key] || {};
    factions[key] = {
      factionID,
      factionName: text(
        factionBlockRow.factionName,
        factionCells.get(`${factionID}:manufacturer`)?.factionName ||
          factionPlacement.ACTIVE_FACTION_NAMES[factionPlacement.ACTIVE_FACTION_IDS.indexOf(factionID)] ||
          String(factionID),
      ),
      total: Object.values(rowRoles).reduce((sum, value) => sum + value, 0),
      blocks: {
        ...(factionBlockRow || {}),
      },
      roles: rowRoles,
      formations: policy && policy.combatQuotas?.[key]?.formations || null,
    };
  }
  return {
    target,
    blocks,
    roles,
    factions,
    corporations,
    roleCells: [...factionCells.values()],
  };
}

function buildFormationReport(actorsByID, flights, target, options = {}) {
  const nowMs = toFiniteNumber(options.nowMs, simNow());
  const complete = {
    total: 0,
    salvage: 0,
    escort: 0,
    police: 0,
    highsec_pirate: 0,
    combat: 0,
    byFaction: {},
    byCorporation: {},
  };
  const malformedRows = [];
  const flightReadModel = {
    flightCount: flights.length,
    phases: {},
    replacementHoldFlights: 0,
    nextTransitionAtMs: Number.POSITIVE_INFINITY,
    campaignCounts: new Map(),
    physical: { global: 0, perSystem: new Map() },
  };
  const addComplete = (role, flight, actors) => {
    complete.total += 1;
    complete[role] += 1;
    const faction = String(flight.homeFactionID || "unknown");
    const corporation = String(flight.homeCorporationID || "unknown");
    complete.byFaction[faction] = (complete.byFaction[faction] || 0) + 1;
    complete.byCorporation[corporation] = (complete.byCorporation[corporation] || 0) + 1;
    // Touch the actors so this call remains an explicit formation validation,
    // rather than an unused lookup that can drift from the actual roster.
    void actors;
  };
  for (const flight of flights) {
    const phase = String(flight && flight.phase || "unknown");
    bump(flightReadModel.phases, phase);
    if (typeof options.shouldHoldReplacementFlight === "function" &&
        options.shouldHoldReplacementFlight(flight)) {
      flightReadModel.replacementHoldFlights += 1;
    }
    flightReadModel.nextTransitionAtMs = Math.min(
      flightReadModel.nextTransitionAtMs,
      toFiniteNumber(flight && flight.nextTransitionAtMs, nowMs),
    );
    if (flight && flight.campaignID) {
      const campaignID = String(flight.campaignID);
      const counts = flightReadModel.campaignCounts.get(campaignID) || { flights: 0, actors: 0 };
      counts.flights += 1;
      counts.actors += Array.isArray(flight.actorIDs) ? flight.actorIDs.length : 0;
      flightReadModel.campaignCounts.set(campaignID, counts);
    }
    if (flight && flight.materialized === true) {
      const count = Array.isArray(flight.entityIDs) ? flight.entityIDs.length : 0;
      flightReadModel.physical.global += count;
      flightReadModel.physical.perSystem.set(
        flight.currentSystemID,
        (flightReadModel.physical.perSystem.get(flight.currentSystemID) || 0) + count,
      );
    }
    const role = text(flight && flight.coverageRole).toLowerCase();
    const salvage = role === "salvager";
    const combat = Object.prototype.hasOwnProperty.call(FORMATION_SIZES, role);
    if (!salvage && !combat) continue;
    const actors = (Array.isArray(flight.actorIDs) ? flight.actorIDs : [])
      .map(actorID => actorsByID.get(String(actorID)) || null);
    const actualRoles = actors.map(actor => actor ? roleOf(actor) : "missing");
    // An empire flies police in three- and four-ship patrols.
    const formationSizes = salvage ? [] : factionPlacement.combatFormationSizes(flight.homeFactionID, role);
    // Owner 31 Oct 2026: a lore fighter wing may carry one added logistics pilot (a police-duty
    // "escort" lore actor) on top of its authored formation, whatever the wing role.
    const addedLogi = salvage || role === "highsec_pirate" ? -1 : actors.findIndex(actor => actor && actor.role === "police" &&
      actor.loreFleetRevision === 1 && actor.loreFleetSubprofile === "escort");
    const grown = addedLogi >= 0 && !formationSizes.includes(actualRoles.length) &&
      formationSizes.includes(actualRoles.length - 1);
    const expectedRoles = salvage
      ? SALVAGE_FORMATION.roles
      : Array(formationSizes.includes(actualRoles.length) || grown
        ? actualRoles.length
        : formationSizes[0] || FORMATION_SIZES[role]).fill(role);
    if (grown) expectedRoles[addedLogi] = "police";
    const reasons = [];
    if (actors.some(actor => !actor)) reasons.push("FORMATION_ACTOR_ROW_MISSING");
    if (actualRoles.length !== expectedRoles.length) reasons.push("FORMATION_SIZE_MISMATCH");
    if (actualRoles.length === expectedRoles.length && actualRoles.some(
      (actual, index) => actual !== expectedRoles[index],
    )) reasons.push("FORMATION_ROLE_SEQUENCE_MISMATCH");
    if (Array.isArray(flight.roleSequence) && JSON.stringify(flight.roleSequence) !==
        JSON.stringify(actualRoles)) reasons.push("FORMATION_EMITTED_SEQUENCE_MISMATCH");
    if (!salvage && String(flight.family || "") !== FORMATION_FAMILIES[role]) {
      reasons.push("FORMATION_FAMILY_MISMATCH");
    }
    if (salvage && String(flight.family || "") !== SALVAGE_FORMATION.family) {
      reasons.push("FORMATION_FAMILY_MISMATCH");
    }
    const ownerFaction = Number(flight.homeFactionID) || 0;
    const ownerCorporation = Number(flight.homeCorporationID) || 0;
    if (actors.some(actor => actor && (
      Number(actor.factionID) !== ownerFaction || Number(actor.corporationID) !== ownerCorporation
    ))) reasons.push("FORMATION_OWNERSHIP_MISMATCH");
    if (reasons.length) {
      malformedRows.push({
        flightID: text(flight.flightID, "unknown"),
        factionID: ownerFaction,
        corporationID: ownerCorporation,
        role: salvage ? "salvager" : role,
        family: text(flight.family, "unknown"),
        actualSize: actualRoles.length,
        expectedSize: expectedRoles.length,
        actualRoles,
        reasons: [...new Set(reasons)],
      });
    } else {
      addComplete(salvage ? "salvage" : role, flight, actors);
    }
  }
  const targetFormations = {
    total: 0,
    salvage: 0,
    escort: 0,
    police: 0,
    highsec_pirate: 0,
    combat: 0,
  };
  for (const faction of Object.values(target.factions || {})) {
    const salvageQuota = toPositiveInt(faction.roles.salvager, 0);
    const salvageCount = salvageQuota > 0 ? Math.floor(salvageQuota / 1) : 0;
    targetFormations.salvage += salvageCount;
    for (const role of Object.keys(FORMATION_SIZES)) {
      let quota = toPositiveInt(faction.roles[role], 0);
      if (role === "escort") quota = Math.max(0, quota - salvageCount * 2);
      const split = Array.isArray(faction.formations?.[role]) ? faction.formations[role] : null;
      targetFormations[role] += split &&
        split.reduce((sum, entry) => sum + entry.size * entry.count, 0) === quota
        ? split.reduce((sum, entry) => sum + entry.count, 0)
        : Math.floor(quota / FORMATION_SIZES[role]);
    }
  }
  targetFormations.total = Object.keys(targetFormations)
    .filter(key => key !== "total")
    .reduce((sum, key) => sum + targetFormations[key], 0);
  const report = {
    target: targetFormations,
    complete,
    malformedCount: malformedRows.length,
    malformed: malformedRows.slice(0, 100),
  };
  flightReadModel.nextTransitionInSeconds = flightReadModel.flightCount > 0
    ? Math.max(0, Math.ceil((flightReadModel.nextTransitionAtMs - nowMs) / 1_000))
    : 0;
  Object.defineProperty(report, "flightReadModel", {
    value: flightReadModel,
    enumerable: false,
  });
  return report;
}

// The states a retirement may sit in once its equipment is settled. A record that
// is in none of them holds the whole retirement batch: the batch is released only
// when every outgoing flight has settled, so one stuck flight stalls the rest.
const SETTLED_RETIREMENT_STATES = new Set([
  "equipment_returned", "confirmed_lost", "replacement_demand_pending", "grounded_stock_shortage",
  "replacement_activated", "replacement_not_required",
]);

function buildMigration(allocation, pendingMigration, malformedCount, roleCells, nowMs = simNow()) {
  const source = allocation && allocation.migration && typeof allocation.migration === "object"
    ? allocation.migration : {};
  const pendingFlightKeys = Array.isArray(source.pendingFlightKeys)
    ? source.pendingFlightKeys.map(row => ({ ...row })) : [];
  // #599: held for ceiling room while drifted flights keep their pilots. Shown, not pending: no start can mint them.
  const ceilingHeldFlightKeys = Array.isArray(source.ceilingHeldFlightKeys)
    ? source.ceilingHeldFlightKeys.map(row => ({ ...row })) : [];
  const pendingRetirementFlights = Array.isArray(source.pendingRetirementFlights)
    ? source.pendingRetirementFlights.map(row => {
        const blockers = Array.isArray(row && row.blockers) ? row.blockers.map(String) : [];
        const stage = blockers.some(reason => reason.includes("reservations") || reason.includes("work"))
          ? "retirement_pending_busy"
          : blockers.some(reason => reason === "flight-not-docked")
            ? "returning_to_base"
            : blockers.some(reason => reason.includes("custody") || reason.includes("stock"))
              ? "custody_settlement_pending"
              : "retirement_pending";
        return { ...row, blockers, stage };
      }) : [];
  const pendingStockReturns = toPositiveInt(
    source.pendingStockReturns,
    0,
  );
  const retirementRows = Array.isArray(allocation && allocation.retirements)
    ? allocation.retirements
    : Array.isArray(source.retirements) ? source.retirements : [];
  const retirements = retirementRows
    .filter(row => row && typeof row === "object")
    .map(row => ({
      ...row,
      blockers: Array.isArray(row.blockers) ? row.blockers.map(String) : [],
      heldEquipment: Array.isArray(row.heldEquipment)
        ? row.heldEquipment.map(item => ({ ...item }))
        : [],
      replacement: row.replacement && typeof row.replacement === "object"
        ? { ...row.replacement }
        : null,
    }));
  const stuckRetirements = retirements
    .filter(row => !(SETTLED_RETIREMENT_STATES.has(text(row.state, "retirement_pending")) &&
      toFiniteNumber(row.equipmentSettledAtMs, 0) > 0))
    .map(row => ({
      operationID: text(row.operationID),
      flightID: text(row.outgoingFlightID),
      state: text(row.state, "retirement_pending"),
      blockers: row.blockers,
      ageMs: Math.max(0, nowMs - toFiniteNumber(row.createdAtMs, nowMs)),
    }))
    .sort((left, right) => right.ageMs - left.ageMs || left.operationID.localeCompare(right.operationID));
  const retirementLifecycle = retirements.reduce((counts, row) => {
    const state = text(row.state, "retirement_pending");
    counts[state] = (counts[state] || 0) + 1;
    return counts;
  }, {});
  const blockerCounts = {};
  const addReason = (reason, amount = 1) => {
    if (!reason) return;
    const key = String(reason);
    blockerCounts[key] = (blockerCounts[key] || 0) + Math.max(0, Number(amount) || 0);
  };
  for (const row of pendingFlightKeys) addReason(row.reason || "POPULATION_FLIGHT_ALLOCATION_PENDING");
  for (const row of pendingRetirementFlights) {
    for (const reason of row.blockers || []) addReason(reason);
  }
  for (const row of retirements) {
    for (const reason of row.blockers) addReason(reason);
  }
  for (const row of pendingMigration) addReason(row.reason);
  for (const cell of roleCells) {
    if (cell.shortfall > 0) addReason("FACTION_ROLE_TARGET_SHORTFALL");
    let addedWorkBlocker = false;
    if (cell.workBlockers && typeof cell.workBlockers === "object") {
      for (const [reason, count] of Object.entries(cell.workBlockers)) {
        if (Number(count) <= 0) continue;
        addReason(reason, count);
        addedWorkBlocker = true;
      }
    }
    if (!addedWorkBlocker && cell.operationalReason) addReason(cell.operationalReason);
  }
  if (pendingStockReturns > 0) addReason("EQUIPMENT_HANDOFF_PENDING_STOCK_RETURN");
  if (source.allocationPolicyMismatch === true) addReason("ALLOCATION_POLICY_MISMATCH");
  const migrationPending = pendingFlightKeys.length > 0 || pendingRetirementFlights.length > 0 ||
    pendingStockReturns > 0 ||
    retirements.some(row => !["replacement_activated", "replacement_not_required"].includes(
      String(row.state || ""),
    )) ||
    pendingMigration.length > 0 || source.status === "pending" ||
    source.status === "blocked" || source.status === "pending_review";
  return {
    status: text(source.status, migrationPending ? "pending" : "complete"),
    allocationPolicyMismatch: source.allocationPolicyMismatch === true,
    redistributionStatus: text(source.redistributionStatus, "not_required"),
    allocationPolicyRevision: toPositiveInt(source.allocationPolicyRevision, 0),
    pending: migrationPending,
    pendingFlightKeys,
    ceilingHeldFlights: ceilingHeldFlightKeys.length,
    ceilingHeldFlightKeys,
    grandfatheredBusyFlightIDs: Array.isArray(source.grandfatheredBusyFlightIDs)
      ? source.grandfatheredBusyFlightIDs.map(String) : [],
    pendingRetirementCount: pendingRetirementFlights.length,
    pendingRetirementFlights,
    pendingStockReturns,
    retirements,
    retirementLifecycle,
    // Flights whose retirement has not settled, oldest first. While any exists the
    // batch is held, and with it replacement and growth.
    stuckRetirements,
    oldestStuckRetirementAgeMs: stuckRetirements.length > 0 ? stuckRetirements[0].ageMs : 0,
    pendingManufacturerRows: pendingMigration,
    lastReconciledAtMs: toPositiveInt(source.lastReconciledAtMs, 0),
    blockerReasons: Object.entries(blockerCounts)
      .map(([reason, count]) => ({ reason, count }))
      .sort((left, right) => left.reason.localeCompare(right.reason)),
    malformedFormationCount: malformedCount,
  };
}

// The Monitor needs counts by state and the retirements that hold the batch, not
// every record with its equipment lists (b22 A1b). `retirementLifecycle` and
// `stuckRetirements` are already the summary; the list is cut to the oldest
// stuck ones and its true size is kept in `retirementCount`.
function summarizeRetirements(migration, top) {
  const byOperation = new Map(migration.retirements.map(row => [text(row.operationID), row]));
  const kept = migration.stuckRetirements
    .slice(0, top)
    .map(row => byOperation.get(row.operationID))
    .filter(Boolean);
  return {
    ...migration,
    retirementCount: migration.retirements.length,
    retirementsTruncated: migration.retirements.length > kept.length,
    retirements: kept,
  };
}

// The fields the role-work contract reads from a pilot and its flight, folded into
// one string. The status memo keys on it, so a change to any of them is seen on
// the next read whether or not a dirty hook fired (b22 A1b, Perf ruling 2: a
// runtime-only change cannot drift). Structured work records (freight manifests,
// expedition blocks) contribute their presence and id; their content is
// invalidated by the hooks and the evidence epoch.
function actorFingerprint(actor) {
  return `${actor.role}|${actor.roleAssignment}|${actor.factionID}|${actor.corporationID}|${actor.homeStationID}|${actor.homeSystemID}|${actor.shipTypeID}|${actor.stockDrawn === true ? 1 : 0}|${actor.awaitingStockShipTypeID}|${actor.identityStatus}|${actor.manufacturerWorkplaceStationID}`;
}

// The flight half is the same for every pilot on the flight, so the census builds
// it once per flight per pass.
function flightFingerprint(flight, crewSignature) {
  let fp = `${flight.phase}|${flight.materialized === true ? 1 : 0}|${flight.family}|${flight.freightJobID}|${flight.encounterID}|${flight.retirementReplacementOperationID}|${flight.currentSystemID}|${flight.homeStationID}|${flight.operationalBaseStationID}|${flight.homeFactionID}|${flight.homeCorporationID}|${flight.missionID}|${flight.coverageRole}|${flight.estateReturnPending === true ? 1 : 0}`;
  fp += `|${flight.freightManifest ? 1 : 0}${flight.shipmentEscort ? 1 : 0}${flight.gasExpedition ? 1 : 0}${flight.lowsecExpedition ? 1 : 0}${flight.knownSpaceIceExpedition ? 1 : 0}${flight.pirateMining ? 1 : 0}${flight.missionJourney ? 1 : 0}${flight.salvageManifest ? 1 : 0}${flight.dutyRelocation ? 1 : 0}${flight.freightReposition ? 1 : 0}${flight.securityAssignment ? 1 : 0}${flight.roleWorkContracts ? 1 : 0}${flight.roleSequence ? flight.roleSequence.length : 0}`;
  return `${fp}@${crewSignature}`;
}

// The crew half of a flight's fingerprint: a pilot's work result reads its crewmates'
// roles. Shared by the census and the tick's warm slice so both build the SAME key
// (a different string would mean a warmed entry is never a hit).
function crewSignature(flight, getActor) {
  return Array.isArray(flight.actorIDs) ? flight.actorIDs.map(actorID => {
    const member = getActor(String(actorID));
    return `${actorID}:${member ? member.role : "-"}`;
  }).join(",") : "";
}

// The role-work question for one pilot: the one place that assembles its inputs.
function evaluatePilotWork(actor, flight, getActor, legallyBased, evidenceIndex) {
  return roleWorkContracts.evaluateActor({
    actor,
    flight,
    flightActors: flight && Array.isArray(flight.actorIDs)
      ? flight.actorIDs.map(actorID => getActor(String(actorID))).filter(Boolean)
      : [],
    legallyBased,
    evidenceIndex,
  });
}

const UNKNOWN_WORK_RESULT = () => ({
  capable: false, usable: false, operational: false, legallyBased: false,
  status: "unknown", blocker: UNKNOWN_OPERATIONAL_REASON,
});

// b22 A1b reopen: one slice of the tick's warm sweep over the pilots (see
// livingStatusMemo.warmSlice). Needs the evidence index and the planned legal-base
// flags the last census pass left in the memo; with neither it does nothing.
function warmWorkSlice(options = {}) {
  const memo = options.memo;
  const state = options.state && typeof options.state === "object" ? options.state : null;
  if (!memo || !state || !memo.evidence || !memo.plannedByCell) return { ran: false, reason: "no-context" };
  memo.bind(state);
  const planned = memo.plannedByCell;
  const actors = state.actors && typeof state.actors === "object" ? state.actors : {};
  const flights = state.flights && typeof state.flights === "object" ? state.flights : {};
  const getActor = id => actors[id];
  const flightFingerprints = new Map();
  const ctx = {
    listIds: () => Object.keys(actors),
    crewOf: flightID => {
      const flight = flights[flightID];
      return flight && Array.isArray(flight.actorIDs) ? flight.actorIDs : [];
    },
    inputsFor: (id, index) => {
      const actor = actors[id];
      if (!actor || typeof actor !== "object") return null;
      const cell = `${factionIDOf(actor)}:${roleOf(actor)}`;
      if (!planned.has(cell)) return null; // not a census pilot: the census never asks about it
      const legal = planned.get(cell) === true;
      const flightID = text(actor.flightID);
      const flight = flights[flightID] || null;
      let flightFp = "";
      if (flight) {
        flightFp = flightFingerprints.get(flightID);
        if (flightFp === undefined) {
          flightFp = "#" + flightFingerprint(flight, crewSignature(flight, getActor));
          flightFingerprints.set(flightID, flightFp);
        }
      }
      return {
        key: personKey(actor, index >= 0 ? index : id),
        actorID: manufacturerIdentity.getActorID(actor) || personKey(actor, index >= 0 ? index : id),
        flightID,
        legal,
        fp: actorFingerprint(actor) + flightFp,
        compute: () => evaluatePilotWork(actor, flight, getActor, legal, memo.evidence),
      };
    },
  };
  return memo.warmSlice(ctx, {
    wallMs: options.wallMs,
    budgetMs: options.budgetMs,
    rateMsPerMs: options.rateMsPerMs,
    bankMaxMs: options.bankMaxMs,
  });
}

function summarizePopulation(options = {}) {
  const state = options.state && typeof options.state === "object" ? options.state : {};
  const operationIndex = options.operationIndex || buildOperationIndex({
    state,
    ...(options.actors !== undefined ? { actors: options.actors } : {}),
    ...(options.flights !== undefined ? { flights: options.flights } : {}),
  });
  const actors = operationIndex.actors || [];
  const flights = operationIndex.flights || [];
  const actorsByID = operationIndex.actorsByID || new Map();
  const tableReads = operationIndex.tableReads || { actors: 1, flights: 1 };
  const nowMs = toFiniteNumber(options.nowMs, simNow());
  const target = buildTarget(
    options.populationTarget || state.populationSize,
    options.populationAllocation || {
      allocationPolicyRevision: state.factionAllocationRevision,
      coveragePolicyApplied: state.coveragePolicyApplied,
      coverage: state.populationCoverage,
      migration: state.populationMigration,
      pendingStockReturns: Array.isArray(state.pendingStockReturns)
        ? state.pendingStockReturns.length : 0,
      retirements: Object.values(state.retirements || {}),
    },
  );
  const work = {
    actorRowsVisited: 0,
    actorIndexBuilds: 1,
    workforceRowsVisited: 0,
    workforceIndexBuilds: 0,
    flightRowsVisited: 0,
    flightIndexBuilds: 1,
    targetCellIndexBuilds: 1,
    targetCellJoins: 0,
    fullTableScans: 3,
    sourceTableReads: {
      actors: tableReads.actors,
      flights: tableReads.flights,
    },
  };
  if (options.memo) options.memo.beginPass(state, { full: options.memoFull === true, unbounded: options.memoUnbounded === true, drainMs: options.memoDrainMs || 0 });
  const people = new Map();
  for (const [index, actor] of actors.entries()) {
    if (!actor || typeof actor !== "object") continue;
    work.actorRowsVisited += 1;
    const key = personKey(actor, index);
    const existing = people.get(key);
    if (!existing) people.set(key, personFromActor(actor, index));
    else if (existing.role === "unknown" && roleOf(actor) !== "unknown") existing.role = roleOf(actor);
  }
  const pendingMigration = [];
  const duplicateIndustryRows = joinManufacturerRows(
    people,
    actors,
    options.workforce,
    pendingMigration,
    work,
  );
  const actual = {
    uniquePeople: people.size,
    actorRows: actors.length,
    roles: {},
    blocks: {},
    factions: {},
    factionsByName: {},
    corporations: {},
    corporationsByName: {},
  };
  const peopleByRoleCell = new Map();
  for (const person of people.values()) {
    addActualBucket(actual, person);
    const key = `${person.factionID}:${person.role}`;
    if (!peopleByRoleCell.has(key)) peopleByRoleCell.set(key, []);
    peopleByRoleCell.get(key).push(person);
  }
  const presence = actualPresence(people, operationIndex.flightsByID || new Map(), {
    resolveActorPresence: options.resolveActorPresence,
    buildCapabilities: options.buildCapabilities,
  });
  actual.presence = presence;
  const roleCells = [];
  let allocatedCells = 0;
  let legallyBasedCells = 0;
  let operationalCells = 0;
  let capableCells = 0;
  let usableCells = 0;
  let idleReadyCells = 0;
  let activeCells = 0;
  let blockedCells = 0;
  let capableActors = 0;
  let usableActors = 0;
  let operationalActors = 0;
  let idleReadyActors = 0;
  let activeActors = 0;
  let workBlockedActors = 0;
  let unknownActors = 0;
  const workResultByActorID = new Map();
  const allocationCells = new Map(
    target.roleCells.map(cell => [`${cell.factionID}:${cell.role}`, cell]),
  );
  const hasRoleWorkEvidence = Boolean(options.roleWorkEvidence);
  // A pilot's result also reads its crewmates (the lead, the miners), so the crew's
  // roles belong to the key. One signature per flight per pass.
  const flightFingerprints = new Map();
  const flightFingerprintOf = (flight) => {
    if (!flight) return "";
    const flightKey = text(flight.flightID);
    let fingerprint = flightFingerprints.get(flightKey);
    if (fingerprint === undefined) {
      fingerprint = "#" + flightFingerprint(flight, crewSignature(flight, id => actorsByID.get(id)));
      flightFingerprints.set(flightKey, fingerprint);
    }
    return fingerprint;
  };
  // What the tick's warm slice needs to ask the same question the same way.
  const plannedByCell = new Map();
  for (const faction of Object.values(target.factions)) {
    for (const role of Object.keys(faction.roles)) {
      const planned = allocationCells.get(`${faction.factionID}:${role}`) || null;
      const actualFaction = actual.factions[String(faction.factionID)] || null;
      const actualPeople = toPositiveInt(actualFaction && actualFaction.roles[role], 0);
      const targetActors = toPositiveInt(faction.roles[role], 0);
      const cellPeople = peopleByRoleCell.get(`${faction.factionID}:${role}`) || [];
      const plannedLegallyBased = planned ? planned.legallyBased === true : false;
      plannedByCell.set(`${faction.factionID}:${role}`, plannedLegallyBased);
      const workResults = cellPeople.map(person => {
        const actor = person.actor || {};
        if (!hasRoleWorkEvidence) {
          return {
            capable: false,
            usable: false,
            operational: false,
            status: "unknown",
            blocker: text(planned && planned.operationalReason, UNKNOWN_OPERATIONAL_REASON),
          };
        }
        const flight = operationIndex.flightsByID.get(String(actor.flightID || "")) || null;
        const evaluate = () => evaluatePilotWork(
          actor, flight, id => actorsByID.get(id), plannedLegallyBased, options.roleWorkEvidence,
        );
        // b22 A1b: with a status memo the pilot's answer is reused until the
        // pilot, its flight or the evidence epoch changes (livingStatusMemo.js).
        const result = options.memo
          ? options.memo.workResult(
              person.key,
              manufacturerIdentity.getActorID(actor) || person.key,
              text(actor.flightID),
              plannedLegallyBased,
              evaluate,
              UNKNOWN_WORK_RESULT,
              actorFingerprint(actor) + flightFingerprintOf(flight),
            )
          : evaluate();
        const actorID = manufacturerIdentity.getActorID(actor);
        if (actorID) workResultByActorID.set(actorID, result);
        return result;
      });
      const countStatus = status => workResults.filter(result => result.status === status).length;
      const legallyBasedCount = workResults.filter(result => result.legallyBased).length;
      const capableCount = workResults.filter(result => result.capable).length;
      const usableCount = workResults.filter(result => result.usable).length;
      const operationalCount = workResults.filter(result => result.operational).length;
      const activeCount = countStatus("active");
      const idleReadyCount = countStatus("idle_ready");
      const workBlockedCount = countStatus("blocked");
      const unknownCount = countStatus("unknown");
      const workBlockers = {};
      for (const result of workResults) {
        if (result.blocker) bump(workBlockers, result.blocker);
      }
      const operational = targetActors > 0 && operationalCount >= targetActors;
      const legallyBased = hasRoleWorkEvidence
        ? targetActors > 0 && legallyBasedCount >= targetActors
        : plannedLegallyBased;
      const operationalStatus = !hasRoleWorkEvidence
        ? text(planned && planned.operationalStatus, "unknown")
        : (operational
          ? (activeCount > 0 ? "active" : "idle_ready")
          : (workBlockedCount > 0 || actualPeople < targetActors ? "blocked" : "unknown"));
      const operationalReason = !hasRoleWorkEvidence
        ? text(planned && planned.operationalReason, UNKNOWN_OPERATIONAL_REASON)
        : operational ? "" : Object.keys(workBlockers).sort()[0] ||
          (actualPeople < targetActors ? "FACTION_ROLE_TARGET_SHORTFALL" : UNKNOWN_OPERATIONAL_REASON);
      const cell = {
        factionID: faction.factionID,
        factionName: faction.factionName,
        role,
        corporationID: toPositiveInt(planned && planned.corporationID, 0),
        corporationName: text(planned && planned.corporationName,
          toPositiveInt(planned && planned.corporationID, 0) || "unknown"),
        operatingFamily: text(planned && planned.operatingFamily,
          factionPlacement.ROLE_OPERATING_FAMILY[role] || ""),
        targetActors,
        actualActors: actualPeople,
        actualPeople,
        shortfall: Math.max(0, targetActors - actualPeople),
        fallbackActors: toPositiveInt(planned && planned.fallbackActors, 0),
        fallbackReasons: cloneRecord(planned && planned.fallbackReasons),
        allocated: planned ? planned.allocated === true : actualPeople > 0,
        allocatedActors: actualPeople,
        legallyBased,
        legallyBasedActors: hasRoleWorkEvidence
          ? legallyBasedCount : plannedLegallyBased ? actualPeople : 0,
        capable: targetActors > 0 && capableCount >= targetActors,
        capableActors: capableCount,
        usable: targetActors > 0 && usableCount >= targetActors,
        usableActors: usableCount,
        operational,
        operationalActors: operationalCount,
        idleReadyActors: idleReadyCount,
        activeActors: activeCount,
        workBlockedActors: workBlockedCount,
        unknownActors: unknownCount,
        workBlockers,
        operationalStatus,
        operationalReason,
        migrationPending: false,
        blocked: actualPeople < targetActors || workBlockedCount > 0,
        policyReason: text(planned && planned.policyReason),
      };
      cell.filled = actualPeople >= targetActors;
      cell.migrationPending = Boolean(
        options.populationAllocation && options.populationAllocation.migration &&
        options.populationAllocation.migration.status &&
        options.populationAllocation.migration.status !== "complete",
      );
      if (cell.allocated) allocatedCells += 1;
      if (cell.legallyBased) legallyBasedCells += 1;
      if (cell.capable) capableCells += 1;
      if (cell.usable) usableCells += 1;
      if (cell.operational) operationalCells += 1;
      if (cell.operationalStatus === "idle_ready") idleReadyCells += 1;
      if (cell.operationalStatus === "active") activeCells += 1;
      if (cell.blocked) blockedCells += 1;
      capableActors += capableCount;
      usableActors += usableCount;
      operationalActors += operationalCount;
      idleReadyActors += idleReadyCount;
      activeActors += activeCount;
      workBlockedActors += workBlockedCount;
      unknownActors += unknownCount;
      roleCells.push(cell);
      work.targetCellJoins += 1;
    }
  }
  if (options.memo) {
    options.memo.setContext({ plannedByCell });
    work.statusMemo = options.memo.endPass();
  }
  const formations = buildFormationReport(actorsByID, flights, target, {
    nowMs,
    shouldHoldReplacementFlight: options.shouldHoldReplacementFlight,
  });
  work.flightRowsVisited = flights.length;
  work.roleEvidence = options.roleWorkEvidence && options.roleWorkEvidence.work
    ? { ...options.roleWorkEvidence.work }
    : { builds: 0 };
  const migration = buildMigration(
    options.populationAllocation || state,
    pendingMigration,
    formations.malformedCount,
    roleCells,
    nowMs,
  );
  for (const cell of roleCells) cell.migrationPending = migration.pending;

  const manufacturerPeople = [...people.values()].filter(person => person.role === "manufacturer");
  const manufacturerByFaction = {};
  let intrinsicallyCapable = 0;
  let intrinsicManufacturingCapable = 0;
  let intrinsicResearchCapable = 0;
  let usableIndustryWork = 0;
  let workOperational = 0;
  const productionBlockers = {};
  const workAvailabilityBlockers = {};
  for (const person of manufacturerPeople) {
    const row = person.worker;
    const intrinsic = intrinsicCapabilityFor(row, person.actor);
    const workAvailability = industryWorkAvailabilityFor(row, person.actor);
    const roleWork = workResultByActorID.get(manufacturerIdentity.getActorID(person.actor)) || null;
    const slots = toPositiveInt(
      intrinsic.manufacturing && intrinsic.manufacturing.slots,
      toPositiveInt(person.actor && person.actor.manufacturingSlots, 1),
    );
    const researchSlots = toPositiveInt(
      intrinsic.research && intrinsic.research.slots,
      toPositiveInt(person.actor && person.actor.researchSlots, 1),
    );
    const manufacturingCapable = intrinsic.manufacturing?.capable === true;
    const researchCapable = intrinsic.research?.capable === true;
    const capable = intrinsic.capable === true;
    const workAvailable = roleWork ? roleWork.usable === true :
      workAvailability.available === true || workAvailability.usable === true;
    const operational = roleWork ? roleWork.operational === true :
      manufacturerIdentity.isWorkOperational(workAvailability);
    const capabilityBlocker = manufacturingCapable ? null : text(
      intrinsic.manufacturing?.blocker,
      row ? "NO_MANUFACTURING_SLOTS_OR_SKILLS" : "MANUFACTURER_WORKFORCE_PROJECTION_MISSING",
    );
    // The role-work result is the whole answer when it exists: an operational
    // Manufacturer has no blocker, so the stored availability stamp (whose
    // "unresolved" reason describes a row nobody has evaluated) must not be
    // consulted to invent one.
    const workBlocker = roleWork
      ? text(roleWork.blocker)
      : text(workAvailability.blocker, workAvailable ? "" : "MANUFACTURER_WORKFORCE_PROJECTION_MISSING");
    if (capable) intrinsicallyCapable += 1;
    if (manufacturingCapable) intrinsicManufacturingCapable += 1;
    else bump(productionBlockers, capabilityBlocker);
    if (researchCapable) intrinsicResearchCapable += 1;
    if (workAvailable) usableIndustryWork += 1;
    if (workBlocker) bump(workAvailabilityBlockers, workBlocker);
    if (operational) workOperational += 1;
    const factionKey = String(person.factionID || "unknown");
    const rowSummary = manufacturerByFaction[factionKey] || {
      factionID: person.factionID,
      factionName: person.factionName,
      total: 0,
      allocatedManufacturerIdentities: 0,
      intrinsicallyCapable: 0,
      intrinsicManufacturingCapable: 0,
      researchCapable: 0,
      usableIndustryWork: 0,
      workOperational: 0,
      productionCapable: 0,
      productionSlots: 0,
      researchSlots: 0,
      blockers: {},
      workAvailabilityBlockers: {},
    };
    rowSummary.total += 1;
    rowSummary.allocatedManufacturerIdentities += 1;
    rowSummary.productionSlots += slots;
    rowSummary.researchSlots += researchSlots;
    if (capable) rowSummary.intrinsicallyCapable += 1;
    if (manufacturingCapable) {
      rowSummary.intrinsicManufacturingCapable += 1;
      rowSummary.productionCapable += 1;
    } else {
      bump(rowSummary.blockers, capabilityBlocker);
    }
    if (researchCapable) rowSummary.researchCapable += 1;
    if (workAvailable) rowSummary.usableIndustryWork += 1;
    if (workBlocker) bump(rowSummary.workAvailabilityBlockers, workBlocker);
    if (operational) rowSummary.workOperational += 1;
    manufacturerByFaction[factionKey] = rowSummary;
  }
  const manufacturerTargetByFaction = {};
  for (const faction of Object.values(target.factions)) {
    manufacturerTargetByFaction[String(faction.factionID)] = {
      factionID: faction.factionID,
      factionName: faction.factionName,
      targetPeople: toPositiveInt(faction.roles.manufacturer, 0),
      people: toPositiveInt(manufacturerByFaction[String(faction.factionID)]?.total, 0),
      allocatedManufacturerIdentities: toPositiveInt(
        manufacturerByFaction[String(faction.factionID)]?.allocatedManufacturerIdentities,
        0,
      ),
      intrinsicallyCapable: toPositiveInt(
        manufacturerByFaction[String(faction.factionID)]?.intrinsicallyCapable,
        0,
      ),
      intrinsicManufacturingCapable: toPositiveInt(
        manufacturerByFaction[String(faction.factionID)]?.intrinsicManufacturingCapable,
        0,
      ),
      researchCapable: toPositiveInt(
        manufacturerByFaction[String(faction.factionID)]?.researchCapable,
        0,
      ),
      usableIndustryWork: toPositiveInt(
        manufacturerByFaction[String(faction.factionID)]?.usableIndustryWork,
        0,
      ),
      workOperational: toPositiveInt(
        manufacturerByFaction[String(faction.factionID)]?.workOperational,
        0,
      ),
      productionCapable: toPositiveInt(
        manufacturerByFaction[String(faction.factionID)]?.productionCapable,
        0,
      ),
      productionSlots: toPositiveInt(
        manufacturerByFaction[String(faction.factionID)]?.productionSlots,
        0,
      ),
      researchSlots: toPositiveInt(
        manufacturerByFaction[String(faction.factionID)]?.researchSlots,
        0,
      ),
      blockers: manufacturerByFaction[String(faction.factionID)]?.blockers || {},
      workAvailabilityBlockers:
        manufacturerByFaction[String(faction.factionID)]?.workAvailabilityBlockers || {},
      workStatus: hasRoleWorkEvidence
        ? (manufacturerByFaction[String(faction.factionID)]?.workOperational >=
            toPositiveInt(faction.roles.manufacturer, 0)
          ? "operational"
          : manufacturerByFaction[String(faction.factionID)]?.workOperational > 0
            ? "partial"
            : "blocked")
        : manufacturerByFaction[String(faction.factionID)]?.usableIndustryWork > 0
          ? "unknown"
          : "unavailable",
    };
  }
  const manufacturerCells = Object.values(manufacturerTargetByFaction);
  const manufacturer = {
    required: manufacturerCells.length,
    filled: manufacturerCells.filter(row => row.intrinsicallyCapable >= row.targetPeople).length,
    total: manufacturerPeople.length,
    allocatedManufacturerIdentities: manufacturerPeople.length,
    intrinsicallyCapable,
    intrinsicallyCapableManufacturers: intrinsicallyCapable,
    intrinsicManufacturingCapable,
    intrinsicManufacturingCapableManufacturers: intrinsicManufacturingCapable,
    intrinsicResearchCapable,
    intrinsicResearchCapableManufacturers: intrinsicResearchCapable,
    manufacturersWithUsableIndustryWork: usableIndustryWork,
    currentlyUsableIndustryWork: usableIndustryWork,
    workOperational,
    productionCapable: intrinsicManufacturingCapable,
    productionBlocked: Math.max(0, manufacturerPeople.length - intrinsicManufacturingCapable),
    workUnavailable: Math.max(0, manufacturerPeople.length - usableIndustryWork),
    productionBlockers,
    workAvailabilityBlockers,
    workStatus: !hasRoleWorkEvidence
      ? "unknown"
      : workOperational >= manufacturerPeople.length && manufacturerPeople.length > 0
        ? "operational"
        : workOperational > 0 ? "partial" : "blocked",
    workOperationalReason: !hasRoleWorkEvidence
      ? UNKNOWN_OPERATIONAL_REASON
      : workOperational >= manufacturerPeople.length && manufacturerPeople.length > 0
        ? null
        : "ROLE_WORK_CONTRACT_BLOCKED",
    byFaction: manufacturerTargetByFaction,
    targetPerFaction: 10,
    complete: Object.values(manufacturerTargetByFaction).every(row =>
      row.intrinsicallyCapable >= row.targetPeople),
    manufacturingComplete: Object.values(manufacturerTargetByFaction).every(row =>
      row.intrinsicManufacturingCapable >= row.targetPeople),
    researchComplete: Object.values(manufacturerTargetByFaction).every(row =>
      row.researchCapable >= row.targetPeople),
    duplicateIndustryRows,
    pendingMigration: pendingMigration.length,
  };
  const blockedReasons = migration.blockerReasons.reduce((map, row) => {
    map[row.reason] = row.count;
    return map;
  }, {});
  const blocked = blockedCells > 0 || formations.malformedCount > 0 || migration.status === "blocked";
  const summary = {
    configuredPopulationTarget: target.target,
    actualUniquePeople: actual.uniquePeople,
    actual,
    target,
    roleCells,
    manufacturer,
    formations,
    migration: options.retirementTop > 0 ? summarizeRetirements(migration, options.retirementTop) : migration,
    status: {
      allocated: { cells: allocatedCells, total: roleCells.length },
      legallyBased: { cells: legallyBasedCells, total: roleCells.length },
      capable: { cells: capableCells, total: roleCells.length, actors: capableActors },
      usable: { cells: usableCells, total: roleCells.length, actors: usableActors },
      operational: {
        cells: operationalCells,
        total: roleCells.length,
        actors: operationalActors,
        idleReadyActors,
        activeActors,
        blockedActors: workBlockedActors,
        unknownActors,
        idleReadyCells,
        activeCells,
        status: !hasRoleWorkEvidence
          ? (operationalCells > 0 ? "operational" : "unknown")
          : (operationalCells === roleCells.length && roleCells.length > 0
            ? "operational"
            : (blockedCells > 0 ? "blocked" : operationalCells > 0 ? "partial" : "unknown")),
        reason: !hasRoleWorkEvidence
          ? (operationalCells > 0 ? null : UNKNOWN_OPERATIONAL_REASON)
          : (operationalCells === roleCells.length && roleCells.length > 0
            ? null
            : (blockedCells > 0 ? "ROLE_WORK_CONTRACT_BLOCKED" : UNKNOWN_OPERATIONAL_REASON)),
      },
      blocked: { value: blocked, cells: blockedCells, reasons: blockedReasons },
      migrationPending: {
        value: migration.pending,
        status: migration.status,
        flights: migration.pendingFlightKeys.length + migration.pendingRetirementCount,
        manufacturerRows: pendingMigration.length,
      },
    },
    work,
  };
  Object.defineProperty(summary, "readModel", {
    value: {
      actors: presence.actorReadModel || {},
      flights: formations.flightReadModel || {},
      tableReads: {
        actors: tableReads.actors,
        flights: tableReads.flights,
      },
    },
    enumerable: false,
  });
  return summary;
}

module.exports = {
  FORMATION_FAMILIES,
  FORMATION_SIZES,
  ROLE_TO_BLOCK,
  SALVAGE_FORMATION,
  UNKNOWN_OPERATIONAL_REASON,
  buildOperationIndex,
  summarizePopulation,
  warmWorkSlice,
  toPositiveInt,
};
