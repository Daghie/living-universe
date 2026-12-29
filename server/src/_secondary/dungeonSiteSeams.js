"use strict";

// Everything Living Universe adds to stock's site service (dungeonUniverseSiteService.js): the ore, gas and
// combat views its AI pilots read, the kept rosters of corporation combat, and the LU mission extras.
// Stock calls install() once and passes its own helpers; no stock logic is copied here.

const corpCombatReceipts = require("../services/dungeon/corpCombatReceipts");

let p = null; // the site service's own helpers, set by install()
const dungeonRuntime = () => p.dungeonRuntime;
const active = (id) => dungeonRuntime().getInstanceReadOnly(id);

// A corp-op hull works IN an ore site (it carries the site's scope tags) but is not site content. A site
// cleanup must never remove it: that deleted the hull and the ore in its hold.
function isCorpOpHull(row) {
  return Boolean(row && (row.corpIssuedMiningHull || String(row.operatorKind || "").trim() === "player_corp_op"));
}

function keepCorpOpHulls(entityIDs, readNativeEntity) {
  for (const id of [...entityIDs]) {
    if (Number(id) > 0 && isCorpOpHull(readNativeEntity(Number(id)))) entityIDs.delete(id);
  }
  return entityIDs;
}

// Ordinary ore anomalies are shared finite world ore: players and AI miners read the same saved rocks.
function sharedOreFields(instance, siteID) {
  const shared = (instance.siteFamily === "ore" && instance.runtimeFlags?.universeSeeded === true &&
    instance.runtimeFlags?.missionRuntime !== true) || String(instance.templateID || "").startsWith("living-universe:moon-ore:");
  return {
    ...(shared ? { lowsecPersistentMiningRock: true, fieldStyleID: "lowsec-anomaly", beltID: siteID } : {}),
    ...(require("./gasSiteCatalog").isAmbientGas(instance) ? { gasPersistentSource: true } : {}),
  };
}

// LU Beacon Race: a plan with `maxAlive` waits while it would put more than that many ships in its room.
// Its trigger stays due, so a later tick spawns it once the pilot has thinned the field.
function heldByRoomCeiling(scene, instance, hints, plans, plan) {
  if (!plan.maxAlive || Number(p.getEncounterStateByKey(instance, plan.key)?.spawnedAtMs) > 0) return false;
  const roomKey = p.resolveEncounterRoomKey(instance, hints, plan);
  const current = active(instance.instanceID) || instance;
  let alive = 0;
  for (const other of plans) {
    const state = p.getEncounterStateByKey(current, other.key);
    if (!(Number(state?.spawnedAtMs) > 0) || p.resolveEncounterRoomKey(instance, hints, other) !== roomKey) continue;
    alive += p.listAliveEncounterEntityIDs(scene, state, other).length;
  }
  return alive > 0 && alive + plan.amount > plan.maxAlive;
}

// LU missions passive-until-close: which ordinal group of its wave each spawned ship belongs to.
function spawnedGroups(previous, spawned, entries) {
  const groups = { ...(previous || {}) };
  const byKey = new Map((entries || []).filter(entry => Number.isInteger(entry?.groupIndex)).map(entry => [entry.key, entry.groupIndex]));
  if (byKey.size) for (const { entity } of spawned) {
    if (Number(entity?.itemID) > 0 && byKey.has(entity.dungeonSpawnEntryKey)) groups[entity.itemID] = byKey.get(entity.dungeonSpawnEntryKey);
  }
  return groups;
}

// A kept roster names the exact pilot and owner of each ship.
function rosterSpawn(actor) {
  return actor?.profileID ? { profileID: actor.profileID, profileQuery: undefined, ownerIDOverride: actor.ownerID } : {};
}

// The health of a kept roster in one save. null = no kept roster here: stock saves its actors one by one.
function persistRoster(scene, instance, activeRole, npcService) {
  if (!instance.spawnState?.corpCombatRoster || typeof npcService.persistRequiredDungeonActors !== "function") return null;
  const actors = [...scene.getDynamicEntities()].filter(entity => entity.dungeonSiteInstanceID === instance.instanceID &&
    entity.dungeonSiteContentRole === activeRole &&
    !instance.spawnState.requiredActorRetirements?.[entity.dungeonSiteContentKey]);
  return !actors.length || npcService.persistRequiredDungeonActors(actors).success === true;
}

