"use strict";

// A hired gas crew looks for a gas site it can work.
//
// A gas crew's plain mine order is a search, not a place: the crew starts at
// its home system (where it was hired) whatever system its employer is in, and
// searches every system within maxJumps (5) of home that its package may work
// in (the package's security bands). Systems outside the bands are flown
// through, never searched. Arriving in a system it surveys for surveyMs
// (40 s), then takes the lowest-numbered gas site there that is workable (not
// expired, gas left, no defenders) and that no other hired crew of any
// employer holds. Nothing there, it flies on to the next system: the one with
// the fewest jumps from home, then the fewest jumps from where it is, then the
// lower system ID (the ring rule: it sweeps outward from home ring by ring). All
// searched, it stands by at home with a note of how many systems it searched.
//
// The search lives on the contract (contract.gasSearch, written only through
// contracts.setGasSearch), so a restart carries on where it was. Finding a
// site, or any other order, ends it. Legs are the contract service's own
// navigation (contracts.issueOrder with gasSearchLeg), so a leg takes what any
// crew route takes.
//
// When the site a gas crew works runs out, expires or goes, moveOn takes a
// free workable site in the same system if there is one, else searches again:
// this system counted as searched, then outward from home, never back to the
// site it left.
//
// Every dependency is injected (services/industrialHirelings/ is the model).

