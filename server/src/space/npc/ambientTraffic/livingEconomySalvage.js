"use strict";
// Salvage sites and their recovery. In the game, salvage is flown by NPC salvage fleets (livingSalvageFleet): the
// runtime always passes `adapters.fleets`. The older timer path below (listActiveJobs' jobs, createJob, the body of
// process after the fleets hand-off) runs only in tests, tools and with NULL_WORLD_PORT (no world bound). Its
// retention sweep deletes rows without marking them removed for the delta save, which is harmless only there.
const { failItem, settleBatch, adjustStocksOf } = require("../../../_secondary/economyFailureIsolation");

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const { seededStream } = require(path.join(__dirname, "./livingDeterminism"));
const {
  isIdentityCollision,
  makeAdjustmentID,
  promoteLegacyNamespace,
} = require(path.join(__dirname, "./livingEconomyStockAdjustmentIdentity"));

const ACTIVE_JOB_STATES = new Set(["outbound", "recovering", "returning", "delivery_pending"]);
const MAX_ACTIVE_JOBS = 48;
const MAX_NEW_JOBS_PER_PULSE = 6;
const BASE_LOCAL_TRAVEL_MS = 120_000;
const PER_JUMP_TRAVEL_MS = 60_000;
const BASE_RECOVERY_MS = 45_000;
const PER_WRECK_RECOVERY_MS = 30_000;
const SITE_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function getAdjustmentEpoch(economyState, job) {
  const persistedEpoch = toPositiveInt(job && job.adjustmentEpochMs, 0);
  if (persistedEpoch > 0) return persistedEpoch;
  return toPositiveInt(
    economyState && economyState.createdAtMs,
    toPositiveInt(job && job.createdAtMs, 1),
  );
}

function makeSalvageAdjustmentID(economyState, job, outputTypeID) {
  const jobID = String(job && job.jobID || "unknown");
  if (toPositiveInt(job && job.adjustmentEpochMs, 0) <= 0) {
    // An in-flight job written by the legacy implementation must try its old
    // token first. If that token already committed, the daemon can return the
    // original receipt without crediting the output twice.
    return makeAdjustmentID(jobID, "salvage", toPositiveInt(outputTypeID, 0));
  }
  return makeAdjustmentID(
    "living-salvage",
    getAdjustmentEpoch(economyState, job),
    jobID,
    toPositiveInt(job && job.destinationStationID, 0),
    "output",
    toPositiveInt(outputTypeID, 0),
  );
}

// A salvage job records the epoch it was minted against rather than a version
// number, so the epoch itself is the namespace marker.
function promoteLegacyAdjustmentNamespace(economyState, job, result, nowMs) {
  if (!isIdentityCollision(result)) return false;
  return promoteLegacyNamespace(job, nowMs, {
    field: "adjustmentEpochMs",
    to: getAdjustmentEpoch(economyState, job),
  });
}

function ensureState(economyState) {
  if (!economyState.salvageSites || typeof economyState.salvageSites !== "object") {
    economyState.salvageSites = {};
  }
  if (!economyState.salvageJobs || typeof economyState.salvageJobs !== "object") {
    economyState.salvageJobs = {};
  }
  economyState.nextSalvageJobNumber = Math.max(
    1,
    toPositiveInt(economyState.nextSalvageJobNumber, 1),
  );
  const metrics = economyState.metrics || (economyState.metrics = {});
  for (const key of [
    "salvageSitesCreated",
    "salvageJobsCreated",
    "salvageJobsCompleted",
    "salvageJobsExhausted",
    "salvageWrecksRecovered",
    "salvageWrecksClaimedByPlayers",
    "salvageUnitsRecovered",
    "salvageDepositsDelivered",
  ]) {
    metrics[key] = Math.max(0, toFiniteNumber(metrics[key], 0));
  }
  return economyState;
}

// salvagerRuntime reaches the live fitting state and through it the whole space
// world — half a second and 59 modules for one call that only runs when a wreck
// is actually rolled. Required on first roll instead of at import.
function getSalvagerRuntime() {
  return require(path.join(__dirname, "../../modules/salvagerRuntime"));
}

function resolveShipType(typeID) {
  return require(path.join(__dirname, "../../../services/inventory/itemTypeRegistry")).resolveItemByTypeID(typeID);
}

