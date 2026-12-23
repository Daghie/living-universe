"use strict";

const path = require("path");
const { performance } = require("node:perf_hooks");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));
const { encounterReady } = require(path.join(__dirname, "livingFlightAssignments"));
const { createFactionReader, encounterSharesFaction } = require("./livingConflictFactions");

const defaultConfig = require(path.join(__dirname, "../../../config"));
const gates = require(path.join(__dirname, "../../../config/subsystemGates"));
const securityBands = require(path.join(__dirname, "../../securityBands"));

// The casualty and loss tables below all ask the same question first: is this system outside
// highsec. That line is the one in space/securityBands, at 0.45 -- the same one the corridor
// map, the territory maps and the engagement policy use. It used to be 0.5 here alone, which
// made a 0.45-0.49 system a highsec system with lowsec casualty odds.
const outsideHighsec = (security) => !securityBands.isHighsecSecurityStatus(security);

// The only process-wide thing this module ever reached for. Every other input
// already arrives as an argument, which is why this takes a seam rather than a
// factory conversion: pass `adapters.config` and the module is fully injectable.
function resolveConfig(adapters) {
  return (adapters && adapters.config) || defaultConfig;
}

// Keep the new switch narrow: other conflict settings retain their existing source.
function offGridResponseEnabled(adapters) {
  return typeof adapters.offGridResponseEnabled === "function"
    ? adapters.offGridResponseEnabled() !== false
    : resolveConfig(adapters).livingConflictOffGridResponseEnabled !== false;
}

// Every clamp below is declared on the livingUniverse module descriptor and read
// through the host's own clamp function, so this module and livingUniverseRuntime
// cannot resolve one key to two different numbers -- which is exactly what
// livingConflictMaxActiveEncounters did.
//
// Read here rather than off a tick context on purpose: resolveConfig() stays the
// only seam this module needs, so passing adapters.config still drives every
// clamp.
//
// Two blocks, and the split is deliberate. The four encounter clamps belong to
// this module and now say so. offGridActivityTimeMultiplier stays on
// livingUniverse because it scales the population's virtual dwell times too, and
// a second declaration of it here is exactly the two-readers-one-key defect
// livingModuleClamps.js exists to prevent -- so it is read from that block by
// name rather than copied into this one.
const allClamps = require(path.join(__dirname, "./livingModuleClamps"));
const clamps = Object.freeze({
  ...allClamps.livingConflict,
  offGridActivityTimeMultiplier: allClamps.livingUniverse.offGridActivityTimeMultiplier,
});
const { applyClamp } = require(path.join(__dirname, "./livingModuleHost"));
const campaignCatalog = require(path.join(__dirname, "./livingConflictCampaignCatalog"));
const pirateSpace = require(path.join(__dirname, "./livingPirateSpace"));
const { deterministicUnit } = require(path.join(__dirname, "./livingDeterminism"));

const PHASE = Object.freeze({
  STAGING: "staging",
  ACTIVE: "active",
  RESOLVED: "resolved",
});

const ACTIVE_PHASES = new Set([PHASE.STAGING, PHASE.ACTIVE]);
const MAX_RETAINED_ENCOUNTERS = 250;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
// The legacy lane's reach. A wing further than this many gate jumps from the target,
// counted from where it is now, cannot take part in that fight.
const LEGACY_MAX_JUMPS = 10;
// A watched fight that still cannot spawn this long after the first failed attempt is
// called off. It used to retry every tick for the whole window, which is how a player
// warped to a fight that was never going to exist.
const SPAWN_GRACE_MS = 30_000;
// Attackers that fly to a fight are given the travel estimate again, and at least this
// long, on top of it before the fight is called off as one they will not reach. The
// estimate prices the jumps; a wing still has to finish the leg it is on and warp in.
const MIN_ARRIVAL_SLACK_MS = 120_000;
const territoryReach = require(path.join(__dirname, "territoryReach"));

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function getOffGridActivityTimeMultiplier(config = defaultConfig) {
  return applyClamp(clamps.offGridActivityTimeMultiplier, config);
}

function scaleOffGridDurationMs(durationMs, minimumMs, config = defaultConfig) {
  return Math.max(
    minimumMs,
    Math.round(Math.max(minimumMs, toFiniteNumber(durationMs, minimumMs)) /
      getOffGridActivityTimeMultiplier(config)),
  );
}

function getActorSurvivability(actor) {
  const profile = actor && actor.survivabilityProfile &&
    typeof actor.survivabilityProfile === "object"
    ? actor.survivabilityProfile
    : {};
  return {
    virtualLossWeight: Math.max(0.05, toFiniteNumber(profile.virtualLossWeight, 1)),
    casualtyChanceMultiplier: Math.max(
      0.1,
      Math.min(2, toFiniteNumber(profile.casualtyChanceMultiplier, 1)),
    ),
    combatPower: Math.max(0, toFiniteNumber(profile.combatPower, 0)),
  };
}

function chooseWeightedVictim(state, actorIDs, seedParts) {
  const weighted = (Array.isArray(actorIDs) ? actorIDs : [])
    .map((actorID) => ({
      actorID,
      weight: getActorSurvivability(state.actors && state.actors[actorID]).virtualLossWeight,
    }))
    .filter((entry) => entry.actorID && entry.weight > 0)
    .sort((left, right) => String(left.actorID).localeCompare(String(right.actorID)));
  const total = weighted.reduce((sum, entry) => sum + entry.weight, 0);
  if (total <= 0) return null;
  let cursor = deterministicUnit(...seedParts) * total;
  for (const entry of weighted) {
    cursor -= entry.weight;
    if (cursor <= 0) return entry.actorID;
  }
  return weighted[weighted.length - 1].actorID;
}

function getInitialDelayMs(config = defaultConfig) {
  // The clamp floor is 10 seconds, so the old inline Math.max(10_000, ...) on the
  // millisecond value is the same number arrived at before the multiplication.
  return scaleOffGridDurationMs(
    applyClamp(clamps.initialDelaySeconds, config) * 1_000,
    1_000,
    config,
  );
}

function getIntervalMs(config = defaultConfig) {
  return scaleOffGridDurationMs(
    applyClamp(clamps.encounterIntervalSeconds, config) * 1_000,
    5_000,
    config,
  );
}

function getDurationMs(config = defaultConfig) {
  return scaleOffGridDurationMs(
    applyClamp(clamps.encounterDurationSeconds, config) * 1_000,
    5_000,
    config,
  );
}

function getMaxActive(config = defaultConfig) {
  return applyClamp(clamps.maxActiveEncounters, config);
}

// b25 option A (#285/#443, owner 15 Nov): the legacy lane's victim mix. Every server config
// carries the schema defaults (0.6 civilian-only draws, at most 1 police-victim raid). A key
// absent from a hand-built config (unit fixtures) keeps the pre-b25 numbers: 0.35 and no cap.
function getCivilianRaidShare(config = defaultConfig) {
  const value = config.livingConflictCivilianRaidShare;
  return value == null || !Number.isFinite(Number(value)) ? 0.35 : Math.max(0, Math.min(1, Number(value)));
}
function policeRaidsFull(state, config = defaultConfig) {
  const cap = Math.max(0, Math.floor(Number(config.livingConflictPoliceRaidMaxActive) || 0));
  return cap > 0 && listActive(state).filter(encounter => encounter.kind === "police_interception").length >= cap;
}

function ensureState(state, nowMs = simNow(), config = defaultConfig) {
  // #80: an array is not a state (typeof [] === "object"): it was written or decoded wrongly, so refuse it as the
  // game-store collections do, instead of building a plausible state on top of it.
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  if (!state.encounters || typeof state.encounters !== "object") state.encounters = {};
  state.nextEncounterNumber = Math.max(1, toPositiveInt(state.nextEncounterNumber, 1));
  state.nextConflictAtMs = Math.max(0, toFiniteNumber(state.nextConflictAtMs, 0));
  state.metrics = state.metrics && typeof state.metrics === "object" ? state.metrics : {};
  for (const key of [
    "encountersScheduled",
    "encountersObserved",
    "encountersResolved",
    "encountersResolvedOffGrid",
    "encountersCalledOff",
    "wreckEvidenceMaterialized",
    "distressSignalsActivated",
    "responsesDispatched",
    "responsesDispatchedOffGrid",
    "responsesOffGridTooFar",
    "responsesArrived",
    "responsesUnavailable",
  ]) {
    state.metrics[key] = Math.max(0, toFiniteNumber(state.metrics[key], 0));
  }
  state.metrics.campaigns = state.metrics.campaigns && typeof state.metrics.campaigns === "object"
    ? state.metrics.campaigns
    : {};
  if (state.nextConflictAtMs <= 0) {
    state.nextConflictAtMs = nowMs + getInitialDelayMs(config);
  }
  return state;
}

function ensureCampaignMetrics(state, campaignID) {
  const id = String(campaignID || "");
  if (!id) return null;
  state.metrics.campaigns = state.metrics.campaigns && typeof state.metrics.campaigns === "object"
    ? state.metrics.campaigns
    : {};
  const current = state.metrics.campaigns[id] && typeof state.metrics.campaigns[id] === "object"
    ? state.metrics.campaigns[id]
    : {};
  for (const key of ["encountersScheduled", "encountersResolved", "shipLosses"]) {
    current[key] = Math.max(0, toFiniteNumber(current[key], 0));
  }
  state.metrics.campaigns[id] = current;
  return current;
}

