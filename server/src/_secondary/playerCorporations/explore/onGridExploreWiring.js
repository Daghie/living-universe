"use strict";

// Builds lib/explore/onGridExplore against eve.js and luFleetCore. Null when a
// piece is missing: then explorers keep to off-grid work, which waits for the
// player to leave the system.

const { createOnGridExplore, isSafeTemplate } = require("./onGridExplore");
const { createRunLedger } = require("../salvage/onGridWiring");
const { quantityOf } = require("../ships/kitTaker");
const { memberLevels } = require("../careers/memberFlightSkills");

const POLL_MS = 15 * 1000;
const CARGO_FLAG = 5;
const ANALYZER_GROUP_ID = 538;
const HACKING_FAMILIES = new Set(["data", "relic"]);
const ROW_SOURCE_KEY = "playerCorpExplorerHulls";
const PROFILE_PREFIX = "player_corp_explorer_";
const LEDGER_ROOT = "/onGridExplore";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A template only read: eve.js's frozen read-only view when it has one (built
// once per template), else the copy getTemplateByID makes on every call.
function readTemplate(engine, templateID) {
  const authority = engine.dungeonAuthority;
  return typeof authority.getTemplateByIDReadOnly === "function"
    ? authority.getTemplateByIDReadOnly(templateID)
    : authority.getTemplateByID(templateID);
}

