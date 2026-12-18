"use strict";

// Builds lib/salvage/onGridSalvage against eve.js and luFleetCore. Null when a
// piece is missing: then every To Salvage site is salvaged off grid once the
// player leaves its system, as before.

const { createOnGridSalvage } = require("./onGridSalvage");
const { salvageAccessBonus } = require("./offGridSalvage");
const { quantityOf } = require("../ships/kitTaker");

const POLL_MS = 15 * 1000;
const CARGO_FLAG = 5;
const DRONE_BAY_FLAG = 87;
const TRACTOR_BEAM_GROUP_ID = 650;
const SALVAGER_GROUP_ID = 1122;
const ROW_SOURCE_KEY = "playerCorpSalvageHulls";
const PROFILE_PREFIX = "player_corp_salvage_";
const SALVAGING_SKILL_TYPE_ID = 25863;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// Runs in flight, one per member, at /onGridSalvage/<corp>/<member> in the
// planning table, so a restart still banks what they had looted.
function createRunLedger(repo, table, ROOT = "/onGridSalvage") {
  const pathOf = (entry) => `${ROOT}/${toPositiveInt(entry.corporationID, 0)}/${toPositiveInt(entry.characterID, 0)}`;
  return {
    list() {
      const result = repo.read(table, ROOT);
      const data = result && result.success === true && result.data && typeof result.data === "object" ? result.data : {};
      const entries = [];
      for (const byMember of Object.values(data)) {
        if (!byMember || typeof byMember !== "object") continue;
        for (const entry of Object.values(byMember)) if (entry && entry.characterID) entries.push(entry);
      }
      return entries;
    },
    save(entry) {
      const result = repo.write(table, pathOf(entry), entry);
      if (result && result.success === false) throw new Error(result.errorMsg || "WRITE_FAILED");
    },
    remove(entry) {
      repo.remove(table, pathOf(entry));
    },
  };
}