const DEFAULT_MAX_JUMPS = 5;
const DEFAULT_SURVEY_MS = 40_000;
// Areas are static (the gate graph and the bands do not change at runtime);
// at most this many home/crew-type pairs are kept.
const AREA_CACHE_LIMIT = 64;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createGasSearch(deps) {
  const contracts = deps.contracts;
  const siteCatalog = deps.siteCatalog;
  const topology = deps.topology;
  const securityAllowed = deps.securityAllowed;
  const systemName = deps.systemName || ((systemID) => `system ${systemID}`);
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  const log = typeof deps.log === "function" ? deps.log : () => {};
  const maxJumps = Math.max(0, Math.trunc(Number(deps.maxJumps ?? DEFAULT_MAX_JUMPS)));
  const surveyMs = Math.max(0, Math.trunc(Number(deps.surveyMs ?? DEFAULT_SURVEY_MS)));
  const areaCache = new Map();

  // A survey wakes the system's sites first, as a pilot arriving there would:
  // LU seeds a system's gas sites only once something enters it, so without
  // this a crew surveying a quiet system finds none there however many exist.
  function wakeSystem(systemID, nowMs) {
    if (typeof deps.wakeSystem !== "function") return;
    try {
      deps.wakeSystem(systemID, nowMs);
    } catch (error) {
      log(`gas search could not wake system=${systemID}: ${error && error.message}`);
    }
  }

  function neighbours(systemID) {
    try {
      return [...(topology.getNeighborSystemIDs(systemID) || [])].map(Number).filter((id) => id > 0);
    } catch (_error) {
      return [];
    }
  }

  // Jumps from one system to every system within `limit` jumps of it. With
  // `wanted` (a Set of system IDs) the walk stops as soon as it has them all.
  function jumpsFrom(originID, limit, wanted = null) {
    const distances = new Map([[originID, 0]]);
    const queue = [originID];
    let found = wanted && wanted.has(originID) ? 1 : 0;
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      if (wanted && found >= wanted.size) break;
      const systemID = queue[cursor];
      const distance = distances.get(systemID);
      if (distance >= limit) continue;
      for (const next of neighbours(systemID)) {
        if (distances.has(next)) continue;
        distances.set(next, distance + 1);
        if (wanted && wanted.has(next)) found += 1;
        queue.push(next);
      }
    }
    return distances;
  }

  // The systems a crew of this type searches from this home: within maxJumps,
  // in its bands, nearest first. [{ systemID, homeJumps }].
  function areaOf(homeSystemID, crewTypeID) {
    const key = `${homeSystemID}:${crewTypeID}`;
    if (areaCache.has(key)) return areaCache.get(key);
    const area = [...jumpsFrom(homeSystemID, maxJumps).entries()]
      .filter(([systemID]) => securityAllowed(crewTypeID, systemID))
      .map(([systemID, homeJumps]) => ({ systemID, homeJumps }))
      .sort((left, right) => left.homeJumps - right.homeJumps || left.systemID - right.systemID);
    if (areaCache.size >= AREA_CACHE_LIMIT) areaCache.delete(areaCache.keys().next().value);
    areaCache.set(key, area);
    return area;
  }

  function currentSystemOf(contract) {
    return toPositiveInt(
      contract && contract.navigation && contract.navigation.currentSystemID,
      toPositiveInt(contract && contract.currentSystemID, 0),
    );
  }

  function inTransit(contract) {
    return String(contract && contract.navigation && contract.navigation.phase || "") === "in_transit";
  }

  // The ring rule: fewest jumps from home, then from where the crew is, then
  // the lower system ID.
  function chooseNext(area, visited, currentSystemID) {
    const seen = new Set(visited.map(Number));
    const remaining = area.filter((entry) => !seen.has(entry.systemID));
    if (remaining.length === 0) return null;
    const ring = remaining[0].homeJumps;
    const candidates = remaining.filter((entry) => entry.homeJumps === ring);
    if (candidates.length === 1 || !currentSystemID) return candidates[0];
    // Only the distances to this ring's systems, and no further than any two
    // systems of the area can be apart through home.
    const fromHere = jumpsFrom(currentSystemID, maxJumps * 2,
      new Set(candidates.map((entry) => entry.systemID)));
    const far = Number.MAX_SAFE_INTEGER;
    return candidates.slice().sort((left, right) => (
      (fromHere.get(left.systemID) ?? far) - (fromHere.get(right.systemID) ?? far) ||
      left.systemID - right.systemID
    ))[0];
  }

  // Free, workable gas sites in a system, lowest site ID first; null when the
  // gas sites cannot be read.
  function freeSitesIn(systemID, contract, excludeSiteIDs = [], nowMs = now()) {
    const usable = siteCatalog.listUsableGasSiteIDs(systemID, nowMs);
    if (!usable) return null;
    const holders = contracts.listGasSiteHolders();
    const exclude = new Set(excludeSiteIDs.map(Number));
    return usable
      .filter((siteID) => !exclude.has(siteID))
      .filter((siteID) => !(holders.get(siteID) || []).some((id) => id !== String(contract.contractID)))
      .sort((left, right) => left - right);
  }

  function owner(contract) {
    return { ownerCharacterID: contract.ownerCharacterID, contractID: contract.contractID };
  }

  function save(contract, gasSearch, nowMs, extra = {}) {
    return contracts.setGasSearch({ contractID: contract.contractID, gasSearch, ...extra }, nowMs);
  }

  // Ends the search: stand by at home, saying why.
  function standByAtHome(contract, search, nowMs, reason) {
    const home = toPositiveInt(search && search.originSystemID, contracts.resolveHomeSystemID(contract));
    const note = reason || `no gas sites within ${maxJumps} jumps of ${systemName(home)}; ` +
      `searched ${(search && search.visited || []).length} system${(search && search.visited || []).length === 1 ? "" : "s"}`;
    const ordered = contracts.issueOrder({
      ...owner(contract),
      order: "standby",
      assignedSystemID: home,
      navigateToAssignedSystem: home > 0 && home !== currentSystemOf(contract),
      siteNote: note,
      gasSearchStandby: true,
    }, nowMs);
    if (!ordered || ordered.success !== true) {
      // Whatever refused it, the search ends here with its note, so the next
      // pass does not try the same standby again.
      log(`gas search standby failed contract=${contract.contractID} error=${ordered && ordered.errorMsg}`);
      save(contract, null, nowMs, { siteNote: note });
      return { success: false, errorMsg: ordered && ordered.errorMsg || "INDUSTRIAL_HIRELING_GAS_SEARCH_FAILED" };
    }
    return { success: true, data: { contract: ordered.data, standby: true, message: `Standing by at home: ${note}.` } };
  }

  // Sends the crew to search `target` next, or surveys it now if it is there.
  function goTo(contract, search, target, nowMs) {
    const next = { ...search, targetSystemID: target.systemID, targetName: systemName(target.systemID), surveyUntilMs: 0 };
    const here = currentSystemOf(contract);
    if (here === target.systemID && !inTransit(contract)) {
      next.surveyUntilMs = nowMs + surveyMs;
      const saved = save(contract, next, nowMs);
      return saved && saved.success === true
        ? { success: true, data: { contract: saved.data, gasSearch: next } }
        : saved;
    }
    const leg = contracts.issueOrder({
      ...owner(contract),
      order: "support_mining",
      assignedSystemID: target.systemID,
      navigateToAssignedSystem: true,
      gasSearchLeg: true,
    }, nowMs);
    if (!leg || leg.success !== true) {
      // A system it cannot fly to counts as searched; try the next one.
      log(`gas search leg refused contract=${contract.contractID} system=${target.systemID} error=${leg && leg.errorMsg}`);
      return null;
    }
    const saved = save(leg.data, next, nowMs);
    return saved && saved.success === true
      ? { success: true, data: { contract: saved.data, gasSearch: next } }
      : saved;
  }

  // Picks the next system and goes there; stands by when none is left.
  function advance(contract, search, nowMs) {
    let current = { ...search, visited: [...(search.visited || [])] };
    const area = areaOf(current.originSystemID, contract.crewTypeID);
    for (;;) {
      const target = chooseNext(area, current.visited, currentSystemOf(contract));
      if (!target) return standByAtHome(contract, current, nowMs);
      const went = goTo(contract, current, target, nowMs);
      if (went) return went;
      current = { ...current, visited: [...current.visited, target.systemID] };
    }
  }

  function describeStart(contract, result) {
    const search = result && result.data && result.data.gasSearch;
    if (!search) return result && result.data && result.data.message || "";
    const home = systemName(search.originSystemID);
    const where = search.surveyUntilMs > 0
      ? `scanning ${search.targetName} first`
      : `flying to ${search.targetName} to scan`;
    return `Searching for gas from ${home}, ${search.total} system${search.total === 1 ? "" : "s"} within ${search.maxJumps} jumps; ${where}.`;
  }

  // Starts a search for a gas crew whose plain mine order was just saved.
  // `fromSystemID` (a move-on) counts that system as searched already.
  function start(contract, nowMs = now(), startOptions = {}) {
    const home = contracts.resolveHomeSystemID(contract);
    if (!home) return { success: false, errorMsg: "INDUSTRIAL_HIRELING_GAS_SEARCH_NO_HOME" };
    const area = areaOf(home, contract.crewTypeID);
    const search = {
      originSystemID: home,
      maxJumps,
      visited: [],
      total: area.length,
      targetSystemID: 0,
      targetName: null,
      surveyUntilMs: 0,
      leftSiteID: toPositiveInt(startOptions.leftSiteID, 0),
      startedAtMs: Math.trunc(Number(nowMs) || 0),
    };
    const fromSystemID = toPositiveInt(startOptions.fromSystemID, 0);
    if (fromSystemID && area.some((entry) => entry.systemID === fromSystemID)) {
      search.visited.push(fromSystemID);
    }
    if (area.length === 0) {
      return standByAtHome(contract, search, nowMs,
        `no system within ${maxJumps} jumps of ${systemName(home)} is one this crew may work`);
    }
    const result = advance(contract, search, nowMs);
    if (result && result.success === true) result.data.message = describeStart(contract, result);
    return result;
  }

  // One step of a search in progress: survey on arrival, then take a site or
  // fly on. Returns what happened: "travelling", "surveying", "found",
  // "next", "standby", or null when the contract is not searching.
  function step(contract, nowMs = now()) {
    const search = contract && contract.gasSearch;
    if (!search || String(contract.state || "") !== "active" || contract.order !== "support_mining" ||
        toPositiveInt(contract.assignedSiteID, 0) > 0) {
      return null;
    }
    if (inTransit(contract)) return "travelling";
    const here = currentSystemOf(contract);
    const target = toPositiveInt(search.targetSystemID, 0);
    if (!target) {
      advance(contract, search, nowMs);
      return "next";
    }
    if (here !== target) {
      // Not where the search meant it to be (a route that ended early): go again.
      const went = goTo(contract, search, { systemID: target }, nowMs);
      if (!went) advance(contract, { ...search, visited: [...(search.visited || []), target] }, nowMs);
      return "next";
    }
    if (!(Number(search.surveyUntilMs) > 0)) {
      save(contract, { ...search, surveyUntilMs: nowMs + surveyMs }, nowMs);
      return "surveying";
    }
    if (nowMs < Number(search.surveyUntilMs)) return "surveying";
    wakeSystem(target, nowMs);
    const free = freeSitesIn(target, contract, search.leftSiteID ? [search.leftSiteID] : [], nowMs);
    if (free === null) return "surveying"; // unreadable now; look again next pass
    for (const siteID of free) {
      const ordered = contracts.issueOrder({
        ...owner(contract),
        order: "support_mining",
        assignedSiteID: siteID,
        assignedSystemID: target,
      }, nowMs);
      if (ordered && ordered.success === true) {
        if (typeof deps.onSiteFound === "function") deps.onSiteFound(ordered.data, siteID);
        return "found";
      }
      log(`gas search site refused contract=${contract.contractID} site=${siteID} error=${ordered && ordered.errorMsg}`);
    }
    const visited = [...(search.visited || [])];
    if (!visited.includes(target)) visited.push(target);
    const result = advance(contract, { ...search, visited }, nowMs);
    return result && result.data && result.data.standby ? "standby" : "next";
  }

  // The crew's gas site ran out, expired or went: another free one in this
  // system, else search again from here, never back to the site it left.
  function moveOn(contract, leftSiteID, nowMs = now()) {
    const systemID = toPositiveInt(contract.assignedSystemID, 0);
    const free = freeSitesIn(systemID, contract, [leftSiteID], nowMs) || [];
    for (const siteID of free) {
      const ordered = contracts.issueOrder({
        ...owner(contract),
        order: "support_mining",
        assignedSiteID: siteID,
        assignedSystemID: systemID,
      }, nowMs);
      if (ordered && ordered.success === true) {
        if (typeof deps.onSiteFound === "function") deps.onSiteFound(ordered.data, siteID);
        return { success: true, data: { contract: ordered.data, siteID } };
      }
    }
    // A plain mine order clears the dead site and starts a fresh search.
    const ordered = contracts.issueOrder({
      ...owner(contract),
      order: "support_mining",
      assignedSiteID: 0,
    }, nowMs);
    if (!ordered || ordered.success !== true) return ordered;
    return start(ordered.data, nowMs, { fromSystemID: systemID, leftSiteID });
  }

  // For /hireling status and LU Command.
  function describe(contract, nowMs = now()) {
    const view = describeGasSearchState(contract, nowMs);
    if (view && !view.targetName && view.targetSystemID) view.targetName = systemName(view.targetSystemID);
    return view;
  }

  return Object.freeze({ start, step, moveOn, describe, areaOf, chooseNext });
}

