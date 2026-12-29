"use strict";

// Living Universe's side of stock's dungeonRuntime.js, dungeonRuntimeState.js, dungeonAuthority.js,
// dungeonUniverseRuntime.js and requiredActorPolicy.js.

const SITE_OWNERS = [
  ["living-universe:pirate-home:", "./pirateHomeDepositRuntime"],
  ["living-universe:curse-ore:", "./curseMiningSiteRuntime"],
  ["living-universe:known-gas:", "./knownSpaceGasSites"],
  // The agent-made mission sites reuse real client dungeon IDs, so they stay out of stock's index.
  ["lu-missions:", "./luMissionSample/luMissionSampleRegistry"],
];

// undefined = not an LU site: stock answers.
function siteTemplate(templateID, readOnly = false) {
  const id = String(templateID || "");
  const owner = SITE_OWNERS.find(([prefix]) => id.startsWith(prefix));
  return owner ? (owner[1] === "./knownSpaceGasSites" ? require(owner[1]).getTemplate(templateID, readOnly)
    : require(owner[1]).getTemplate(templateID)) : undefined;
}

// Sites LU places itself: stock's planner neither replans nor removes them.
function isOwnSite(instance) {
  return instance?.runtimeFlags?.pirateHomeDeposit === true || instance?.runtimeFlags?.luOwnedSite === true;
}

// Stock asks only a few event sites before it replaces one. A gas site with a load on its way to a hold is
// settled first; if that fails, the site is kept until a later wake. systemIDs empty = every system.
function keepOpenGasLoads(systemIDs, preserveSiteKeys, runtimeState) {
  const gasSites = require("./gasSites");
  const summaries = systemIDs.size ? [...systemIDs].flatMap(id => runtimeState.listInstanceSummariesBySystem(id))
    : runtimeState.listInstanceSummariesByFamily("gas");
  for (const summary of summaries) {
    if (summary.siteFamily !== "gas" || preserveSiteKeys.has(summary.siteKey)) continue;
    const row = runtimeState.getInstanceRef(summary.instanceID);
    if (row?.spawnState?.gasExtraction && !gasSites.settleBeforeRemoval(row)) preserveSiteKeys.add(summary.siteKey);
  }
}

// LU's old artificial moon ore fields of a played world stay until their own time is up; no new one is planned.
// The same for open gas sites where none is planned any more (evejsGasShare.js).
const runningMoonFields = rows => [...rows.filter(row => String(row.templateID || "").startsWith("living-universe:moon-ore:")),
  ...require("./evejsGasShare").runningOut(rows)];

// An LU combat mission site keeps its own copy of its waves, so a later catalog refresh never reshapes a live site.
function missionSpawnState(template, options) {
  return options.runtimeFlags?.missionRuntime === true &&
    String(template.templateID || options.templateID || "").startsWith("lu-missions:gen:combat:") &&
    template.populationHints && !Object.hasOwn(options.spawnState || {}, "populationHints")
    ? { populationHints: require("../services/dungeon/dungeonUniverseSiteService").buildMissionPopulationHintsSnapshot(template) }
    : {};
}

// Which site a killed ship belongs to, without copying every site of the system. Site rows are replaced,
// never changed in place, so the answer is kept per row.
const encounterIDs = new WeakMap();
function holdsEncounterEntity(instance, entityID) {
  if (!instance) return false;
  let ids = encounterIDs.get(instance);
  if (!ids) {
    ids = new Set();
    for (const state of Object.values(instance.spawnState?.encounterStatesByKey || {})) {
      for (const list of [state?.spawnedEntityIDs, state?.remainingEntityIDs]) {
        for (const id of Array.isArray(list) ? list : []) ids.add(Number(id));
      }
    }
    encounterIDs.set(instance, ids);
  }
  return ids.has(Number(entityID));
}

// Stock reconciles a system's ice on every wake. Rocks already mined stay mined while the same field
// lives; a replacement field gets its full amount. Without this the ice comes back at each visit.
const whole = (value) => Math.max(0, Math.trunc(Number(value) || 0));
function ofField(desired, definition) {
  return { ...desired, revision: 0, beltID: whole(definition?.siteID), fieldStyleID: "universe-generated-mining",
    siteInstanceID: whole(definition?.instanceID) };
}
function keepMinedRocks(existing, desired) {
  if (!existing || desired.siteInstanceID <= 0 || Number(existing.siteInstanceID) !== desired.siteInstanceID ||
      Number(existing.beltID) !== desired.beltID || Number(existing.yieldTypeID) !== desired.yieldTypeID) return desired;
  return { ...desired, revision: whole(existing.revision),
    remainingQuantity: Math.min(desired.originalQuantity, whole(existing.remainingQuantity)),
    updatedAtMs: whole(existing.updatedAtMs) || desired.updatedAtMs };
}