function buildVictimSalvage(victim, encounterID) {
  const actorID = String(victim && victim.actorID || "unknown");
  const random = seededStream("salvage", encounterID, actorID);
  const shipTypeID = toPositiveInt(victim && victim.shipTypeID, 0);
  const shipType = shipTypeID ? resolveShipType(shipTypeID) : null;
  // Since 261223.2 the salvage family is read from the START of the wreck's own name ("Caldari
  // ... Wreck"), so the victim's faction leads the name and no type is given (a ship type's name
  // would hide it). The ship's group gives the size.
  const entries = getSalvagerRuntime()._testing.buildSalvageRewardEntries({
    kind: "wreck",
    itemID: 0,
    typeID: 0,
    sourceTypeID: shipTypeID,
    itemName: `${String(victim && victim.factionName || "")} ${String(victim && victim.shipName || "Ship")} Wreck`.trim(),
    groupName: String(shipType && shipType.groupName || ""),
    sourceNpcName: String(victim && victim.shipName || ""),
    sourceFactionName: String(victim && victim.factionName || ""),
  }, {
    callbacks: { random },
  });
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => ({
      typeID: toPositiveInt(entry && entry.itemType, 0),
      quantity: toPositiveInt(entry && entry.quantity, 0),
    }))
    .filter((entry) => entry.typeID > 0 && entry.quantity > 0);
}

function registerOpportunity(economyState, details = {}, nowMs = simNow()) {
  ensureState(economyState);
  const encounterID = String(details.encounterID || "").trim();
  const victims = Array.isArray(details.victims) ? details.victims.filter(Boolean) : [];
  const stationID = toPositiveInt(details.destinationStationID, 0);
  const systemID = toPositiveInt(details.systemID, 0);
  if (!encounterID || victims.length <= 0 || !stationID || !systemID) return null;

  const siteID = `LES-${encounterID}`;
  if (economyState.salvageSites[siteID]) return economyState.salvageSites[siteID];
  const wrecks = victims.map((victim) => ({
    actorID: String(victim.actorID || ""),
    sourceEntityID: Number(victim.sourceEntityID)||0,
    shipTypeID: toPositiveInt(victim.shipTypeID, 0),
    shipName: String(victim.shipName || `type ${toPositiveInt(victim.shipTypeID, 0)}`),
    factionName: String(victim.factionName || ""),
    wreckID: toPositiveInt(victim.wreckID, 0) || null,
    status: "available",
    salvage: buildVictimSalvage(victim, encounterID),
  }));
  const jumpCount = Math.max(0, Math.trunc(toFiniteNumber(details.jumpCount, 0)));
  const travelMs = Math.max(
    BASE_LOCAL_TRAVEL_MS,
    BASE_LOCAL_TRAVEL_MS + (jumpCount * PER_JUMP_TRAVEL_MS),
  );
  const site = {
    siteID,
    encounterID,
    status: "available",
    systemID,
    anchorID: Number(details.anchorID || victims[0]?.anchorID)||0,
    security: toFiniteNumber(details.security, 0),
    destinationStationID: stationID,
    destinationSystemID: toPositiveInt(details.destinationSystemID, systemID),
    jumpCount,
    travelMs,
    recoveryMs: BASE_RECOVERY_MS + (wrecks.length * PER_WRECK_RECOVERY_MS),
    wrecks,
    assignedJobID: null,
    createdAtMs: nowMs,
    lastUpdatedAtMs: nowMs,
  };
  economyState.salvageSites[siteID] = site;
  economyState.metrics.salvageSitesCreated += 1;
  return site;
}

function listActiveJobs(economyState) {
  ensureState(economyState);
  return Object.values(economyState.salvageJobs).filter(
    (job) => job && ACTIVE_JOB_STATES.has(String(job.status || "")),
  );
}

function aggregateRecoveredSalvage(site, recoveredActorIDs) {
  const recovered = new Set((Array.isArray(recoveredActorIDs) ? recoveredActorIDs : [])
    .map(String));
  const byTypeID = new Map();
  for (const wreck of Array.isArray(site && site.wrecks) ? site.wrecks : []) {
    if (!recovered.has(String(wreck.actorID || ""))) continue;
    for (const entry of Array.isArray(wreck.salvage) ? wreck.salvage : []) {
      const typeID = toPositiveInt(entry && entry.typeID, 0);
      const quantity = toPositiveInt(entry && entry.quantity, 0);
      if (!typeID || !quantity) continue;
      byTypeID.set(typeID, (byTypeID.get(typeID) || 0) + quantity);
    }
  }
  return [...byTypeID.entries()]
    .map(([typeID, quantity]) => ({ typeID, quantity }))
    .sort((left, right) => left.typeID - right.typeID);
}

