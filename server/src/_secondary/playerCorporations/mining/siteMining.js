"use strict";

// Members mine ice fields and gas sites off grid (ice and gas mining, step 3),
// through luFleetCore's off-grid mining (CONTRACT section 13, the siteID path,
// v1.4) and its site index (section 16). Same plan-then-commit contract as
// the belt path (lib/lu/playerCorpIdleMining): the plan is pure and saved on
// the member's window, and the commit is one transaction keyed by the
// window, so a restart replays it instead of mining twice.
//
// Ice: the ice fields of the systems in range (same jump range and trip time
// as belts), ranked by the corp's ice product shortfall (rankFields), spread
// across members like belts, systems somebody is in skipped.
// Gas: only sites the corp's explorers scanned out, read from the corp's
// "Gas Sites" bookmark folder (deps.gasSites); members never scan. A site
// core no longer lists as active loses its bookmark.
//
// Without core v1.4 (no core.sites.listIceFields or no core.offGridMining)
// every plan answers SITES_NEED_CORE and the window mines ore as before.

const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("../playerCorpIdleMining");

const DEFAULT_JUMP_RANGE = 1;
const MAX_SITE_LOOKS = 4;
const MAX_CYCLES_PER_WINDOW = 240;
const FAMILIES = new Set(["ice", "gas"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// deps: {
//   getCore() -> globalThis.__luFleetCore or null
//   systemsInRange(homeSystemID, range) -> [{ systemID, jumps }]
//   gasSites?(corporationID) -> [{ siteID, systemID?, name? }]   (the Gas Sites folder)
//   removeGasSite?({ corporationID, siteID })                    (drops its bookmark)
//   rankFields?(fields, request) -> fields   (ice: by the ice product shortfall)
//   rankMineables?(mineables, request) -> mineables
//   jumpRange?, efficiency?, log?
// }
function createSiteMining(deps = {}) {
  const { getCore, systemsInRange } = deps;
  if (typeof getCore !== "function" || typeof systemsInRange !== "function") {
    throw new TypeError("createSiteMining requires getCore and systemsInRange");
  }
  const gasSites = typeof deps.gasSites === "function" ? deps.gasSites : () => [];
  const removeGasSite = typeof deps.removeGasSite === "function" ? deps.removeGasSite : () => null;
  const rankFields = typeof deps.rankFields === "function" ? deps.rankFields : (fields) => fields;
  const rankMineables = typeof deps.rankMineables === "function" ? deps.rankMineables : (list) => list;
  const jumpRange = Math.max(0, Math.trunc(Number(deps.jumpRange ?? DEFAULT_JUMP_RANGE)));
  const efficiency = Math.max(0, Math.min(1, Number(deps.efficiency ?? 1)));
  const log = deps.log || null;
  const warned = new Set();

  function warnOnce(key, message) {
    if (!log || warned.has(key)) return;
    warned.add(key);
    log.warn(message);
  }

  // The core pieces the site path needs, or null without core v1.4.
  function coreSites() {
    let core = null;
    try {
      core = getCore();
    } catch (_) {
      core = null;
    }
    const sites = core && core.sites;
    const ogm = core && core.offGridMining;
    if (!sites || typeof sites.listIceFields !== "function" || typeof sites.getSite !== "function") return null;
    if (!ogm || typeof ogm.buildYieldSnapshots !== "function" || typeof ogm.listMineables !== "function" ||
      typeof ogm.holdCapacityM3 !== "function" || typeof ogm.runCycles !== "function" || typeof ogm.commitBatch !== "function") return null;
    return { sites, ogm };
  }

  function available() {
    return Boolean(coreSites());
  }

  function occupied(ogm, systemID) {
    if (typeof ogm.sceneOccupied !== "function") return false;
    try {
      return Boolean(ogm.sceneOccupied(systemID));
    } catch (_) {
      return false;
    }
  }

  function dropGasSite(corporationID, siteID, why) {
    try {
      removeGasSite({ corporationID, siteID });
    } catch (error) {
      warnOnce(`drop:${siteID}`, `[SiteMining] gas site ${siteID} (${why}) bookmark not removed: ${error.message}`);
    }
  }

  // True when the request's allowSystem refuses the system (a member works
  // only inside its base's area).
  function refuses(request, systemID) {
    return typeof request.allowSystem === "function" && !request.allowSystem(systemID);
  }

  // Ice fields in range, nearest systems first, rotated by member and window
  // inside one distance (as belts are), then ranked by the shortfall.
  function iceCandidates(core, request, range) {
    const list = [];
    for (const { systemID, jumps } of systemsInRange(request.homeSystemID, range) || []) {
      if (refuses(request, systemID)) continue;
      let fields = [];
      try {
        fields = core.sites.listIceFields(systemID) || [];
      } catch (error) {
        warnOnce(`ice:${systemID}`, `[SiteMining] ice fields of ${systemID} unreadable: ${error.message}`);
        fields = [];
      }
      const ids = fields.filter((site) => site && site.siteID && site.active !== false)
        .sort((left, right) => String(left.siteID).localeCompare(String(right.siteID)));
      if (!ids.length) continue;
      const offset = Math.abs(Math.trunc(Number(request.spread) || 0)) % ids.length;
      for (const site of [...ids.slice(offset), ...ids.slice(0, offset)]) list.push({ site, systemID, jumps });
    }
    return rankFields(list, request);
  }

  // Gas sites the corp's explorers bookmarked, still active and in range.
  function gasCandidates(core, request, range) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const reach = new Map((systemsInRange(request.homeSystemID, range) || []).map((entry) => [toPositiveInt(entry.systemID, 0), entry.jumps]));
    const list = [];
    let known = 0;
    let bookmarked = [];
    try {
      bookmarked = gasSites(corporationID) || [];
    } catch (error) {
      warnOnce(`gas:${corporationID}`, `[SiteMining] Gas Sites of corp ${corporationID} unreadable: ${error.message}`);
    }
    for (const entry of bookmarked) {
      const siteID = entry && entry.siteID;
      if (!siteID) continue;
      let site = null;
      try {
        site = core.sites.getSite(siteID);
      } catch (_) {
        site = null;
      }
      if (!site || site.active === false || (site.family && site.family !== "gas")) {
        // Only a site core reports as no longer active is gone; one core
        // cannot find (not seeded yet after a restart, a drifted eve.js) is
        // skipped and keeps its bookmark (it expires in 4 hours anyway).
        if (site && site.active === false) dropGasSite(corporationID, siteID, "gone");
        continue;
      }
      known += 1;
      const systemID = toPositiveInt(site.systemID || entry.systemID, 0);
      if (!reach.has(systemID) || refuses(request, systemID)) continue;
      list.push({ site, systemID, jumps: reach.get(systemID) });
    }
    list.sort((left, right) => left.jumps - right.jumps || String(left.site.siteID).localeCompare(String(right.site.siteID)));
    const offset = list.length ? Math.abs(Math.trunc(Number(request.spread) || 0)) % list.length : 0;
    return { list: [...list.slice(offset), ...list.slice(0, offset)], known };
  }

  function failure(family, { looks, occupiedCount, known }) {
    if (family === "gas") {
      if (!known) return "NO_GAS_SITES";
      if (occupiedCount > 0 && looks === 0) return "GAS_SITES_OCCUPIED";
      return "NO_GAS_IN_RANGE";
    }
    if (occupiedCount > 0 && looks === 0) return "ICE_FIELDS_OCCUPIED";
    return "NO_ICE_IN_RANGE";
  }

  // request: { resourceFamily: "ice"|"gas", corporationID, homeSystemID,
  //   shipTypeID, modules, charges, pilotSkills, windowMs, spread, random,
  //   nowMs, jumpRange?, allowSystem?(systemID) -> bool }. Plans one trip to one site. Pure: nothing is mined
  //   until commit.
  function plan(request = {}) {
    const family = String(request.resourceFamily || "").toLowerCase();
    if (!FAMILIES.has(family)) return { success: false, errorMsg: "SITE_FAMILY_INVALID" };
    const core = coreSites();
    if (!core) return { success: false, errorMsg: "SITES_NEED_CORE" };
    const { ogm } = core;
    const shipTypeID = toPositiveInt(request.shipTypeID, 0);
    const modules = request.modules || [];
    const pilotSkills = Array.isArray(request.pilotSkills) ? request.pilotSkills : [];
    const snapshots = ogm.buildYieldSnapshots({ shipTypeID, modules, charges: request.charges || [], pilotSkills, resourceFamily: family }) || [];
    if (!snapshots.length) return { success: false, errorMsg: "NO_MINING_FIT" };
    const capacityM3 = Math.max(0, Number(ogm.holdCapacityM3({ shipTypeID, modules, pilotSkills, resourceFamily: family })) || 0);
    if (!(capacityM3 > 0)) return { success: false, errorMsg: "NO_ORE_HOLD" };
    const range = Number.isFinite(Number(request.jumpRange)) ? Math.max(0, Math.trunc(Number(request.jumpRange))) : jumpRange;
    // Item 87 fixC3 (RV-87 70; design 8a): a wing's riding member works the
    // LEAD's ice field / gas site. That site is not a choice: exactly it is
    // planned (the member's own hull, fit, skills and roll), never ranked,
    // range-checked or replaced by another site. Refused when the site is gone,
    // is another family, or somebody is in its system.
    const forceSystemID = toPositiveInt(request.forceSystemID, 0);
    const forceSiteID = request.forceSiteID == null ? "" : String(request.forceSiteID);
    let gas = null;
    let candidates;
    if (forceSystemID && forceSiteID) {
      let site = null;
      try {
        site = core.sites.getSite(forceSiteID);
      } catch (_) {
        site = null;
      }
      const usable = site && site.active !== false && (!site.family || site.family === family);
      candidates = usable
        ? [{ site: { ...site, siteID: site.siteID || forceSiteID }, systemID: forceSystemID,
          jumps: Math.max(0, Math.trunc(Number(request.forceJumps) || 0)) }]
        : [];
      if (family === "gas") gas = { known: usable ? 1 : 0 };
    } else {
      gas = family === "gas" ? gasCandidates(core, request, range) : null;
      candidates = gas ? gas.list : iceCandidates(core, request, range);
    }
    let looks = 0;
    let occupiedCount = 0;
    for (const candidate of candidates) {
      if (looks >= MAX_SITE_LOOKS) break;
      if (occupied(ogm, candidate.systemID)) {
        occupiedCount += 1;
        continue;
      }
      looks += 1;
      const siteID = candidate.site.siteID;
      let mineables = [];
      try {
        mineables = (ogm.listMineables({ systemID: candidate.systemID, siteID, nowMs: request.nowMs }) || [])
          .filter((entry) => !entry.yieldKind || String(entry.yieldKind).toLowerCase() === family);
      } catch (error) {
        warnOnce(`list:${siteID}`, `[SiteMining] ${family} site ${siteID} unreadable: ${error.message}`);
        mineables = [];
      }
      mineables = rankMineables(mineables, request);
      if (!mineables.length) continue;
      const minedMs = Math.max(0, Number(request.windowMs) - TRIP_BASE_MS - candidate.jumps * 2 * TRIP_PER_JUMP_MS);
      if (minedMs <= 0) return { success: false, errorMsg: "NO_TIME_TO_MINE" };
      const random = typeof request.random === "function" ? request.random : Math.random;
      // A member's share of the yield. A cycle that can round to 0 units ends
      // the whole off-grid run (the cycle maths reads it as a full hold), so
      // where one cycle at the member's share is under one unit (an ice block
      // is 1,000 m3, a small gas scoop 10 m3) the share is taken as fewer full
      // cycles instead. Otherwise it is taken per cycle.
      const largestUnitM3 = Math.max(0, ...mineables.map((entry) => Number(entry.unitVolume) || 0));
      const timeShare = snapshots.some((snapshot) => (Number(snapshot.miningAmountM3) || 0) * efficiency < largestUnitM3);
      const share = timeShare
        ? { elapsedMs: minedMs * efficiency, efficiency: 1 }
        : { elapsedMs: minedMs, efficiency };
      const run = ogm.runCycles({
        snapshots,
        mineables,
        capacityM3,
        holdVolumeM3: 0,
        elapsedMs: share.elapsedMs,
        maxCycles: MAX_CYCLES_PER_WINDOW,
        efficiency: share.efficiency,
        random,
      }) || {};
      const allocations = (run.allocations || [])
        .filter((entry) => toPositiveInt(entry.requestedQuantity, 0) > 0)
        .map((entry) => ({
          entityID: toPositiveInt(entry.entityID, 0),
          requestedQuantity: toPositiveInt(entry.requestedQuantity, 0),
          transferredQuantity: Math.max(0, Math.trunc(Number(entry.transferredQuantity) || 0)),
          yieldTypeID: toPositiveInt(entry.yieldTypeID, 0),
          unitVolume: Number(entry.unitVolume) || 0,
        }));
      return {
        success: true,
        data: {
          resourceFamily: family,
          systemID: candidate.systemID,
          siteID: String(siteID),
          siteName: candidate.site.name ? String(candidate.site.name) : null,
          jumps: candidate.jumps,
          minedMs,
          capacityM3,
          cyclesRun: run.cyclesRun || 0,
          stopReason: run.stopReason || null,
          allocations,
          siteLooks: looks,
        },
      };
    }
    return { success: false, errorMsg: failure(family, { looks, occupiedCount, known: gas ? gas.known : 1 }), data: { siteLooks: looks } };
  }

  // Takes the planned allocations off the site in one transaction keyed by
  // the window (pending.key) and returns what reached the hold:
  // { success, data: { ore: [{ typeID, quantity }], refused?, siteGone?, siteDepleted? } },
  // or { success: false, retry: true } for a write core says may be retried.
  function commit(pending = {}, nowMs = Date.now()) {
    const allocations = Array.isArray(pending.allocations) ? pending.allocations : [];
    if (allocations.length === 0) return { success: true, data: { ore: [] } };
    const family = String(pending.resourceFamily || "").toLowerCase();
    const corporationID = toPositiveInt(pending.corporationID, 0);
    const core = coreSites();
    // Core went away after the plan: nothing is mined, the window goes on.
    if (!core) return { success: true, data: { ore: [], refused: "SITES_NEED_CORE" } };
    let result;
    try {
      result = core.ogm.commitBatch({
        transactionID: String(pending.key),
        eventID: `player-corp-member:${toPositiveInt(pending.characterID, 0)}`,
        systemID: toPositiveInt(pending.systemID, 0),
        siteID: pending.siteID,
        allocations: allocations.map((entry) => ({ entityID: entry.entityID, requestedQuantity: entry.requestedQuantity })),
      }, { nowMs });
    } catch (error) {
      if (log) log.warn(`[SiteMining] commit ${pending.key} threw: ${error.message}`);
      return { success: false, retry: true, errorMsg: "MINING_COMMIT_FAILED" };
    }
    if (!result || result.success !== true) {
      const errorMsg = (result && result.errorMsg) || "MINING_COMMIT_FAILED";
      if (result && result.retry === true) return { success: false, retry: true, errorMsg };
      if (errorMsg === "SITE_NOT_ACTIVE") {
        // The site is gone or mined out: no retry; a gas site loses its bookmark.
        if (family === "gas") dropGasSite(corporationID, pending.siteID, "not active");
        return { success: true, data: { ore: [], refused: errorMsg, siteGone: true } };
      }
      return { success: true, data: { ore: [], refused: errorMsg } };
    }
    const data = result.data || {};
    if (data.siteDepleted && family === "gas") dropGasSite(corporationID, pending.siteID, "depleted");
    const accepted = new Map((data.results || [])
      .map((row) => [toPositiveInt(row && row.entityID, 0), Math.max(0, Math.trunc(Number(row && row.acceptedQuantity) || 0))]));
    const byType = new Map();
    for (const entry of allocations) {
      const got = accepted.get(entry.entityID) || 0;
      const share = entry.requestedQuantity > 0 ? Math.min(1, got / entry.requestedQuantity) : 0;
      const quantity = Math.floor(entry.transferredQuantity * share);
      if (quantity > 0) byType.set(entry.yieldTypeID, (byType.get(entry.yieldTypeID) || 0) + quantity);
    }
    return {
      success: true,
      data: {
        ore: [...byType].map(([typeID, quantity]) => ({ typeID, quantity })).sort((left, right) => left.typeID - right.typeID),
        ...(data.siteDepleted ? { siteDepleted: true } : {}),
      },
    };
  }

  return Object.freeze({ available, commit, plan });
}

// Belts for ore, sites for ice and gas, behind the one idleMining shape the
// simulation and mining ops use: plan(request) by request.resourceFamily,
// commit(pending) by pending.siteID.
function withSiteMining(belts, sites) {
  if (!sites) return belts;
  return Object.freeze({
    ...belts,
    plan(request = {}) {
      const family = String(request.resourceFamily || "ore").toLowerCase();
      return FAMILIES.has(family) ? sites.plan(request) : belts.plan(request);
    },
    commit(pending = {}, nowMs) {
      return pending.siteID && FAMILIES.has(String(pending.resourceFamily || "").toLowerCase())
        ? sites.commit(pending, nowMs)
        : belts.commit(pending, nowMs);
    },
    sitesAvailable: () => sites.available(),
  });
}

module.exports = { MAX_SITE_LOOKS, createSiteMining, withSiteMining };