// One scheduler job replaced every ended site of a system (1.24 s on the game thread, 24 Nov). It now takes
// this many; the rest stay ended and are the next job. The job's own site goes first.
const MAX_SITES_PER_RUN = 4;
function capRotations(candidates, { maxCandidates, firstInstanceID } = {}) {
  if (!(maxCandidates > 0) || candidates.length <= maxCandidates) return { candidates, deferredCount: 0 };
  const first = Number(firstInstanceID) || 0;
  const sorted = [...candidates].sort((left, right) =>
    (Number(right.instanceID) === first) - (Number(left.instanceID) === first) ||
    Number(left.instanceID) - Number(right.instanceID));
  return { candidates: sorted.slice(0, maxCandidates), deferredCount: candidates.length - maxCandidates };
}

// One line per scheduler job: what it did and where the time went (LU 1.0.2's line; a 1.2 s stall was read
// from a log). gas/gasMs: the gas sites among the sites of this job, and the time their open loads took to pay.
function lifecycleClock() {
  const gasSites = require("./gasSites"), paidBefore = gasSites.settledMs();
  const startedAt = performance.now(), ms = {};
  let last = startedAt;
  const lap = name => { const now = performance.now(); ms[name] = now - last; last = now; };
  return {
    lap,
    end(name, due, taken) {
      lap(name);
      return { ...ms, candidates: due.length, gas: taken.filter(row => row.siteFamily === "gas").length,
        gasMs: gasSites.settledMs() - paidBefore, totalMs: last - startedAt };
    },
  };
}
function logLifecycleRun(log, systemID, result) {
  const run = result?.luRun || {}, n = value => Math.round(Number(value) || 0);
  log.info(`[GlobalSiteScheduler] lifecycle run system=${systemID} candidates=${n(run.candidates)} ` +
    `expired=${n(result?.expiredCount)} rotated=${n(result?.rotatedCount)} retired=${n(result?.retiredWithoutReplacementCount)} ` +
    `gas=${n(run.gas)} deferred=${n(result?.deferredCount)} gasMs=${n(run.gasMs)} tickMs=${n(run.tickMs)} ` +
    `terminalMs=${n(run.terminalMs)} rotateMs=${n(run.rotateMs)} totalMs=${n(run.totalMs)}`);
}

// A boundary left due on purpose is not an unsettled one; the same boundary this job ran for still is.
function deferredByCap(result, remaining, payload) {
  return Number(result?.deferredCount) > 0 && !(remaining &&
    remaining.instanceID === payload.instanceID && remaining.phase === payload.phase);
}

function readCorpCombatRoster(instance, template, hints) {
  const roster = instance.spawnState.corpCombatRoster;
  const invalid = () => new Error("CORP_COMBAT_ROSTER_INVALID");
  if (roster.version !== 1 || roster.templateID !== instance.templateID || template?.templateID !== roster.templateID ||
      instance.siteFamily !== "combat" || instance.siteKind !== "anomaly" || !Array.isArray(roster.actors)) throw invalid();
  const actors = new Map(roster.actors.map(actor => [actor?.key, actor]));
  if (!actors.size || actors.size !== roster.actors.length) throw invalid();
  for (const plan of hints?.encounters || []) {
    for (const entry of plan.spawnEntries || []) {
      const actor = actors.get(entry.key);
      if (!actor || actor.planKey !== plan.key || actor.roomKey !== (plan.roomKey || null) ||
          typeof actor.profileID !== "string" || !actor.profileID || !Number.isSafeInteger(actor.typeID) ||
          actor.typeID <= 0 || !Number.isSafeInteger(actor.ownerID) || actor.ownerID < 0 ||
          actor.recoverMembership !== true || typeof actor.blocksEncounterProgress !== "boolean") throw invalid();
      actors.delete(entry.key);
    }
  }
  if (actors.size) throw invalid();
  return roster.actors;
}

module.exports = { MAX_SITES_PER_RUN, capRotations, deferredByCap, holdsEncounterEntity, isOwnSite, keepMinedRocks,
  keepOpenGasLoads, lifecycleClock, logLifecycleRun, missionSpawnState, ofField, readCorpCombatRoster, runningMoonFields,
  siteTemplate };