// Timer path only (tests, tools, NULL_WORLD_PORT): see the file header.
function createJob(economyState, site, nowMs, addEvent) {
  const jobNumber = economyState.nextSalvageJobNumber++;
  const jobID = `LEZ-${String(jobNumber).padStart(8, "0")}`;
  const job = {
    jobID,
    siteID: site.siteID,
    encounterID: site.encounterID,
    status: "outbound",
    systemID: site.systemID,
    destinationStationID: site.destinationStationID,
    jumpCount: site.jumpCount,
    travelMs: site.travelMs,
    recoveryMs: site.recoveryMs,
    outboundAtMs: nowMs,
    arrivesAtMs: nowMs + site.travelMs,
    recoveryCompletesAtMs: null,
    returnsAtMs: null,
    recoveredActorIDs: [],
    claimedByPlayerActorIDs: [],
    outputs: [],
    creditedTypeIDs: [],
    adjustmentEpochMs: toPositiveInt(economyState.createdAtMs, nowMs),
    createdAtMs: nowMs,
    lastUpdatedAtMs: nowMs,
  };
  economyState.salvageJobs[jobID] = job;
  site.status = "assigned";
  site.assignedJobID = jobID;
  site.lastUpdatedAtMs = nowMs;
  economyState.metrics.salvageJobsCreated += 1;
  if (typeof addEvent === "function") {
    addEvent("salvage_recovery_dispatched", null, {
      jobID,
      siteID: site.siteID,
      encounterID: site.encounterID,
      systemID: site.systemID,
      destinationStationID: site.destinationStationID,
      jumpCount: site.jumpCount,
      arrivesAtMs: job.arrivesAtMs,
    }, nowMs);
  }
  return job;
}