// What a contract's search is doing, from the contract alone: at its target
// (scanning while its survey runs, with the seconds left by the server's
// clock), otherwise flying there. Null with no search, and for a contract that
// is not an active, siteless mine order (a paused or ended one keeps the field).
function describeGasSearchState(contract, nowMs = Date.now()) {
  const search = contract && contract.gasSearch;
  if (!search || typeof search !== "object") return null;
  if (String(contract.state || "") !== "active" || contract.order !== "support_mining" ||
      toPositiveInt(contract.assignedSiteID, 0) > 0) {
    return null;
  }
  const navigation = contract.navigation || {};
  const here = toPositiveInt(navigation.currentSystemID, toPositiveInt(contract.currentSystemID, 0));
  const travelling = String(navigation.phase || "") === "in_transit";
  const target = toPositiveInt(search.targetSystemID, 0);
  const atTarget = Boolean(target && !travelling && here === target);
  const scanning = Boolean(atTarget && Number(search.surveyUntilMs) > Number(nowMs));
  return {
    atTarget,
    scanning,
    scanUntilMs: scanning ? Number(search.surveyUntilMs) : 0,
    scanSecondsLeft: scanning ? Math.max(1, Math.ceil((Number(search.surveyUntilMs) - Number(nowMs)) / 1_000)) : 0,
    targetSystemID: target,
    targetName: search.targetName || null,
    searched: Array.isArray(search.visited) ? search.visited.length : 0,
    total: toPositiveInt(search.total, 0),
    originSystemID: toPositiveInt(search.originSystemID, 0),
  };
}

// "searching: scanning X, Ns left · n of N searched" and the like, for status.
function formatGasSearchStatus(view, nowMs = Date.now()) {
  if (!view) return null;
  const count = `${view.searched} of ${view.total} searched`;
  if (view.scanning) {
    const seconds = Math.max(1, Math.ceil((view.scanUntilMs - Number(nowMs)) / 1_000));
    return `searching: scanning ${view.targetName}, ${seconds}s left · ${count}`;
  }
  // Arrived, the survey about to start or just ended (the next pass decides).
  if (view.atTarget) return `searching: scanning ${view.targetName} · ${count}`;
  if (view.targetName) return `searching: flying to ${view.targetName} to scan · ${count}`;
  return `searching · ${count}`;
}

module.exports = {
  DEFAULT_MAX_JUMPS,
  DEFAULT_SURVEY_MS,
  createGasSearch,
  describeGasSearchState,
  formatGasSearchStatus,
};