// A ship whose death already paid out is settled from its receipt and never born again.
function settleIssuedDeath(scene, record) {
  if (record.nativeDeathWreck?.wreck?.issuedVictory?.retainedActor !== true) return false;
  const settled = require("../space/npc/nativeNpcDeathWrecks").settle(scene, record);
  if (!settled.success) throw new Error(settled.errorMsg || "REQUIRED_ACTOR_DEATH_PENDING");
  return true;
}

function tickPassiveWake(scene, instance, template, hints, nowMs) {
  try { require("./luMissions/passiveWake").tickSite(scene, instance, template, hints, nowMs); }
  catch (error) { p.log.warn(`[universe-sites] LU passive wake deferred: ${error.message}`); }
}

// ---- Corporation combat: a roster kept from birth ----

function unbornRetirementKeys(instance) {
  return instance?.spawnState?.corpCombatUnbornRetirements ? corpCombatReceipts.unbornRetirementKeys(instance) : null;
}

// The entries of a wave still to be born: not settled off grid, not already killed in a virtual fight.
function unsettledSpawnEntries(instance, plan, state, entries) {
  const retired = unbornRetirementKeys(instance);
  if (!retired && !state.issuedCombatDeaths) return entries;
  const left = entries.filter(entry => !retired?.has(entry?.key) && !state.issuedCombatDeaths?.[entry?.key]);
  if (!left.length && plan.spawnEntries?.length && retired?.size) {
    // A fully virtual wave already has a terminal checkpoint. Never roll the procedural fallback for it.
    throw new Error("CORP_COMBAT_VIRTUAL_WAVE_CHECKPOINT_MISSING");
  }
  return left;
}

function restoreIssuedHealth(state, spawned) {
  for (const { entity } of spawned) {
    const saved = state.issuedCombatHealth?.[entity?.dungeonSpawnEntryKey];
    if (entity?.transient === true && saved && saved.typeID === entity.typeID) {
      entity.conditionState = JSON.parse(JSON.stringify(saved.condition));
    }
  }
}

function canRetainRoster(instance, template) {
  return instance?.lifecycleState === "active" && !instance.spawnState?.corpCombatRoster &&
    instance.siteFamily === "combat" && instance.siteKind === "anomaly" &&
    template?.spawnFamilyKey === "combat_anomaly" && template.hackingCombatSite !== true &&
    p.isManagedUniverseSiteInstance(instance) && !p.isMissionLikeSiteInstance(instance, template);
}

// Use the durable dungeon actor lifecycle for an explicitly targeted anomaly. A previously published
// roster stays with its owner.
function retainRoster(instance, template, nowMs) {
  if (!canRetainRoster(instance, template)) return instance;
  if (Object.values(instance.spawnState?.encounterStatesByKey || {}).some(state =>
    Number(state.spawnedAtMs) > 0 || state.spawnedEntityIDs?.length || state.completedAtMs ||
    state.legacyCombatRecovery)) return instance;
  const hints = p.resolvePopulationHints(instance, template);
  const completion = p.normalizeCompletionHints(hints);
  if (!completion.completeOnEncounterClear || completion.objectiveMode !== "destroy_all_encounters") return instance;
  if (!Array.isArray(hints?.encounters)) return instance;
  const plans = p.resolveEncounterPlans(hints);
  if (!plans.length || plans.length !== hints.encounters.length ||
      new Set(plans.map(plan => plan.key)).size !== plans.length ||
      plans.some((plan, index) => plan.key !== hints.encounters[index]?.key) ||
      plans.some(plan => !plan.supported || !["on_load", "wave_cleared"].includes(plan.trigger) ||
        plan.spawnChance !== null || plan.chanceGroup || plan.optional || plan.spawnVariants?.length ||
        plan.spawnEntries.length !== plan.amount ||
        (plan.maxSpawnEntries && plan.maxSpawnEntries < plan.spawnEntries.length))) return instance;
  const actors = [];
  const keys = new Set();
  const npc = p.getNpcSpawnService();
  const profiles = new Map();
  for (const plan of plans) {
    for (const entry of plan.spawnEntries) {
      if (typeof entry.key !== "string" || !entry.key || keys.has(entry.key) ||
          p.isKillableStructureSpawnEntry(entry)) return instance;
      const query = p.resolveSpawnIdentityProfileQuery(entry, plan.spawnQuery);
      if (!profiles.has(query)) profiles.set(query, npc.resolveProfileDefinition(query));
      const definition = profiles.get(query);
      const profile = definition?.data?.profile;
      if (!definition?.success || !profile || profile.profileID !== query) return instance;
      const typeID = Number(profile.shipTypeID);
      const type = p.resolveItemByTypeID(typeID);
      if (!type) return instance;
      const ownerID = Math.max(0, Math.trunc(Number(profile.corporationID) || 0)) ||
        Math.max(0, Math.trunc(Number(entry.ownerID) || 0));
      keys.add(entry.key);
      actors.push({ key: entry.key, planKey: plan.key, profileID: profile.profileID, typeID, ownerID,
        roomKey: plan.roomKey, blocksEncounterProgress: !p.isDestructibleNpcSentry(type),
        recoverMembership: true, label: entry.label || null });
    }
  }
  return dungeonRuntime().mergeSpawnState(instance.instanceID, {
    populationHints: hints,
    corpCombatRoster: { version: 1, templateID: instance.templateID, actors },
  }, { durable: true, nowMs });
}