function listActive(state) {
  return Object.values(state && state.encounters || {})
    .filter((encounter) => ACTIVE_PHASES.has(String(encounter && encounter.phase || "")));
}

function snapshotFlight(flight, nowMs) {
  return {
    routeID: String(flight.routeID || ""),
    dynamicRouteSpec: flight.dynamicRouteSpec || null,
    routeClass: String(flight.routeClass || ""),
    riskBand: String(flight.riskBand || ""),
    currentNodeIndex: Number(flight.currentNodeIndex) || 0,
    currentSystemID: toPositiveInt(flight.currentSystemID, 0),
    direction: Number(flight.direction) < 0 ? -1 : 1,
    phase: String(flight.phase || "docked"),
    remainingTransitionMs: Math.max(
      1_000,
      toFiniteNumber(flight.nextTransitionAtMs, nowMs) - nowMs,
    ),
    virtualTravel: flight.virtualTravel || null,
  };
}

function chooseRow(rows, seedParts, getWeight = () => 1) {
  const weighted = rows
    .map((row) => ({ row, weight: Math.max(0, toFiniteNumber(getWeight(row), 0)) }))
    .filter((entry) => entry.weight > 0)
    .sort((left, right) => String(left.row.flightID).localeCompare(String(right.row.flightID)));
  const total = weighted.reduce((sum, entry) => sum + entry.weight, 0);
  if (total <= 0) return null;
  let cursor = deterministicUnit(...seedParts) * total;
  for (const entry of weighted) {
    cursor -= entry.weight;
    if (cursor <= 0) return entry.row;
  }
  return weighted[weighted.length - 1].row;
}

function getEncounterSideFlightIDs(encounter, side) {
  const pluralKey = side === "attacker" ? "attackerFlightIDs" : "defenderFlightIDs";
  const singularKey = side === "attacker" ? "attackerFlightID" : "defenderFlightID";
  return [...new Set([
    ...(Array.isArray(encounter && encounter[pluralKey]) ? encounter[pluralKey] : []),
    encounter && encounter[singularKey],
  ].map(String).filter(Boolean))];
}

function chooseWingFlights(rows, primary, desiredCount, seedParts) {
  const selected = primary ? [primary] : [];
  let remaining = rows.filter((row) => row && (!primary || row.flightID !== primary.flightID));
  while (selected.length < desiredCount && remaining.length > 0) {
    const usedGroups = new Set(selected.map((row) => String(row.spawnGroupID || "")));
    const diverse = remaining.filter((row) => !usedGroups.has(String(row.spawnGroupID || "")));
    const candidates = diverse.length > 0 ? diverse : remaining;
    const tier = (row) => {
      const id = String(row && row.spawnGroupID || "").toLowerCase();
      if (id.includes("command")) return 4;
      if (id.includes("elite")) return 3;
      if (id.includes("veteran")) return 2;
      return 1;
    };
    const highestTier = Math.max(...candidates.map(tier));
    const preferred = candidates.filter((row) => tier(row) === highestTier);
    const next = chooseRow(preferred, [...seedParts, selected.length]);
    if (!next) break;
    selected.push(next);
    remaining = remaining.filter((row) => row.flightID !== next.flightID);
  }
  return selected;
}

// The legacy lane's admission, before a pair is chosen. Only a pirate-faction raider that
// is free for the job and has its hulls issued may attack, and a defender is kept only if
// such a raider is within LEGACY_MAX_JUMPS of it and permitted to hunt where it is, so an
// attempt that picks it can always produce a fight.
//
// A hunting ground belongs to a pirate faction, not to one raider, so raiders are grouped
// by ground and each group is searched once, from all of its raiders' systems together.
// One search over every raider would say how far the nearest raider is, not whether a
// raider allowed to hunt there is in reach. The searches live for this call only.
function filterLegacyCandidates(pirates, defenders, adapters, factions) {
  const graph = adapters.gateGraph;
  if (!graph || typeof graph.get !== "function") return null;
  const isAttacker = typeof adapters.isLegacyAttacker === "function"
    ? adapters.isLegacyAttacker
    : () => false;
  const supplied = typeof adapters.isWingSupplied === "function"
    ? adapters.isWingSupplied
    : () => true;
  const groundKey = typeof adapters.huntingGroundKey === "function"
    ? adapters.huntingGroundKey
    : () => "";
  const permits = typeof adapters.permitsTarget === "function"
    ? adapters.permitsTarget
    : () => true;
  const raiders = pirates.filter((flight) => (
    toPositiveInt(flight.currentSystemID, 0) > 0 && isAttacker(flight) && supplied(flight)
  ));
  if (raiders.length <= 0) return null;
  const grounds = new Map();
  for (const flight of raiders) {
    const key = `${String(groundKey(flight) || "")}:${factions.faction(flight)}`;
    if (!grounds.has(key)) grounds.set(key, { representative: flight, sources: new Set() });
    grounds.get(key).sources.add(toPositiveInt(flight.currentSystemID, 0));
  }
  const defenderSystemIDs = new Set();
  for (const flight of defenders) {
    const systemID = toPositiveInt(flight.currentSystemID, 0);
    if (systemID > 0) defenderSystemIDs.add(systemID);
  }
  const targetFactionsBySystem = new Map();
  for (const ground of grounds.values()) {
    const found = territoryReach.reach(graph, ground.sources, () => true, LEGACY_MAX_JUMPS);
    for (const systemID of defenderSystemIDs) {
      if (found.has(systemID) && permits(ground.representative, systemID)) {
        if (!targetFactionsBySystem.has(systemID)) targetFactionsBySystem.set(systemID, new Set());
        targetFactionsBySystem.get(systemID).add(factions.faction(ground.representative));
      }
    }
  }
  return {
    pirates: raiders,
    // Narrows the primary defender only. A reinforcing wing need not be a target itself;
    // it has to be in reach of the one chosen, which keepWingsInReach asks.
    isTarget: (flight) => [...(targetFactionsBySystem.get(toPositiveInt(flight.currentSystemID, 0)) || [])]
      .some(factionID => factions.opposed(factionID, flight)),
    graph,
    permits,
    supplied,
  };
}

// Every wing of a chosen fight must be in reach of its target: one search from there.
function keepWingsInReach(legacy, pirates, defenders, targetSystemID) {
  const found = territoryReach.reach(legacy.graph, [targetSystemID], () => true, LEGACY_MAX_JUMPS);
  const inReach = (flight) => found.has(toPositiveInt(flight.currentSystemID, 0));
  return {
    pirates: pirates.filter((flight) => inReach(flight) && legacy.permits(flight, targetSystemID)),
    defenders: defenders.filter((flight) => inReach(flight) && legacy.supplied(flight)),
  };
}

// The legacy lane's wings fly to the fight on the runtime's routed-flight mover: each on a
// journey the encounter owns, to the one anchor the fight will spawn at. A wing the mover
// will not take is left out, and the fight needs at least one attacker that flies. The
// threatened defender stays at its work, and so does a reinforcement already in the
// target system. Without the mover (the engine's own tests) wings appear on arrival.
function dispatchLegacyWings(adapters, fight, nowMs) {
  if (typeof adapters.dispatchWing !== "function" || typeof adapters.recallWing !== "function" ||
      typeof adapters.fightDestination !== "function") {
    return null;
  }
  const failed = { attackerFlights: [], defenderFlights: [], targetAnchorID: 0 };
  const destination = adapters.fightDestination({
    targetSystemID: fight.targetSystemID,
    defenderFlightID: fight.defender.flightID,
  });
  const targetAnchorID = toPositiveInt(destination && destination.anchorID, 0);
  if (!targetAnchorID) return failed;
  const dispatch = (flight, side) => {
    const result = adapters.dispatchWing(flight, {
      encounterID: fight.encounterID, side, destination,
    }, nowMs);
    return Boolean(result && result.success === true);
  };
  const attackerFlights = fight.attackerFlights.filter((flight) => dispatch(flight, "attacker"));
  if (attackerFlights.length <= 0) return failed;
  const defenderFlights = fight.defenderFlights.filter((flight) => (
    flight === fight.defender ||
    toPositiveInt(flight.currentSystemID, 0) === fight.targetSystemID ||
    dispatch(flight, "defender")
  ));
  return { attackerFlights, defenderFlights, targetAnchorID };
}

