"use strict";

// Owner, 14 October 2026 (#308). These provisional numbers live together so
// reviewing the daily allowance does not require changing the scheduler.
const POLICY = Object.freeze({
  intervalOnlineMs: 24 * 60 * 60 * 1000,
  copiesPerIssue: 2,
  runsPerCopy: 1,
  unusedCopyCap: 2,
  issueScope: "hull", // "faction": two TOTAL, oldest waiting hull first.
  materialEfficiency: 0,
  timeEfficiency: 0,
});
const FACTION_HULL_NAMES = Object.freeze([
  "Dramiel", "Cynabal", "Khizriel", "Machariel",
  "Worm", "Gila", "Alligator", "Rattlesnake",
  "Cruor", "Ashimmu", "Bhaalgorn",
  "Succubus", "Phantasm", "Nightmare",
  "Daredevil", "Vigilant", "Vindicator",
  "Raven Navy Issue", "Typhoon Fleet Issue", "Apocalypse Navy Issue", "Megathron Navy Issue",
]);
const positive = value => Math.max(0, Math.trunc(Number(value) || 0));

function createFactionShipBlueprintCopies({ hulls, factionIDs, factionOf, recipeFor,
  holdsOriginal, mayBuild, createAsset, checkpoint, changed = () => {}, policy = POLICY }) {
  let lastState = null, lastOnlineMs = null, lastUsageRevision = null;

  function review(state, { onlineMs, nowMs, usage, stations, workerIndex, requirements = [] }) {
    onlineMs = positive(onlineMs);
    const firstAfterLoad = lastState !== state;
    lastState = state;
    const usageRevision = `${usage?.state}:${usage?.revision}`;
    if (!firstAfterLoad && onlineMs === lastOnlineMs && !state.factionShipCopies?.pending &&
        state.factionShipCopies?.scope === policy.issueScope && usageRevision === lastUsageRevision) return { issued: 0 };
    lastOnlineMs = onlineMs;
    lastUsageRevision = usageRevision;
    state.factionShipCopies ||= { revision: 1, scope: policy.issueScope, lanes: {}, pending: null };
    const journal = state.factionShipCopies;

    // The receipt and assets share the existing economy transaction. On a
    // refused fence, only these new copies stay locked. Retry publishes that
    // same after-image; the rest of industry may continue normally.
    function fence(pending) {
      const copies = pending.assetIDs.map(id => {
        const copy = state.industryBlueprints[id];
        if (!copy || copy.factionShipCopyIssueID !== pending.issueID) throw Error("FACTION_SHIP_COPY_PENDING_ASSET_MISSING");
        return copy;
      });
      for (const copy of copies) copy.inUseByJobID = null;
      journal.pending = null;
      try {
        if (checkpoint(state, pending.assetIDs, nowMs) === false) throw Error("FACTION_SHIP_COPY_CHECKPOINT_REFUSED");
      } catch (error) {
        journal.pending = pending;
        for (const id of pending.assetIDs) state.industryBlueprints[id].inUseByJobID = pending.issueID;
        throw error;
      }
      return pending.assetIDs.length;
    }
    if (journal.pending) return { issued: fence(journal.pending), recovered: true };
    let clockChanged = firstAfterLoad && !Object.keys(journal.lanes).length;
    if (journal.scope !== policy.issueScope) {
      // A one-switch retune keeps copies and serials, then earns the new daily
      // budget from this point. It never grants a second allowance at cutover.
      journal.scope = policy.issueScope;
      for (const lane of Object.values(journal.lanes)) { lane.elapsedOnlineMs = 0; lane.onlineCursorMs = onlineMs; }
      clockChanged = true;
    }
    if (usage?.state !== "available") {
      for (const lane of Object.values(journal.lanes)) {
        if (lane.onlineCursorMs !== onlineMs) { lane.onlineCursorMs = onlineMs; clockChanged = true; }
      }
      if (clockChanged) changed(state, nowMs);
      return { issued: 0 };
    }

    // One pass over live blueprint rows, waiting orders and factories. No
    // per-hull world scan and no retained authorization or inventory snapshot.
    const unused = new Map(), originals = new Set(), bases = new Map(), waiting = new Map();
    for (const copy of Object.values(state.industryBlueprints || {})) {
      const factionID = Number(copy.factionID) || factionOf(copy.corporationID);
      const key = `${factionID}:${Number(copy.productTypeID)}`;
      if (copy.original === true) originals.add(key);
      else if (positive(copy.runsRemaining) > 0 && !String(copy.inUseByJobID || "").trim())
        unused.set(key, (unused.get(key) || 0) + 1);
    }
    for (const station of stations) {
      if (!workerIndex.hasWorker(station.stationID)) continue;
      const factionID = factionOf(station.corporationID);
      if (!bases.has(factionID)) bases.set(factionID, []);
      bases.get(factionID).push(station);
    }
    for (const row of requirements) {
      if (row.demandKind === "production_input" || !(Number(row.remainingQuantity) > 0)) continue;
      const key = `${factionOf(row.corporationID)}:${Number(row.typeID)}`;
      const prior = waiting.get(key);
      if (!prior || positive(row.demandCreatedAtMs) < positive(prior.demandCreatedAtMs) ||
          (row.demandCreatedAtMs === prior.demandCreatedAtMs && String(row.demandID) < String(prior.demandID))) waiting.set(key, row);
    }
    let issued = 0;
    const loadedLanes = new Set();
    for (const factionID of factionIDs) {
      const eligible = [];
      for (const good of hulls()) {
        const key = `${factionID}:${good.typeID}`;
        if (!usage.has(factionID, good.typeID) || originals.has(key) || holdsOriginal(factionID, good)) continue;
        const choices = (bases.get(factionID) || []).filter(base => mayBuild(base, good));
        const request = waiting.get(key);
        choices.sort((a, b) => Number(b.stationID === Number(request?.preferredProducerStationID)) -
          Number(a.stationID === Number(request?.preferredProducerStationID)) || Number(a.stationID) - Number(b.stationID) ||
          Number(a.corporationID) - Number(b.corporationID));
        const station = choices[0];
        const recipe = station && recipeFor(good, station.corporationID);
        if (!recipe || recipe.permanentAccess || recipe.finiteRuns !== true || recipe.exoticBlocked) continue;
        eligible.push({ good, station, recipe, key, request, unused: unused.get(key) || 0 });
      }
      eligible.sort((a, b) => (positive(a.request?.demandCreatedAtMs) || Number.MAX_SAFE_INTEGER) -
        (positive(b.request?.demandCreatedAtMs) || Number.MAX_SAFE_INTEGER) || a.good.typeID - b.good.typeID);
      const groups = policy.issueScope === "faction" ? [eligible] : eligible.map(row => [row]);
      for (const group of groups) {
        if (!group.length) continue;
        const laneID = policy.issueScope === "faction" ? String(factionID) : group[0].key;
        loadedLanes.add(laneID);
        let lane = journal.lanes[laneID];
        if (!lane) {
          lane = journal.lanes[laneID] = { factionID, productTypeID: policy.issueScope === "faction" ? 0 : group[0].good.typeID,
            elapsedOnlineMs: 0, onlineCursorMs: onlineMs, serial: 0, copiesIssued: 0 };
          clockChanged = true;
          continue;
        }
        const elapsed = Math.max(0, onlineMs - positive(lane.onlineCursorMs));
        lane.elapsedOnlineMs = Math.min(policy.intervalOnlineMs, positive(lane.elapsedOnlineMs) + elapsed);
        lane.onlineCursorMs = onlineMs;
        clockChanged ||= elapsed > 0;
        if (lane.elapsedOnlineMs < policy.intervalOnlineMs) continue;
        // At most one day's allowance per load/review, discarding excess time.
        // Full shelves discard that day's potential instead of banking a flood.
        lane.elapsedOnlineMs = 0;
        lane.serial = positive(lane.serial) + 1;
        clockChanged = true;
        const issueID = `faction-ship-copy:${laneID}:${lane.serial}`;
        const assetIDs = [];
        let left = policy.copiesPerIssue;
        for (const entry of group) {
          const count = Math.max(0, Math.min(left, policy.unusedCopyCap - entry.unused));
          for (let n = 0; n < count; n++) {
            const copy = createAsset(state, { corporationID: entry.station.corporationID,
              stationID: entry.station.stationID, systemID: entry.station.systemID,
              blueprintTypeID: entry.recipe.blueprintTypeID, blueprintName: `${entry.good.name} Blueprint Copy`,
              productTypeID: entry.good.typeID, productTypeName: entry.good.name, original: false,
              runsRemaining: policy.runsPerCopy, materialEfficiency: policy.materialEfficiency,
              timeEfficiency: policy.timeEfficiency }, nowMs);
            copy.factionID = factionID;
            copy.factionShipCopyIssueID = issueID;
            assetIDs.push(copy.blueprintAssetID);
          }
          left -= count;
          if (!left) break;
        }
        lane.copiesIssued = positive(lane.copiesIssued) + assetIDs.length;
        lane.lastIssueAtMs = nowMs;
        lane.lastIssueOnlineMs = onlineMs;
        const pending = { issueID, assetIDs };
        // No asynchronous work occurs between preparing this image and its fence.
        if (assetIDs.length) {
          issued += fence(pending);
          clockChanged = false;
        }
      }
    }
    // An unused hull or absent factory earns no backlog. Preserve its partial
    // active time and serial, without giving it the intervening inactive hours.
    for (const [id, lane] of Object.entries(journal.lanes)) {
      if (!loadedLanes.has(id) && lane.onlineCursorMs !== onlineMs) { lane.onlineCursorMs = onlineMs; clockChanged = true; }
    }
    // Ordinary world saves own clock progress; only an actual issuance adds a
    // synchronous fence. A new clock must not flush the economy every pulse.
    if (clockChanged) changed(state, nowMs);
    return { issued };
  }
  return { review };
}

module.exports = { POLICY, FACTION_HULL_NAMES, createFactionShipBlueprintCopies };