function matchesSite(instance, { instanceID, siteID, systemID }) {
  return Boolean(instance) && instance.instanceID === instanceID && instance.lifecycleState === "active" &&
    instance.solarSystemID === systemID && Number(instance.metadata?.siteID) === siteID;
}

function readUnobservedSite(identity) {
  const instance = dungeonRuntime().getInstanceRef(identity.instanceID);
  if (!matchesSite(instance, identity)) return null;
  const scene = p.getSpaceRuntime().getSceneByDescriptor(identity.systemID);
  return scene && (!(scene.sessions instanceof Map) || scene.sessions.size) ? null : instance;
}

// A full ordinary birth proves that this site cannot be admitted off grid. A timestamp or an incomplete
// membership is inconclusive.
function hasOrdinaryPublishedWave(instance, template) {
  if (!canRetainRoster(instance, template)) return false;
  const state = instance.spawnState;
  if (Object.keys(state?.corpCombatOutcomes || {}).length ||
      Object.keys(state?.corpCombatUnbornRetirements || {}).length) return false;
  return p.resolveEncounterPlans(p.resolvePopulationHints(instance, template)).some(plan => {
    const wave = state?.encounterStatesByKey?.[plan.key];
    const ids = wave?.spawnedEntityIDs;
    if (!plan.supported || plan.trigger !== "on_load" || plan.spawnChance !== null || plan.chanceGroup ||
        !(wave?.spawnedAtMs > 0) || !Array.isArray(ids) || !ids.length ||
        ids.length !== plan.amount || ids.length !== plan.spawnEntries.length ||
        new Set(ids).size !== ids.length || wave.spawnCount !== ids.length) return false;
    const births = wave.spawnedIdentitiesByEntityID || {};
    if (Object.keys(births).length !== ids.length) return false;
    const keys = new Set(plan.spawnEntries.map(entry => entry.key));
    return keys.size === ids.length && ids.every(id => {
      const birth = births[id];
      return Number.isSafeInteger(id) && id > 0 && birth?.contentKey === null &&
        Number.isSafeInteger(birth.typeID) && birth.typeID > 0 && keys.delete(birth.spawnEntryKey);
    });
  });
}

const waveDone = (instance, plan) =>
  Number(instance?.spawnState?.encounterStatesByKey?.[plan.key]?.completedAtMs) > 0;