function scheduleEncounter(state, nowMs, adapters = {}, options = {}) {
  const config = resolveConfig(adapters);
  const requestedAttackerFlightIDs = [...new Set(
    (Array.isArray(options.attackerFlightIDs) ? options.attackerFlightIDs : [])
      .map(String)
      .filter(Boolean),
  )].slice(0, 4);
  const requestedDefenderFlightIDs = [...new Set(
    (Array.isArray(options.defenderFlightIDs) ? options.defenderFlightIDs : [])
      .map(String)
      .filter(Boolean),
  )].slice(0, 4);
  const explicitFlightIDs = [...new Set([
    ...requestedAttackerFlightIDs,
    ...requestedDefenderFlightIDs,
  ])];
  // Operation-driven contacts already know the exact participants. Resolve
  // those IDs directly so a route overlap does not scan every persistent
  // flight in the universe.
  const sourceFlights = explicitFlightIDs.length > 0
    ? explicitFlightIDs.map((flightID) => state.flights && state.flights[flightID])
    : Object.values(state.flights || {});
  const flights = sourceFlights.filter((flight) => (
    encounterReady(flight) &&
    (options.allowMaterializedFlights === true || flight.materialized !== true)
  ));
  const eligible = typeof adapters.isFlightEligible === "function"
    ? flights.filter((flight) => adapters.isFlightEligible(flight, state))
    : flights;
  const factions = createFactionReader(state, adapters.getCorporationAffiliation);
  let pirates = eligible.filter((flight) => String(flight.family || "") === "pirate" &&
    flight.pirateRole !== "scout" && factions.faction(flight) > 0);
  let defenders = eligible.filter((flight) => (
    ["hauler", "convoy", "miner", "police"].includes(String(flight.family || "")) && factions.faction(flight) > 0
  ));
  const legacy = options.legacy === true
    ? filterLegacyCandidates(pirates, defenders, adapters, factions)
    : null;
  if (options.legacy === true) {
    if (!legacy) return null;
    pirates = legacy.pirates;
  }
  const canBeTarget = legacy ? legacy.isTarget : () => true;
  if (requestedAttackerFlightIDs.length > 0) {
    const requested = new Set(requestedAttackerFlightIDs);
    pirates = pirates.filter((flight) => requested.has(String(flight.flightID)));
  }
  if (requestedDefenderFlightIDs.length > 0) {
    const requested = new Set(requestedDefenderFlightIDs);
    defenders = defenders.filter((flight) => requested.has(String(flight.flightID)));
  }
  const attackerFactions = new Set(pirates.map(factions.faction));
  // Owner rule of 02 Nov 2026: a defender needs an attacker faction that is neither its own nor a friend.
  const hasOpponent = (set, flight) => Boolean(set) && [...set].some(factionID => factions.opposed(factionID, flight));
  defenders = defenders.filter(flight => hasOpponent(attackerFactions, flight));
  // b25 draft A: the police-victim raid cap is reached; this draw takes civilians only.
  if (options.excludePoliceDefender === true) {
    defenders = defenders.filter((flight) => String(flight.family || "") !== "police");
  }
  if (options.preferCivilianDefender === true) {
    const civilianDefenders = defenders.filter((flight) => (
      ["hauler", "convoy", "miner"].includes(String(flight.family || ""))
    ));
    if (civilianDefenders.some(canBeTarget)) defenders = civilianDefenders;
  }
  // b25 TEST ONLY (testRaidEmpireLowsec.js): only an empire hauler/miner in lowsec next to its own highsec.
  if (options.testEmpireLowsec === true) {
    const victim = typeof adapters.isTestRaidVictim === "function" ? adapters.isTestRaidVictim : () => false;
    defenders = defenders.filter((flight) => victim(flight));
  }
  if (pirates.length <= 0 || defenders.length <= 0) return null;

  const encounterNumber = state.nextEncounterNumber;
  const requestedSystemID = toPositiveInt(options.targetSystemID, 0);
  let campaign = null;
  if (
    gates.isEnabled("livingConflict.campaigns", config) &&
    options.preferCivilianDefender !== true
  ) {
    const campaignFactions = new Map();
    for (const flight of pirates) {
      if (!campaignFactions.has(flight.campaignID)) campaignFactions.set(flight.campaignID, new Set());
      campaignFactions.get(flight.campaignID).add(factions.faction(flight));
    }
    const candidates = campaignCatalog.CAMPAIGNS.filter((entry) => (
      defenders.some((flight) => flight.campaignID === entry.campaignID && canBeTarget(flight) &&
        hasOpponent(campaignFactions.get(entry.campaignID), flight))
    ));
    const requestedCampaignID = String(options.campaignID || "");
    campaign = requestedCampaignID
      ? candidates.find((entry) => entry.campaignID === requestedCampaignID) || null
      : requestedSystemID
        ? candidates.find((entry) => entry.systemIDs.includes(requestedSystemID)) || null
        : null;
    if (!campaign && candidates.length > 0 && !requestedSystemID) {
      const totalIntensity = candidates.reduce(
        (sum, entry) => sum + Math.max(0.1, toFiniteNumber(entry.intensity, 1)),
        0,
      );
      let cursor = deterministicUnit(state.createdAtMs, encounterNumber, "campaign") * totalIntensity;
      campaign = candidates[candidates.length - 1];
      for (const entry of candidates) {
        cursor -= Math.max(0.1, toFiniteNumber(entry.intensity, 1));
        if (cursor <= 0) {
          campaign = entry;
          break;
        }
      }
    }
    if (campaign) {
      pirates = pirates.filter((flight) => flight.campaignID === campaign.campaignID);
      defenders = defenders.filter((flight) => flight.campaignID === campaign.campaignID);
      const selectedFactions = new Set(pirates.map(factions.faction));
      defenders = defenders.filter(flight => hasOpponent(selectedFactions, flight));
    }
  }
  if (options.combatDefendersOnly === true) {
    const combatDefenders = defenders.filter((flight) => String(flight.family || "") === "police");
    if (combatDefenders.length > 0) defenders = combatDefenders;
  }
  const defender = requestedDefenderFlightIDs.length > 0
    ? defenders.find(
        (flight) => String(flight.flightID) === requestedDefenderFlightIDs[0],
      ) || null
    : chooseRow(
        legacy ? defenders.filter((flight) => canBeTarget(flight) && legacy.supplied(flight)) : defenders,
        [state.createdAtMs, encounterNumber, "defender"],
        (flight) => {
          const familyWeight = {
            hauler: campaign ? 2 : 3,
            convoy: campaign ? 3 : 3.5,
            miner: campaign ? 1.5 : 2.5,
            police: campaign ? 5 : 1.5,
          }[String(flight.family || "")] || 1;
          const security = typeof adapters.getSecurity === "function"
            ? toFiniteNumber(adapters.getSecurity(flight.currentSystemID), 1)
            : 1;
          return familyWeight * (outsideHighsec(security) ? 3 : security < 0.8 ? 1.5 : 1);
        },
      );
  if (!defender) return null;
  if (legacy) {
    ({ pirates, defenders } = keepWingsInReach(
      legacy, pirates, defenders, toPositiveInt(defender.currentSystemID, 0),
    ));
  }
  pirates = pirates.filter(flight => factions.opponents(flight, defender));
  const attacker = requestedAttackerFlightIDs.length > 0
    ? pirates.find(
        (flight) => String(flight.flightID) === requestedAttackerFlightIDs[0],
      ) || null
    : options.testEmpireLowsec === true && typeof adapters.responsePower === "function"
      // b25 TEST ONLY: the weakest raider in reach, so the response's 1.25x capability check can pass.
      ? pirates.reduce((best, flight) => {
          if (!best) return flight;
          const a = toFiniteNumber(adapters.responsePower(flight), 0), b = toFiniteNumber(adapters.responsePower(best), 0);
          return a < b || (a === b && String(flight.flightID) < String(best.flightID)) ? flight : best;
        }, null)
    : chooseRow(
        pirates,
        [state.createdAtMs, encounterNumber, defender.flightID, "attacker"],
      );
  if (!attacker || attacker.flightID === defender.flightID) return null;

  const requestedBattleClass = String(options.battleClass || "");
  const major = options.forceMajor === true || requestedBattleClass === "major" || Boolean(
    campaign && deterministicUnit(state.createdAtMs, encounterNumber, "battle-class") < 0.25,
  );
  const requestedWingCount = toPositiveInt(options.wingFlightCount, 0);
  const attackerWingCount = Math.max(1, Math.min(4,
    requestedWingCount || (major ? 3 : campaign ? 2 : 1),
  ));
  const defenderWingCount = Math.max(1, Math.min(4,
    requestedWingCount || (major ? 3 : campaign ? 2 : 1),
  ));
  let attackerFlights = requestedAttackerFlightIDs.length > 0
    ? requestedAttackerFlightIDs
        .map((flightID) => pirates.find(
          (flight) => String(flight.flightID) === flightID,
        ))
        .filter(Boolean)
    : chooseWingFlights(
        pirates,
        attacker,
        attackerWingCount,
        [state.createdAtMs, encounterNumber, "attacker-wing"],
      );
  const wingFactions = new Set(attackerFlights.map(factions.faction));
  defenders = defenders.filter(flight => [...wingFactions].every(factionID => factions.opposed(factionID, flight)));
  const policeReinforcements = defenders.filter((flight) => (
    flight.flightID !== defender.flightID && String(flight.family || "") === "police"
  ));
  const defenderReinforcementPool = [
    ...policeReinforcements,
    ...defenders.filter((flight) => (
      flight.flightID !== defender.flightID &&
      !policeReinforcements.some((candidate) => candidate.flightID === flight.flightID)
    )),
  ];
  let defenderFlights = requestedDefenderFlightIDs.length > 0
    ? requestedDefenderFlightIDs
        .map((flightID) => defenders.find(
          (flight) => String(flight.flightID) === flightID,
        ))
        .filter(Boolean)
    : chooseWingFlights(
        defenderReinforcementPool,
        defender,
        defenderWingCount,
        [state.createdAtMs, encounterNumber, "defender-wing"],
      );
  if (attackerFlights.length <= 0 || defenderFlights.length <= 0) return null;
  const encounterID = `LUC-${String(encounterNumber).padStart(8, "0")}`;
  const targetSystemID = requestedSystemID || toPositiveInt(defender.currentSystemID, 0);
  // C32 (owner 21 Dec): an encounter moves both sides into its target system; no pirate-faction flight is moved into
  // empire high-sec. One check for all three callers (roaming contact, operator force, legacy raid lane).
  if (pirateSpace.refusesTarget([...attackerFlights, ...defenderFlights], targetSystemID, adapters.getSecurity)) {
    if (typeof adapters.pirateNote === "function") adapters.pirateNote("encounter", attackerFlights[0], targetSystemID);
    else pirateSpace.note("encounter", attackerFlights[0], targetSystemID, nowMs);
    return null;
  }
  const travel = legacy ? dispatchLegacyWings(adapters, {
    encounterID, targetSystemID, defender, attackerFlights, defenderFlights,
  }, nowMs) : null;
  if (travel) {
    if (travel.attackerFlights.length <= 0) return null;
    ({ attackerFlights, defenderFlights } = travel);
  }
  const attackerFlightIDs = attackerFlights.map((flight) => flight.flightID);
  const defenderFlightIDs = defenderFlights.map((flight) => flight.flightID);
  const attackerActorIDs = [...new Set(attackerFlights.flatMap((flight) => flight.actorIDs || []))];
  const defenderActorIDs = [...new Set(defenderFlights.flatMap((flight) => flight.actorIDs || []))];

  state.nextEncounterNumber = encounterNumber + 1;
  const estimatedStagingMs = typeof adapters.estimateTravelMs === "function"
    ? Math.max(...attackerFlights.map((flight) => (
        toFiniteNumber(adapters.estimateTravelMs(flight, targetSystemID), 30_000)
      )))
    : 30_000;
  const baseStagingMs = options.stagingDelayMs !== undefined
    ? Math.max(5_000, toFiniteNumber(options.stagingDelayMs, 15_000))
    : Math.max(30_000, estimatedStagingMs);
  const stagingMs = scaleOffGridDurationMs(baseStagingMs, 1_000, config);
  const startsAtMs = nowMs + stagingMs;
  // #269 H2: the attackers' real flight time, by the journey mover's own clocks, when the adapter can tell.
  const journeyTimings = travel && typeof adapters.estimateJourneyTiming === "function"
    ? attackerFlights.map((flight) => adapters.estimateJourneyTiming(flight)).filter(Boolean)
    : [];
  const attackerEtaMs = journeyTimings.length > 0 ? Math.max(...journeyTimings.map((row) => toFiniteNumber(row.etaMs, 0))) : 0;
  const attackerStepMs = journeyTimings.length > 0 ? Math.max(...journeyTimings.map((row) => toFiniteNumber(row.stepMs, 0))) : 0;
  const todaysWindowMs = Math.max(baseStagingMs, stagingMs, MIN_ARRIVAL_SLACK_MS);
  const arrivalWindowMs = attackerEtaMs > 0
    ? Math.max(todaysWindowMs, (1.5 * attackerEtaMs) + MIN_ARRIVAL_SLACK_MS)
    : todaysWindowMs;
  const participantSnapshots = {};
  for (const flight of [...attackerFlights, ...defenderFlights]) {
    participantSnapshots[flight.flightID] = snapshotFlight(flight, nowMs);
  }
  const encounter = {
    encounterID,
    phase: PHASE.STAGING,
    kind: String(options.kind || "") || (
      campaign
        ? "regional_campaign_engagement"
        : String(defender.family || "civilian") === "police"
          ? "police_interception"
          : "pirate_interdiction"
    ),
    campaignID: campaign && campaign.campaignID || null,
    campaignName: campaign && campaign.name || null,
    campaignTheater: campaign && campaign.theater || null,
    campaignIntensity: campaign ? toFiniteNumber(campaign.intensity, 1) : 0,
    targetSystemID,
    // The chosen attacker, or the next of its wing when the mover would not take it.
    attackerFlightID: attackerFlights[0].flightID,
    defenderFlightID: defender.flightID,
    attackerFlightIDs,
    defenderFlightIDs,
    attackerActorIDs,
    defenderActorIDs,
    participantSnapshots,
    battleClass: ["major", "engagement", "skirmish"].includes(requestedBattleClass)
      ? requestedBattleClass
      : major
        ? "major"
        : campaign
          ? "engagement"
          : "skirmish",
    sourceOperationID: String(options.sourceOperationID || "") || null,
    contactKind: String(options.contactKind || "") || null,
    targetAnchorID: (travel && travel.targetAnchorID) || toPositiveInt(options.targetAnchorID, 0) || null,
    targetGateID: toPositiveInt(options.targetGateID, 0) || null,
    playerNeutral: options.playerNeutral !== false,
    // The legacy lane threatens a defender at its work: it carries on, and spawns where
    // that work has it, until the attackers arrive.
    defendersKeepWorking: Boolean(legacy),
    // Its wings fly there, and the fight starts when the attackers arrive, not at
    // startsAtMs, which is only the estimate of when they will.
    wingsTravel: Boolean(travel),
    arrivalDeadlineMs: travel ? startsAtMs + arrivalWindowMs : null,
    // The window is fixed here. While every attacker keeps advancing, tick() moves the deadline out one step at
    // a time, never past the cap (2 x the initial window, counted from scheduling).
    ...(travel && attackerEtaMs > 0 ? {
      attackerEtaMs,
      attackerStepMs,
      arrivalDeadlineInitialMs: startsAtMs + arrivalWindowMs,
      arrivalDeadlineCapMs: nowMs + (2 * (startsAtMs + arrivalWindowMs - nowMs)),
      attackerProgress: Object.fromEntries(attackerFlights.map((flight) => [
        flight.flightID,
        { cursor: Number(flight.missionJourney && flight.missionJourney.cursor) || 0, atMs: nowMs },
      ])),
    } : {}),
    plannedShipCount: attackerActorIDs.length + defenderActorIDs.length,
    forcedByOperator: options.forcedByOperator === true,
    scheduledAtMs: nowMs,
    startsAtMs,
    endsAtMs: startsAtMs + getDurationMs(config),
    observed: false,
    materialized: false,
    victimActorIDs: [],
    evidence: [],
    evidencePending: false,
    lastError: null,
  };
  state.encounters[encounterID] = encounter;
  const workingFlightIDs = new Set(legacy ? defenderFlightIDs : []);
  for (const flight of [...attackerFlights, ...defenderFlights]) {
    flight.encounterID = encounterID;
    // A threatened defender keeps its own clock, and a wing in flight runs its journey's.
    if (workingFlightIDs.has(flight.flightID) || (travel && flight.missionJourney)) continue;
    flight.nextTransitionAtMs = startsAtMs;
    flight.lastTransitionReason = "living-conflict-staging";
  }
  state.metrics.encountersScheduled += 1;
  const campaignMetrics = ensureCampaignMetrics(state, encounter.campaignID);
  if (campaignMetrics) campaignMetrics.encountersScheduled += 1;
  return encounter;
}