// deps: { engine, optionalGame, core, coreHas, exploreWork (buildExploreWork's),
//   members (service), opOf(characterID), home, ladders, typeName, getScene,
//   listCorporationIDs, getCorporationRecord, systemName, repo + table, log }
function buildOnGridExplore(deps = {}) {
  const { engine, optionalGame, core, coreHas, exploreWork, members, home, ladders, typeName, log } = deps;
  if (!coreHas("memberSalvage") || !core || !core.npcCatalogRegistry) {
    if (log) log.info("on-grid explorers OFF (not in LU yet)");
    return null;
  }
  if (!exploreWork || !exploreWork.exploreSites) return null;
  const dogmaView = optionalGame("entityDogmaView");
  const scenePort = optionalGame("npcScenePort");
  const pseudoSession = scenePort && typeof scenePort.buildNpcPseudoSession === "function" ? scenePort.buildNpcPseudoSession : null;
  const deliveryCustody = optionalGame("deliveryItemCustody");
  const itemCustody = optionalGame("itemCustody");
  if (!dogmaView || !pseudoSession || !deliveryCustody || !itemCustody) {
    if (log) log.info("on-grid explorers OFF (an eve.js piece is missing)");
    return null;
  }
  const npc = require("../../../modApi").npcService;
  const registry = core.npcCatalogRegistry;
  const { itemStore, itemTypeRegistry, liveFittingState } = engine;

  const typeRecord = (typeID) => itemTypeRegistry.resolveItemByTypeID(toPositiveInt(typeID, 0)) || null;
  const typeVolume = (typeID) => Number((typeRecord(typeID) || {}).volume) || 0;

  // ---- the explorer hull's NPC rows: one profile per member and step ----

  const rows = new Map(); // profileID -> { profile, loadout }
  function publishRows() {
    const all = [...rows.values()];
    return registry.registerRuntimeNpcRowSource({
      key: ROW_SOURCE_KEY,
      getRows: (tableName) => (tableName === "npcProfiles"
        ? all.map((row) => row.profile)
        : tableName === "npcLoadouts" ? all.map((row) => row.loadout) : []),
    });
  }

  function profileFor({ corporationID, characterID, rung, skills }) {
    const profileID = `${PROFILE_PREFIX}${corporationID}_${characterID}_${rung.rungID}_${rung.hullTypeID}`;
    const signature = JSON.stringify([rung.modules, skills]);
    const existing = rows.get(profileID);
    if (existing && existing.signature === signature) return profileID;
    const loadoutID = `${profileID}_loadout`;
    rows.set(profileID, {
      signature,
      profile: {
        profileID,
        name: `Corporation Member ${rung.hullName}`,
        description: "A player corporation member's explorer ship, hacking a site.",
        aliases: [],
        entityType: "npc",
        shipTypeID: rung.hullTypeID,
        presentationTypeID: rung.hullTypeID,
        presentationName: rung.hullName,
        corporationID: 1000129,
        allianceID: 0,
        factionID: 500014,
        behaviorProfileID: "npc_passive_idle",
        loadoutID,
        lootTableID: "parity_diamond_entities_pending_loot",
        shipNameTemplate: rung.hullName,
        securityStatus: 0,
        bounty: 0,
        bountyAuthored: true,
        spawnDistanceMeters: 10_000,
        preferredTargetMode: "invoker",
        hostileResponseThreshold: -5,
        friendlyResponseThreshold: 5,
      },
      loadout: {
        loadoutID,
        name: profileID,
        modules: (rung.modules || []).map((entry) => ({
          typeID: entry.typeID,
          quantity: entry.quantity,
          name: typeName(entry.typeID) || `Type ${entry.typeID}`,
        })),
        charges: [],
        droneBay: [],
        defenseFlights: [],
        governance: {
          enabled: true,
          doctrineID: rung.doctrineID || profileID,
          doctrineRevision: 1,
          // eve.js has no explorer role; the spike (2026-11-10) fitted a Data
          // Analyzer and a probe launcher under "salvager" without relaxing
          // the fit check.
          role: "salvager",
          equipmentBand: "standard",
          validationProfile: "player_corp_member_v1",
          strictFitValidation: true,
          procurementPolicy: "player_corp_member",
          recoverabilityPolicyID: "player_corp_member_v1",
          fittedModuleDropChance: 0,
          cargoSurvivalChance: 0.5,
          pilotSkills: skills.map((entry) => ({ typeID: entry.typeID, level: entry.level, name: typeName(entry.typeID) || `Skill ${entry.typeID}` })),
        },
      },
    });
    const published = publishRows();
    if (published && published.success === false && log) log.warn(`[OnGridExplore] explorer hull rows not registered: ${published.errorMsg}`);
    return profileID;
  }

  // ---- who flies ----

  function memberSkills(characterID) {
    return memberLevels(members.getMemberActor(characterID));
  }

  function skillMapOf(levels) {
    const map = new Map();
    for (const [typeID, level] of levels) {
      map.set(typeID, { typeID, skillLevel: level, trainedSkillLevel: level, effectiveSkillLevel: level });
    }
    return map;
  }

  // The member's active hull and the ladder step it was fitted for (as the
  // simulation reads them for the member's off-grid window).
  function rungOf(member, typeID) {
    const corporationID = member.corporationID;
    const own = (ladders.getLadder(member.careerRole, corporationID) || []).find((rung) => rung.hullTypeID === typeID);
    if (own) return own;
    for (const role of ladders.listCareers()) {
      const rung = (ladders.getLadder(role, corporationID) || []).find((entry) => entry.hullTypeID === typeID);
      if (rung) return rung;
    }
    return null;
  }

  // Idle explorers (not on an op, not travelling, not flying another site)
  // whose active hull's fit has an analyzer they are trained for.
  function candidates(corporationID, busy) {
    const corporation = deps.getCorporationRecord(corporationID) || {};
    const out = [];
    for (const member of members.listMembers(corporationID) || []) {
      const characterID = toPositiveInt(member.characterID, 0);
      if (!characterID || member.careerRole !== "explorer" || busy.has(characterID)) continue;
      if (member.movement && member.movement.kind) continue;
      if (typeof deps.opOf === "function" && deps.opOf(characterID)) continue;
      // member schedules; no new run for a member who is offline or on a break (a run going finishes).
      if (typeof deps.canTakeWork === "function" && !deps.canTakeWork(characterID)) continue;
      // Nobody watching anywhere in range: nothing to fly to, so the fit,
      // dogma and hull rows below are not worked out.
      const systemIDs = typeof exploreWork.systemsOf === "function" ? exploreWork.systemsOf(member).map((entry) => entry.systemID) : null;
      if (!watchedInRange({ corporationID, homeSystemID: member.homeSystemID, systemIDs })) continue;
      const hangar = Array.isArray(member.hangar) ? member.hangar : [];
      const hull = member.activeHullID ? hangar.find((entry) => entry.hullID === member.activeHullID) : null;
      if (!hull) continue;
      const shipItemID = toPositiveInt(hull.itemID, 0);
      const shipItem = shipItemID ? itemStore.findItemById(shipItemID) : null;
      if (!shipItem) continue;
      const rung = rungOf(member, toPositiveInt(hull.typeID, 0));
      if (!rung || rung.closed || !Array.isArray(rung.modules) || rung.modules.length === 0) continue;
      const kit = exploreWork.kitOf(rung.modules.map((entry) => toPositiveInt(entry.typeID, 0)).filter(Boolean));
      if (!kit || !kit.analyzerTypeID) continue;
      const levels = memberSkills(characterID);
      const analyzer = exploreWork.analyzerStats({ characterID, analyzerTypeID: kit.analyzerTypeID, skillLevels: levels });
      if (!analyzer) continue;
      const skills = [...levels].map(([typeID, level]) => ({ typeID, level }));
      out.push({
        characterID,
        name: String((member.pilot && member.pilot.characterName) || member.name || `Member ${characterID}`),
        corporationID: toPositiveInt(corporationID, 0),
        allianceID: toPositiveInt(corporation.allianceID, 0),
        homeSystemID: toPositiveInt(member.homeSystemID, 0),
        systemIDs,
        shipItemID,
        shipTypeID: toPositiveInt(shipItem.typeID, 0),
        profileID: profileFor({ corporationID, characterID, rung, skills }),
        skillMap: skillMapOf(levels),
        analyzer,
      });
    }
    return out;
  }

  // The explorer's range: its base's area, else its home and the CEO's jumps around it.
  function systemsFor(crew) {
    // Step 5: the systems of its base's area when exploreWork has them.
    if (Array.isArray(crew.systemIDs)) return crew.systemIDs;
    const { jumps, maxSystems } = exploreWork.settings(crew.corporationID) || {};
    return exploreWork.systemsInRange(crew.homeSystemID, jumps)
      .slice(0, Math.max(1, Number(maxSystems) || 1))
      .map((entry) => entry.systemID);
  }

  function watchedInRange(crew) {
    return systemsFor(crew).some((systemID) => {
      const scene = deps.getScene(systemID);
      return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
    });
  }

  // Data and relic sites a lone hull may work: no encounters, no hazards.
  function sitesIn(systemID) {
    const out = [];
    for (const instance of engine.dungeonRuntime.listInstancesBySystem(systemID) || []) {
      if (!instance || instance.lifecycleState !== "active" || !HACKING_FAMILIES.has(instance.siteFamily)) continue;
      const siteID = instance.metadata && instance.metadata.siteID;
      if (!siteID) continue;
      const template = readTemplate(engine, instance.templateID);
      if (!isSafeTemplate(template)) continue;
      out.push({
        instanceID: instance.instanceID,
        siteKey: String(siteID),
        name: String(template.resolvedName || template.name || `Site ${siteID}`),
        systemID,
        position: instance.position,
      });
    }
    return out;
  }

  // ---- what the hull does ----

  const modules = {
    analyzer(entity) {
      for (const item of dogmaView.getEntityRuntimeFittedItems(entity) || []) {
        const groupID = toPositiveInt(item.groupID, 0) || toPositiveInt((typeRecord(item.typeID) || {}).groupID, 0);
        if (groupID === ANALYZER_GROUP_ID) return item;
      }
      return null;
    },
    // The analyzer's own cycle on the can: the TargetScan beam. It stops by
    // itself when the cycle ends (spike 2026-11-10).
    activate(scene, entity, moduleItem, targetID) {
      const result = scene.activateGenericModule(pseudoSession(entity), moduleItem, "doHacking", { targetID }) || { success: false };
      if (!result.success) return result;
      const effect = entity.activeModuleEffects instanceof Map ? entity.activeModuleEffects.get(toPositiveInt(moduleItem.itemID, 0)) : null;
      return { success: true, durationMs: toPositiveInt(effect && effect.durationMs, 0) };
    },
  };

  const cargo = {
    // Free room in the real ship's cargo hold, as on-grid salvage reads it.
    free(crew) {
      const shipItem = itemStore.findItemById(crew.shipItemID);
      if (!shipItem) return null;
      const state = liveFittingState.buildShipResourceState(crew.characterID, shipItem, { skillMap: crew.skillMap });
      const capacity = Number(state && state.cargoCapacity) || 0;
      const used = (itemStore.listContainerItems(null, crew.shipItemID, CARGO_FLAG) || [])
        .reduce((sum, item) => sum + typeVolume(item.typeID) * quantityOf(item), 0);
      return Math.max(0, capacity - used);
    },
    snapshot(shipItemID) {
      const out = new Map();
      for (const item of itemStore.listContainerItems(null, shipItemID, CARGO_FLAG) || []) out.set(toPositiveInt(item.itemID, 0), quantityOf(item));
      return out;
    },
    list: (shipItemID) => (itemStore.listContainerItems(null, shipItemID, CARGO_FLAG) || [])
      .map((item) => ({ itemID: toPositiveInt(item.itemID, 0), typeID: toPositiveInt(item.typeID, 0), quantity: quantityOf(item) })),
    typeVolume,
  };

  // A hacked can's stacks go into the member's real ship (the can's owner
  // only moves by the broker reason; spike 2026-11-10).
  const loot = {
    items: (canItemID) => (itemStore.listContainerItems(null, canItemID) || []).map((item) => ({
      itemID: toPositiveInt(item.itemID, 0),
      typeID: toPositiveInt(item.typeID, 0),
      quantity: quantityOf(item),
      raw: item,
    })),
    take: ({ crew, item, key }) => {
      const taken = deliveryCustody.transferItem({
        item: item.raw,
        ownerID: crew.characterID,
        locationID: crew.shipItemID,
        flagID: CARGO_FLAG,
        actor: crew.characterID,
        reason: itemCustody.CUSTODY_REASON.INV_BROKER_OWNER_TRANSFER,
        idempotencyKey: key,
      });
      // Retired once the site is gone (lib/explore/lootReceipts).
      if (taken && taken.success === true && exploreWork.lootReceipts) exploreWork.lootReceipts.note(key);
      return taken;
    },
  };

  const onGrid = createOnGridExplore({
    hullLost: deps.hullLost,
    getCorporationRecord: deps.getCorporationRecord,
    getScene: deps.getScene,
    listCorporationIDs: deps.listCorporationIDs,
    candidates,
    systemsFor,
    sitesIn,
    work: exploreWork.exploreSites,
    npc,
    modules,
    cargo,
    loot,
    // The haul goes to the corp office closest to where the run was, into
    // division 1, which is then stacked (playerCorpHome.dropToHangar). Not
    // keyed: a restart banks what the ship still holds over its start cargo.
    bank: ({ systemID, corporationID, itemID, quantity }) => home.dropToHangar({
      corporationID, nearSystemID: systemID, division: 1, items: [{ itemID, quantity }],
    }),
    systemName: deps.systemName,
    ledger: deps.repo && deps.table ? createRunLedger(deps.repo, deps.table, LEDGER_ROOT) : null,
    log,
  });
  const timer = setInterval(require("../../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.onGridExplore.poll", () => {
    try {
      onGrid.poll();
    } catch (error) {
      if (log) log.warn(`[OnGridExplore] poll failed: ${error.message}`);
    }
  }), POLL_MS);
  if (timer && typeof timer.unref === "function") timer.unref();
  return {
    ...onGrid,
    stop() {
      clearInterval(timer);
      onGrid.stop();
    },
  };
}

module.exports = { buildOnGridExplore, readTemplate };