function serviceMethods(service) {
  return {
    // ---- mining and gas views ----
    listGasCloudDescriptors(instance, hints) {
      const recorded = instance.spawnState?.miningRockRemainingByID || {};
      const pending = instance.spawnState?.gasExtraction;
      return p.listMiningObjectiveRockDescriptors(instance, hints).map(rock => ({
        cloudID: rock.entityID, typeID: rock.oreTypeID, originalQuantity: rock.quantity,
        remainingQuantity: String(pending?.cloudID) === String(rock.entityID) ? pending.after
          : Math.max(0, Math.min(rock.quantity, recorded[String(rock.entityID)] ?? rock.remainingQuantity ?? rock.quantity)),
      }));
    },
    hasActiveMiningDefenders(instance, hints) {
      if (hints.safeFromNpc === true) return false;
      const plans = p.resolveEncounterPlans(hints);
      return !plans.length || plans.some(plan => !waveDone(instance, plan));
    },
    // Unlike gas, an ore site with no encounter authored has no rats to wait for.
    oreSiteDefendersPresent(instance, hints) {
      if (!hints || hints.safeFromNpc === true) return false;
      return p.resolveEncounterPlans(hints).some(plan => !waveDone(instance, plan));
    },
    listLowsecMiningSites(systemID, { includeOre = false } = {}) {
      return dungeonRuntime().listActiveInstancesBySystem(systemID, { full: true })
        .filter(instance => String(instance.templateID || "").startsWith("living-universe:moon-ore:") ||
          (includeOre && instance.siteFamily === "ore" && instance.runtimeFlags?.universeSeeded === true &&
            instance.runtimeFlags?.missionRuntime !== true))
        .map(instance => {
          const template = p.dungeonAuthority.getTemplateByID(instance.templateID);
          const anchor = p.buildSiteEntity(instance);
          if (!template || !anchor) return null;
          const hints = p.resolvePopulationHints(instance, template);
          return { instanceID: instance.instanceID, anchor, rocks: p.buildMiningRockEntities(instance, anchor, hints),
            defendersPresent: service.oreSiteDefendersPresent(instance, hints) };
        }).filter(Boolean);
    },
    // ---- combat views ----
    // Combat fleets can hand off a site with cans after its authored waves settle.
    combatEncountersCleared(instanceID) {
      const instance = active(instanceID);
      if (!instance || instance.lifecycleState !== "active") return false;
      const template = p.dungeonAuthority.getTemplateByIDReadOnly(instance.templateID);
      if (!template) return false;
      const plans = p.resolveEncounterPlans(p.resolvePopulationHints(instance, template))
        // Stock 261223.2: an optional wave (capital escalation) counts only once it has spawned.
        .filter(plan => plan.supported && !(plan.optional === true &&
          !(Number(p.getEncounterStateByKey(instance, plan.key).spawnedAtMs) > 0)));
      return plans.length > 0 && plans.every(plan => {
        const state = p.getEncounterStateByKey(instance, plan.key);
        return Number(state.spawnedAtMs) > 0 && Number(state.completedAtMs) > 0;
      });
    },
    projectCorpVirtualWaveWork(instance, budget) {
      return corpCombatReceipts.selectWaveWork(instance, p.resolveEncounterPlans(instance.spawnState?.populationHints),
        p.resolveEncounterPrerequisiteKeys, budget);
    },
    hasUnobservedOrdinaryPublishedWave(identity) {
      const instance = readUnobservedSite(identity);
      if (!instance) return false;
      const template = p.dungeonAuthority.getTemplateByIDReadOnly(instance.templateID);
      if (!hasOrdinaryPublishedWave(instance, template)) return false;
      try {
        const saved = dungeonRuntime().getPersistedInstance(identity.instanceID);
        return matchesSite(saved, identity) && saved.templateID === instance.templateID &&
          hasOrdinaryPublishedWave(saved, template);
      } catch (error) {
        if (error.dungeonError !== "DUNGEON_DURABLE_READ_FAILED") throw error;
        return false;
      }
    },
    admitCorpVirtualRoster(identity) {
      const instance = readUnobservedSite(identity);
      if (!instance) return null;
      try {
        const admitted = retainRoster(instance, p.dungeonAuthority.getTemplateByIDReadOnly(instance.templateID), identity.atMs);
        return admitted?.spawnState?.corpCombatRoster ? admitted : null;
      } catch (error) {
        if (error.dungeonError !== "DUNGEON_RUNTIME_STATE_WRITE_FAILED") throw error;
        return null;
      }
    },
    readCorpCombatFrontier: corpCombatReceipts.readFrontier,
    acceptCorpVirtualOutcome(request) {
      return corpCombatReceipts.acceptVirtualCombatOutcome(request, {
        getSceneBySystemID: systemID => p.getSpaceRuntime().getSceneByDescriptor(systemID),
        projectWork: service.projectCorpVirtualWaveWork,
      });
    },
    // ---- LU missions ----
    // The waves an LU combat mission site keeps from birth: the template path's full result, because the
    // snapshot path skips the derived mission hints.
    buildMissionPopulationHintsSnapshot(template) {
      const hints = template?.populationHints;
      if (!hints || typeof hints !== "object") return null;
      const base = p.ownHintsCopy(hints);
      return String(template.siteFamily || "").trim().toLowerCase() === "mission"
        ? p.mergeDerivedMissionPopulationHints(base, p.buildDerivedMissionPopulationHints(template)) : base;
    },
    // A hired crew asks whether a site's rocks are loaded before it materializes the site.
    isSceneSiteMaterialized: p.isSceneSiteMaterialized,
    maybeCompleteMinedOutSite: p.maybeCompleteMinedOutSite,
  };
}

function install(service, ports) {
  p = ports;
  Object.assign(service, serviceMethods(service));
}

module.exports = { heldByRoomCeiling, install, isCorpOpHull, keepCorpOpHulls, persistRoster, restoreIssuedHealth, retainRoster,
  rosterSpawn, settleIssuedDeath, sharedOreFields, spawnedGroups, tickPassiveWake, unbornRetirementKeys, unsettledSpawnEntries };