// With adapters.fleets (every game run) this only hands off; the rest is the timer path: see the file header.
async function process(economyState, stockMap, adapters = {}, nowMs = simNow()) {
  ensureState(economyState);
  if (adapters.fleets) return require("./livingSalvageFleet").process(economyState, stockMap, adapters, nowMs);
  const workBudget = adapters.workBudget || null;
  const addEvent = adapters.addEvent;
  let activeJobs = listActiveJobs(economyState);
  let capacity = Math.max(0, MAX_ACTIVE_JOBS - activeJobs.length);
  let created = 0;
  const availableSites = Object.values(economyState.salvageSites)
    .filter((site) => site && String(site.status || "") === "available")
    .sort((left, right) => toFiniteNumber(left.createdAtMs, 0) - toFiniteNumber(right.createdAtMs, 0));
  for (const site of availableSites) {
    try {
      if (capacity <= 0 || created >= MAX_NEW_JOBS_PER_PULSE) break;
      if (workBudget) await workBudget.checkpoint();
      createJob(economyState, site, nowMs, addEvent);
      capacity -= 1;
      created += 1;

    } catch (error) {
      failItem(economyState, "salvageRecovery", site, error, nowMs, adapters.reportFailure || workBudget?.reportFailure);
    }
  }

  activeJobs = listActiveJobs(economyState)
    .sort((left, right) => toFiniteNumber(left.createdAtMs, 0) - toFiniteNumber(right.createdAtMs, 0));
  for (const job of activeJobs) {
    try {
      if (workBudget) await workBudget.checkpoint();
      const site = economyState.salvageSites[job.siteID];
      if (!site) {
        job.status = "failed";
        job.lastError = "SALVAGE_SITE_MISSING";
        job.completedAtMs = nowMs;
        continue;
      }

      if (job.status === "outbound" && nowMs >= toFiniteNumber(job.arrivesAtMs, Infinity)) {
        job.status = "recovering";
        job.recoveryStartedAtMs = job.arrivesAtMs;
        job.recoveryCompletesAtMs = job.arrivesAtMs + site.recoveryMs;
        job.lastUpdatedAtMs = nowMs;
        site.status = "recovering";
        site.lastUpdatedAtMs = nowMs;
        if (typeof addEvent === "function") {
          addEvent("salvage_recovery_started", null, {
            jobID: job.jobID,
            siteID: site.siteID,
            systemID: site.systemID,
            recoveryCompletesAtMs: job.recoveryCompletesAtMs,
          }, nowMs);
        }
      }

      if (job.status === "recovering" && typeof adapters.observeRecovery === "function") {
        const observation = adapters.observeRecovery(site, job, nowMs) || {};
        if (observation.liveEntityID) job.liveEntityID = observation.liveEntityID;
        if (observation.wreckIDsByActorID) {
          for (const wreck of site.wrecks) {
            const wreckID = toPositiveInt(observation.wreckIDsByActorID[wreck.actorID], 0);
            if (wreckID) wreck.wreckID = wreckID;
          }
        }
      }

      if (
        job.status === "recovering" &&
        nowMs >= toFiniteNumber(job.recoveryCompletesAtMs, Infinity)
      ) {
        const allActorIDs = site.wrecks.map((wreck) => String(wreck.actorID || "")).filter(Boolean);
        const claim = typeof adapters.claimSite === "function"
          ? adapters.claimSite(site, job, nowMs) || {}
          : { recoveredActorIDs: allActorIDs, claimedByPlayerActorIDs: [] };
        const recoveredActorIDs = Array.isArray(claim.recoveredActorIDs)
          ? claim.recoveredActorIDs.map(String)
          : allActorIDs;
        const recoveredSet = new Set(recoveredActorIDs);
        const claimedByPlayerActorIDs = Array.isArray(claim.claimedByPlayerActorIDs)
          ? claim.claimedByPlayerActorIDs.map(String)
          : allActorIDs.filter((actorID) => !recoveredSet.has(actorID));
        job.recoveredActorIDs = recoveredActorIDs;
        job.claimedByPlayerActorIDs = claimedByPlayerActorIDs;
        job.outputs = aggregateRecoveredSalvage(site, recoveredActorIDs);
        job.status = "returning";
        job.recoveryClaimedAtMs = nowMs;
        job.returnsAtMs = nowMs + site.travelMs;
        job.lastUpdatedAtMs = nowMs;
        site.status = "returning";
        site.lastUpdatedAtMs = nowMs;
        for (const wreck of site.wrecks) {
          wreck.status = recoveredSet.has(String(wreck.actorID || ""))
            ? "recovered"
            : "claimed_by_player";
        }
        economyState.metrics.salvageWrecksRecovered += recoveredActorIDs.length;
        economyState.metrics.salvageWrecksClaimedByPlayers += claimedByPlayerActorIDs.length;
        if (typeof addEvent === "function") {
          addEvent("salvage_recovery_returning", null, {
            jobID: job.jobID,
            siteID: site.siteID,
            recoveredWrecks: recoveredActorIDs.length,
            playerClaimedWrecks: claimedByPlayerActorIDs.length,
            outputUnits: job.outputs.reduce((sum, entry) => sum + entry.quantity, 0),
            returnsAtMs: job.returnsAtMs,
          }, nowMs);
        }
      }

      if (job.status === "returning" && nowMs >= toFiniteNumber(job.returnsAtMs, Infinity)) {
        job.status = "delivery_pending";
        job.arrivedAtMs = job.returnsAtMs;
        job.lastUpdatedAtMs = nowMs;
      }

      if (job.status !== "delivery_pending") continue;
      const station = typeof adapters.getStation === "function"
        ? adapters.getStation(job.destinationStationID)
        : null;
      if (!station) {
        job.lastError = "SALVAGE_DESTINATION_STATION_MISSING";
        continue;
      }
      const credited = new Set((job.creditedTypeIDs || []).map((value) => toPositiveInt(value, 0)));
      const pendingCredits = [];
      for (const output of job.outputs) {
        if (credited.has(output.typeID)) continue;
        const good = typeof adapters.getGood === "function" ? adapters.getGood(output.typeID) : null;
        if (!good) {
          job.ignoredTypeIDs = [...new Set([...(job.ignoredTypeIDs || []), output.typeID])];
          continue;
        }
        pendingCredits.push({
          output,
          adjustment: {
            adjustmentID: makeSalvageAdjustmentID(economyState, job, output.typeID),
            station,
            good,
            deltaQuantity: output.quantity,
            reason: `NPC salvage recovery ${job.jobID}`,
            stockMap,
          },
        });
      }
      const creditResults = await settleBatch(pendingCredits.map(entry => entry.adjustment),
        adjustStocksOf(adapters, "livingEconomySalvage"),
        (_entry, error) => failItem(economyState, "salvageRecovery", job, error, nowMs,
          adapters.reportFailure || workBudget?.reportFailure), workBudget);
      let failed = false;
      for (let index = 0; index < pendingCredits.length; index += 1) {
        const result = creditResults[index];
        if (!result || result.success !== true) {
          promoteLegacyAdjustmentNamespace(economyState, job, result, nowMs);
          failed = true;
          continue;
        }
        credited.add(pendingCredits[index].output.typeID);
      }
      job.creditedTypeIDs = [...credited].sort((left, right) => left - right);
      if (failed) {
        job.lastError = "SALVAGE_MARKET_CREDIT_DEFERRED";
        continue;
      }
      const deliveredUnits = job.outputs
        .filter((entry) => credited.has(entry.typeID))
        .reduce((sum, entry) => sum + entry.quantity, 0);
      job.status = deliveredUnits > 0 ? "delivered" : "exhausted";
      job.deliveredAtMs = nowMs;
      job.completedAtMs = nowMs;
      job.lastUpdatedAtMs = nowMs;
      job.lastError = null;
      site.status = job.status;
      site.completedAtMs = nowMs;
      site.lastUpdatedAtMs = nowMs;
      if (deliveredUnits > 0) {
        economyState.metrics.salvageJobsCompleted += 1;
        economyState.metrics.salvageUnitsRecovered += deliveredUnits;
        economyState.metrics.salvageDepositsDelivered += 1;
      } else {
        economyState.metrics.salvageJobsExhausted += 1;
      }
      if (typeof addEvent === "function") {
        addEvent("salvage_recovery_delivered", null, {
          jobID: job.jobID,
          siteID: site.siteID,
          stationID: station.stationID,
          status: job.status,
          units: deliveredUnits,
          outputs: cloneValue(job.outputs),
        }, nowMs);
      }

    } catch (error) {
      failItem(economyState, "salvageRecovery", job, error, nowMs, adapters.reportFailure || workBudget?.reportFailure);
    }
  }

  for (const [siteID, site] of Object.entries(economyState.salvageSites)) {
    if (
      ["delivered", "exhausted", "failed"].includes(String(site && site.status || "")) &&
      toFiniteNumber(site && site.completedAtMs, nowMs) < nowMs - SITE_RETENTION_MS
    ) {
      delete economyState.salvageSites[siteID];
    }
  }
  for (const [jobID, job] of Object.entries(economyState.salvageJobs)) {
    if (
      !ACTIVE_JOB_STATES.has(String(job && job.status || "")) &&
      toFiniteNumber(job && job.completedAtMs, nowMs) < nowMs - SITE_RETENTION_MS
    ) {
      delete economyState.salvageJobs[jobID];
    }
  }
  return { created, active: listActiveJobs(economyState).length };
}

