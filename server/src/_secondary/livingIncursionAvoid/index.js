"use strict";

// AI traffic avoids Incursion systems (b26, owner 16 Nov 2026, spec SPEC-incursion-avoid-20261116):
// while an Incursion is live, its systems are blocked for every LU pilot (haulers, miners,
// patrols, escorts, pirates). The danger map reads this set as "red for everybody" (planRoute,
// pickMiningSystem, isRed): a detour when one exists, else wait docked and re-check; help calls and
// police already going to a player still go (planRoute exempt).
//
// Cost: one cached Set of system IDs, rebuilt ONLY when the Incursion lifecycle calls its listeners
// (create, phase, expiry, defeat: a few times per Incursion) and once at boot; never a table read on
// a tick. Each check is one Set lookup. The version bumps only when the set really changes, so a
// danger-aware route cache entry stays valid across a lifecycle call that changes nothing.
//
// Memory only (rebuilt from the lifecycle at boot). Switch: livingUniverseIncursionAvoidEnabled
// (on by default, owner rule 16 Nov: everybody avoids); read at each rebuild, so OFF = an empty set = no change.

function id(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Systems of every live (non-terminal) tale, grouped per tale. Not presentation-gated: a tale is
// avoided from the moment it exists, before its client projection is prepared (prepareProjection
// calls no listener, so a prepared-only read would miss a new Incursion until its next phase).
function liveTaleSystems(tales) {
  const out = [];
  for (const tale of Array.isArray(tales) ? tales : []) {
    if (!tale || tale.terminal) continue;
    const systems = [];
    for (const row of (tale.placement && tale.placement.systems) || []) {
      const systemID = id(row && row.solarSystemID);
      if (systemID) systems.push(systemID);
    }
    if (systems.length) out.push({ taleID: id(tale.taleID), constellationID: id(tale.placement.constellationID),
      stagingSystemID: id(tale.placement.stagingSolarSystemID), systems });
  }
  return out;
}

function createIncursionAvoid(d = {}) {
  const listTales = typeof d.listTales === "function" ? d.listTales : () => [];
  const enabled = typeof d.enabled === "function" ? d.enabled : () => false;
  const log = typeof d.log === "function" ? d.log : () => {};
  const warn = typeof d.warn === "function" ? d.warn : log;
  // Names the staging system in the log line; the constellation is named by its ID (no static name table).
  const systemName = typeof d.systemName === "function" ? d.systemName : () => "";
  let blocked = new Set();
  let byTale = new Map(); // taleID -> { constellationID, systems }
  let version = 0;
  const counters = { rebuilds: 0, changes: 0, rebuildErrors: 0 };

  function describe(entry) {
    let name = "";
    try { name = systemName(entry.stagingSystemID) || ""; } catch (_error) { name = ""; }
    return `constellation ${entry.constellationID || "unknown"}, staging ${name || entry.stagingSystemID || "unknown"}`;
  }

  // The one writer of the set. Returns true when the set changed.
  function rebuild() {
    counters.rebuilds += 1;
    let next = [];
    if (enabled()) {
      try {
        next = liveTaleSystems(listTales());
      } catch (error) {
        // Keep the last good set: a failed read must not open the Incursion systems to traffic.
        counters.rebuildErrors += 1;
        warn(`[LUIncursionAvoid] rebuild failed, keeping ${blocked.size} systems: ${error && error.message}`);
        return false;
      }
    }
    const nextByTale = new Map(next.map((entry) => [entry.taleID, entry]));
    const nextBlocked = new Set();
    for (const entry of next) for (const systemID of entry.systems) nextBlocked.add(systemID);
    let changed = nextBlocked.size !== blocked.size;
    if (!changed) for (const systemID of nextBlocked) if (!blocked.has(systemID)) { changed = true; break; }
    for (const [taleID, entry] of nextByTale) {
      if (!byTale.has(taleID)) log(`[LUIncursionAvoid] avoiding ${entry.systems.length} systems (${describe(entry)})`);
    }
    for (const [taleID, entry] of byTale) {
      if (!nextByTale.has(taleID)) log(`[LUIncursionAvoid] cleared ${entry.systems.length} systems (${describe(entry)})`);
    }
    byTale = nextByTale;
    if (!changed) return false;
    blocked = nextBlocked;
    version += 1;
    counters.changes += 1;
    return true;
  }

  return {
    // The danger map's blocked-source contract: has / version / ids / size.
    has: (systemID) => blocked.has(id(systemID)),
    version: () => version,
    ids: () => blocked.values(),
    size: () => blocked.size,
    rebuild,
    stats: () => ({ ...counters, systems: blocked.size, incursions: byTale.size, version }),
  };
}

let sharedAvoid = null;

function shared() {
  return sharedAvoid;
}

function setSharedForTests(avoid) {
  sharedAvoid = avoid || null;
}

function setShared(avoid) {
  sharedAvoid = avoid || null;
  return sharedAvoid;
}

// #510: true when a route enters a live Incursion system. The first system is where the pilot already is (leaving an
// Incursion system is allowed, as planRoute does); every later one is blocked. One Set lookup per system, and an empty
// set (switch off, no Incursion) answers false at once. For the picks that must skip a blocked target up front instead
// of waiting for journeys.assign to refuse it.
function routeEntersBlocked(systemIDs) {
  const avoid = sharedAvoid;
  if (!avoid || !Array.isArray(systemIDs) || systemIDs.length < 2 || avoid.size() === 0) return false;
  for (let i = 1; i < systemIDs.length; i += 1) if (avoid.has(systemIDs[i])) return true;
  return false;
}

module.exports = { createIncursionAvoid, liveTaleSystems, shared, setShared, setSharedForTests, routeEntersBlocked };