function forceEncounter(state, nowMs, targetSystemID, adapters = {}, options = {}) {
  const config = resolveConfig(adapters);
  const current = ensureState(state, nowMs, config);
  if (!current || !gates.isEnabled("livingConflict", config)) return null;
  return scheduleEncounter(current, nowMs, adapters, {
    ...options,
    targetSystemID,
    forceMajor: options.forceMajor !== false,
    combatDefendersOnly: options.combatDefendersOnly !== false,
    stagingDelayMs: options.stagingDelayMs === undefined ? 15_000 : options.stagingDelayMs,
    forcedByOperator: true,
  });
}

function beginEncounter(state, encounter, nowMs, adapters) {
  const config = resolveConfig(adapters);
  if (encounter.defendersKeepWorking === true) {
    const blocker = findStartBlocker(state, encounter, adapters);
    if (blocker) {
      callOffEncounter(state, encounter, nowMs, adapters, blocker);
      return;
    }
    if (encounter.wingsTravel === true) {
      releaseAbsentDefenders(state, encounter, nowMs, adapters);
      dropFallenActors(state, encounter);
    }
    // The defenders kept working while threatened, so what they go back to afterwards is
    // what they were doing now, not what they were doing when the fight was scheduled.
    encounter.participantSnapshots = encounter.participantSnapshots || {};
    for (const flightID of getEncounterSideFlightIDs(encounter, "defender")) {
      const flight = state.flights[flightID];
      if (flight) encounter.participantSnapshots[flightID] = snapshotFlight(flight, nowMs);
    }
  }
  encounter.phase = PHASE.ACTIVE;
  encounter.startedAtMs = nowMs;
  encounter.endsAtMs = Math.max(
    encounter.endsAtMs,
    nowMs + scaleOffGridDurationMs(60_000, 5_000, config),
  );
  for (const flightID of [
    ...getEncounterSideFlightIDs(encounter, "attacker"),
    ...getEncounterSideFlightIDs(encounter, "defender"),
  ]) {
    const flight = state.flights[flightID];
    if (!flight) continue;
    // Every wing of a travelling fight is already in the target system. One that flew
    // there keeps its journey's clock; the ones that were working there are held.
    if (encounter.wingsTravel === true) {
      if (flight.missionJourney) continue;
      flight.nextTransitionAtMs = encounter.endsAtMs;
      flight.lastTransitionReason = "living-conflict-active";
      continue;
    }
    flight.currentSystemID = encounter.targetSystemID;
    flight.nextTransitionAtMs = encounter.endsAtMs;
    flight.lastTransitionReason = "living-conflict-active";
    if (typeof adapters.moveFlightToSystem === "function") {
      adapters.moveFlightToSystem(flight, encounter.targetSystemID);
    }
  }
}

