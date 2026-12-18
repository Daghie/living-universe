"use strict";

// LU Monitor's Atlas list of ice and gas sites (#259 testing request): which
// sites exist, where, and where the next ones will appear, so a tester can fly
// to a known site instead of visiting systems until one spawns.
//
// Read-only and world-wide from indexes the server already keeps: the dungeon
// family index for live sites, the gas rotation groups for slots nobody has
// visited yet, and the static ice authority for which systems host ice. It
// never seeds, materializes or wakes a site. Curse ore sites (Mining's ask) come
// from the LU slot ledger in state.curseMiningSites, one row per system.

const TERMINAL = new Set(["completed", "failed", "despawned"]);
const positive = value => Math.max(0, Math.trunc(Number(value) || 0));
const { EXPIRY_MS: CURSE_RENEW_MS } = require("./curseMiningSites");

function buildResourceSites({ gasSites = [], gasGroups = [], iceRows = [], iceInstances = [], curseSlots = [],
  systemName = () => null, nowMs = Date.now() } = {}) {
  const name = id => systemName(id) || `System ${id}`;
  const bandOf = new Map();
  for (const group of gasGroups) for (const id of group.members || []) bandOf.set(positive(id), group.band);
  const gas = gasSites.map(site => {
    const clouds = site.clouds || [];
    return { kind: "gas", systemID: positive(site.systemID), systemName: name(site.systemID),
      band: bandOf.get(positive(site.systemID)) || site.valueBand || null, instanceID: site.instanceID,
      siteName: site.name || null, types: [...new Set(clouds.map(cloud => cloud.name).filter(Boolean))],
      remaining: clouds.reduce((sum, cloud) => sum + positive(cloud.remainingQuantity), 0),
      original: clouds.reduce((sum, cloud) => sum + positive(cloud.originalQuantity), 0),
      defended: site.defendersPresent === true, state: site.lifecycleState || "unknown",
      expiresAtMs: positive(site.expiresAtMs) || null, respawnAtMs: positive(site.respawnAtMs) || null };
  });
  // A group with no site anywhere has not been visited: its site appears when
  // a ship first enters the lowest-ID member.
  for (const group of gasGroups) {
    if ((group.hostSystemIDs || []).length || !(group.members || []).length) continue;
    const systemID = positive(group.members[0]);
    gas.push({ kind: "gas", systemID, systemName: name(systemID), band: group.band || null, instanceID: null,
      siteName: null, types: [], remaining: null, original: null, defended: null, state: "not_spawned",
      expiresAtMs: null, respawnAtMs: null });
  }
  const liveIce = new Map();
  for (const instance of iceInstances) {
    if (TERMINAL.has(instance.lifecycleState)) continue;
    const expiresAtMs = positive(instance.timers?.expiresAtMs || instance.expiresAtMs);
    if (expiresAtMs && expiresAtMs <= nowMs) continue;
    const systemID = positive(instance.solarSystemID);
    const row = liveIce.get(systemID) || { count: 0, expiresAtMs: 0 };
    row.count++;
    if (expiresAtMs && (!row.expiresAtMs || expiresAtMs < row.expiresAtMs)) row.expiresAtMs = expiresAtMs;
    liveIce.set(systemID, row);
  }
  const ice = iceRows.map(row => {
    const systemID = positive(row.solarSystemID), live = liveIce.get(systemID);
    return { kind: "ice", systemID, systemName: row.solarSystemName || name(systemID), band: row.securityBand || null,
      siteName: null, types: [...(row.iceTypeNames || [])],
      slots: positive(row.slotCount), active: live?.count || 0, state: live ? "active" : "not_spawned",
      nextExpiresAtMs: live?.expiresAtMs || null };
  });
  // A slot is live while its site has ore and is not mined out; every slot that
  // has been mined is replaced 24 real hours after it was first mined.
  const curseBySystem = new Map();
  for (const slot of curseSlots) {
    const systemID = positive(slot.systemID);
    if (!systemID) continue;
    const row = curseBySystem.get(systemID) || { kind: "curse", systemID, systemName: name(systemID), band: "Curse",
      siteName: null, types: [], sites: 0, live: 0, minedOut: 0, remaining: 0, original: 0, nextRenewAtMs: null };
    row.sites++;
    const minedOut = slot.depletedAtOnlineMs !== null && slot.depletedAtOnlineMs !== undefined;
    if (minedOut) row.minedOut++;
    else if (slot.instanceID && positive(slot.remainingQuantity) > 0) {
      row.live++;
      row.remaining += positive(slot.remainingQuantity);
      row.original += positive(slot.originalQuantity);
    }
    if (slot.firstMinedAt !== null && slot.firstMinedAt !== undefined) {
      const renewAtMs = positive(slot.firstMinedAt) + CURSE_RENEW_MS;
      if (!row.nextRenewAtMs || renewAtMs < row.nextRenewAtMs) row.nextRenewAtMs = renewAtMs;
    }
    curseBySystem.set(systemID, row);
  }
  const curse = [...curseBySystem.values()].map(row => ({ ...row,
    state: row.live ? "active" : row.minedOut ? "renewing" : "not_spawned" }));
  const sort = (a, b) => String(a.band).localeCompare(String(b.band)) || a.systemID - b.systemID;
  gas.sort(sort); ice.sort(sort); curse.sort(sort);
  return { gas, ice, curse, counts: {
    curseSystems: curse.length, curseSites: curse.reduce((sum, row) => sum + row.sites, 0),
    curseSitesLive: curse.reduce((sum, row) => sum + row.live, 0),
    gasLive: gas.filter(row => row.state !== "not_spawned" && !TERMINAL.has(row.state)).length,
    gasRespawning: gas.filter(row => TERMINAL.has(row.state)).length,
    gasNotSpawned: gas.filter(row => row.state === "not_spawned").length,
    iceSystems: ice.length, iceSystemsActive: ice.filter(row => row.active > 0).length } };
}

module.exports = { buildResourceSites };
