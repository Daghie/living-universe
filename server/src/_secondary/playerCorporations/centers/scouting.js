"use strict";

// Operation centers (step 10): what explorers saw in the systems of their base
// areas. exploreWork records, per window and system, the sites by kind and the
// ore types on the belts. The proposals (lib/centers/proposals) read it.
// Saved per corp in the planning table at /scouting/<corpID> =
// { [systemID]: { atMs, sites: { data, relic, combat, gas }, ore: [typeID] } }.
// Entries older than 7 days are dropped; at most 200 systems are kept (the
// oldest go first). Rats are not recorded: they follow from security (ratBand).

const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_SYSTEMS = 200;

const toId = (value) => Math.trunc(Number(value)) || 0;
const count = (value) => Math.max(0, Math.trunc(Number(value)) || 0);

// What belt rats pay by shown security (eve.js space/npc/beltRatRuntime.js
// SECURITY_PROFILES; docs/plans/operation-centers.md has the table).
// -> { text, minBounty, maxBounty }. Bounties are ISK per rat.
function ratBand(shownSecurity) {
  const value = Math.round(Number(shownSecurity) * 10);
  if (Number.isNaN(value)) return { text: "unknown", minBounty: 0, maxBounty: 0 };
  if (value >= 10) return { text: "no belt rats", minBounty: 0, maxBounty: 0 };
  if (value >= 5) return { text: "4,000-13,000 ISK a rat", minBounty: 4000, maxBounty: 13000 };
  if (value >= 1) return { text: "10,000-117,500 ISK a rat", minBounty: 10000, maxBounty: 117500 };
  return { text: "24,000-225,000 ISK a rat and more", minBounty: 24000, maxBounty: 225000 };
}

function createScouting(deps = {}) {
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const cache = new Map();
  // Records read while the row was unreadable: never written back, so a read
  // error cannot wipe the saved systems.
  const unreadable = new WeakSet();

  function clean(map) {
    const out = {};
    for (const [key, entry] of Object.entries(map && typeof map === "object" ? map : {})) {
      const systemID = toId(key);
      const atMs = Number(entry && entry.atMs) || 0;
      if (!systemID || !atMs) continue;
      const sites = (entry && entry.sites) || {};
      out[systemID] = {
        atMs,
        sites: { data: count(sites.data), relic: count(sites.relic), combat: count(sites.combat), gas: count(sites.gas) },
        ore: [...new Set((Array.isArray(entry.ore) ? entry.ore : []).map(toId).filter(Boolean))],
      };
    }
    return out;
  }

  function load(corpID) {
    if (cache.has(corpID)) return cache.get(corpID);
    let value = {};
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/scouting/${corpID}`);
        if (result && result.success && result.data) value = clean(result.data);
      } catch (error) {
        if (log) log.warn(`[scouting] record unreadable corp=${corpID}: ${error.message}`);
        unreadable.add(value);
        return value;
      }
    }
    cache.set(corpID, value);
    return value;
  }

  function prune(value) {
    const cutoff = now() - MAX_AGE_MS;
    for (const key of Object.keys(value)) if (value[key].atMs < cutoff) delete value[key];
    const keys = Object.keys(value).sort((a, b) => value[b].atMs - value[a].atMs || Number(a) - Number(b));
    for (const key of keys.slice(MAX_SYSTEMS)) delete value[key];
  }

  // { corporationID, systemID, atMs, sites: { data, relic, combat, gas }, ore: [typeID] }
  function record(entry = {}) {
    const corpID = toId(entry.corporationID);
    const systemID = toId(entry.systemID);
    if (!corpID || !systemID) return false;
    const value = load(corpID);
    const incoming = clean({ [systemID]: { atMs: Number(entry.atMs) || now(), sites: entry.sites, ore: entry.ore } });
    if (!incoming[systemID] || unreadable.has(value)) return false;
    value[systemID] = incoming[systemID];
    prune(value);
    cache.set(corpID, value);
    if (repo) {
      try {
        repo.write(table, `/scouting/${corpID}`, value);
      } catch (error) {
        if (log) log.warn(`[scouting] corp ${corpID} not saved: ${error.message}`);
      }
    }
    return true;
  }

  // { [systemID]: entry }, expired entries dropped. A copy.
  function read(corporationID) {
    const value = load(toId(corporationID));
    prune(value);
    return JSON.parse(JSON.stringify(value));
  }

  // The entries no older than maxAgeMs (default 7 days).
  function fresh(corporationID, maxAgeMs = MAX_AGE_MS) {
    const cutoff = now() - maxAgeMs;
    const out = {};
    for (const [key, entry] of Object.entries(read(corporationID))) if (entry.atMs >= cutoff) out[key] = entry;
    return out;
  }

  return Object.freeze({ record, read, fresh });
}

module.exports = { createScouting, ratBand, MAX_AGE_MS, MAX_SYSTEMS };