// Why a threatened fight cannot start, or null. The defender must still be where it was
// threatened, and every attacker wing must still be bound to this fight with its hulls.
function findStartBlocker(state, encounter, adapters) {
  const defender = state.flights[encounter.defenderFlightID];
  if (!defender || defender.encounterID !== encounter.encounterID ||
      toPositiveInt(defender.currentSystemID, 0) !== toPositiveInt(encounter.targetSystemID, 0)) {
    return "defender-left";
  }
  // Travelling attackers were checked on the way, by travellingAttackerProgress. A wing
  // that lost some hulls en route still fights with the rest.
  if (encounter.wingsTravel === true) return null;
  // H-1: wingSupplyState answers true | false | 'wait' (a staged stock mark is owed). 'wait' never ends a running fight:
  // no change this pass. Only a definite loss is 'attacker-lost'.
  const supplied = typeof adapters.wingSupplyState === "function"
    ? adapters.wingSupplyState
    : typeof adapters.isWingSupplied === "function"
      ? adapters.isWingSupplied
      : () => true;
  for (const flightID of getEncounterSideFlightIDs(encounter, "attacker")) {
    const flight = state.flights[flightID];
    if (!flight || flight.encounterID !== encounter.encounterID) return "attacker-lost";
    const answer = supplied(flight);
    if (answer === "wait") continue;
    if (!answer) return "attacker-lost";
  }
  return null;
}

// Where a travelling fight's attackers are: all "arrived", still "travelling", or why the
// fight is off. A wing whose journey was lost, taken by another owner or turned for home
// will not reach the fight.
function travellingAttackerProgress(state, encounter) {
  const targetSystemID = toPositiveInt(encounter.targetSystemID, 0);
  let arrived = true;
  for (const flightID of getEncounterSideFlightIDs(encounter, "attacker")) {
    const flight = state.flights[flightID];
    const journey = flight && flight.missionJourney;
    if (!flight || flight.encounterID !== encounter.encounterID ||
        !journey || journey.ownerID !== encounter.encounterID) {
      const last = flight && flight.lastMissionJourney;
      return !flight || (last && last.ownerID === encounter.encounterID && last.status === "lost")
        ? "attacker-lost"
        : "attacker-diverted";
    }
    if (journey.status === "returning" || journey.status === "returned" ||
        (journey.pending && journey.pending.returning)) {
      return "attacker-diverted";
    }
    if (journey.status !== "arrived" || toPositiveInt(flight.currentSystemID, 0) !== targetSystemID) {
      arrived = false;
    }
  }
  return arrived ? "arrived" : "travelling";
}

// #269 H2: remember when each attacker's journey cursor last moved.
function noteAttackerProgress(state, encounter, nowMs) {
  const progress = encounter.attackerProgress;
  if (!progress) return;
  for (const flightID of getEncounterSideFlightIDs(encounter, "attacker")) {
    const flight = state.flights[flightID];
    const cursor = Number(flight && flight.missionJourney && flight.missionJourney.cursor) || 0;
    const seen = progress[flightID] || (progress[flightID] = { cursor, atMs: nowMs });
    if (cursor !== seen.cursor) { seen.cursor = cursor; seen.atMs = nowMs; }
  }
}

// At the deadline: while EVERY attacker's cursor advanced within the last 2 steps, move it out one step, up to
// the cap. True when it was extended. Encounters with no journey timing keep today's fixed deadline.
function extendArrivalDeadline(encounter, nowMs) {
  const step = toFiniteNumber(encounter.attackerStepMs, 0);
  const cap = toFiniteNumber(encounter.arrivalDeadlineCapMs, 0);
  const progress = encounter.attackerProgress;
  if (step <= 0 || cap <= 0 || !progress || encounter.arrivalDeadlineMs >= cap) return false;
  const rows = Object.values(progress);
  if (rows.length <= 0 || !rows.every((row) => nowMs - toFiniteNumber(row.atMs, 0) <= 2 * step)) return false;
  encounter.arrivalDeadlineMs = Math.min(cap, encounter.arrivalDeadlineMs + step);
  return true;
}

// A reinforcing defender that is not at the fight when the attackers arrive takes no part
// in it: one still on its way turns for home, and one that worked its way out of the
// system is let go. Only the threatened defender leaving calls the fight off.
function releaseAbsentDefenders(state, encounter, nowMs, adapters) {
  const targetSystemID = toPositiveInt(encounter.targetSystemID, 0);
  const released = new Set();
  for (const flightID of getEncounterSideFlightIDs(encounter, "defender")) {
    if (flightID === String(encounter.defenderFlightID)) continue;
    const flight = state.flights[flightID];
    const journey = flight && flight.missionJourney;
    const owned = Boolean(journey && journey.ownerID === encounter.encounterID);
    if (flight && flight.encounterID === encounter.encounterID &&
        toPositiveInt(flight.currentSystemID, 0) === targetSystemID &&
        (!journey || (owned && journey.status === "arrived"))) {
      continue;
    }
    released.add(flightID);
    if (!flight || flight.encounterID !== encounter.encounterID) continue;
    flight.encounterID = null;
    if (owned) adapters.recallWing(flight, encounter.encounterID, nowMs);
  }
  if (released.size <= 0) return;
  const releasedActorIDs = new Set();
  for (const flightID of released) {
    for (const actorID of (state.flights[flightID] && state.flights[flightID].actorIDs) || []) {
      releasedActorIDs.add(String(actorID));
    }
  }
  encounter.defenderFlightIDs = (encounter.defenderFlightIDs || [])
    .filter((flightID) => !released.has(String(flightID)));
  encounter.defenderActorIDs = (encounter.defenderActorIDs || [])
    .filter((actorID) => !releasedActorIDs.has(String(actorID)));
}

// Hulls a wing lost on its way were booked by its journey. They are not in the fight, so
// an unwatched resolution must not pick them as its victims again.
function dropFallenActors(state, encounter) {
  const fallen = new Set();
  for (const flightID of [
    ...getEncounterSideFlightIDs(encounter, "attacker"),
    ...getEncounterSideFlightIDs(encounter, "defender"),
  ]) {
    const journey = state.flights[flightID] && state.flights[flightID].missionJourney;
    if (!journey || journey.ownerID !== encounter.encounterID) continue;
    for (const actorID of journey.casualties || []) fallen.add(String(actorID));
  }
  if (fallen.size <= 0) return;
  encounter.attackerActorIDs = (encounter.attackerActorIDs || [])
    .filter((actorID) => !fallen.has(String(actorID)));
  encounter.defenderActorIDs = (encounter.defenderActorIDs || [])
    .filter((actorID) => !fallen.has(String(actorID)));
}

// A fight that will not happen. Nobody fought, so nobody is lost: every participant goes
// back to its work and the record keeps only why. A defender still working while
// threatened is simply let go -- restoring it to its snapshot would pull it off that work.
function callOffEncounter(state, encounter, nowMs, adapters, reason) {
  const releasedFlightIDs = new Set();
  const flying = (flight) => Boolean(
    flight && flight.missionJourney && flight.missionJourney.ownerID === encounter.encounterID,
  );
  if (encounter.phase === PHASE.STAGING && encounter.defendersKeepWorking === true) {
    for (const flightID of getEncounterSideFlightIDs(encounter, "defender")) {
      const flight = state.flights[flightID];
      // A reinforcement flying in is sent home through the finalizer like an attacker.
      if (flying(flight)) continue;
      if (flight && flight.encounterID === encounter.encounterID) flight.encounterID = null;
      releasedFlightIDs.add(flightID);
    }
  }
  // A wing that has already left the fight -- its journey was lost, say, and the loss
  // sent it home for new hulls -- is where it should be. Restoring it would undo that.
  for (const flightID of [
    ...getEncounterSideFlightIDs(encounter, "attacker"),
    ...getEncounterSideFlightIDs(encounter, "defender"),
  ]) {
    const flight = state.flights[flightID];
    if (!flight || flight.encounterID !== encounter.encounterID) releasedFlightIDs.add(flightID);
  }
  encounter.calledOffReason = String(reason || "called-off");
  encounter.releasedFlightIDs = [...releasedFlightIDs];
  if (typeof adapters.finalizeEncounter === "function") {
    adapters.finalizeEncounter(encounter, [], nowMs);
  }
  encounter.phase = PHASE.RESOLVED;
  encounter.resolvedAtMs = nowMs;
  encounter.resolutionReason = "called-off";
  encounter.materialized = false;
  encounter.distressBeaconActive = false;
  encounter.evidence = [];
  encounter.evidencePending = false;
  state.metrics.encountersCalledOff += 1;
}

