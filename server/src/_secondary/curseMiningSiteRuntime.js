"use strict";
// Thin native adapter for curseMiningSites.js: the same contract as pirateHomeDepositRuntime.js
// (shared, active, public anomaly instances created by a stable site key, finite quantities in the
// ordinary mining store), minus the home deposits' safe-from-NPC exemption.
const curse = require("./curseMiningSites");
const api = require("../modApi");

// Ore families come from the existing catalogue (lowsecResourcePolicy.FAMILIES: base, II-Grade,
// III-Grade ...) and are checked by item name and group against the item registry.
function familyResolver(engine = api) {
  const families = engine.lowsecResourcePolicy.FAMILIES, cache = new Map();
  return name => {
    if (cache.has(name)) return cache.get(name);
    const entry = families[name];
    if (!entry) throw Error(`CURSE_ORE_FAMILY_UNKNOWN:${name}`);
    const typeIDs = entry.typeIDs.slice(0, 3), volumes = typeIDs.map((typeID, grade) => {
      const item = engine.itemTypeRegistry.resolveItemByTypeID(typeID);
      if (!item || !(Number(item.volume) > 0)) throw Error(`CURSE_ORE_UNAVAILABLE:${name}:${typeID}`);
      if (grade === 0) {
        const byName = engine.itemTypeRegistry.resolveItemByName(name);
        if (!byName?.success || Number(byName.match.typeID) !== typeID) throw Error(`CURSE_ORE_NAME_MISMATCH:${name}`);
      }
      return Number(item.volume);
    });
    const resolved = { typeIDs, volumes };
    cache.set(name, resolved);
    return resolved;
  };
}

function getTemplate(templateID, engine = api) {
  return curse.template(templateID, familyResolver(engine));
}

function createRuntime(d) {
  const engine = d.api || api;
  const dungeon = () => engine.dungeonRuntime;
  const resolve = familyResolver(engine);
  const typesByTemplate = new Map();
  const typesOf = templateID => {
    if (!typesByTemplate.has(templateID)) typesByTemplate.set(templateID,
      new Set(getTemplate(templateID, engine).populationHints.miningRocks.map(rock => rock.oreTypeID)));
    return typesByTemplate.get(templateID);
  };
  return curse.createCurseMiningSites({
    state: d.state, checkpoint: d.checkpoint, markMeta: d.markMeta,
    profile: d.profile, // measure only: names the engine calls of a pass in the tick profile
    log: d.curseLog || (line => require("../utils/logger").warn(line)), // a failed refill and its backoff
    // The saved world seed derives from the world's creation time: stable for one world, different
    // between worlds, and fixed in tests that use a fixed clock.
    newSeed: d.newSeed || (() => {
      let h = 0x811c9dc5;
      for (const ch of `curse-ore-seed|${d.state()?.createdAtMs || Date.now()}`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193); }
      return (h >>> 0) % 2147483647 || 1;
    }),
    systems: () => engine.worldData.getSolarSystems()
      .filter(system => Number(system.regionID) === curse.CURSE_REGION_ID)
      .map(system => Number(system.solarSystemID)).sort((a, b) => a - b),
    hasType: (row, typeID) => typesOf(row.templateID).has(Number(typeID)),
    find: siteKey => dungeon().findInstanceBySiteKey(siteKey, { full: true }),
    create(row, nowMs) {
      const placement = engine.dungeonUniverseRuntime.buildUniverseSitePlacement(
        row.systemID, "ore", row.index, row.generation);
      return dungeon().createInstance({ templateID: row.templateID, solarSystemID: row.systemID,
        siteKey: row.siteKey, lifecycleState: "active", instanceScope: "shared", nowMs, expiresAtMs: 0,
        position: { ...placement.position },
        // universeSeeded makes the rocks shared finite world ore (players and AI miners read the same
        // rows); luOwnedSite keeps the universe reconcile from replanning or deleting the instance.
        runtimeFlags: { universeSeeded: true, universePersistent: false, luOwnedSite: true },
        spawnState: { siteID: curse.siteIDFor(row), spawnFamilyKey: "curse_home_ore", rotationIndex: row.generation },
        metadata: { siteID: curse.siteIDFor(row), providerID: "sceneAnomalySite", spawnFamilyKey: "curse_home_ore",
          label: "Mixed Ore Deposit", curseSlotID: row.slotID, generation: row.generation },
      });
    },
    site: (systemID, instanceID) => engine.dungeonUniverseSiteService
      .listLowsecMiningSites(systemID, { includeOre: true }).find(row => row.instanceID === instanceID),
    seed: (systemID, site) => engine.lowsecAnomalyResources.seed(systemID, site),
    remaining: systemID => engine.miningRuntimeState.readPersistedSystemEntities(systemID),
    complete: (instanceID, nowMs, reason = "depleted") => dungeon().setLifecycleState(instanceID, "completed",
      { nowMs, completedAtMs: nowMs, expiresAtMs: 0, lifecycleReason: reason }),
    resolve,
  });
}

module.exports = { getTemplate, createRuntime, familyResolver };