// deps: { engine, game(key) | optionalGame, core, coreHas, bookmarks, salvageWork,
//   members (service), opOf(characterID), home, fits, ladders, typeName,
//   getScene, listCorporationIDs, systemName, getCorporationRecord,
//   repo + table (the planning table; runs in flight are saved there), log }
function buildOnGridSalvage(deps = {}) {
  const { engine, optionalGame, core, coreHas, bookmarks, salvageWork, members, home, fits, typeName, log } = deps;
  if (!coreHas("memberSalvage") || !core || !core.npcCatalogRegistry) {
    if (log) log.info("on-grid salvage OFF (member hull salvage is not in LU yet)");
    return null;
  }
  if (!salvageWork || !salvageWork.offGrid) return null;
  const droneRuntime = optionalGame("droneRuntime");
  const dogmaView = optionalGame("entityDogmaView");
  const scenePort = optionalGame("npcScenePort");
  const pseudoSession = scenePort && typeof scenePort.buildNpcPseudoSession === "function" ? scenePort.buildNpcPseudoSession : null;
  const wreckStore = optionalGame("nativeNpcStore");
  const wreckService = optionalGame("nativeNpcWreckService");
  const salvagerRuntime = optionalGame("salvagerRuntime");
  if (!droneRuntime || typeof droneRuntime.assignNpcDroneSalvageTask !== "function" || !dogmaView || !pseudoSession ||
      !wreckStore || !wreckService || typeof wreckService.transferNativeWreckItemToCharacterLocation !== "function" || !salvagerRuntime) {
    if (log) log.info("on-grid salvage OFF (an engine piece is missing)");
    return null;
  }
  const npc = require("../../../modApi").npcService;
  const registry = core.npcCatalogRegistry;
  const { itemStore, itemTypeRegistry, liveFittingState } = engine;

  const typeRecord = (typeID) => itemTypeRegistry.resolveItemByTypeID(toPositiveInt(typeID, 0)) || null;
  const typeVolume = (typeID) => Number((typeRecord(typeID) || {}).volume) || 0;
  const typeAttributes = (typeID) => liveFittingState.getTypeDogmaAttributes(typeID) || {};

  // ---- the salvage hull's NPC rows: one profile per member and step ----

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
        description: "A player corporation member's salvage ship, salvaging a site.",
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
          // eve.js refused "logistics" for a salvage hull in the spike.
          role: "salvager",
          equipmentBand: "standard",
          validationProfile: "player_corp_member_v1",
          strictFitValidation: true,
          procurementPolicy: "player_corp_member",
          recoverabilityPolicyID: "player_corp_member_v1",
          fittedModuleDropChance: 0,
          cargoSurvivalChance: 0.5,
          // The member's own trained skills fly the hull.
          pilotSkills: skills.map((entry) => ({ typeID: entry.typeID, level: entry.level, name: typeName(entry.typeID) || `Skill ${entry.typeID}` })),
        },
      },
    });
    const published = publishRows();
    if (published && published.success === false && log) log.warn(`[OnGridSalvage] salvage hull rows not registered: ${published.errorMsg}`);
    return profileID;
  }

  // ---- who flies ----

  function memberSkills(characterID) {
    const actor = members.getMemberActor(characterID);
    const levels = new Map();
    for (const entry of actor && Array.isArray(actor.pilotSkills) ? actor.pilotSkills : []) {
      const typeID = toPositiveInt(entry && entry.typeID, 0);
      const level = Math.max(0, Math.min(5, Math.trunc(Number(entry && entry.level) || 0)));
      if (typeID && level > 0) levels.set(typeID, Math.max(levels.get(typeID) || 0, level));
    }
    return levels;
  }

  function skillMapOf(levels) {
    const map = new Map();
    for (const [typeID, level] of levels) {
      map.set(typeID, { typeID, skillLevel: level, trainedSkillLevel: level, effectiveSkillLevel: level });
    }
    return map;
  }

  // A logistics member with a salvage ship, idle (not on an op, not
  // travelling, not flying another site), whose fit can salvage.
  function pickMember(corporationID, busy) {
    const corporation = deps.getCorporationRecord(corporationID) || {};
    for (const member of members.listMembers(corporationID) || []) {
      const characterID = toPositiveInt(member.characterID, 0);
      if (!characterID || busy.has(characterID)) continue;
      if (member.movement && member.movement.kind) continue;
      if (typeof deps.opOf === "function" && deps.opOf(characterID)) continue;
      // member schedules; no new run for a member who is offline or on a break (a run going finishes).
      if (typeof deps.canTakeWork === "function" && !deps.canTakeWork(characterID)) continue;
      const ship = salvageWork.salvageShipOf(member, corporationID);
      if (!ship || !ship.rung || ship.rung.closed || !ship.rung.fit) continue;
      const shipItemID = toPositiveInt(ship.hull.itemID, 0);
      const shipItem = shipItemID ? itemStore.findItemById(shipItemID) : null;
      if (!shipItem) continue;
      const fit = fits.describe(corporationID, ship.rung.fit.fittingID);
      if (!fit) continue;
      const levels = memberSkills(characterID);
      const levelOf = (typeID) => levels.get(typeID) || 0;
      const kit = salvageWork.salvageKit(fit);
      const droneUnits = salvageWork.droneUnits(fit, levelOf, salvageWork.shipDrones(shipItemID));
      if (!kit && droneUnits.length === 0) continue;
      if (kit && !(levelOf(SALVAGING_SKILL_TYPE_ID) >= 1) && droneUnits.length === 0) continue;
      const skills = [...levels].map(([typeID, level]) => ({ typeID, level }));
      return {
        characterID,
        name: String((member.pilot && member.pilot.characterName) || member.name || `Member ${characterID}`),
        corporationID: toPositiveInt(corporationID, 0),
        allianceID: toPositiveInt(corporation.allianceID, 0),
        shipItemID,
        shipTypeID: toPositiveInt(shipItem.typeID, 0),
        profileID: profileFor({ corporationID, characterID, rung: ship.rung, skills }),
        skillMap: skillMapOf(levels),
        drones: droneUnits.map((unit) => ({ typeID: unit.typeID, quantity: unit.count })),
        // The best access bonus among its tools: whether a wreck is worth a try.
        bestBonus: Math.max(
          kit ? salvageAccessBonus({ ...kit, salvagingLevel: levelOf(SALVAGING_SKILL_TYPE_ID), typeAttributes }) : 0,
          ...droneUnits.map((unit) => unit.accessBonusPercent),
        ),
      };
    }
    return null;
  }

  // ---- what the hull does ----

  const modules = {
    fitted(entity) {
      const out = [];
      for (const item of dogmaView.getEntityRuntimeFittedItems(entity) || []) {
        const groupID = toPositiveInt(item.groupID, 0) || toPositiveInt((typeRecord(item.typeID) || {}).groupID, 0);
        const kind = groupID === TRACTOR_BEAM_GROUP_ID ? "tractor" : groupID === SALVAGER_GROUP_ID ? "salvager" : null;
        if (kind) out.push({ ...item, kind });
      }
      return out;
    },
    activate(scene, entity, moduleItem, targetID) {
      const { kind, ...plain } = moduleItem;
      return scene.activateGenericModule(pseudoSession(entity), plain, null, { targetID }) || { success: false };
    },
    isActive(entity, moduleID) {
      return entity.activeModuleEffects instanceof Map && entity.activeModuleEffects.has(toPositiveInt(moduleID, 0));
    },
    deactivate(scene, entity, moduleID) {
      return scene.deactivateGenericModule(pseudoSession(entity), moduleID, { reason: "npc", deferUntilCycle: false });
    },
  };

  const drones = {
    launch(scene, hull, { typeID, count, target, bayEntries, onDroneLost }) {
      return droneRuntime.launchManagedTransientNpcDroneFlight(scene, hull, { droneTypeID: typeID, launchCount: count }, {
        task: "salvage",
        targetEntity: target,
        bayEntries,
        ownerKind: "player_corp_salvage",
        ownerID: toPositiveInt(hull.pilotCharacterID, 0),
        nowMs: typeof scene.getCurrentSimTimeMs === "function" ? scene.getCurrentSimTimeMs() : Date.now(),
        onDroneLost,
      });
    },
    assign: (scene, drone, hull, wreck) => droneRuntime.assignNpcDroneSalvageTask(scene, drone, hull, wreck),
    carrying: (drone) => (itemStore.listContainerItems(null, toPositiveInt(drone.itemID, 0), CARGO_FLAG) || []).length > 0,
    cleanup: (scene, hull) => droneRuntime.cleanupManagedTransientNpcDroneFlightsForController(scene, hull, { forgetStock: true, reason: "salvage_done" }),
  };

  const cargo = {
    // Free room in the real ship's cargo hold: the ship's capacity with its
    // own fit and the member's skills, less what the hold carries.
    free(crew) {
      const shipItem = itemStore.findItemById(crew.shipItemID);
      if (!shipItem) return null;
      // The real ship's own fit (left out, eve.js lists it), not the hull's.
      const state = liveFittingState.buildShipResourceState(crew.characterID, shipItem, {
        skillMap: crew.skillMap,
      });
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

  const loot = {
    items: (wreckID) => (wreckStore.listNativeWreckItemsForWreck(wreckID) || []).map((item) => ({
      wreckItemID: toPositiveInt(item.wreckItemID, 0),
      typeID: toPositiveInt(item.typeID, 0),
      quantity: toPositiveInt(item.quantity, 1),
    })),
    take: ({ crew, wreckID, wreckItemID, key }) => wreckService.transferNativeWreckItemToCharacterLocation({
      characterID: crew.characterID,
      wreckID,
      wreckItemID,
      destinationLocationID: crew.shipItemID,
      destinationFlagID: CARGO_FLAG,
      idempotencyKey: key,
    }),
  };

  // A salvage drone that died is gone from the real ship's drone bay.
  function loseDrone(crew, typeID) {
    const stack = (itemStore.listContainerItems(null, crew.shipItemID, DRONE_BAY_FLAG) || [])
      .find((item) => toPositiveInt(item.typeID, 0) === toPositiveInt(typeID, 0));
    if (!stack) return;
    const result = quantityOf(stack) > 1
      ? itemStore.consumeInventoryItemQuantity(stack.itemID, 1)
      : itemStore.removeInventoryItem(stack.itemID);
    if (result && result.success === false && log) log.warn(`[OnGridSalvage] lost drone ${typeID} not taken off ship ${crew.shipItemID}: ${result.errorMsg}`);
  }

  const onGrid = createOnGridSalvage({
    hullLost: deps.hullLost,
    getCorporationRecord: deps.getCorporationRecord,
    getScene: deps.getScene,
    listCorporationIDs: deps.listCorporationIDs,
    bookmarks,
    siteWrecks: (bookmark, corporationID) => salvageWork.offGrid.wrecksAt(bookmark, corporationID),
    pickMember,
    npc,
    modules,
    drones,
    cargo,
    loot,
    // The haul goes to the corp office closest to where the run was, into
    // division 1, which is then stacked (playerCorpHome.dropToHangar). Not
    // keyed: a restart banks what the ship still holds over its start cargo.
    bank: ({ systemID, corporationID, itemID, quantity }) => home.dropToHangar({
      corporationID, nearSystemID: systemID, division: 1, items: [{ itemID, quantity }],
    }),
    loseDrone,
    canSalvage: (wreck, crew) => {
      const snapshot = salvagerRuntime.buildSalvageChanceSnapshot(wreck, crew.bestBonus) || {};
      return Number(snapshot.chancePercent) > 0;
    },
    systemName: deps.systemName,
    ledger: deps.repo && deps.table ? createRunLedger(deps.repo, deps.table) : null,
    log,
  });
  const timer = setInterval(require("../../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.onGridSalvage.poll", () => {
    try {
      onGrid.poll();
    } catch (error) {
      if (log) log.warn(`[OnGridSalvage] poll failed: ${error.message}`);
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

module.exports = { buildOnGridSalvage, createRunLedger };
