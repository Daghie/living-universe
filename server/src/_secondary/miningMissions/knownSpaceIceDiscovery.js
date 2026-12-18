"use strict";

// World time is the Living Universe clock's (named API, lazily resolved).
const simNow = () => require("../../modApi").livingSimClock.simNow();

// Known-space ice discovery is deliberately split from movement and mining.
// This factory ranks potential systems from the fleet's live position, wakes
// only the systems it must inspect, then selects an active field generation
// whose persisted rocks can cover the uncommitted request. It never treats a
// generated definition as physical stock.

const DEFAULT_MAX_CANDIDATE_PAIRS = 4_096;
const DEFAULT_MAX_MATERIALIZATIONS = 128;

function positive(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function finite(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function text(value, maximum = 160) {
  return String(value === undefined || value === null ? "" : value)
    .trim()
    .slice(0, maximum);
}

function copy(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function fieldGenerationKey(field) {
  const instanceID = positive(field && field.instanceID, 0);
  const rotationIndex = Math.max(0, Math.trunc(finite(field && field.rotationIndex, 0)));
  return instanceID > 0 ? `${instanceID}:${rotationIndex}` : "";
}

function unitsForType(field, typeID) {
  const key = String(positive(typeID, 0));
  if (field && field.remainingUnitsByTypeID && typeof field.remainingUnitsByTypeID === "object") {
    return Math.max(0, Math.trunc(finite(field.remainingUnitsByTypeID[key], 0)));
  }
  return (Array.isArray(field && field.members) ? field.members : [])
    .filter(member => positive(member && member.yieldTypeID, 0) === positive(typeID, 0))
    .reduce((sum, member) => sum + Math.max(0, Math.trunc(finite(member && member.remainingQuantity, 0))), 0);
}

function compareSystemPair(left, right) {
  return (
    Math.max(0, Math.trunc(finite(left.jumpCount, Number.MAX_SAFE_INTEGER))) -
      Math.max(0, Math.trunc(finite(right.jumpCount, Number.MAX_SAFE_INTEGER))) ||
    finite(left.systemCostMs, 0) - finite(right.systemCostMs, 0) ||
    positive(left.systemID, 0) - positive(right.systemID, 0) ||
    text(left.flightID).localeCompare(text(right.flightID))
  );
}

function comparePlan(left, right) {
  return (
    Math.max(0, Math.trunc(finite(left.jumpCount, 0))) -
      Math.max(0, Math.trunc(finite(right.jumpCount, 0))) ||
    finite(left.travelCostMs, 0) - finite(right.travelCostMs, 0) ||
    positive(left.systemID, 0) - positive(right.systemID, 0) ||
    positive(left.siteID, 0) - positive(right.siteID, 0) ||
    positive(left.instanceID, 0) - positive(right.instanceID, 0) ||
    text(left.flightID).localeCompare(text(right.flightID))
  );
}

function normalizeClaims(claims, request) {
  const ownMissionID = text(request && request.missionID, 120);
  return (Array.isArray(claims) ? claims : [])
    .filter(claim => claim && text(claim.status || "active") === "active")
    .filter(claim => text(claim.missionID, 120) !== ownMissionID)
    .map(claim => ({
      missionID: text(claim.missionID, 120),
      generationKey: text(claim.generationKey) || fieldGenerationKey(claim),
      systemID: positive(claim.systemID || claim.solarSystemID, 0),
      siteID: positive(claim.siteID, 0),
      typeID: positive(claim.typeID, 0),
      remainingUnits: positive(claim.remainingUnits ?? claim.reservedUnits, 0),
    }))
    .filter(claim => claim.generationKey && claim.systemID > 0 && claim.siteID > 0);
}

function blockerResult(errorMsg, diagnostics, details = {}) {
  return {
    success: false,
    errorMsg,
    data: {
      ...details,
      diagnostics: copy(diagnostics),
    },
  };
}

function createKnownSpaceIceDiscovery(dependencies = {}) {
  const family = dependencies.resourceFamily || "ice";
  const code = value => family === "ice" ? value : value.replaceAll("ICE", "GAS");
  const blocked = (errorMsg, diagnostics, details) => blockerResult(code(errorMsg), diagnostics, details);
  const candidateSystems = dependencies.candidateSystems;
  const listFleets = dependencies.listFleets;
  const rankSystem = dependencies.rankSystem;
  // b26 (review F1): a live Incursion system is never an ice or gas field pick (danger map blocked
  // set, one Set lookup). Injected for tests; the shared danger map otherwise.
  const isSystemBlocked = typeof dependencies.isSystemBlocked === "function" ? dependencies.isSystemBlocked
    : systemID => require("../livingDangerMap").shared().isBlocked(systemID);
  const ensureSystem = dependencies.ensureSystem;
  const listFields = dependencies.listFields;
  const rankField = dependencies.rankField;
  if ([candidateSystems, listFleets, rankSystem, ensureSystem, listFields, rankField]
    .some(fn => typeof fn !== "function")) {
    throw new Error("Known-space ice discovery dependencies are incomplete.");
  }
  const maxCandidatePairs = Math.max(1, positive(
    dependencies.maxCandidatePairs,
    DEFAULT_MAX_CANDIDATE_PAIRS,
  ));
  const maxMaterializations = Math.max(1, positive(
    dependencies.maxMaterializations,
    DEFAULT_MAX_MATERIALIZATIONS,
  ));
  // Only derived route work survives a slice. Never retain rocks, quantities,
  // claims or a winning plan: those are read together again before selection.
  // Admission does not evict another mission's progress. Finished searches and
  // abandoned (30-minute idle) searches release their slots.
  const searches = new Map();
  const maxSearches = 16;
  const idleSearchMs = 30 * 60 * 1_000;
  const rankingRevision = typeof dependencies.rankingRevision === "function"
    ? dependencies.rankingRevision : () => null;
  const materializationRevision = typeof dependencies.materializationRevision === "function"
    ? dependencies.materializationRevision : () => null;

  function discover(request = {}) {
    const typeID = positive(request.typeID, 0);
    const requestedUnits = positive(request.requestedUnits, 0);
    const missionID = text(request.missionID, 120);
    const now = finite(request.nowMs, simNow());
    for (const [id, search] of searches) {
      if (now - search.touchedAtMs > idleSearchMs || now < search.touchedAtMs) searches.delete(id);
    }
    const diagnostics = {
      candidateSystems: 0,
      fleetCandidates: 0,
      fleetRejections: [],
      candidatePairsVisited: 0,
      reachablePairs: 0,
      materializations: 0,
      liveFieldsVisited: 0,
      fieldsWithType: 0,
      wrongTypeFields: 0,
      depletedFields: 0,
      insufficientFields: 0,
      reservedFields: 0,
      // The most uncommitted ice any live field of this type holds; lets a caller
      // size an oversized request to something the world can satisfy.
      largestFreeUnits: 0,
      rejectedRoutes: {},
    };
    if (!missionID || typeID <= 0 || requestedUnits <= 0) {
      return blocked(code("ICE_DISCOVERY_REQUEST_INCOMPLETE"), diagnostics);
    }

    const fleetResult = listFleets(request) || {};
    const fleets = Array.isArray(fleetResult) ? fleetResult : fleetResult.fleets || [];
    diagnostics.fleetCandidates = fleets.length;
    diagnostics.fleetRejections = copy(
      Array.isArray(fleetResult.rejections) ? fleetResult.rejections : [],
    );
    if (fleets.length <= 0) {
      searches.delete(missionID);
      const reasons = diagnostics.fleetRejections.map(row => text(row && row.reason)).filter(Boolean);
      const errorMsg = reasons.includes(code("ICE_KIT_NOT_IN_STOCK"))
        ? code("ICE_KIT_NOT_IN_STOCK")
        : reasons.includes("MINING_TIER_HULL_NOT_SUPPLIED")
          ? "MINING_TIER_HULL_NOT_SUPPLIED"
        : reasons.includes(code("NO_ICE_HARVESTING_CAPABILITY"))
        ? code("NO_ICE_CAPABLE_FLEET")
        : reasons.includes("MIXED_OR_NON_MINING_FLIGHT")
          ? "MIXED_OR_NON_MINING_FLIGHT"
        : reasons.includes("DESTINATION_NOT_AUTHORIZED")
          ? "NO_AUTHORIZED_ICE_SUPPLIER"
          : reasons.includes(code("ICE_FLEET_NOT_SUPPLIED"))
            ? code("ICE_FLEET_NOT_SUPPLIED")
          : "NO_AVAILABLE_ICE_FLEET";
      return blocked(errorMsg, diagnostics);
    }

    const triedSystems = new Set((request.triedSystemIDs || []).map(value => positive(value, 0)));
    const systems = [...new Set((candidateSystems(typeID) || [])
      .map(row => positive(row && typeof row === "object" ? row.systemID : row, 0))
      .filter(systemID => systemID > 0 && !triedSystems.has(systemID)))]
      .sort((left, right) => left - right);
    diagnostics.candidateSystems = systems.length;
    if (systems.length <= 0) {
      searches.delete(missionID);
      return blocked("NO_KNOWN_SPACE_ICE_FIELD", diagnostics);
    }

    const fingerprint = JSON.stringify([
      typeID, requestedUnits, request.stationID, request.destinationStationID,
      request.corporationID, request.requestingCorporationID, request.factionID,
      request.requiredIceSupply === true,
      systems, fleets, rankingRevision(request, fleets),
    ]);
    let search = searches.get(missionID);
    if (search && search.fingerprint !== fingerprint) {
      searches.delete(missionID);
      search = null;
    }
    if (!search) {
      if (searches.size >= maxSearches) return blocked(code("ICE_DISCOVERY_BACKLOG"), diagnostics);
      search = { fingerprint, cursor: 0, pairs: [], materialized: new Map(),
        rejectedRoutes: {}, touchedAtMs: now, sorted: false };
      searches.set(missionID, search);
    }
    search.touchedAtMs = now;
    const pairs = search.pairs;
    let pairLimitReached = false;
    for (let pairIndex = search.cursor; pairIndex < fleets.length * systems.length; pairIndex += 1) {
        const fleet = fleets[Math.floor(pairIndex / systems.length)];
        const systemID = systems[pairIndex % systems.length];
        if (diagnostics.candidatePairsVisited >= maxCandidatePairs) {
          pairLimitReached = true;
          break;
        }
        diagnostics.candidatePairsVisited += 1;
        search.cursor += 1;
        if (isSystemBlocked(systemID)) {
          search.rejectedRoutes.INCURSION_SYSTEM = (search.rejectedRoutes.INCURSION_SYSTEM || 0) + 1;
          continue;
        }
        const ranked = rankSystem(fleet, systemID, request) || {};
        if (ranked.success !== true) {
          const reason = text(ranked.errorMsg || "ROUTE_NOT_PERMITTED");
          search.rejectedRoutes[reason] = (search.rejectedRoutes[reason] || 0) + 1;
          continue;
        }
        const pathSystemIDs = (ranked.pathSystemIDs || [])
          .map(value => positive(value, 0))
          .filter(Boolean);
        if (pathSystemIDs.length <= 0 || pathSystemIDs.at(-1) !== systemID) {
          search.rejectedRoutes.ROUTE_NOT_PERMITTED =
            (search.rejectedRoutes.ROUTE_NOT_PERMITTED || 0) + 1;
          continue;
        }
        diagnostics.reachablePairs += 1;
        pairs.push({
          fleet,
          flightID: text(fleet.flightID, 120),
          systemID,
          pathSystemIDs,
          jumpCount: Math.max(0, Math.trunc(finite(ranked.jumpCount, pathSystemIDs.length - 1))),
          systemCostMs: Math.max(0, finite(ranked.systemCostMs, 0)),
        });
    }
    diagnostics.rejectedRoutes = { ...search.rejectedRoutes };
    diagnostics.reachablePairs = pairs.length;
    diagnostics.totalCandidatePairsVisited = search.cursor;
    // An unvisited fleet/system pair could be cheaper than every pair already
    // ranked. Refuse this planning slice instead of claiming that a partial
    // ranking found the nearest supply.
    if (pairLimitReached) {
      return blocked(code("ICE_DISCOVERY_BACKLOG"), diagnostics);
    }
    if (!search.sorted) {
      pairs.sort(compareSystemPair);
      search.sorted = true;
    }
    if (pairs.length <= 0) {
      searches.delete(missionID);
      return blocked("NO_REACHABLE_PERMITTED_ICE_FIELD", diagnostics);
    }

    const competingClaims = normalizeClaims(request.claims, request);
    const fieldsBySystemID = new Map();
    let groupStart = 0;
    while (groupStart < pairs.length) {
      const jumpCount = pairs[groupStart].jumpCount;
      let groupEnd = groupStart;
      while (groupEnd < pairs.length && pairs[groupEnd].jumpCount === jumpCount) groupEnd += 1;
      let bestPlan = null;
      let incompleteGroup = false;
      // Finish bounded wake-up work first. Reading rocks before the whole jump
      // group is ready both repeats large payload reads and risks stale stock.
      for (let index = groupStart; index < groupEnd; index += 1) {
        const pair = pairs[index];
        if (fieldsBySystemID.has(pair.systemID)) continue;
        // This small per-system lifecycle signature includes expiry/respawn
        // boundaries. Ordinary mining quantity changes do not redo wake-up work.
        const revision = JSON.stringify(materializationRevision(pair.systemID, request));
        if (search.materialized.get(pair.systemID)?.revision !== revision) {
          search.materialized.delete(pair.systemID);
        }
        if (!search.materialized.has(pair.systemID)) {
          if (diagnostics.materializations >= maxMaterializations) {
            incompleteGroup = true;
            break;
          }
          diagnostics.materializations += 1;
          const ensured = ensureSystem(pair.systemID, request) || {};
          search.materialized.set(pair.systemID, {
            success: ensured.success === true,
            revision: JSON.stringify(materializationRevision(pair.systemID, request)),
          });
          if (ensured.success !== true) {
            // A failed wake-up is not proof that the nearer system has no ice.
            // Keep prior successful work, but retry this system on the next
            // planning slice rather than retaining a permanent empty answer.
            search.materialized.delete(pair.systemID);
            diagnostics.rejectedRoutes[text(ensured.errorMsg || "FIELD_MATERIALIZATION_FAILED")] =
              (diagnostics.rejectedRoutes[text(ensured.errorMsg || "FIELD_MATERIALIZATION_FAILED")] || 0) + 1;
            return blocked(code("ICE_DISCOVERY_BACKLOG"), diagnostics, {
              blockedSystemID: pair.systemID,
              materializationError: text(ensured.errorMsg || "FIELD_MATERIALIZATION_FAILED"),
            });
          }
        }
        fieldsBySystemID.set(pair.systemID, null);
      }
      if (incompleteGroup) {
        return blocked(code("ICE_DISCOVERY_BACKLOG"), diagnostics, {
          nextJumpCount: jumpCount,
        });
      }
      for (let index = groupStart; index < groupEnd; index += 1) {
        const pair = pairs[index];
        if (!fieldsBySystemID.get(pair.systemID)) {
          fieldsBySystemID.set(pair.systemID, search.materialized.get(pair.systemID)?.success
            ? listFields(pair.systemID, request) || [] : []);
        }
        for (const field of fieldsBySystemID.get(pair.systemID)) {
          diagnostics.liveFieldsVisited += 1;
          const generationKey = fieldGenerationKey(field);
          if (!generationKey || field.knownSpace === false || field.wormhole === true) continue;
          const carriesType = (
            Array.isArray(field.resourceTypeIDs) &&
              field.resourceTypeIDs.some(value => positive(value, 0) === typeID)
          ) || (Array.isArray(field.members) &&
            field.members.some(member => positive(member && member.yieldTypeID, 0) === typeID));
          if (!carriesType) {
            diagnostics.wrongTypeFields += 1;
            continue;
          }
          const remainingUnits = unitsForType(field, typeID);
          if (remainingUnits <= 0) {
            diagnostics.depletedFields += 1;
            continue;
          }
          diagnostics.fieldsWithType += 1;
          const siteClaims = competingClaims
            .filter(claim => claim.generationKey === generationKey &&
              claim.systemID === pair.systemID &&
              claim.siteID === positive(field.siteID, 0));
          const committedUnits = siteClaims.reduce((sum, claim) => sum + claim.remainingUnits, 0);
          const freeUnits = Math.max(0, remainingUnits - committedUnits);
          diagnostics.largestFreeUnits = Math.max(diagnostics.largestFreeUnits, freeUnits);
          // One wing owns the whole field, even if another type or spare
          // quantity remains. Any positive requested resource merits a trip.
          if (siteClaims.length || dependencies.siteAvailable?.(pair.fleet, field, request) === false) {
            diagnostics.reservedFields += 1;
            continue;
          }
          const ranked = rankField(pair.fleet, field, pair, request) || {};
          if (ranked.success !== true) {
            const reason = text(ranked.errorMsg || "FIELD_ROUTE_NOT_PERMITTED");
            diagnostics.rejectedRoutes[reason] = (diagnostics.rejectedRoutes[reason] || 0) + 1;
            continue;
          }
          const candidate = {
            flightID: pair.flightID,
            supplierCorporationID: positive(pair.fleet.corporationID, 0),
            supplierFactionID: positive(pair.fleet.factionID, 0),
            systemID: pair.systemID,
            siteID: positive(field.siteID, 0),
            instanceID: positive(field.instanceID, 0),
            rotationIndex: Math.max(0, Math.trunc(finite(field.rotationIndex, 0))),
            generationKey,
            typeID,
            typeName: text(request.typeName),
            remainingUnits,
            committedUnits,
            freeUnits,
            reservedUnits: requestedUnits,
            pathSystemIDs: [...pair.pathSystemIDs],
            jumpCount: pair.jumpCount,
            withinSystemCostMs: Math.max(0, finite(ranked.withinSystemCostMs, 0)),
            travelCostMs: Math.max(0, finite(
              ranked.travelCostMs,
              pair.systemCostMs + finite(ranked.withinSystemCostMs, 0),
            )),
            field,
          };
          if (!bestPlan || comparePlan(candidate, bestPlan) < 0) bestPlan = candidate;
        }
      }
      if (bestPlan) {
        const selected = { ...bestPlan, field: copy(bestPlan.field) };
        const claimID = `${missionID}:${selected.generationKey}:${typeID}`;
        searches.delete(missionID);
        return {
          success: true,
          data: {
            ...selected,
            routeID: `known-space-${family}:${selected.instanceID}:${selected.rotationIndex}:${typeID}`,
            claim: {
              claimID,
              missionID,
              status: "active",
              generationKey: selected.generationKey,
              instanceID: selected.instanceID,
              rotationIndex: selected.rotationIndex,
              systemID: selected.systemID,
              siteID: selected.siteID,
              typeID,
              typeName: selected.typeName,
              reservedUnits: requestedUnits,
              remainingUnits: requestedUnits,
              supplierCorporationID: selected.supplierCorporationID,
              flightID: selected.flightID,
              createdAtMs: Math.max(0, Math.trunc(finite(request.nowMs, simNow()))),
            },
            diagnostics: copy(diagnostics),
          },
        };
      }
      groupStart = groupEnd;
    }

    const errorMsg = diagnostics.reservedFields > 0
        ? code("ICE_SUPPLY_RESERVED")
        : diagnostics.insufficientFields > 0
          ? code("INSUFFICIENT_UNCOMMITTED_ICE")
          : diagnostics.depletedFields > 0 || diagnostics.fieldsWithType <= 0
            ? "NO_MINEABLE_LIVE_ICE_SUPPLY"
            : "NO_REACHABLE_PERMITTED_ICE_FIELD";
    searches.delete(missionID);
    return blocked(errorMsg, diagnostics);
  }

  return { discover };
}

module.exports = {
  DEFAULT_MAX_CANDIDATE_PAIRS,
  DEFAULT_MAX_MATERIALIZATIONS,
  createKnownSpaceIceDiscovery,
  _testing: {
    comparePlan,
    compareSystemPair,
    fieldGenerationKey,
    normalizeClaims,
    unitsForType,
  },
};