function getStatus(economyState) {
  ensureState(economyState);
  const sites = Object.values(economyState.salvageSites);
  const jobs = Object.values(economyState.salvageJobs);
  const siteStatuses = {};
  const jobStatuses = {};
  for (const site of sites) {
    const key = String(site && site.status || "unknown");
    siteStatuses[key] = (siteStatuses[key] || 0) + 1;
  }
  for (const job of jobs) {
    const key = String(job && job.status || "unknown");
    jobStatuses[key] = (jobStatuses[key] || 0) + 1;
  }
  return {
    sites: sites.length,
    jobs: jobs.length,
    activeJobs: listActiveJobs(economyState).length,
    siteStatuses,
    jobStatuses,
  };
}

module.exports = {
  ACTIVE_JOB_STATES,
  aggregateRecoveredSalvage,
  buildVictimSalvage,
  ensureState,
  getStatus,
  listActiveJobs,
  process,
  registerOpportunity,
  _testing: {
    BASE_LOCAL_TRAVEL_MS,
    PER_JUMP_TRAVEL_MS,
    BASE_RECOVERY_MS,
    PER_WRECK_RECOVERY_MS,
    getAdjustmentEpoch,
    makeSalvageAdjustmentID,
    promoteLegacyAdjustmentNamespace,
  },
};