// True for a defender the legacy lane has threatened but not yet engaged. It holds the
// encounter so nothing else takes it, but it is not in a fight and keeps its normal work.
function isThreatenedDefender(state, flight) {
  const encounterID = String(flight && flight.encounterID || "");
  const encounter = encounterID && state && state.encounters ? state.encounters[encounterID] : null;
  return Boolean(
    encounter &&
    encounter.phase === PHASE.STAGING &&
    encounter.defendersKeepWorking === true &&
    getEncounterSideFlightIDs(encounter, "defender").includes(String(flight.flightID)),
  );
}

// True while a flight's encounter is live: the fight has started, or it is an older
// record whose phase is unknown. A scheduled fight is not a live one.
function isEncounterLive(state, flight) {
  const encounterID = String(flight && flight.encounterID || "");
  if (!encounterID) return false;
  const encounter = state && state.encounters ? state.encounters[encounterID] : null;
  return !encounter || encounter.phase !== PHASE.STAGING;
}

function spawnFailureReason(result) {
  const side = String(result && result.failedSide || "");
  return side === "attacker" || side === "defender" ? `${side}-spawn-failed` : "spawn-failed";
}

function addVictims(encounter, actorIDs) {
  const victims = new Set(encounter.victimActorIDs || []);
  for (const actorID of Array.isArray(actorIDs) ? actorIDs : []) {
    if (actorID) victims.add(String(actorID));
  }
  encounter.victimActorIDs = [...victims].sort();
}

function sideDestroyed(encounter, actorIDs) {
  const victims = new Set(encounter.victimActorIDs || []);
  return actorIDs.length > 0 && actorIDs.every((actorID) => victims.has(actorID));
}

function chooseVirtualVictims(state, encounter, adapters = {}, nowMs = simNow()) {
  if ((encounter.victimActorIDs || []).length > 0) return [];
  const security = typeof adapters.getSecurity === "function"
    ? toFiniteNumber(adapters.getSecurity(encounter.targetSystemID), 1)
    : 1;
  const baseCasualtyChance = outsideHighsec(security) ? 0.62 : security < 0.8 ? 0.35 : 0.18;
  const campaignBonus = encounter.campaignID
    ? 0.08 * Math.max(0.5, toFiniteNumber(encounter.campaignIntensity, 1))
    : 0;
  const defender = state.flights[encounter.defenderFlightID];
  const defenderFamily = String(defender && defender.family || "");
  const attackerCandidates = (encounter.attackerActorIDs || []).filter((actorID) => (
    !adapters.isLossEligibleActor || adapters.isLossEligibleActor(state.actors[actorID])
  ));
  const defenderCandidates = (encounter.defenderActorIDs || []).filter((actorID) => (
    !adapters.isLossEligibleActor || adapters.isLossEligibleActor(state.actors[actorID])
  ));
  const defenderSurvivability = defenderCandidates.map(
    (actorID) => getActorSurvivability(state.actors && state.actors[actorID]),
  );
  const defenderCombatPower = defenderSurvivability.reduce(
    (sum, profile) => sum + profile.combatPower,
    0,
  );
  const defenderCasualtyMultiplier = defenderSurvivability.length > 0
    ? defenderSurvivability.reduce(
        (sum, profile) => sum + profile.casualtyChanceMultiplier,
        0,
      ) / defenderSurvivability.length
    : 1;
  const response = encounter.response;
  const responseArrived = !encounter.materialized &&
    offGridResponseEnabled(adapters) &&
    response?.status === "arrived" && toFiniteNumber(response.arrivedAtMs, Infinity) <= nowMs;
  const responseFlight = responseArrived && state.flights[response.flightID];
  const responsePower = responseFlight && typeof adapters.responsePower === "function"
    ? Math.max(0, toFiniteNumber(adapters.responsePower(responseFlight), 0)) : 0;
  const attackerLossChance = defenderFamily === "police"
    ? 1
    : Math.min(responseArrived ? 0.9 : 0.75, 0.22 + ((defenderCombatPower + responsePower) * 0.06));
  const attackerLoses = deterministicUnit(encounter.encounterID, "side") < attackerLossChance;
  const casualtyChance = Math.min(
    0.85,
    (baseCasualtyChance + campaignBonus) * (attackerLoses ? 1 : defenderCasualtyMultiplier),
  );
  const casualtyRoll = deterministicUnit(encounter.encounterID, "casualty");
  if (casualtyRoll >= casualtyChance) return [];

  const candidates = attackerLoses ? attackerCandidates : defenderCandidates;
  if (candidates.length <= 0) return [];
  const firstVictim = chooseWeightedVictim(
    state,
    candidates,
    [encounter.encounterID, "victim"],
  );
  if (!firstVictim) return [];
  const victims = [firstVictim];
  const maximumLosses = encounter.battleClass === "major"
    ? Math.min(5, candidates.length)
    : encounter.battleClass === "engagement"
      ? Math.min(3, candidates.length)
      : Math.min(2, candidates.length);
  for (let lossIndex = 1; lossIndex < maximumLosses; lossIndex += 1) {
    const additionalLossChance = Math.max(
      0.05,
      (outsideHighsec(security) ? 0.42 : security < 0.8 ? 0.26 : 0.14) - ((lossIndex - 1) * 0.08),
    );
    if (
      deterministicUnit(encounter.encounterID, "additional-victim", lossIndex) >=
      additionalLossChance
    ) {
      break;
    }
    const remaining = candidates.filter((actorID) => !victims.includes(actorID));
    if (remaining.length <= 0) break;
    const nextVictim = chooseWeightedVictim(
      state,
      remaining,
      [encounter.encounterID, "additional-victim-choice", lossIndex],
    );
    if (!nextVictim) break;
    victims.push(nextVictim);
  }
  const opposingCandidates = attackerLoses
    ? defenderCandidates
    : attackerCandidates;
  const reciprocalBaseChance = encounter.battleClass === "major"
    ? (outsideHighsec(security) ? 0.58 : security < 0.8 ? 0.42 : 0.24)
    : encounter.battleClass === "engagement"
      ? (outsideHighsec(security) ? 0.34 : security < 0.8 ? 0.22 : 0.12)
      : (outsideHighsec(security) ? 0.12 : 0.06);
  if (
    opposingCandidates.length > 0 &&
    deterministicUnit(encounter.encounterID, "reciprocal-casualty") <
      reciprocalBaseChance
  ) {
    const reciprocalVictim = chooseWeightedVictim(
      state,
      opposingCandidates,
      [encounter.encounterID, "reciprocal-victim"],
    );
    if (reciprocalVictim && !victims.includes(reciprocalVictim)) {
      victims.push(reciprocalVictim);
    }
    const maximumReciprocalLosses = encounter.battleClass === "major"
      ? Math.min(3, opposingCandidates.length)
      : encounter.battleClass === "engagement"
        ? Math.min(2, opposingCandidates.length)
        : 1;
    for (
      let reciprocalIndex = 1;
      reciprocalIndex < maximumReciprocalLosses;
      reciprocalIndex += 1
    ) {
      const reciprocalChance = Math.max(
        0.08,
        reciprocalBaseChance - (reciprocalIndex * 0.16),
      );
      if (
        deterministicUnit(
          encounter.encounterID,
          "additional-reciprocal-casualty",
          reciprocalIndex,
        ) >= reciprocalChance
      ) {
        break;
      }
      const remaining = opposingCandidates.filter(
        (actorID) => !victims.includes(actorID),
      );
      if (remaining.length <= 0) break;
      const nextVictim = chooseWeightedVictim(
        state,
        remaining,
        [
          encounter.encounterID,
          "additional-reciprocal-victim",
          reciprocalIndex,
        ],
      );
      if (!nextVictim) break;
      victims.push(nextVictim);
    }
  }
  return victims;
}

function resolveEncounter(state, encounter, nowMs, adapters, reason) {
  // Freeze the result before any native removal or pilot/stock mutation. A
  // restarted encounter must not select replacements as new casualties.
  const selected = encounter.resolutionVictimActorIDs || chooseVirtualVictims(state, encounter, adapters, nowMs);
  encounter.resolutionVictimActorIDs = selected;
  if (adapters.prepareResolution && adapters.prepareResolution(encounter, selected, nowMs) !== true) return;
  if (selected.length > 0 && encounter.materialized && typeof adapters.applyPhysicalOutcome === "function") {
    const result = adapters.applyPhysicalOutcome(encounter, selected, nowMs) || {};
    addVictims(encounter, result.destroyedActorIDs || selected);
  } else {
    addVictims(encounter, selected);
  }
  const result = typeof adapters.finalizeEncounter === "function"
    ? adapters.finalizeEncounter(encounter, encounter.victimActorIDs, nowMs) || {}
    : {};
  encounter.phase = PHASE.RESOLVED;
  encounter.resolvedAtMs = nowMs;
  encounter.resolutionReason = String(reason || "combat-window-ended");
  encounter.materialized = false;
  encounter.evidence = Array.isArray(result.evidence) ? result.evidence : [];
  encounter.evidencePending = encounter.evidence.length > 0 && (
    encounter.observed !== true || result.evidenceNeedsMaterialization === true
  );
  state.metrics.encountersResolved += 1;
  if (encounter.observed !== true) state.metrics.encountersResolvedOffGrid += 1;
  const campaignMetrics = ensureCampaignMetrics(state, encounter.campaignID);
  if (campaignMetrics) {
    campaignMetrics.encountersResolved += 1;
    campaignMetrics.shipLosses += (encounter.victimActorIDs || []).length;
  }
}

