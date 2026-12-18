"use strict";

const REGION_ID = 10000070;
const TEMPLATE_ID = "evejs:observatory-flashpoint";
const SITE_COUNT = 3;
const SITE_ID_BASE = 8_500_000_000_000;
let reconciling = false;
let nextMaintenanceAtMs = 0;

function isTerminal(instance) {
  return ["completed", "failed", "despawned"].includes(instance.lifecycleState) ||
    ["completed", "failed"].includes(instance.spawnState?.observatoryFlashpoint?.phase);
}

function isPochven(systemID) {
  return Number(require("../../space/worldData").getSolarSystemByID(systemID)?.regionID) === REGION_ID;
}

// Three region-wide slots, independent of scene occupancy or per-system cosmic
// site counts. Births and their generations are persisted before publication.
function reconcile(options = {}) {
  if (reconciling) return { created: [], skipped: true };
  reconciling = true;
  try {
    const dungeon = require("../dungeon/dungeonRuntime");
    const world = require("../../space/worldData");
    const nowMs = options.nowMs ?? Date.now();
    const systems = world.getSolarSystems().filter(system => Number(system.regionID) === REGION_ID)
      .map(system => Number(system.solarSystemID ?? system.itemID)).filter(id => id > 0).sort((a, b) => a - b);
    if (systems.length === 0) return { created: [] };
    let instances = dungeon.listInstancesByFamily("observatory_flashpoint", { full: true });
    // The failure clock keeps running while an empty solar system is asleep.
    for (const instance of instances) {
      const state = instance.spawnState?.observatoryFlashpoint;
      if (isTerminal(instance) || !state?.failureAtMs || state.failureAtMs > nowMs) continue;
      dungeon.mergeSpawnState(instance.instanceID, { observatoryFlashpoint: {
        ...state, phase: "failed", failedAtMs: state.failureAtMs,
      } }, { nowMs, durable: true });
      dungeon.setLifecycleState(instance.instanceID, "failed", { nowMs, durable: true });
    }
    const expiredHistory = instances.filter(instance => isTerminal(instance) &&
      nowMs >= Number(instance.spawnState?.observatoryFlashpoint?.completedAtMs ||
        instance.spawnState?.observatoryFlashpoint?.failedAtMs || instance.timers?.lastUpdatedAtMs || nowMs) + 7200000);
    if (expiredHistory.length) dungeon.purgeInstances(expiredHistory.map(instance => instance.instanceID),
      { source: "observatory-flashpoint-loot-expired" });
    instances = dungeon.listInstancesByFamily("observatory_flashpoint", { full: true });
    const active = instances.filter(instance => instance.templateID === TEMPLATE_ID && !isTerminal(instance));
    const created = [];
    const random = options.rng || require("../../common/random").random;
    for (let slot = 0; slot < SITE_COUNT; slot += 1) {
      if (active.some(instance => instance.metadata?.flashpointPlacement?.slot === slot)) continue;
      if (active.length >= SITE_COUNT) break;
      const history = instances.filter(instance => instance.metadata?.flashpointPlacement?.slot === slot)
        .sort((a, b) => b.instanceID - a.instanceID);
      const generation = Number(history[0]?.metadata?.flashpointPlacement?.generation || 0) + 1;
      const excluded = new Set(active.map(instance => instance.solarSystemID));
      if (history[0]) excluded.add(history[0].solarSystemID);
      if (options.excludeSystemID) excluded.add(Number(options.excludeSystemID));
      const choices = systems.filter(systemID => !excluded.has(systemID));
      const eligible = choices.length ? choices : systems.filter(systemID => !active.some(i => i.solarSystemID === systemID));
      if (!eligible.length) break;
      const solarSystemID = eligible[Math.min(eligible.length - 1, Math.max(0, Math.floor(Number(random()) * eligible.length)))];
      const birthID = dungeon.peekNextInstanceID();
      const siteID = SITE_ID_BASE + birthID;
      const seed = `observatory-flashpoint:${slot}:${generation}:${solarSystemID}:${birthID}`;
      const placement = require("../exploration/signatures/signaturePlacement")
        .buildAnchorRelativeSignaturePlacement([], seed);
      const empire = require("./flashpointCatalog").chooseEmpire(solarSystemID, random);
      const instance = dungeon.createInstance({
        templateID: TEMPLATE_ID, solarSystemID, nowMs, durable: true,
        siteKey: seed, lifecycleState: "active", siteFamily: "observatory_flashpoint",
        siteKind: "anomaly", siteOrigin: "observatory_flashpoint", position: placement.position,
        runtimeFlags: { universeSeeded: true, universePersistent: true, observatoryFlashpoint: true },
        ownership: { visibilityScope: "public" },
        metadata: { siteID, label: "Observatory Flashpoint", empire,
          flashpointPlacement: { slot, generation, regionID: REGION_ID } },
      });
      active.push(instance);
      created.push(instance.instanceID);
    }
    const deadlines = active.map(instance => instance.spawnState?.observatoryFlashpoint?.failureAtMs)
      .filter(deadline => Number.isFinite(deadline) && deadline > nowMs);
    nextMaintenanceAtMs = Math.min(nowMs + 30000, ...deadlines);
    return { created, activeCount: active.length };
  } finally {
    reconciling = false;
  }
}

function maintain(nowMs = Date.now()) {
  return nowMs >= nextMaintenanceAtMs ? reconcile({ nowMs }) : null;
}

module.exports = { REGION_ID, TEMPLATE_ID, SITE_COUNT, isPochven, isTerminal, reconcile, maintain };