function processResolvedEvidence(state, encounter, nowMs, adapters) {
  if (!encounter.evidencePending || typeof adapters.isSystemObserved !== "function") return;
  if (!adapters.isSystemObserved(encounter.targetSystemID)) return;
  const result = typeof adapters.materializeEvidence === "function"
    ? adapters.materializeEvidence(encounter, nowMs) || {}
    : {};
  if (result.success === true) {
    encounter.evidencePending = false;
    encounter.evidenceMaterializedAtMs = nowMs;
    encounter.wreckIDs = Array.isArray(result.wreckIDs) ? result.wreckIDs : [];
    state.metrics.wreckEvidenceMaterialized += encounter.wreckIDs.length;
  } else if (result.errorMsg) {
    encounter.lastError = result.errorMsg;
  }
}

function pruneEncounters(state, nowMs) {
  const records = Object.values(state.encounters || {}).sort(
    (left, right) => toFiniteNumber(right.scheduledAtMs, 0) - toFiniteNumber(left.scheduledAtMs, 0),
  );
  const keep = new Set(records
    .filter((encounter, index) => (
      ACTIVE_PHASES.has(String(encounter.phase || "")) ||
      encounter.evidencePending === true ||
      (index < MAX_RETAINED_ENCOUNTERS && toFiniteNumber(encounter.resolvedAtMs, nowMs) >= nowMs - RETENTION_MS)
    ))
    .map((encounter) => encounter.encounterID));
  for (const encounterID of Object.keys(state.encounters || {})) {
    if (!keep.has(encounterID)) delete state.encounters[encounterID];
  }
}

function tick(state, nowMs = simNow(), adapters = {}) {
  const config = resolveConfig(adapters);
  const current = ensureState(state, nowMs, config);
  // { changed: false } stays. It is not a claim of success -- it is the declared
  // pass-slot value livingModules/livingConflict.js reads as its default argument
  // when roaming did not run, and that contract is documented in both files. Only
  // the gate READ moved here.
  if (!current || !gates.isEnabled("livingConflict", config)) return { changed: false };
  let changed = false;
  const factions = createFactionReader(current, adapters.getCorporationAffiliation);
  let offGridDispatches = 0;
  let offGridDispatchStartedAt = 0;
  const dispatchNow = adapters.responseDispatchNow || (() => performance.now());

  for (const flight of Object.values(current.flights || {})) {
    const encounterID = String(flight && flight.encounterID || "");
    if (!encounterID) continue;
    const encounter = current.encounters[encounterID];
    if (!encounter || encounter.phase === PHASE.RESOLVED) {
      flight.encounterID = null;
      changed = true;
    }
  }

  // Oldest requests get the bounded dispatch budget even after a reordered reload.
  const encounters = Object.values(current.encounters);
  if (offGridResponseEnabled(adapters)) encounters.sort((left, right) =>
    toFiniteNumber(left.scheduledAtMs, left.startsAtMs) - toFiniteNumber(right.scheduledAtMs, right.startsAtMs));
  for (const encounter of encounters) {
    if (encounter.phase === PHASE.RESOLVED) {
      const wasPending = encounter.evidencePending;
      processResolvedEvidence(current, encounter, nowMs, adapters);
      changed = changed || wasPending !== encounter.evidencePending;
      continue;
    }
    const shared = encounterSharesFaction(current, encounter, factions, { detail: true });
    if (shared) {
      callOffEncounter(current, encounter, nowMs, adapters, shared === "same" ? "same-faction" : "friendly-faction");
      changed = true;
      continue;
    }
    if (encounter.phase === PHASE.STAGING && encounter.wingsTravel === true) {
      const progress = travellingAttackerProgress(current, encounter);
      const deadlineMs = toFiniteNumber(encounter.arrivalDeadlineMs, 0);
      if (progress === "arrived") {
        beginEncounter(current, encounter, nowMs, adapters);
      } else if (progress !== "travelling") {
        callOffEncounter(current, encounter, nowMs, adapters, progress);
      } else {
        noteAttackerProgress(current, encounter, nowMs);
        if (deadlineMs > 0 && nowMs >= deadlineMs && !extendArrivalDeadline(encounter, nowMs)) {
          callOffEncounter(current, encounter, nowMs, adapters, "attacker-late");
        }
      }
      changed = changed || encounter.phase !== PHASE.STAGING;
    } else if (encounter.phase === PHASE.STAGING && nowMs >= encounter.startsAtMs) {
      beginEncounter(current, encounter, nowMs, adapters);
      changed = true;
    }
    if (encounter.phase !== PHASE.ACTIVE) continue;

    const observed = typeof adapters.isSystemObserved === "function" &&
      adapters.isSystemObserved(encounter.targetSystemID);
    if (observed && encounter.observed !== true) {
      encounter.observed = true;
      encounter.firstObservedAtMs = nowMs;
      current.metrics.encountersObserved += 1;
      changed = true;
    }
    if (!observed) encounter.spawnFailingSinceMs = null;
    if (observed && !encounter.materialized && typeof adapters.materializeEncounter === "function") {
      const result = adapters.materializeEncounter(encounter, nowMs) || {};
      encounter.materialized = result.success === true;
      encounter.lastError = result.success === true ? null : result.errorMsg || encounter.lastError;
      changed = changed || result.success === true;
      if (encounter.materialized) {
        encounter.spawnFailingSinceMs = null;
      } else {
        encounter.spawnFailingSinceMs = toFiniteNumber(encounter.spawnFailingSinceMs, 0) || nowMs;
        if (nowMs - encounter.spawnFailingSinceMs >= SPAWN_GRACE_MS) {
          callOffEncounter(current, encounter, nowMs, adapters, spawnFailureReason(result));
          changed = true;
          continue;
        }
      }
    }
    if (
      encounter.materialized &&
      encounter.distressBeaconActive !== true &&
      typeof adapters.activateDistress === "function"
    ) {
      const firstActivation = !encounter.distressActivatedAtMs;
      const result = adapters.activateDistress(encounter, nowMs) || {};
      if (result.success === true) {
        encounter.distressActivatedAtMs = encounter.distressActivatedAtMs || nowMs;
        encounter.distressBeaconActive = true;
        encounter.distressBeaconID = toPositiveInt(result.beaconID, 0) || null;
        encounter.distressPosition = result.position || encounter.distressPosition || null;
        if (firstActivation) current.metrics.distressSignalsActivated += 1;
        changed = true;
      } else if (result.errorMsg) {
        encounter.lastError = result.errorMsg;
      }
    }
    if (
      (encounter.materialized || offGridResponseEnabled(adapters) && offGridDispatches < 8 &&
        (offGridDispatches === 0 || dispatchNow() - offGridDispatchStartedAt < 5)) &&
      (!encounter.response || encounter.materialized && encounter.response.virtual === true &&
        !["enroute", "arrived"].includes(encounter.response.status)) &&
      typeof adapters.dispatchResponse === "function"
    ) {
      const virtual = !encounter.materialized;
      if (virtual && offGridDispatches === 0) offGridDispatchStartedAt = dispatchNow();
      if (virtual) offGridDispatches += 1;
      const latestArrivalAtMs = virtual ? encounter.endsAtMs + 300_000 : Infinity;
      let result = adapters.dispatchResponse(encounter, nowMs, {
        virtual, latestArrivalAtMs,
      }) || {};
      // The runtime filters before claiming; retain this guard for other adapters.
      if (result.success === true && toFiniteNumber(result.arrivesAtMs, nowMs) > latestArrivalAtMs) {
        const flight = current.flights[result.flightID];
        if (flight) {
          adapters.recallWing?.(flight, encounter.encounterID, nowMs);
          flight.encounterID = null;
        }
        result = { ...result, success: false, status: "unavailable", reason: "offgrid-too-far" };
      }
      encounter.response = result.success === true
        ? {
            status: "enroute",
            virtual,
            kind: String(result.kind || "security"),
            flightID: String(result.flightID || ""),
            actorIDs: Array.isArray(result.actorIDs) ? [...result.actorIDs] : [],
            sourceSystemID: toPositiveInt(result.sourceSystemID, 0),
            dispatchedAtMs: nowMs,
            arrivesAtMs: Math.max(nowMs, toFiniteNumber(result.arrivesAtMs, nowMs)),
            providerName: String(result.providerName || "Regional Security"),
            trackedJourney: result.trackedJourney === true,
          }
        : {
            status: String(result.status || "unavailable"),
            virtual,
            kind: String(result.kind || "security"),
            dispatchedAtMs: nowMs,
            providerName: String(result.providerName || "Regional Security"),
            reason: String(result.reason || result.errorMsg || "NO_RESPONSE_AVAILABLE"),
          };
      if (result.success === true) {
        current.metrics.responsesDispatched += 1;
        if (virtual) current.metrics.responsesDispatchedOffGrid += 1;
        encounter.endsAtMs = Math.max(
          encounter.endsAtMs,
          encounter.response.arrivesAtMs + 120_000,
        );
      } else {
        current.metrics.responsesUnavailable += 1;
        if (virtual && result.reason === "offgrid-too-far") current.metrics.responsesOffGridTooFar += 1;
        if (result.reason === "no-ready-wing-near") {
          current.metrics.responsesNoReadyWingNear = (Number(current.metrics.responsesNoReadyWingNear) || 0) + 1;
        }
      }
      changed = true;
    }
    if (
      encounter.response &&
      encounter.response.status === "enroute" &&
      (encounter.response.trackedJourney === true || nowMs >= toFiniteNumber(encounter.response.arrivesAtMs, nowMs)) &&
      typeof adapters.arriveResponse === "function"
    ) {
      const result = adapters.arriveResponse(encounter, nowMs) || {};
      if (result.success === true) {
        encounter.response.status = "arrived";
        encounter.response.arrivedAtMs = nowMs;
        current.metrics.responsesArrived += 1;
        changed = true;
      } else if (result.failed === true) {
        encounter.response.status = "lost";
        encounter.lastError = result.errorMsg;
        changed = true;
      } else if (result.errorMsg) {
        encounter.lastError = result.errorMsg;
      }
    }
    if (encounter.materialized && typeof adapters.collectLiveLosses === "function") {
      addVictims(encounter, adapters.collectLiveLosses(encounter, nowMs));
    }
    if (!observed && encounter.materialized && typeof adapters.dematerializeEncounter === "function") {
      const result = adapters.dematerializeEncounter(encounter, nowMs) || {};
      addVictims(encounter, result.victimActorIDs || []);
      encounter.materialized = false;
      encounter.distressBeaconActive = false;
      encounter.distressBeaconID = null;
      changed = true;
    }
    // Finishing the scripted encounter also removes its physical fleets. The
    // player may still be fighting the winning side when the other side dies,
    // or either side when the encounter's clock expires.
    if (
      encounter.materialized &&
      typeof adapters.isEncounterPinnedByCombat === "function" &&
      adapters.isEncounterPinnedByCombat(encounter, nowMs)
    ) {
      continue;
    }
    if (
      sideDestroyed(encounter, encounter.attackerActorIDs || []) ||
      sideDestroyed(encounter, encounter.defenderActorIDs || [])
    ) {
      resolveEncounter(current, encounter, nowMs, adapters, "one-side-destroyed");
      changed = true;
      continue;
    }
    if (nowMs >= encounter.endsAtMs) {
      resolveEncounter(current, encounter, nowMs, adapters, "combat-window-ended");
      changed = true;
    }
  }

  if (
    adapters.allowLegacyScheduling !== false &&
    listActive(current).length < getMaxActive(config) &&
    nowMs >= current.nextConflictAtMs
  ) {
    // b25 TEST ONLY (testRaidEmpireLowsec.js): every attempt takes the civilian draw and an empire lowsec victim.
    const testEmpireLowsec = typeof adapters.testRaidEmpireLowsec === "function" && adapters.testRaidEmpireLowsec() === true;
    const encounter = scheduleEncounter(current, nowMs, { ...adapters,
      isFlightEligible: flight => (!adapters.isFlightEligible || adapters.isFlightEligible(flight)) &&
        (!adapters.isLegacyFlightEligible || adapters.isLegacyFlightEligible(flight)),
    }, {
      legacy: true,
      ...(testEmpireLowsec ? { testEmpireLowsec: true } : {}),
      // Preserve a bounded stream of cargo/mining loss pressure alongside the
      // denser operation-driven pirate-versus-patrol contacts.
      preferCivilianDefender: testEmpireLowsec || deterministicUnit(
        current.createdAtMs,
        current.nextEncounterNumber,
        "legacy-civilian-pressure",
      ) < getCivilianRaidShare(config),
      excludePoliceDefender: policeRaidsFull(current, config),
    });
    const cadenceJitter = 0.75 + deterministicUnit(
      current.createdAtMs,
      current.nextEncounterNumber,
      "cadence",
    ) * 0.5;
    current.nextConflictAtMs = nowMs + Math.round(getIntervalMs(config) * cadenceJitter);
    changed = changed || Boolean(encounter);
  }
  pruneEncounters(current, nowMs);
  return { changed, active: listActive(current).length };
}

// Startup uses the same abort/finalizer as the ordinary pass, before publishing
// recovered flights. Only the retained encounter participants are inspected.
function cancelSameFactionEncounters(state, nowMs, adapters = {}) {
  const current = ensureState(state, nowMs, resolveConfig(adapters));
  if (!current) return 0;
  const factions = createFactionReader(current, adapters.getCorporationAffiliation);
  let cancelled = 0;
  for (const encounter of listActive(current)) {
    const shared = encounterSharesFaction(current, encounter, factions, { detail: true });
    if (!shared) continue;
    callOffEncounter(current, encounter, nowMs, adapters, shared === "same" ? "same-faction" : "friendly-faction");
    cancelled++;
  }
  return cancelled;
}

function getStatus(state, nowMs = simNow(), adapters = {}) {
  const config = resolveConfig(adapters);
  const current = ensureState(state, nowMs, config) || { encounters: {}, metrics: {} };
  const records = Object.values(current.encounters || {});
  const active = records.filter((encounter) => ACTIVE_PHASES.has(String(encounter.phase || "")));
  const pendingEvidence = records.filter((encounter) => encounter.evidencePending === true);
  return {
    enabled: gates.isEnabled("livingConflict", config),
    active: active.length,
    activeEncounters: active.map((encounter) => ({ ...encounter })),
    pendingEvidence: pendingEvidence.length,
    nextEncounterInSeconds: Math.max(
      0,
      Math.ceil((toFiniteNumber(current.nextConflictAtMs, nowMs) - nowMs) / 1_000),
    ),
    metrics: { ...(current.metrics || {}) },
    campaigns: campaignCatalog.CAMPAIGNS.map((campaign) => {
      const campaignActive = active.filter(
        (encounter) => encounter.campaignID === campaign.campaignID,
      );
      return {
        campaignID: campaign.campaignID,
        name: campaign.name,
        theater: campaign.theater,
        intensity: campaign.intensity,
        active: campaignActive.length,
        // Two levels of absence, not one. The line above already allows for a
        // state with no `metrics` at all -- the fallback on line 911 is exactly
        // that -- and a state that has metrics need not yet have the per-campaign
        // breakdown. Dereferencing straight through threw a TypeError for any
        // world that had never been populated, which is every fresh server and
        // every stopped one with an empty store, and it threw out of the status
        // read that the chat command and LU Monitor both call.
        metrics: { ...(((current.metrics || {}).campaigns || {})[campaign.campaignID] || {}) },
      };
    }),
  };
}

// The resolved encounters pruneEncounters still keeps (at most
// MAX_RETAINED_ENCOUNTERS, for RETENTION_MS), newest first. A read for LU
// Monitor's feed: unlike getStatus it does not call ensureState, so it never
// stamps defaults onto the state, and it copies only the summary fields --
// participant snapshots and evidence stay behind.
function listResolvedEncounters(state, options = {}) {
  const since = Math.max(0, toFiniteNumber(options.since, 0));
  const limit = Math.max(1, Math.min(MAX_RETAINED_ENCOUNTERS, toPositiveInt(options.limit, MAX_RETAINED_ENCOUNTERS)));
  const resolved = [];
  for (const encounter of Object.values((state && state.encounters) || {})) {
    if (!encounter || encounter.phase !== PHASE.RESOLVED) continue;
    const resolvedAtMs = toFiniteNumber(encounter.resolvedAtMs, 0);
    if (resolvedAtMs <= since) continue;
    resolved.push({
      encounterID: String(encounter.encounterID || ""),
      kind: encounter.kind || null,
      battleClass: encounter.battleClass || null,
      campaignID: encounter.campaignID || null,
      campaignName: encounter.campaignName || null,
      targetSystemID: toPositiveInt(encounter.targetSystemID, 0),
      attackerFlightID: encounter.attackerFlightID ? String(encounter.attackerFlightID) : null,
      defenderFlightID: encounter.defenderFlightID ? String(encounter.defenderFlightID) : null,
      plannedShipCount: toPositiveInt(encounter.plannedShipCount, 0),
      victimCount: Array.isArray(encounter.victimActorIDs) ? encounter.victimActorIDs.length : 0,
      startsAtMs: toFiniteNumber(encounter.startsAtMs, 0),
      resolvedAtMs,
      resolutionReason: encounter.resolutionReason || null,
      calledOffReason: encounter.calledOffReason || null,
      observed: encounter.observed === true,
    });
  }
  resolved.sort((left, right) => right.resolvedAtMs - left.resolvedAtMs
    || left.encounterID.localeCompare(right.encounterID));
  return { encounters: resolved.slice(0, limit), total: resolved.length,
    retained: MAX_RETAINED_ENCOUNTERS, retentionMs: RETENTION_MS };
}

module.exports = {
  PHASE,
  tick,
  getStatus,
  listResolvedEncounters,
  forceEncounter,
  scheduleEncounter,
  cancelSameFactionEncounters,
  isThreatenedDefender,
  isEncounterLive,
  LEGACY_MAX_JUMPS,
  SPAWN_GRACE_MS,
  _testing: {
    getOffGridActivityTimeMultiplier,
    getInitialDelayMs,
    getIntervalMs,
    getDurationMs,
    ensureState,
    scheduleEncounter,
    getEncounterSideFlightIDs,
    findStartBlocker,
    chooseVirtualVictims,
    resolveEncounter,
    ensureCampaignMetrics,
  },
};
