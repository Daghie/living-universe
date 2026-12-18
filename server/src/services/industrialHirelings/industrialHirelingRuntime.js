"use strict";

const path = require("path");
const {
  ORDER,
  ROLE,
  getDefaultContractService,
} = require("./industrialHirelingContracts");
const {
  describeNavigationProgress,
  isNavigationInTransit,
} = require("./industrialHirelingNavigation");
const { createBoosterPositioning } = require("./industrialHirelingBoosterPositioning");
const { createGasSearch, formatGasSearchStatus } = require("./industrialHirelingGasSearch");

const OPERATOR_KIND = "industrial_hireling";
// How often a crew's mined-ore tally is written to its contract.
const ORE_MINED_FLUSH_INTERVAL_MS = 60_000;
// How often the scheduler pass looks for crews whose ore anomaly ended.
const ORE_ANOMALY_CHECK_INTERVAL_MS = 30_000;
// How often the scheduler pass steps gas searches and looks for gas crews whose
// site ran out. A survey takes 40 s and a leg 30 s, so a few seconds late is
// nothing.
const GAS_SEARCH_CHECK_INTERVAL_MS = 5_000;

// This file held NINE byte-identical copies of the two-line hirelings gate block
// and four more reads of the remote-sites key. They are one call each now.
const gates = require(path.join(__dirname, "../../config/subsystemGates"));
const { syncContractBookmark } = require("./industrialHirelingBookmarkLifecycle");

function getDefaultConfig() {
  return require(path.join(__dirname, "../../config"));
}

function getDefaultMiningOperations() {
  return require(path.join(__dirname, "../mining/miningNpcOperations"));
}

function getLogger() {
  return require(path.join(__dirname, "../../utils/logger"));
}

function getDefaultDroneRuntime() {
  return require(path.join(__dirname, "../drone/droneRuntime"));
}

function getDefaultSpaceRuntime() {
  return require(path.join(__dirname, "../../space/runtime"));
}

function getDefaultCargoCustodyService() {
  return require("./industrialHirelingCargoCustody").getDefaultCargoCustodyService();
}

function getDefaultPhysicalBudget() {
  return require(path.join(__dirname, "../../space/npc/npcPhysicalBudget"));
}

function getDefaultIdentityService() {
  return require("./industrialHirelingIdentity")
    .getDefaultIndustrialHirelingIdentityService();
}

function getDefaultSiteCatalog() {
  return require("./industrialHirelingSites").getDefaultIndustrialMiningSiteCatalog();
}

function getDefaultCrewCatalog() {
  return require("./industrialMiningCrewCatalog");
}

function getDefaultOreHandover() {
  return require("./industrialHirelingOreHandover").getDefaultOreHandoverService();
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// "3 jumps out, arriving in about 2m" -- the crew is somewhere real now, and
// the player is waiting on it, so tell them how long.
function formatTravelMessage(contract, nowMs = Date.now()) {
  const progress = describeNavigationProgress(contract, nowMs);
  if (!progress.inTransit) {
    return "The crew is under way to the assignment.";
  }
  const seconds = Math.max(1, Math.round(progress.remainingMs / 1_000));
  const eta = seconds >= 90
    ? `${Math.max(1, Math.round(seconds / 60))}m`
    : `${seconds}s`;
  return progress.remainingJumps === 1
    ? `The crew is one jump out, arriving in about ${eta}.`
    : `The crew is ${progress.remainingJumps} jumps out, arriving in about ${eta}.`;
}

function isMiningCrewContract(contract) {
  return String(contract && contract.contractKind || "") === "mining_crew";
}

function isCombatCrewContract(contract) {
  return String(contract && contract.contractKind || "") === "combat_crew";
}

// A Gas Venture or Gas Barge Crew: mines gas sites only.
function isGasCrewContract(contract) {
  return isMiningCrewContract(contract) &&
    require("./industrialMiningCrewCatalog").isGasCrew(contract);
}

// Any schemaVersion-2 crew contract. Mining and combat crews share the
// roster, identity, budget, binding and stand-down machinery; only the
// order-to-behavior dispatch and the fleet kind differ.
function isCrewContract(contract) {
  return isMiningCrewContract(contract) || isCombatCrewContract(contract);
}

function isNavigationAtAssignedSystem(contract) {
  const assignedSystemID = toPositiveInt(contract && contract.assignedSystemID, 0);
  if (!assignedSystemID) return true;
  const navigationPhase = String(
    contract && contract.navigation && contract.navigation.phase || "",
  );
  if (["blocked", "in_transit"].includes(navigationPhase)) return false;
  const currentSystemID = toPositiveInt(
    contract && contract.navigation && contract.navigation.currentSystemID,
    toPositiveInt(contract && contract.currentSystemID, 0),
  );
  return currentSystemID > 0 && assignedSystemID === currentSystemID;
}

function createIndustrialHirelingRuntime(options = {}) {
  const config = options.config || getDefaultConfig();
  const contractService = options.contractService || getDefaultContractService();
  const miningOperations = options.miningOperations || getDefaultMiningOperations();
  const spaceRuntime = options.spaceRuntime || getDefaultSpaceRuntime();
  const cargoCustody = options.cargoCustody || getDefaultCargoCustodyService();
  let droneRuntime = options.droneRuntime || null;
  let physicalBudget = options.physicalBudget || null;
  let identityService = options.identityService || null;
  let siteCatalog = options.siteCatalog || null;
  let dungeonSiteService = options.dungeonSiteService || null;
  const syncBookmark = options.syncContractBookmark || syncContractBookmark;
  let sceneLifecycle = options.sceneLifecycle || null;
  let crewCatalog = options.crewCatalog || null;
  let sessionRegistry = options.sessionRegistry || null;
  let oreHandover = options.oreHandover || null;
  // A mining crew's booster parks where its bursts reach the miners; planned on the
  // support pass below, for crews on grid. It logs a booster's move (at most one per
  // five minutes a booster) and a refused order.
  const boosterPositioning = options.boosterPositioning || createBoosterPositioning({
    miningOperations,
    log: (message) => getLogger().info(`[IndustrialHirelings] ${message}`),
  });

  function getOreHandover() {
    if (!oreHandover) oreHandover = getDefaultOreHandover();
    return oreHandover;
  }

  // Where a hired crew's delivered ore goes: the custody settlement calls this
  // once per sealed manifest, and the handover makes it real items at the hire
  // station, in the employer's corp Deliveries or their own hangar (see
  // industrialHirelingOreHandover).
  function buildOreDelivered(contract) {
    // Only what the handover reads: the sink lives as long as the fleet, and a
    // whole contract clone (members, doctrine) would live with it.
    const hireContract = {
      contractID: contract.contractID,
      ownerCharacterID: contract.ownerCharacterID,
      crewName: contract.crewName,
      homeStationID: contract.homeStationID,
      destinationStationID: contract.destinationStationID,
    };
    return (delivery) => getOreHandover().handleDelivery({
      hireContract,
      delivery,
      nowMs: delivery && delivery.deliveredAtMs,
    });
  }

  // Two shorthands over the shared reader, so the nine call sites below read as
  // one line each rather than as a gate check and a hand-written envelope.
  const on = (gateID) => gates.isEnabled(gateID, config);
  const off = (gateID) => gates.disabledResult(gateID, config);

  function getSessionRegistry() {
    if (!sessionRegistry) {
      sessionRegistry = require("../chat/sessionRegistry");
    }
    return sessionRegistry;
  }

  function getDroneRuntime() {
    if (!droneRuntime) droneRuntime = getDefaultDroneRuntime();
    return droneRuntime;
  }

  function getPhysicalBudget() {
    if (!physicalBudget) physicalBudget = getDefaultPhysicalBudget();
    return physicalBudget;
  }

  function getIdentityService() {
    if (!identityService) identityService = getDefaultIdentityService();
    return identityService;
  }

  function getSiteCatalog() {
    if (!siteCatalog) siteCatalog = getDefaultSiteCatalog();
    return siteCatalog;
  }

  function getSceneLifecycle() {
    if (!sceneLifecycle) sceneLifecycle = require("./industrialHirelingSceneLifecycle");
    return sceneLifecycle;
  }

  function getDungeonSiteService() {
    if (!dungeonSiteService) {
      dungeonSiteService = require(path.join(__dirname, "../dungeon/dungeonUniverseSiteService"));
    }
    return dungeonSiteService;
  }

  // What a crew at an assigned site flies against. A belt is always in its
  // scene. An ore anomaly's beacon is in every loaded scene, but its rocks are
  // there only once the site is materialized, so the site's materialized flag
  // (not the beacon) decides; an unloaded site is materialized here first, the
  // way the mining resource bootstrap does it (encounters stay with the site's
  // own first-visit rules). Null when the site cannot be stood up in this scene.
  function resolveSiteAnchor(scene, validation, assignedSiteID) {
    if (!scene || typeof scene.getEntityByID !== "function") return null;
    const site = validation && validation.data && validation.data.site;
    const catalog = getSiteCatalog();
    const gasSite = Boolean(site && typeof catalog.isGasSite === "function" && catalog.isGasSite(site));
    if (
      site && (
        gasSite ||
        (typeof catalog.isOreAnomalySite === "function" && catalog.isOreAnomalySite(site))
      )
    ) {
      const service = getDungeonSiteService();
      const loaded = Boolean(
        service &&
        typeof service.isSceneSiteMaterialized === "function" &&
        service.isSceneSiteMaterialized(scene, assignedSiteID),
      );
      const materialized = loaded ? { success: true } : service && typeof service.ensureSiteContentsMaterialized === "function"
        ? service.ensureSiteContentsMaterialized(scene, { instanceID: site.instanceID }, {
          broadcast: true,
          spawnEncounters: false,
        })
        : null;
      if (!materialized || materialized.success !== true) return null;
      // A gas site is worth flying to only if its clouds are the persistent
      // ones the gas sites settle (anything else would mine nothing durable).
      if (gasSite && !(scene.staticEntities || []).some((entity) => (
        entity && entity.gasPersistentSource === true &&
        toPositiveInt(entity.dungeonSiteInstanceID, 0) === toPositiveInt(site.instanceID, 0)
      ))) {
        return null;
      }
    }
    return scene.getEntityByID(assignedSiteID) || null;
  }

  function getCrewCatalog() {
    if (!crewCatalog) crewCatalog = getDefaultCrewCatalog();
    return crewCatalog;
  }

  // A gas crew's search for a gas site (industrialHirelingGasSearch). Built on
  // first use; its state lives on the contract.
  let gasSearch = options.gasSearch || null;
  function getGasSearch() {
    if (gasSearch) return gasSearch;
    const topology = options.navigationTopology ||
      require(path.join(__dirname, "../market/marketTopology"));
    const sites = {
      listUsableGasSiteIDs: (systemID, nowMs) => getSiteCatalog().listUsableGasSiteIDs(systemID, nowMs),
    };
    gasSearch = createGasSearch({
      contracts: contractService,
      siteCatalog: sites,
      topology,
      securityAllowed(crewTypeID, systemID) {
        const described = getSiteCatalog().describeSystem(systemID);
        return Boolean(described) &&
          getCrewCatalog().isIndustrialMiningCrewSecurityAllowed(crewTypeID, described);
      },
      systemName(systemID) {
        const described = getSiteCatalog().describeSystem(systemID);
        return described ? described.systemName : `system ${systemID}`;
      },
      log: (message) => getLogger().info(`[IndustrialHirelings] ${message}`),
      // The surveyed system's universe sites, seeded as on a pilot's entry
      // (debounced inside the dungeon runtime).
      wakeSystem: options.wakeSystemSites || ((systemID, nowMs) => {
        require(path.join(__dirname, "../dungeon/dungeonUniverseRuntime"))
          .ensureSystemUniversePersistentSites(systemID, { nowMs, reason: "hireling-gas-survey" });
      }),
      onSiteFound(contract) {
        try {
          syncBookmark(contract);
        } catch (_error) {
          // The bookmark catches up on the next order; the site stands.
        }
      },
    });
    return gasSearch;
  }

  // What a gas crew's search is doing, for status lines and LU Command; null
  // for any other crew or a gas crew not searching.
  function describeGasSearch(contract, nowMs = Date.now()) {
    if (!isGasCrewContract(contract) || !contract.gasSearch) return null;
    return getGasSearch().describe(contract, nowMs);
  }

  function getReservationID(contract) {
    return `${OPERATOR_KIND}:${String(contract && contract.contractID || "")}`;
  }

  function readPersistedContract(contract) {
    const ownerCharacterID = toPositiveInt(contract && contract.ownerCharacterID, 0);
    const contractID = String(contract && contract.contractID || "").trim();
    if (
      !ownerCharacterID ||
      !contractID ||
      typeof contractService.listForCharacter !== "function"
    ) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CONTRACT_NOT_FOUND" };
    }
    const listed = contractService.listForCharacter(ownerCharacterID);
    if (!listed || listed.success !== true || !listed.data) {
      return listed || { success: false, errorMsg: "INDUSTRIAL_HIRELING_CONTRACT_READ_FAILED" };
    }
    const persisted = (listed.data.contracts || [])
      .find((candidate) => String(candidate && candidate.contractID || "") === contractID) || null;
    return persisted
      ? { success: true, data: persisted }
      : { success: false, errorMsg: "INDUSTRIAL_HIRELING_CONTRACT_NOT_FOUND" };
  }

  function persistManagedDroneStock(contract, stock, nowMs = Date.now()) {
    if (
      !contract ||
      !contract.contractID ||
      typeof contractService.setManagedDroneStock !== "function"
    ) {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_PERSISTENCE_UNAVAILABLE",
      };
    }
    return contractService.setManagedDroneStock({
      ownerCharacterID: contract.ownerCharacterID,
      contractID: contract.contractID,
      stock,
    }, nowMs);
  }

  function buildManagedDroneStockChanged(contract) {
    return (event = {}) => persistManagedDroneStock(
      contract,
      event && Object.prototype.hasOwnProperty.call(event, "stock")
        ? event.stock
        : event,
      event && event.atMs,
    );
  }

  // "Ore mined" on the contract. Miners report every cycle; the store is
  // written at most once per ORE_MINED_FLUSH_INTERVAL_MS per contract from
  // the scheduler pass, and once more when the crew's fleet goes away, so
  // a crash loses at most that interval of the counter. Pending volume is
  // dropped only after the write succeeds, which is what keeps one cycle
  // from being counted twice.
  const pendingOreMinedByContractID = new Map();

  function buildOreMined(contract) {
    const contractID = String(contract && contract.contractID || "");
    const ownerCharacterID = toPositiveInt(contract && contract.ownerCharacterID, 0);
    return (event = {}) => {
      const volumeM3 = Math.max(0, Number(event && event.volumeM3) || 0);
      if (!contractID || !ownerCharacterID || volumeM3 <= 0) return;
      const pending = pendingOreMinedByContractID.get(contractID) ||
        { ownerCharacterID, volumeM3: 0, lastFlushAtMs: 0 };
      pending.volumeM3 += volumeM3;
      pendingOreMinedByContractID.set(contractID, pending);
    };
  }

  function flushPendingOreMined(nowMs = Date.now(), flushOptions = {}) {
    if (
      pendingOreMinedByContractID.size === 0 ||
      typeof contractService.recordOreMined !== "function"
    ) {
      return 0;
    }
    const onlyContractID = flushOptions.contractID
      ? String(flushOptions.contractID)
      : null;
    let written = 0;
    for (const [contractID, pending] of pendingOreMinedByContractID) {
      if (onlyContractID && contractID !== onlyContractID) continue;
      // An empty entry stays until the crew leaves space, so its last write
      // time keeps holding the next one to the interval.
      if (pending.volumeM3 <= 0) {
        if (flushOptions.force === true) pendingOreMinedByContractID.delete(contractID);
        continue;
      }
      if (
        flushOptions.force !== true &&
        nowMs - pending.lastFlushAtMs < ORE_MINED_FLUSH_INTERVAL_MS
      ) {
        continue;
      }
      const volumeM3 = pending.volumeM3;
      const saved = contractService.recordOreMined({
        ownerCharacterID: pending.ownerCharacterID,
        contractID,
        minedM3: volumeM3,
      }, nowMs);
      if (saved && saved.success === true) {
        pending.volumeM3 -= volumeM3;
        pending.lastFlushAtMs = nowMs;
        written += 1;
        if (flushOptions.force === true && pending.volumeM3 <= 0) {
          pendingOreMinedByContractID.delete(contractID);
        }
      } else if (saved && saved.errorMsg === "INDUSTRIAL_HIRELING_CONTRACT_NOT_FOUND") {
        pendingOreMinedByContractID.delete(contractID);
      }
    }
    return written;
  }

  function importPersistedManagedDroneStock(
    scene,
    contract,
    controllerEntity,
    nowMs = Date.now(),
  ) {
    const stock = contract && contract.managedDroneStock;
    if (!stock) {
      const governedDroneBay = [
        controllerEntity && controllerEntity.governedDroneBay,
        controllerEntity && controllerEntity.droneBay,
        controllerEntity && controllerEntity.npcDroneBay,
      ].find((entries) => Array.isArray(entries) && entries.length > 0) || [];
      if (governedDroneBay.length <= 0) {
        return { success: true, data: { skipped: true, stock: null } };
      }
      const activeDroneRuntime = getDroneRuntime();
      if (
        !activeDroneRuntime ||
        typeof activeDroneRuntime.exportManagedNpcDroneStock !== "function"
      ) {
        return {
          success: false,
          errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_EXPORT_UNAVAILABLE",
        };
      }
      const initialized = activeDroneRuntime.exportManagedNpcDroneStock(
        scene,
        controllerEntity,
        {
          initialize: true,
          nowMs,
          stockID:
            `industrial-hireling:${toPositiveInt(contract.shipIdentityID, 0) || contract.contractID}`,
        },
      );
      if (!initialized || initialized.success !== true) {
        return initialized || {
          success: false,
          errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_INITIALIZE_FAILED",
        };
      }
      const saved = persistManagedDroneStock(
        contract,
        initialized.data && initialized.data.stock,
        nowMs,
      );
      return saved && saved.success === true
        ? {
            success: true,
            data: {
              contract: saved.data,
              stock: initialized.data && initialized.data.stock,
            },
          }
        : saved;
    }
    const activeDroneRuntime = getDroneRuntime();
    if (
      !activeDroneRuntime ||
      typeof activeDroneRuntime.importManagedNpcDroneStock !== "function"
    ) {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_IMPORT_UNAVAILABLE",
      };
    }
    const imported = activeDroneRuntime.importManagedNpcDroneStock(
      scene,
      controllerEntity,
      stock,
      {
        nowMs,
        stockID:
          `industrial-hireling:${toPositiveInt(contract.shipIdentityID, 0) || contract.contractID}`,
      },
    );
    if (!imported || imported.success !== true) {
      return imported || {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_IMPORT_FAILED",
      };
    }
    const saved = persistManagedDroneStock(
      contract,
      imported.data && imported.data.stock,
      nowMs,
    );
    return saved && saved.success === true
      ? {
          success: true,
          data: {
            contract: saved.data,
            stock: imported.data && imported.data.stock,
          },
        }
      : saved;
  }

  function persistFleetManagedDroneStock(scene, contract, fleetRecord, nowMs = Date.now()) {
    // A virtualized crew may still carry its last durable drone-stock snapshot.
    // With no live scene or fleet there is nothing newer to export, so preserve
    // that snapshot and continue standing the contract down.
    if (!scene || !contract || !fleetRecord) {
      return {
        success: true,
        data: {
          skipped: true,
          reason: "no_materialized_fleet",
          stock: cloneValue(contract && contract.managedDroneStock || null),
        },
      };
    }
    if (!droneRuntime) {
      if (!contract.managedDroneStock) {
        return { success: true, data: { skipped: true, reason: "no_managed_drone_stock" } };
      }
      droneRuntime = getDroneRuntime();
    }
    if (typeof droneRuntime.exportManagedNpcDroneStock !== "function") {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_EXPORT_UNAVAILABLE",
      };
    }
    const entityIDs = [...new Set([
      ...(Array.isArray(fleetRecord.minerEntityIDs) ? fleetRecord.minerEntityIDs : []),
      ...(Array.isArray(fleetRecord.miningSupportEntityIDs)
        ? fleetRecord.miningSupportEntityIDs
        : []),
      ...(Array.isArray(fleetRecord.supportEntityIDs) ? fleetRecord.supportEntityIDs : []),
      ...(Array.isArray(fleetRecord.haulerEntityIDs) ? fleetRecord.haulerEntityIDs : []),
    ])];
    let persisted = null;
    for (const entityID of entityIDs) {
      const entity = typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(entityID)
        : null;
      if (!entity) continue;
      const exported = droneRuntime.exportManagedNpcDroneStock(scene, entity);
      if (!exported || exported.success !== true) {
        if (
          exported &&
          String(exported.errorMsg || "").includes("DRONE_STOCK_NOT_FOUND")
        ) {
          continue;
        }
        return exported || {
          success: false,
          errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_EXPORT_FAILED",
        };
      }
      persisted = persistManagedDroneStock(
        contract,
        exported.data && exported.data.stock,
        nowMs,
      );
      if (!persisted || persisted.success !== true) {
        return persisted || {
          success: false,
          errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_PERSIST_FAILED",
        };
      }
      if (typeof droneRuntime.forgetManagedNpcDroneStock === "function") {
        const forgotten = droneRuntime.forgetManagedNpcDroneStock(
          scene,
          entity,
          {
            force: true,
            outcome: "recalled",
            reason: "industrial-hireling-dematerialized",
            broadcast: false,
            nowMs,
          },
        );
        if (!forgotten || forgotten.success !== true) {
          return forgotten || {
            success: false,
            errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_FORGET_FAILED",
          };
        }
        persisted = persistManagedDroneStock(
          contract,
          forgotten.data && forgotten.data.stock,
          nowMs,
        );
        if (!persisted || persisted.success !== true) {
          return persisted || {
            success: false,
            errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_PERSIST_FAILED",
          };
        }
      }
    }
    return persisted || { success: true, data: { skipped: true } };
  }

  function isActiveContractOrder(contract, role, order) {
    return Boolean(
      contract &&
      String(contract.state || "") === "active" &&
      contract.role === role &&
      contract.order === order
    );
  }

  function buildStateChangedResult(contract) {
    return {
      success: true,
      data: {
        contract,
        skipped: true,
        stateChanged: true,
        reason: "contract_state_changed",
        message:
          "The previous hull was lost and the contract moved to standby; " +
          "no replacement ship was deployed.",
      },
    };
  }

  function unwrapCatalogValue(value) {
    if (value && value.success === true && Object.prototype.hasOwnProperty.call(value, "data")) {
      return value.data;
    }
    return value;
  }

  function resolveCrewRoster(contract) {
    if (!isCrewContract(contract)) {
      return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_CONTRACT_NOT_FOUND" };
    }
    const catalog = getCrewCatalog();
    if (
      !catalog ||
      typeof catalog.resolveIndustrialMiningCrewPackage !== "function" ||
      typeof catalog.buildIndustrialMiningCrewRoster !== "function"
    ) {
      return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_CATALOG_UNAVAILABLE" };
    }
    const crewTypeID = String(contract.crewTypeID || "").trim();
    const crewPackage = unwrapCatalogValue(
      catalog.resolveIndustrialMiningCrewPackage(crewTypeID),
    );
    if (!crewPackage) {
      return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_TYPE_NOT_FOUND" };
    }
    const authoredRosterValue = unwrapCatalogValue(
      catalog.buildIndustrialMiningCrewRoster(crewTypeID, {
        contractID: contract.contractID,
        contractSerial: toPositiveInt(contract.serial, 0),
      }),
    );
    const authoredRoster = Array.isArray(authoredRosterValue)
      ? authoredRosterValue
      : Array.isArray(authoredRosterValue && authoredRosterValue.members)
        ? authoredRosterValue.members
        : [];
    if (authoredRoster.length <= 0 || authoredRoster.length > 32) {
      return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_ROSTER_INVALID" };
    }
    const persistedMembers = Array.isArray(contract.members) ? contract.members : [];
    if (persistedMembers.length > 0 && persistedMembers.length !== authoredRoster.length) {
      return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_ROSTER_CARDINALITY_MISMATCH" };
    }
    const persistedByMemberID = new Map(
      persistedMembers.map((member) => [String(member && member.memberID || ""), member]),
    );
    if (
      persistedMembers.length > 0 &&
      (
        persistedByMemberID.size !== persistedMembers.length ||
        authoredRoster.some((member) => !persistedByMemberID.has(
          String(member && member.memberID || ""),
        ))
      )
    ) {
      return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_ROSTER_IDENTITY_MISMATCH" };
    }
    const allowedRoles = new Set(["miner", "mining_support", "hauler", "combat"]);
    const memberIDs = new Set();
    const slotIDs = new Set();
    const roster = authoredRoster.map((authoredMember, index) => {
      const memberID = String(authoredMember && authoredMember.memberID || "").trim();
      const persisted = persistedByMemberID.get(memberID) || null;
      return {
        ...cloneValue(authoredMember),
        ...(persisted ? cloneValue(persisted) : {}),
        memberID,
        slotID: String(authoredMember && authoredMember.slotID || "").trim(),
        slotIndex: Math.max(0, Math.trunc(Number(authoredMember && authoredMember.slotIndex) || index)),
        role: String(authoredMember && authoredMember.role || "").trim(),
        profileID: String(authoredMember && authoredMember.profileID || "").trim(),
      };
    });
    for (const member of roster) {
      if (
        !member.memberID ||
        !member.slotID ||
        !member.profileID ||
        !allowedRoles.has(member.role) ||
        memberIDs.has(member.memberID) ||
        slotIDs.has(member.slotID)
      ) {
        return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_ROSTER_INVALID" };
      }
      memberIDs.add(member.memberID);
      slotIDs.add(member.slotID);
    }
    const roleCounts = roster.reduce((counts, member) => {
      counts[member.role] += 1;
      return counts;
    }, { miner: 0, mining_support: 0, hauler: 0, combat: 0 });
    if (isCombatCrewContract(contract)) {
      // An escort wing is combat hulls and nothing else.
      if (roleCounts.combat <= 0 || roleCounts.combat !== roster.length) {
        return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_ROSTER_INVALID" };
      }
    } else if (roleCounts.miner <= 0 || roleCounts.hauler <= 0 || roleCounts.combat > 0) {
      return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_ROSTER_INVALID" };
    }
    return {
      success: true,
      data: {
        crewPackage: cloneValue(crewPackage),
        roster,
        roleCounts,
      },
    };
  }

  function reservePhysicalShips(contract, systemID, shipCount) {
    const normalizedShipCount = toPositiveInt(shipCount, 0);
    if (!normalizedShipCount) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_PHYSICAL_BUDGET_INVALID" };
    }
    const result = getPhysicalBudget().reserve({
      reservationID: getReservationID(contract),
      ownerKind: OPERATOR_KIND,
      ownerID: String(contract && contract.contractID || ""),
      systemID: toPositiveInt(systemID, 0),
      shipCount: normalizedShipCount,
      priority: 40,
      metadata: {
        role: String(contract && contract.role || ""),
        contractKind: String(contract && contract.contractKind || "legacy"),
        crewTypeID: String(contract && contract.crewTypeID || ""),
        ownerCharacterID: toPositiveInt(contract && contract.ownerCharacterID, 0),
      },
    });
    return result && result.success === true
      ? { success: true, data: result }
      : {
          success: false,
          errorMsg: isCrewContract(contract)
            ? "INDUSTRIAL_MINING_CREW_PHYSICAL_BUDGET_FULL"
            : "INDUSTRIAL_HIRELING_PHYSICAL_BUDGET_FULL",
          data: result || null,
        };
  }

  function reservePhysicalShip(contract, systemID) {
    return reservePhysicalShips(contract, systemID, 1);
  }

  function releasePhysicalShip(contract) {
    const budget = getPhysicalBudget();
    const reservationID = getReservationID(contract);
    if (
      typeof budget.getReservation === "function" &&
      !budget.getReservation(reservationID)
    ) {
      return false;
    }
    return budget.release(reservationID);
  }

  function markContractDocked(contract, nowMs = Date.now()) {
    const identities = getIdentityService();
    if (isCrewContract(contract)) {
      return typeof identities.markCrewDocked === "function"
        ? identities.markCrewDocked(contract, nowMs)
        : { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_IDENTITY_UNAVAILABLE" };
    }
    return identities.markDocked(contract, nowMs);
  }

  function reconcileContractPresence(contract, runtimeOptions = {}) {
    const identities = getIdentityService();
    if (!identities || typeof identities.ensureContractPresence !== "function") {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_IDENTITY_UNAVAILABLE",
      };
    }
    return identities.ensureContractPresence(
      contract,
      runtimeOptions.nowMs,
    );
  }

  // Mirror each crew's live command-burst counters onto its persisted
  // contract, so LU-Monitor can report whether the support hull is
  // boosting. maintainMiningSupportBursts owns the counters and runs on the
  // 100 ms mining tick; this runs on the 5 s scheduler pass and only writes
  // when a number actually moved.
  function reconcileMiningSupportState(runtimeOptions = {}) {
    if (!on("industrialHirelings")) return off("industrialHirelings");
    flushPendingOreMined(
      Math.max(0, Math.trunc(Number(runtimeOptions.nowMs) || Date.now())),
    );
    if (
      typeof contractService.listActiveContracts !== "function" ||
      typeof contractService.setMiningSupportState !== "function" ||
      typeof miningOperations.getManagedMiningFleet !== "function"
    ) {
      return { success: true, data: { skipped: true, inspectedCount: 0 } };
    }
    const listed = contractService.listActiveContracts();
    if (!listed || listed.success !== true) {
      return listed || {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_ACTIVE_CONTRACT_LIST_FAILED",
      };
    }
    const nowMs = Math.max(0, Math.trunc(Number(runtimeOptions.nowMs) || Date.now()));
    let inspectedCount = 0;
    let writtenCount = 0;
    const failures = [];
    const positionedFleetIDs = [];
    for (const contract of listed.data && listed.data.contracts || []) {
      const fleetID = toPositiveInt(contract && contract.runtimeFleetID, 0);
      if (fleetID <= 0) {
        continue;
      }
      const fleet = miningOperations.getManagedMiningFleet(
        fleetID,
        getOwnerOptions(contract),
      );
      if (!fleet) {
        continue;
      }
      inspectedCount += 1;
      // A crew with a booster, or one whose boosters are gone while it still has
      // miners to hand back. A failure here never stops the support pass.
      if (
        // #530: industrialHirelingBoosterParkingEnabled (default on); off, tracked boosters are released below.
        config.industrialHirelingBoosterParkingEnabled !== false &&
        isMiningCrewContract(contract) &&
        (
          (Array.isArray(fleet.miningSupportEntityIDs) && fleet.miningSupportEntityIDs.length > 0) ||
          boosterPositioning.tracks(fleetID)
        )
      ) {
        positionedFleetIDs.push(fleetID);
        try {
          boosterPositioning.step(contract.contractID, fleetID, getOwnerOptions(contract), nowMs);
        } catch (error) {
          getLogger().warn(
            `[IndustrialHirelings] ${contract.contractID}: booster positioning failed (${error && error.message})`,
          );
        }
      }
      const lastErrors = Array.isArray(fleet.commandBurstLastErrors)
        ? fleet.commandBurstLastErrors
        : [];
      const written = contractService.setMiningSupportState(
        {
          contractID: contract.contractID,
          burstsConfigured: toPositiveInt(fleet.commandBurstConfiguredCount, 0),
          burstsActive: toPositiveInt(fleet.commandBurstActiveCount, 0),
          lastErrorMsg: lastErrors.length > 0
            ? String(lastErrors[0] && lastErrors[0].errorMsg || "")
            : "",
        },
        nowMs,
      );
      if (!written || written.success !== true) {
        failures.push({
          contractID: contract.contractID,
          errorMsg: written && written.errorMsg ||
            "INDUSTRIAL_HIRELING_MINING_SUPPORT_STATE_FAILED",
        });
        continue;
      }
      if (written.unchanged !== true) {
        writtenCount += 1;
      }
      if (typeof contractService.recordOreDeliveries === "function") {
        contractService.recordOreDeliveries({
          contractID: contract.contractID,
          fleetKey: `${fleetID}:${Math.trunc(Number(fleet.createdAtMs) || 0)}`,
          fleetDeliveredM3: fleet.deliveredVolumeM3Total,
        }, nowMs);
      }
    }
    boosterPositioning.retain(positionedFleetIDs);
    return {
      success: failures.length === 0,
      errorMsg: failures.length === 0
        ? null
        : "INDUSTRIAL_HIRELING_MINING_SUPPORT_STATE_FAILED",
      data: { inspectedCount, writtenCount, failures },
    };
  }

  // Finish crew ore handovers a restart or a failed write left open: a grant
  // to the corporation's Deliveries or the employer's hangar still to commit.
  function reconcileOreHandovers(runtimeOptions = {}) {
    if (!on("industrialHirelings")) return off("industrialHirelings");
    return getOreHandover().reconcile({
      nowMs: runtimeOptions.nowMs,
      maxJobs: toPositiveInt(config.industrialHirelingsMaxJobsPerPass, 4),
    });
  }

  function reconcileIdentityPresence(runtimeOptions = {}) {
    if (!on("industrialHirelings")) return off("industrialHirelings");
    if (typeof contractService.listActiveContracts !== "function") {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_ACTIVE_CONTRACT_LIST_UNAVAILABLE",
      };
    }
    const listed = contractService.listActiveContracts();
    if (!listed || listed.success !== true) {
      return listed || {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_ACTIVE_CONTRACT_LIST_FAILED",
      };
    }
    const identities = getIdentityService();
    if (!identities || typeof identities.syncActiveContractPresence !== "function") {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_IDENTITY_UNAVAILABLE",
      };
    }
    return identities.syncActiveContractPresence(
      listed.data && listed.data.contracts || [],
      runtimeOptions.nowMs,
    );
  }

  function releaseContractPresence(contract) {
    const identities = getIdentityService();
    if (!identities || typeof identities.releaseContractPresence !== "function") {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_IDENTITY_UNAVAILABLE",
      };
    }
    return identities.releaseContractPresence(contract);
  }

  function buildManagedCleanup(contract) {
    return (event = {}) => {
      flushPendingOreMined(Date.now(), { contractID: contract.contractID, force: true });
      releasePhysicalShip(contract);
      if (isCrewContract(contract)) {
        const cleared = clearBinding(contract);
        if (cleared && cleared.success === true) {
          markContractDocked(cleared.data);
        }
        return;
      }
      if (
        String(event.reason || "") === "entities_missing" &&
        typeof contractService.recordHullLoss === "function"
      ) {
        const lossResult = contractService.recordHullLoss({
          ownerCharacterID: contract.ownerCharacterID,
          contractID: contract.contractID,
          lossReason: "controller_destroyed",
        });
        if (lossResult && lossResult.success === true) {
          markContractDocked(lossResult.data);
        }
        return;
      }
      const cleared = clearBinding(contract);
      if (cleared && cleared.success === true) {
        markContractDocked(cleared.data);
      }
    };
  }

  function getLoadedScene(systemID) {
    const normalizedSystemID = toPositiveInt(systemID, 0);
    return normalizedSystemID > 0 && spaceRuntime && spaceRuntime.scenes instanceof Map
      ? spaceRuntime.scenes.get(normalizedSystemID) || null
      : null;
  }

  function hasObservers(scene) {
    return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
  }

  function resolveScene(session, contract, runtimeOptions = {}) {
    const sessionSystemID = toPositiveInt(session && session._space && session._space.systemID, 0);
    const contractSystemID = toPositiveInt(contract && contract.assignedSystemID, 0);
    const systemID = on("industrialHirelings.remoteSites")
      ? toPositiveInt(contractSystemID, sessionSystemID)
      : toPositiveInt(sessionSystemID, contractSystemID);
    const providedScene = runtimeOptions.scene &&
      toPositiveInt(runtimeOptions.scene.systemID, 0) === systemID
      ? runtimeOptions.scene
      : null;
    const persistentRemoteSite = on("industrialHirelings.remoteSites") &&
      toPositiveInt(contract && contract.assignedSiteID, 0) > 0;
    if (persistentRemoteSite) {
      const loadedScene = providedScene || getLoadedScene(systemID);
      return runtimeOptions.allowUnobservedScene === true || hasObservers(loadedScene)
        ? loadedScene
        : null;
    }
    return systemID > 0 && spaceRuntime && typeof spaceRuntime.ensureScene === "function"
      ? spaceRuntime.ensureScene(systemID)
      : null;
  }

  function getOwnerOptions(contract) {
    return {
      operatorKind: OPERATOR_KIND,
      operatorID: String(contract && contract.contractID || ""),
    };
  }

  function clearBinding(contract, nowMs = Date.now()) {
    if (isCrewContract(contract)) {
      if (typeof contractService.setCrewRuntimeBinding !== "function") {
        return {
          success: false,
          errorMsg: "INDUSTRIAL_MINING_CREW_RUNTIME_PERSISTENCE_UNAVAILABLE",
        };
      }
      return contractService.setCrewRuntimeBinding({
        ownerCharacterID: contract.ownerCharacterID,
        contractID: contract.contractID,
        runtimeFleetID: 0,
        members: (Array.isArray(contract.members) ? contract.members : []).map((member) => ({
          ...cloneValue(member),
          runtimeEntityID: 0,
          runtimeShipItemID: 0,
          state: "docked",
        })),
        minerEntityIDs: [],
        supportEntityIDs: [],
        haulerEntityIDs: [],
        combatEntityIDs: [],
      }, nowMs);
    }
    return contractService.setRuntimeBinding({
      ownerCharacterID: contract.ownerCharacterID,
      contractID: contract.contractID,
      runtimeFleetID: 0,
      runtimeEntityIDs: [],
    }, nowMs);
  }

  function standDown(session, contract, runtimeOptions = {}) {
    if (!contract || !contract.contractID) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CONTRACT_NOT_FOUND" };
    }
    const ownerOptions = getOwnerOptions(contract);
    const fleetID = toPositiveInt(contract.runtimeFleetID, 0);
    const fleetRecord = fleetID > 0 && typeof miningOperations.getManagedMiningFleet === "function"
      ? miningOperations.getManagedMiningFleet(fleetID, ownerOptions)
      : null;
    const fleetSystemID = toPositiveInt(fleetRecord && fleetRecord.systemID, 0);
    const persistentRemoteSite = on("industrialHirelings.remoteSites") &&
      toPositiveInt(contract && contract.assignedSiteID, 0) > 0;
    const requestedSystemID = toPositiveInt(
      fleetSystemID,
      toPositiveInt(contract && contract.assignedSystemID, 0),
    );
    const providedScene = runtimeOptions.scene &&
      toPositiveInt(runtimeOptions.scene.systemID, 0) === requestedSystemID
      ? runtimeOptions.scene
      : null;
    const scene = persistentRemoteSite
      ? providedScene || getLoadedScene(requestedSystemID)
      : fleetSystemID > 0 && spaceRuntime && typeof spaceRuntime.ensureScene === "function"
        ? spaceRuntime.ensureScene(fleetSystemID)
        : resolveScene(session, contract, runtimeOptions);
    let settledVolumeM3 = 0;
    const persistedDroneStock = persistFleetManagedDroneStock(
      scene,
      contract,
      fleetRecord,
      runtimeOptions.nowMs,
    );
    if (!persistedDroneStock || persistedDroneStock.success !== true) {
      return persistedDroneStock || {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_PERSIST_FAILED",
      };
    }
    if (contract.role === ROLE.HAULER) {
      const manifest = cargoCustody.getOpenManifestForContract(contract.contractID);
      if (manifest && manifest.status === "reserved") {
        const cancelResult = cargoCustody.cancelReservation(
          manifest.manifestID,
          runtimeOptions.nowMs,
        );
        if (!cancelResult || cancelResult.success !== true) {
          return cancelResult || {
            success: false,
            errorMsg: "INDUSTRIAL_HIRELING_CARGO_STAND_DOWN_FAILED",
          };
        }
      }
    }
    if (fleetID > 0 && typeof miningOperations.settleManagedMiningFleetCargo === "function") {
      const settleResult = miningOperations.settleManagedMiningFleetCargo(
        scene,
        fleetID,
        { ...ownerOptions, nowMs: runtimeOptions.nowMs },
      );
      settledVolumeM3 = Number(
        settleResult && settleResult.data && settleResult.data.transferredVolumeM3,
      ) || 0;
    }
    const destroyed = typeof miningOperations.destroyManagedMiningFleetsByOwner === "function"
      ? miningOperations.destroyManagedMiningFleetsByOwner({
          ...ownerOptions,
          reason: "stand_down",
        })
      : { success: true, data: { destroyedCount: 0 } };
    if (!destroyed || destroyed.success !== true) {
      return destroyed || { success: false, errorMsg: "INDUSTRIAL_HIRELING_STAND_DOWN_FAILED" };
    }
    releasePhysicalShip(contract);
    const cleared = clearBinding(contract, runtimeOptions.nowMs);
    if (cleared && cleared.success === true) {
      markContractDocked(cleared.data, runtimeOptions.nowMs);
    }
    return cleared && cleared.success === true
      ? {
          success: true,
          data: {
            contract: cleared.data,
            destroyedCount: toPositiveInt(destroyed.data && destroyed.data.destroyedCount, 0),
            settledVolumeM3,
          },
        }
      : cleared;
  }

  function normalizeEntityIDs(values) {
    return (Array.isArray(values) ? values : [])
      .map((value) => toPositiveInt(value, 0))
      .filter(Boolean);
  }

  function sameEntityIDSet(left, right) {
    const leftIDs = [...new Set(normalizeEntityIDs(left))].sort((a, b) => a - b);
    const rightIDs = [...new Set(normalizeEntityIDs(right))].sort((a, b) => a - b);
    return leftIDs.length === rightIDs.length &&
      leftIDs.every((entityID, index) => entityID === rightIDs[index]);
  }

  function isExactEntityIDArray(values, expected) {
    if (!Array.isArray(values)) return false;
    const normalized = normalizeEntityIDs(values);
    return normalized.length === values.length &&
      new Set(normalized).size === normalized.length &&
      normalized.length === normalizeEntityIDs(expected).length &&
      sameEntityIDSet(normalized, expected);
  }

  function validateMaterializedCrew(scene, roster, spawnedData = {}) {
    const fleetRecord = spawnedData.fleetRecord || null;
    const memberBindings = Array.isArray(spawnedData.memberBindings)
      ? spawnedData.memberBindings
      : Array.isArray(spawnedData.roster)
        ? spawnedData.roster
        : Array.isArray(fleetRecord && fleetRecord.managedRoster)
          ? fleetRecord.managedRoster
          : [];
    const entityIDSource =
      Array.isArray(spawnedData.entityIDs)
        ? spawnedData.entityIDs
        : Array.isArray(fleetRecord && fleetRecord.entityIDs)
          ? fleetRecord.entityIDs
          : [
              ...(Array.isArray(fleetRecord && fleetRecord.miningWorkerEntityIDs)
                ? fleetRecord.miningWorkerEntityIDs
                : []),
              ...(Array.isArray(fleetRecord && fleetRecord.miningSupportEntityIDs)
                ? fleetRecord.miningSupportEntityIDs
                : []),
              ...(Array.isArray(fleetRecord && fleetRecord.haulerEntityIDs)
                ? fleetRecord.haulerEntityIDs
                : []),
            ];
    const entityIDs = normalizeEntityIDs(entityIDSource);
    if (
      !fleetRecord ||
      !Array.isArray(roster) ||
      memberBindings.length !== roster.length ||
      entityIDs.length !== roster.length ||
      new Set(entityIDs).size !== roster.length
    ) {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_MINING_CREW_PARTIAL_PRESENCE",
      };
    }
    const rosterByMemberID = new Map(
      roster.map((member) => [String(member.memberID || ""), member]),
    );
    const seenMemberIDs = new Set();
    const normalizedBindings = [];
    const expectedByRole = {
      miner: [],
      mining_support: [],
      hauler: [],
      combat: [],
    };
    for (const binding of memberBindings) {
      const memberID = String(binding && binding.memberID || "").trim();
      const entityID = toPositiveInt(binding && binding.entityID, 0);
      const member = rosterByMemberID.get(memberID) || null;
      const role = String(binding && binding.role || member && member.role || "").trim();
      const profileID = String(
        binding && binding.profileID || member && member.profileID || "",
      ).trim();
      const entity = entityID > 0 && scene && typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(entityID)
        : null;
      if (
        !member ||
        !entity ||
        seenMemberIDs.has(memberID) ||
        !expectedByRole[role] ||
        role !== String(member.role || "") ||
        profileID !== String(member.profileID || "")
      ) {
        return {
          success: false,
          errorMsg: "INDUSTRIAL_MINING_CREW_MEMBER_BINDING_INVALID",
        };
      }
      seenMemberIDs.add(memberID);
      expectedByRole[role].push(entityID);
      normalizedBindings.push({
        memberID,
        index: Math.max(0, Math.trunc(Number(binding.index) || member.slotIndex || 0)),
        entityID,
        role,
        profileID,
        entity,
        member,
      });
    }
    if (!sameEntityIDSet(entityIDs, normalizedBindings.map((binding) => binding.entityID))) {
      return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_PARTIAL_PRESENCE" };
    }
    const returnedMinerEntityIDs =
      spawnedData.minerEntityIDs ||
      fleetRecord.miningWorkerEntityIDs ||
      fleetRecord.workerEntityIDs;
    const returnedSupportEntityIDs =
      spawnedData.supportEntityIDs ||
      fleetRecord.miningSupportEntityIDs ||
      fleetRecord.supportEntityIDs;
    const returnedHaulerEntityIDs =
      spawnedData.haulerEntityIDs || fleetRecord.haulerEntityIDs;
    const returnedCombatEntityIDs =
      spawnedData.combatEntityIDs || fleetRecord.combatEntityIDs || [];
    if (
      !isExactEntityIDArray(returnedMinerEntityIDs, expectedByRole.miner) ||
      !isExactEntityIDArray(returnedSupportEntityIDs, expectedByRole.mining_support) ||
      !isExactEntityIDArray(returnedHaulerEntityIDs, expectedByRole.hauler) ||
      !isExactEntityIDArray(returnedCombatEntityIDs, expectedByRole.combat)
    ) {
      return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_ROLE_ARRAY_MISMATCH" };
    }
    return {
      success: true,
      data: {
        fleetRecord,
        entityIDs,
        memberBindings: normalizedBindings,
        minerEntityIDs: expectedByRole.miner,
        supportEntityIDs: expectedByRole.mining_support,
        haulerEntityIDs: expectedByRole.hauler,
        combatEntityIDs: expectedByRole.combat,
      },
    };
  }

  function applyCrewMemberNames(scene, validatedCrew, memberIdentities) {
    const identitiesByMemberID = new Map(
      (Array.isArray(memberIdentities) ? memberIdentities : [])
        .map((identity) => [String(identity && identity.member && identity.member.memberID || ""), identity]),
    );
    const changedEntities = [];
    for (const binding of validatedCrew.memberBindings) {
      const identity = identitiesByMemberID.get(binding.memberID) || null;
      const member = identity && identity.member || binding.member;
      const pilot = identity && identity.pilot || null;
      const actorID = String(
        identity && identity.actorID || member && member.pilotActorID || "",
      ).trim();
      const pilotName = String(
        pilot && pilot.characterName || member && member.pilotName || member && member.shipName || "",
      ).trim();
      const pilotIdentityID = toPositiveInt(
        pilot && pilot.characterID,
        toPositiveInt(member && member.pilotIdentityID, 0),
      );
      const previousPresentation = JSON.stringify({
        ownerID: binding.entity.ownerID,
        npcPilotCharacterID: binding.entity.npcPilotCharacterID,
        corporationID: binding.entity.corporationID,
        allianceID: binding.entity.allianceID,
        warFactionID: binding.entity.warFactionID,
        itemName: binding.entity.itemName,
      });
      binding.entity.ownerID = pilotIdentityID ||
        toPositiveInt(binding.entity.ownerID, 0);
      binding.entity.npcPilotCharacterID = pilotIdentityID || null;
      binding.entity.corporationID = toPositiveInt(
        pilot && pilot.corporationID,
        toPositiveInt(binding.entity.corporationID, 0),
      );
      binding.entity.allianceID = toPositiveInt(pilot && pilot.allianceID, 0);
      binding.entity.warFactionID = toPositiveInt(pilot && pilot.warFactionID, 0);
      binding.entity.securityStatus = Number.isFinite(Number(pilot && pilot.securityStatus))
        ? Number(pilot.securityStatus)
        : Number(binding.entity.securityStatus || 0);
      binding.entity.livingUniverseActorID = actorID || null;
      binding.entity.npcRole = binding.role;
      binding.entity.persistentShipIdentityID =
        toPositiveInt(member && member.shipIdentityID, 0) || null;
      binding.entity.persistentShipName =
        String(member && member.shipName || "").trim() || null;
      if (pilotName) {
        binding.entity.itemName = pilotName;
        binding.entity.slimName = pilotName;
      }
      const nextPresentation = JSON.stringify({
        ownerID: binding.entity.ownerID,
        npcPilotCharacterID: binding.entity.npcPilotCharacterID,
        corporationID: binding.entity.corporationID,
        allianceID: binding.entity.allianceID,
        warFactionID: binding.entity.warFactionID,
        itemName: binding.entity.itemName,
      });
      if (previousPresentation !== nextPresentation) {
        changedEntities.push(binding.entity);
      }
    }
    if (
      changedEntities.length > 0 &&
      scene &&
      typeof scene.broadcastSlimItemChanges === "function"
    ) {
      scene.broadcastSlimItemChanges(changedEntities);
    }
  }

  function buildCrewRuntimeMembers(contract, validatedCrew) {
    const bindingsByMemberID = new Map(
      validatedCrew.memberBindings.map((binding) => [binding.memberID, binding]),
    );
    return (Array.isArray(contract.members) ? contract.members : []).map((member) => {
      const binding = bindingsByMemberID.get(String(member && member.memberID || "")) || null;
      if (!binding) return cloneValue(member);
      return {
        ...cloneValue(member),
        runtimeEntityID: binding.entityID,
        runtimeShipItemID: toPositiveInt(binding.entity && binding.entity.itemID, binding.entityID),
        shipTypeID: toPositiveInt(binding.entity && binding.entity.typeID, member.shipTypeID),
        state: "in_space",
      };
    });
  }

  function destroyCrewRuntime(contract, reason) {
    if (typeof miningOperations.destroyManagedMiningFleetsByOwner !== "function") {
      return { success: true, data: { destroyedCount: 0 } };
    }
    return miningOperations.destroyManagedMiningFleetsByOwner({
      ...getOwnerOptions(contract),
      reason: String(reason || "crew_runtime_cleanup"),
    });
  }

  function requireCrewRuntimeDestroyed(contract, reason) {
    const destroyed = destroyCrewRuntime(contract, reason);
    return destroyed && destroyed.success === true
      ? destroyed
      : {
          success: false,
          errorMsg: "INDUSTRIAL_MINING_CREW_CLEANUP_FAILED",
          data: {
            reason: String(reason || "crew_runtime_cleanup"),
            cleanupResult: destroyed || null,
          },
        };
  }

  function hasCrewRuntimeBinding(contract) {
    return Boolean(
      toPositiveInt(contract && contract.runtimeFleetID, 0) > 0 ||
      normalizeEntityIDs(contract && contract.runtimeEntityIDs).length > 0 ||
      (Array.isArray(contract && contract.members) ? contract.members : [])
        .some((member) => toPositiveInt(member && member.runtimeEntityID, 0) > 0)
    );
  }

  function materializeMiningCrew(session, contract, runtimeOptions = {}) {
    // Shared by both crew kinds: a combat wing is a crew whose anchor is the
    // owner's ship and whose fleet escorts instead of mines.
    const combatCrew = isCombatCrewContract(contract);
    // A combat wing escorts rather than mines, so it needs crew mode but NOT the
    // mining role key -- which is why the chain is chosen here and the crews key
    // read on its own with isKeyEnabled. That asymmetry was the `!combatCrew &&`
    // clause in the four-line condition this replaced.
    const roleGate = combatCrew ? "industrialHirelings" : "industrialHirelings.mining";
    if (!on(roleGate)) return off(roleGate);
    if (!gates.isKeyEnabled("industrialMiningCrews", config)) return off("industrialMiningCrews");
    if (isNavigationInTransit(contract)) {
      return {
        success: true,
        data: {
          contract,
          deferred: true,
          reason: "navigation_in_transit",
          message: "The crew remains virtual while it follows its persisted route.",
        },
      };
    }
    if (!isNavigationAtAssignedSystem(contract)) {
      return {
        success: true,
        data: {
          contract,
          deferred: true,
          reason: "navigation_not_at_assignment",
          message: "The crew remains virtual until its persisted location reaches the assignment.",
        },
      };
    }
    // A gas crew works a gas site or nothing: with none assigned it is searching
    // (or waiting), never beside its employer.
    const gasCrew = isGasCrewContract(contract);
    if (gasCrew && toPositiveInt(contract && contract.assignedSiteID, 0) <= 0) {
      return {
        success: true,
        data: {
          contract,
          deferred: true,
          reason: "gas_search",
          message: "The gas crew stays virtual while it searches for a gas site.",
        },
      };
    }
    const resolvedRoster = resolveCrewRoster(contract);
    if (!resolvedRoster || resolvedRoster.success !== true) return resolvedRoster;
    // A combat wing has no remote site; its anchor is always the owner's ship.
    const assignedSiteID = !combatCrew && on("industrialHirelings.remoteSites")
      ? toPositiveInt(contract && contract.assignedSiteID, 0)
      : 0;
    const playerShipID = toPositiveInt(session && session._space && session._space.shipID, 0);
    let scene = null;
    let centerTarget = null;
    let miningAnchorID = playerShipID;
    if (assignedSiteID > 0) {
      const validation = getSiteCatalog().validateSite(
        assignedSiteID,
        toPositiveInt(contract && contract.assignedSystemID, 0),
        { assignedOnly: true },
      );
      if (!validation || validation.success !== true) return validation;
      scene = resolveScene(session, contract, runtimeOptions);
      if (!scene) {
        return {
          success: true,
          data: {
            contract,
            deferred: true,
            reason: "awaiting_observer",
            message: "Assignment saved; the complete mining crew will deploy when observed.",
          },
        };
      }
      centerTarget = resolveSiteAnchor(scene, validation, assignedSiteID);
      miningAnchorID = assignedSiteID;
      if (!centerTarget || !centerTarget.position) {
        return { success: false, errorMsg: "INDUSTRIAL_HIRELING_SITE_NOT_MATERIALIZED" };
      }
    } else {
      scene = resolveScene(session, contract, runtimeOptions);
      centerTarget = scene && typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(playerShipID)
        : null;
      if (!scene || !centerTarget) {
        return { success: false, errorMsg: "INDUSTRIAL_HIRELING_EMPLOYER_SHIP_NOT_FOUND" };
      }
    }

    let currentContract = {
      ...contract,
      members: resolvedRoster.data.roster,
    };
    const priorFleetID = toPositiveInt(contract.runtimeFleetID, 0);
    let existingFleet = priorFleetID > 0 &&
      typeof miningOperations.getManagedMiningFleet === "function"
      ? miningOperations.getManagedMiningFleet(priorFleetID, getOwnerOptions(contract))
      : null;
    if (!existingFleet && priorFleetID > 0) {
      const refreshed = readPersistedContract(contract);
      if (!refreshed || refreshed.success !== true) return refreshed;
      if (
        String(refreshed.data.state || "") !== "active" ||
        refreshed.data.order !==
          (combatCrew ? ORDER.FOLLOW_OWNER : ORDER.SUPPORT_MINING)
      ) {
        return buildStateChangedResult(refreshed.data);
      }
      const refreshedRoster = resolveCrewRoster(refreshed.data);
      if (!refreshedRoster || refreshedRoster.success !== true) return refreshedRoster;
      currentContract = {
        ...refreshed.data,
        members: refreshedRoster.data.roster,
      };
    }

    if (existingFleet) {
      const existingValidation = validateMaterializedCrew(scene, currentContract.members, {
        fleetRecord: existingFleet,
        entityIDs: existingFleet.entityIDs,
        memberBindings: existingFleet.managedRoster,
        minerEntityIDs: existingFleet.miningWorkerEntityIDs,
        supportEntityIDs: existingFleet.miningSupportEntityIDs,
        haulerEntityIDs: existingFleet.haulerEntityIDs,
      });
      if (!existingValidation || existingValidation.success !== true) {
        const destroyed = requireCrewRuntimeDestroyed(
          currentContract,
          "partial_crew_rejected",
        );
        if (!destroyed || destroyed.success !== true) return destroyed;
        releasePhysicalShip(currentContract);
        existingFleet = null;
      }
    }
    if (!existingFleet) {
      releasePhysicalShip(currentContract);
      if (hasCrewRuntimeBinding(currentContract)) {
        const cleared = clearBinding(currentContract, runtimeOptions.nowMs);
        if (!cleared || cleared.success !== true) return cleared;
        const clearedRoster = resolveCrewRoster(cleared.data);
        if (!clearedRoster || clearedRoster.success !== true) return clearedRoster;
        currentContract = {
          ...cleared.data,
          members: clearedRoster.data.roster,
        };
      }
    }
    const reservation = reservePhysicalShips(
      currentContract,
      scene.systemID,
      currentContract.members.length,
    );
    if (!reservation.success) {
      if (existingFleet) {
        const destroyed = requireCrewRuntimeDestroyed(
          currentContract,
          "crew_budget_denied",
        );
        if (!destroyed || destroyed.success !== true) return destroyed;
      }
      return reservation;
    }
    const identityResult = typeof getIdentityService().markCrewInSpace === "function"
      ? getIdentityService().markCrewInSpace(
          currentContract,
          scene.systemID,
          runtimeOptions.nowMs,
        )
      : { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_IDENTITY_UNAVAILABLE" };
    if (!identityResult || identityResult.success !== true) {
      if (existingFleet) {
        const destroyed = requireCrewRuntimeDestroyed(
          currentContract,
          "crew_identity_failed",
        );
        if (!destroyed || destroyed.success !== true) return destroyed;
      }
      releasePhysicalShip(currentContract);
      return identityResult;
    }
    const identityContract = identityResult.data.contract;
    if (existingFleet) {
      const validated = validateMaterializedCrew(scene, identityContract.members, {
        fleetRecord: existingFleet,
        entityIDs: existingFleet.entityIDs,
        memberBindings: existingFleet.managedRoster,
        minerEntityIDs: existingFleet.miningWorkerEntityIDs,
        supportEntityIDs: existingFleet.miningSupportEntityIDs,
        haulerEntityIDs: existingFleet.haulerEntityIDs,
      });
      if (!validated || validated.success !== true) {
        const destroyed = requireCrewRuntimeDestroyed(
          identityContract,
          "crew_reuse_validation_failed",
        );
        if (!destroyed || destroyed.success !== true) return destroyed;
        releasePhysicalShip(identityContract);
        markContractDocked(identityContract, runtimeOptions.nowMs);
        return validated;
      }
      applyCrewMemberNames(
        scene,
        validated.data,
        identityResult.data.memberIdentities,
      );
      return {
        success: true,
        data: {
          contract: identityContract,
          reused: true,
          fleetRecord: existingFleet,
          entityIDs: validated.data.entityIDs,
          minerEntityIDs: validated.data.minerEntityIDs,
          supportEntityIDs: validated.data.supportEntityIDs,
          haulerEntityIDs: validated.data.haulerEntityIDs,
        },
      };
    }
    if (typeof miningOperations.spawnManagedIndustrialMiningCrew !== "function") {
      releasePhysicalShip(identityContract);
      markContractDocked(identityContract, runtimeOptions.nowMs);
      return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_RUNTIME_UNAVAILABLE" };
    }
    const identitiesByMemberID = new Map(
      identityResult.data.memberIdentities.map((identity) => [
        String(identity.member && identity.member.memberID || ""),
        identity,
      ]),
    );
    const spawnRoster = identityContract.members.map((member) => {
      const identity = identitiesByMemberID.get(String(member.memberID || ""));
      return {
        ...cloneValue(member),
        memberID: String(member.memberID || ""),
        role: String(member.role || ""),
        profileID: String(member.profileID || ""),
        pilotIdentity: cloneValue(identity && identity.pilot),
        livingUniverseActorID: String(identity && identity.actorID || member.pilotActorID || ""),
        managedRole: String(member.role || ""),
      };
    });
    const spawned = miningOperations.spawnManagedIndustrialMiningCrew(scene, {
      ...getOwnerOptions(identityContract),
      source: combatCrew ? "industrial_combat_crew" : "industrial_mining_crew",
      fleetKind: combatCrew ? "escort" : "mining",
      // A gas crew's miners target gas clouds only.
      ...(gasCrew ? { resourceKind: "gas" } : {}),
      createdByCharacterID: identityContract.ownerCharacterID,
      targetShipID: miningAnchorID,
      centerTarget,
      roster: spawnRoster,
      onGridSupport: true,
      physicalShipLimit: spawnRoster.length,
      cargoOwnerID: identityContract.ownerCharacterID,
      cargoCorporationID: toPositiveInt(identityContract.ownerCorporationID, 0),
      cargoTransient: false,
      jetcanNamePrefix: String(identityContract.crewName || "Mining Crew"),
      // Where the crew undocks from, in preference order: the station that
      // holds its contract, then wherever it was last told to deliver. Mining
      // operations keeps whichever of them is in this system, and falls back
      // to the off-grid warp-in for a crew that has neither here.
      departureStationIDs: [
        toPositiveInt(identityContract.homeStationID, 0),
        toPositiveInt(identityContract.destinationStationID, 0),
      ],
      threatDoctrine: cloneValue({
        ...(
          resolvedRoster.data.crewPackage &&
          resolvedRoster.data.crewPackage.threatDoctrine ||
          {}
        ),
        ...(
          identityContract.quotedDoctrine &&
          identityContract.quotedDoctrine.threatDoctrine ||
          {}
        ),
      }),
      onManagedDroneStockChanged: buildManagedDroneStockChanged(identityContract),
      onManagedFleetDestroyed: buildManagedCleanup(identityContract),
      onOreMined: buildOreMined(identityContract),
      // A mining crew delivers ore, and compresses a full hold at its Orca or
      // Rorqual (services/mining/crewOreCompression) and jettisons compressed ore;
      // a miner out of the compressor's range holds its ore and flies to it. A crew
      // whose hulls carry no compressor (the Porpoise has no free high slot) mines
      // as before.
      ...(combatCrew ? {} : {
        onOreDelivered: buildOreDelivered(identityContract),
        // #530: industrialHirelingOreCompressionEnabled (default on), read when the crew spawns.
        oreCompression: {
          enabled: config.industrialHirelingOreCompressionEnabled !== false,
          outOfRange: "hold",
          jettison: "afterCompress",
        },
      }),
    });
    if (!spawned || spawned.success !== true || !spawned.data) {
      releasePhysicalShip(identityContract);
      markContractDocked(identityContract, runtimeOptions.nowMs);
      return spawned || { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_SPAWN_FAILED" };
    }
    const validated = validateMaterializedCrew(scene, identityContract.members, spawned.data);
    if (!validated || validated.success !== true) {
      const destroyed = requireCrewRuntimeDestroyed(
        identityContract,
        "partial_crew_rejected",
      );
      if (!destroyed || destroyed.success !== true) return destroyed;
      releasePhysicalShip(identityContract);
      markContractDocked(identityContract, runtimeOptions.nowMs);
      return validated;
    }
    applyCrewMemberNames(
      scene,
      validated.data,
      identityResult.data.memberIdentities,
    );
    if (typeof contractService.setCrewRuntimeBinding !== "function") {
      const destroyed = requireCrewRuntimeDestroyed(
        identityContract,
        "crew_binding_unavailable",
      );
      if (!destroyed || destroyed.success !== true) return destroyed;
      releasePhysicalShip(identityContract);
      markContractDocked(identityContract, runtimeOptions.nowMs);
      return {
        success: false,
        errorMsg: "INDUSTRIAL_MINING_CREW_RUNTIME_PERSISTENCE_UNAVAILABLE",
      };
    }
    const bound = contractService.setCrewRuntimeBinding({
      ownerCharacterID: identityContract.ownerCharacterID,
      contractID: identityContract.contractID,
      runtimeFleetID: validated.data.fleetRecord.fleetID,
      members: buildCrewRuntimeMembers(identityContract, validated.data),
      minerEntityIDs: validated.data.minerEntityIDs,
      supportEntityIDs: validated.data.supportEntityIDs,
      haulerEntityIDs: validated.data.haulerEntityIDs,
      combatEntityIDs: validated.data.combatEntityIDs,
    }, runtimeOptions.nowMs);
    if (!bound || bound.success !== true) {
      const destroyed = requireCrewRuntimeDestroyed(
        identityContract,
        "crew_bind_failed",
      );
      if (!destroyed || destroyed.success !== true) return destroyed;
      releasePhysicalShip(identityContract);
      markContractDocked(identityContract, runtimeOptions.nowMs);
      return bound || { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_BIND_FAILED" };
    }
    return {
      success: true,
      data: {
        contract: bound.data,
        reused: false,
        fleetRecord: validated.data.fleetRecord,
        entityIDs: validated.data.entityIDs,
        minerEntityIDs: validated.data.minerEntityIDs,
        supportEntityIDs: validated.data.supportEntityIDs,
        haulerEntityIDs: validated.data.haulerEntityIDs,
        combatEntityIDs: validated.data.combatEntityIDs,
      },
    };
  }

  // A combat wing materializes through the shared crew path; the fleet it
  // spawns is an escort fleet anchored on the owner's ship.
  function materializeCombatCrew(session, contract, runtimeOptions = {}) {
    if (!isCombatCrewContract(contract)) {
      return { success: false, errorMsg: "INDUSTRIAL_MINING_CREW_CONTRACT_NOT_FOUND" };
    }
    return materializeMiningCrew(session, contract, runtimeOptions);
  }

  function materializeMiner(session, contract, runtimeOptions = {}) {
    if (isCrewContract(contract)) {
      return materializeMiningCrew(session, contract, runtimeOptions);
    }
    if (isNavigationInTransit(contract) || !isNavigationAtAssignedSystem(contract)) {
      return {
        success: true,
        data: {
          contract,
          deferred: true,
          reason: isNavigationInTransit(contract)
            ? "navigation_in_transit"
            : "navigation_not_at_assignment",
          message: "The miner remains virtual until its persisted location reaches the assignment.",
        },
      };
    }
    if (!on("industrialHirelings.mining")) return off("industrialHirelings.mining");
    const assignedSiteID = on("industrialHirelings.remoteSites")
      ? toPositiveInt(contract && contract.assignedSiteID, 0)
      : 0;
    const playerShipID = toPositiveInt(session && session._space && session._space.shipID, 0);
    let scene = null;
    let centerTarget = null;
    let miningAnchorID = playerShipID;
    if (assignedSiteID > 0) {
      const validation = getSiteCatalog().validateSite(
        assignedSiteID,
        toPositiveInt(contract && contract.assignedSystemID, 0),
        { assignedOnly: true },
      );
      if (!validation || validation.success !== true) {
        return validation || {
          success: false,
          errorMsg: "INDUSTRIAL_HIRELING_SITE_NOT_FOUND",
        };
      }
      scene = resolveScene(session, contract, runtimeOptions);
      if (!scene) {
        return {
          success: true,
          data: {
            contract,
            deferred: true,
            reason: "awaiting_observer",
            message: "Assignment saved; the mining ship will deploy when a capsuleer enters that system.",
          },
        };
      }
      centerTarget = resolveSiteAnchor(scene, validation, assignedSiteID);
      miningAnchorID = assignedSiteID;
      if (!scene || !centerTarget || !centerTarget.position) {
        return {
          success: false,
          errorMsg: "INDUSTRIAL_HIRELING_SITE_NOT_MATERIALIZED",
        };
      }
    } else {
      scene = resolveScene(session, contract, runtimeOptions);
      centerTarget = scene && typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(playerShipID)
        : null;
      if (!scene || !centerTarget) {
        return { success: false, errorMsg: "INDUSTRIAL_HIRELING_EMPLOYER_SHIP_NOT_FOUND" };
      }
    }
    let currentContract = contract;
    const priorFleetID = toPositiveInt(contract.runtimeFleetID, 0);
    const existingFleet = priorFleetID > 0 &&
      typeof miningOperations.getManagedMiningFleet === "function"
      ? miningOperations.getManagedMiningFleet(priorFleetID, getOwnerOptions(contract))
      : null;
    if (!existingFleet && priorFleetID > 0) {
      const refreshed = readPersistedContract(contract);
      if (!refreshed || refreshed.success !== true) return refreshed;
      currentContract = refreshed.data;
      if (!isActiveContractOrder(currentContract, ROLE.MINER, ORDER.SUPPORT_MINING)) {
        return buildStateChangedResult(currentContract);
      }
    }
    const ownerOptions = getOwnerOptions(currentContract);
    if (!existingFleet && typeof miningOperations.destroyManagedMiningFleetsByOwner === "function") {
      miningOperations.destroyManagedMiningFleetsByOwner({
        ...ownerOptions,
        reason: "replace_stale_runtime",
      });
    }
    const reservation = reservePhysicalShip(currentContract, scene.systemID);
    if (!reservation.success) return reservation;
    const identityResult = getIdentityService().markInSpace(
      currentContract,
      scene.systemID,
      runtimeOptions.nowMs,
    );
    if (!identityResult || identityResult.success !== true) {
      if (!existingFleet) releasePhysicalShip(currentContract);
      return identityResult;
    }
    const identityContract = identityResult.data.contract;
    const identityOwnerOptions = getOwnerOptions(identityContract);
    if (existingFleet) {
      return {
        success: true,
        data: { contract: identityContract, reused: true, fleetRecord: existingFleet },
      };
    }
    const spawned = miningOperations.spawnManagedMiningFleet(scene, {
      ...identityOwnerOptions,
      source: "industrial_hireling",
      createdByCharacterID: identityContract.ownerCharacterID,
      targetShipID: miningAnchorID,
      centerTarget,
      minerAmount: 1,
      haulerAmount: 0,
      onGridSupport: true,
      physicalShipLimit: 1,
      cargoOwnerID: identityContract.ownerCharacterID,
      cargoCorporationID: toPositiveInt(identityContract.ownerCorporationID, 0),
      cargoTransient: false,
      jetcanNamePrefix: String(identityResult.data.pilot.characterName || "Hireling Miner"),
      pilotIdentity: identityResult.data.pilot,
      livingUniverseActorID: identityResult.data.actorID,
      managedRole: ROLE.MINER,
      onManagedDroneStockChanged: buildManagedDroneStockChanged(identityContract),
      onManagedFleetDestroyed: buildManagedCleanup(identityContract),
      onOreMined: buildOreMined(identityContract),
    });
    if (!spawned || spawned.success !== true || !spawned.data || !spawned.data.fleetRecord) {
      releasePhysicalShip(identityContract);
      getIdentityService().markDocked(identityContract, runtimeOptions.nowMs);
      return spawned || { success: false, errorMsg: "INDUSTRIAL_HIRELING_MINER_SPAWN_FAILED" };
    }
    const fleetRecord = spawned.data.fleetRecord;
    const entityIDs = Array.isArray(spawned.data.entityIDs) ? spawned.data.entityIDs : [];
    const firstEntity = entityIDs.length > 0 && typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(entityIDs[0])
      : null;
    const importedDroneStock = importPersistedManagedDroneStock(
      scene,
      identityContract,
      firstEntity,
      runtimeOptions.nowMs,
    );
    if (!importedDroneStock || importedDroneStock.success !== true) {
      miningOperations.destroyManagedMiningFleetsByOwner({
        ...identityOwnerOptions,
        reason: "drone_stock_import_failed",
      });
      releasePhysicalShip(identityContract);
      getIdentityService().markDocked(identityContract, runtimeOptions.nowMs);
      return importedDroneStock || {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_DRONE_STOCK_IMPORT_FAILED",
      };
    }
    const bound = contractService.setRuntimeBinding({
      ownerCharacterID: identityContract.ownerCharacterID,
      contractID: identityContract.contractID,
      runtimeFleetID: fleetRecord.fleetID,
      runtimeEntityIDs: entityIDs,
      pilotIdentityID: toPositiveInt(
        identityResult.data.pilot.characterID,
        toPositiveInt(identityContract.pilotIdentityID, 0),
      ),
      runtimeShipItemID: toPositiveInt(firstEntity && firstEntity.itemID, 0),
      shipTypeID: toPositiveInt(firstEntity && firstEntity.typeID, 0),
      shipName: String(firstEntity && firstEntity.itemName || "").trim() || null,
    }, runtimeOptions.nowMs);
    if (!bound || bound.success !== true) {
      miningOperations.destroyManagedMiningFleetsByOwner({
        ...identityOwnerOptions,
        reason: "bind_failed",
      });
      releasePhysicalShip(identityContract);
      getIdentityService().markDocked(identityContract, runtimeOptions.nowMs);
      return bound || { success: false, errorMsg: "INDUSTRIAL_HIRELING_BIND_FAILED" };
    }
    return {
      success: true,
      data: {
        contract: bound.data,
        reused: false,
        fleetRecord,
        entityIDs,
      },
    };
  }

  function materializeHauler(session, contract, runtimeOptions = {}) {
    if (isNavigationInTransit(contract) || !isNavigationAtAssignedSystem(contract)) {
      return {
        success: true,
        data: {
          contract,
          deferred: true,
          reason: isNavigationInTransit(contract)
            ? "navigation_in_transit"
            : "navigation_not_at_assignment",
          message: "The hauler remains virtual until its persisted location reaches the assignment.",
        },
      };
    }
    if (!on("industrialHirelings.hauling")) return off("industrialHirelings.hauling");
    const scene = resolveScene(session, contract);
    const playerShipID = toPositiveInt(session && session._space && session._space.shipID, 0);
    const centerTarget = scene && typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(playerShipID)
      : null;
    if (!scene || !centerTarget) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_EMPLOYER_SHIP_NOT_FOUND" };
    }
    let currentContract = contract;
    const priorFleetID = toPositiveInt(contract.runtimeFleetID, 0);
    const existingFleet = priorFleetID > 0 &&
      typeof miningOperations.getManagedMiningFleet === "function"
      ? miningOperations.getManagedMiningFleet(priorFleetID, getOwnerOptions(contract))
      : null;
    if (!existingFleet && priorFleetID > 0) {
      const refreshed = readPersistedContract(contract);
      if (!refreshed || refreshed.success !== true) return refreshed;
      currentContract = refreshed.data;
      if (!isActiveContractOrder(currentContract, ROLE.HAULER, ORDER.HAUL_OPERATION)) {
        return buildStateChangedResult(currentContract);
      }
    }
    const identityResult = getIdentityService().markInSpace(
      currentContract,
      scene.systemID,
      runtimeOptions.nowMs,
    );
    if (!identityResult || identityResult.success !== true) return identityResult;
    const identityContract = identityResult.data.contract;
    const ownerOptions = getOwnerOptions(identityContract);
    if (existingFleet) {
      const reservation = reservePhysicalShip(identityContract, scene.systemID);
      if (!reservation.success) return reservation;
      return {
        success: true,
        data: { contract: identityContract, reused: true, fleetRecord: existingFleet },
      };
    }

    const reserved = cargoCustody.reserveNearestContainer({
      scene,
      contract: identityContract,
      referenceEntity: centerTarget,
    }, runtimeOptions.nowMs);
    if (!reserved || reserved.success !== true || !reserved.data || !reserved.data.manifest) {
      return reserved || { success: false, errorMsg: "INDUSTRIAL_HIRELING_CARGO_RESERVE_FAILED" };
    }
    const manifest = reserved.data.manifest;
    if (manifest.status === "in_transit") {
      return {
        success: true,
        data: {
          contract: identityContract,
          manifest,
          reused: true,
          inTransit: true,
          message: `Cargo is already in transit to ${manifest.destinationStationID}.`,
        },
      };
    }
    const sourceEntity = reserved.data.sourceEntity ||
      (typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(toPositiveInt(manifest.sourceContainerID, 0))
        : null);
    if (!sourceEntity) {
      cargoCustody.cancelReservation(manifest.manifestID, runtimeOptions.nowMs);
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_JETCAN_NOT_FOUND" };
    }
    if (typeof miningOperations.destroyManagedMiningFleetsByOwner === "function") {
      miningOperations.destroyManagedMiningFleetsByOwner({
        ...ownerOptions,
        reason: "replace_stale_runtime",
      });
    }
    if (typeof miningOperations.spawnManagedMiningHauler !== "function") {
      cargoCustody.cancelReservation(manifest.manifestID, runtimeOptions.nowMs);
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_HAULER_RUNTIME_UNAVAILABLE" };
    }
    const reservation = reservePhysicalShip(identityContract, scene.systemID);
    if (!reservation.success) {
      cargoCustody.cancelReservation(manifest.manifestID, runtimeOptions.nowMs);
      return reservation;
    }
    const spawned = miningOperations.spawnManagedMiningHauler(scene, {
      ...ownerOptions,
      source: "industrial_hireling",
      createdByCharacterID: identityContract.ownerCharacterID,
      targetShipID: playerShipID,
      centerTarget,
      externalContainerID: manifest.sourceContainerID,
      externalManifestID: manifest.manifestID,
      physicalShipLimit: 1,
      cargoOwnerID: identityContract.ownerCharacterID,
      cargoCorporationID: toPositiveInt(identityContract.ownerCorporationID, 0),
      pilotIdentity: identityResult.data.pilot,
      livingUniverseActorID: identityResult.data.actorID,
      managedRole: ROLE.HAULER,
      onManagedFleetDestroyed: buildManagedCleanup(identityContract),
      externalContainerCollector(collection) {
        if (toPositiveInt(collection && collection.containerID, 0) !== manifest.sourceContainerID) {
          return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CARGO_SOURCE_MISMATCH" };
        }
        return cargoCustody.collectReservedManifest(
          manifest.manifestID,
          collection && collection.nowMs,
        );
      },
    });
    if (!spawned || spawned.success !== true || !spawned.data || !spawned.data.fleetRecord) {
      releasePhysicalShip(identityContract);
      cargoCustody.cancelReservation(manifest.manifestID, runtimeOptions.nowMs);
      return spawned || { success: false, errorMsg: "INDUSTRIAL_HIRELING_HAULER_SPAWN_FAILED" };
    }
    const fleetRecord = spawned.data.fleetRecord;
    const entityIDs = Array.isArray(spawned.data.entityIDs) ? spawned.data.entityIDs : [];
    const firstEntity = entityIDs.length > 0 && typeof scene.getEntityByID === "function"
      ? scene.getEntityByID(entityIDs[0])
      : null;
    const bound = contractService.setRuntimeBinding({
      ownerCharacterID: identityContract.ownerCharacterID,
      contractID: identityContract.contractID,
      runtimeFleetID: fleetRecord.fleetID,
      runtimeEntityIDs: entityIDs,
      pilotIdentityID: toPositiveInt(
        identityResult.data.pilot.characterID,
        toPositiveInt(identityContract.pilotIdentityID, 0),
      ),
      runtimeShipItemID: toPositiveInt(firstEntity && firstEntity.itemID, 0),
      shipTypeID: toPositiveInt(firstEntity && firstEntity.typeID, 0),
      shipName: String(firstEntity && firstEntity.itemName || "").trim() || null,
    }, runtimeOptions.nowMs);
    if (!bound || bound.success !== true) {
      miningOperations.destroyManagedMiningFleetsByOwner({
        ...ownerOptions,
        reason: "bind_failed",
      });
      releasePhysicalShip(identityContract);
      cargoCustody.cancelReservation(manifest.manifestID, runtimeOptions.nowMs);
      return bound || { success: false, errorMsg: "INDUSTRIAL_HIRELING_BIND_FAILED" };
    }
    return {
      success: true,
      data: {
        contract: bound.data,
        manifest,
        reused: false,
        fleetRecord,
        entityIDs,
        message:
          `Hauler is warping to can ${manifest.sourceContainerID}; ` +
          `delivery is locked to station ${manifest.destinationStationID}.`,
      },
    };
  }

  function applyOrder(session, contract, runtimeOptions = {}) {
    if (!contract || !contract.contractID) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_CONTRACT_NOT_FOUND" };
    }
    // A gas crew's plain mine order starts its search. The crew stays virtual
    // (stood down wherever it was) and flies its search legs.
    if (
      isGasCrewContract(contract) &&
      String(contract.state || "") === "active" &&
      contract.order === ORDER.SUPPORT_MINING &&
      toPositiveInt(contract.assignedSiteID, 0) <= 0
    ) {
      // Gas sites are remote sites: with those off, or gas crews off (#577:
      // industrialHirelingGasSitesEnabled, under remote sites), it has nowhere to mine.
      if (!on("industrialHirelings.gasSites")) return off("industrialHirelings.gasSites");
      // A crew already searching is virtual already: nothing to stand down.
      const virtualized = contract.gasSearch
        ? { success: true, data: { contract } }
        : standDown(session, contract, runtimeOptions);
      if (!virtualized || virtualized.success !== true) return virtualized;
      const current = (virtualized.data && virtualized.data.contract) || contract;
      if (current.gasSearch) {
        // Mine again while it searches: the search carries on as it was.
        const nowMs = Number(runtimeOptions.nowMs) || Date.now();
        const status = formatGasSearchStatus(describeGasSearch(current, nowMs), nowMs);
        return {
          success: true,
          data: { contract: current, deferred: true, reason: "gas_search",
            message: `Already searching for gas${status ? ` (${status.replace(/^searching: ?/, "")})` : ""}.` },
        };
      }
      const started = getGasSearch().start(
        current,
        Number(runtimeOptions.nowMs) || Date.now(),
      );
      if (!started || started.success !== true) return started;
      return {
        success: true,
        data: { ...started.data, deferred: true, reason: "gas_search" },
      };
    }
    if (isNavigationInTransit(contract)) {
      const virtualized = standDown(session, contract, runtimeOptions);
      if (!virtualized || virtualized.success !== true) return virtualized;
      return {
        success: true,
        data: {
          ...(virtualized.data || {}),
          deferred: true,
          reason: "navigation_in_transit",
          message: formatTravelMessage(contract, runtimeOptions.nowMs),
        },
      };
    }
    if (!isNavigationAtAssignedSystem(contract)) {
      const virtualized = standDown(session, contract, runtimeOptions);
      if (!virtualized || virtualized.success !== true) return virtualized;
      return {
        success: true,
        data: {
          ...(virtualized.data || {}),
          deferred: true,
          reason: "navigation_not_at_assignment",
          message: "The crew remains virtual until its persisted location reaches the assignment.",
        },
      };
    }
    if (isCombatCrewContract(contract)) {
      return String(contract.state || "") === "active" &&
        contract.order === ORDER.FOLLOW_OWNER
        ? materializeCombatCrew(session, contract, runtimeOptions)
        : standDown(session, contract, runtimeOptions);
    }
    if (isMiningCrewContract(contract)) {
      return String(contract.state || "") === "active" &&
        contract.order === ORDER.SUPPORT_MINING
        ? materializeMiningCrew(session, contract, runtimeOptions)
        : standDown(session, contract, runtimeOptions);
    }
    if (contract.role === ROLE.MINER && contract.order === ORDER.SUPPORT_MINING) {
      return materializeMiner(session, contract, runtimeOptions);
    }
    if (contract.role === ROLE.HAULER && contract.order === ORDER.HAUL_OPERATION) {
      return materializeHauler(session, contract, runtimeOptions);
    }
    return standDown(session, contract, runtimeOptions);
  }

  // A miner on support mining at a remote site whose route has finished,
  // whatever has become of the site.
  function isSiteMiningAtAssignedSystem(contract) {
    if (
      !on("industrialHirelings.remoteSites") ||
      !contract ||
      (
        contract.role !== ROLE.MINER &&
        !isMiningCrewContract(contract)
      ) ||
      String(contract.state || "") !== "active" ||
      contract.order !== ORDER.SUPPORT_MINING ||
      isNavigationInTransit(contract)
    ) {
      return false;
    }
    const assignedSiteID = toPositiveInt(contract.assignedSiteID, 0);
    const assignedSystemID = toPositiveInt(contract.assignedSystemID, 0);
    if (!assignedSiteID || !assignedSystemID) return false;
    return isNavigationAtAssignedSystem(contract);
  }

  function isPersistentSiteMiningContract(contract) {
    if (!isSiteMiningAtAssignedSystem(contract)) return false;
    const validation = getSiteCatalog().validateSite(
      toPositiveInt(contract.assignedSiteID, 0),
      toPositiveInt(contract.assignedSystemID, 0),
      { assignedOnly: true },
    );
    return Boolean(validation && validation.success === true);
  }

  // A combat wing that should be flying wherever its owner is: the follow
  // analogue of isPersistentSiteMiningContract, minus the site -- the
  // "site" is the owner's ship, recorded as assignedSystemID/assignedTargetID.
  function isActiveFollowContract(contract) {
    return Boolean(
      isCombatCrewContract(contract) &&
      String(contract.state || "") === "active" &&
      contract.order === ORDER.FOLLOW_OWNER &&
      !isNavigationInTransit(contract) &&
      toPositiveInt(contract.assignedSystemID, 0) > 0 &&
      isNavigationAtAssignedSystem(contract),
    );
  }

  // A mining crew whose route finished and whose work is its employer's grid
  // rather than a fixed site. The mining half of isActiveFollowContract, and
  // it exists for the same reason: a crew sent to a site is stood up by the
  // scene lifecycle, and a crew told to mine beside its employer is not.
  function isArrivedOwnerAnchoredMiningContract(contract) {
    return Boolean(
      isMiningCrewContract(contract) &&
      !isGasCrewContract(contract) &&
      String(contract.state || "") === "active" &&
      contract.order === ORDER.SUPPORT_MINING &&
      toPositiveInt(contract.assignedSiteID, 0) <= 0 &&
      !isNavigationInTransit(contract) &&
      toPositiveInt(contract.assignedSystemID, 0) > 0 &&
      isNavigationAtAssignedSystem(contract),
    );
  }

  function isSceneLifecycleContract(contract) {
    return isPersistentSiteMiningContract(contract) || isActiveFollowContract(contract);
  }

  // The unobserved pass only takes ships out of space, so it does not ask
  // whether the site still exists. An ore anomaly can end while its crew is in
  // space; the crew is stood down with the rest (its ore settled, its place in
  // the physical-ship budget freed) instead of staying in an empty system.
  function isUnobservedLifecycleContract(contract) {
    return isSiteMiningAtAssignedSystem(contract) || isActiveFollowContract(contract);
  }

  function getObservedSceneForContract(contract) {
    const scene = getLoadedScene(toPositiveInt(contract && contract.assignedSystemID, 0));
    return hasObservers(scene) ? scene : null;
  }

  function getReconcileBatchSize(runtimeOptions = {}) {
    return Math.max(
      1,
      Math.min(
        16,
        toPositiveInt(
          runtimeOptions.maxContracts,
          toPositiveInt(config.industrialHirelingsMaxJobsPerPass, 4),
        ),
      ),
    );
  }

  // A crew sent to an ore anomaly moves on once the anomaly is mined out or
  // gone: to the lowest-numbered ore anomaly in the same system that no crew
  // (any employer's) is assigned to and that passes the ore-anomaly rules and
  // the NPC wings' claims (catalog.checkOreAnomalyChoice; the system's list is
  // read once, and only when a crew has to move), else to such a belt there,
  // trying each in turn until one is accepted. A belt never ends, so a site id that
  // resolves to neither was an anomaly. The crew is stood down first (its ore
  // is settled as on any stand-down), assigned the new site, and its
  // Industrial Operations bookmark follows; this pass then deploys it there.
  // With nothing free it stays stood down. When the dungeon runtime cannot be
  // read, nothing moves. Returns how many moved.
  // `scene` is the loaded scene or null (a crew can only be in space in a
  // loaded one); `contracts` are the system's active contracts.
  // One NPC dispatch pass serves every claim question of one move-on (the
  // pass is built lazily, so a move-on that asks nothing walks nothing).
  function moveOnFromFinishedOreAnomalies(...args) {
    const catalog = getSiteCatalog();
    return typeof catalog.withOreAnomalyClaims === "function"
      ? catalog.withOreAnomalyClaims(() => moveOnInOneClaimsPass(...args))
      : moveOnInOneClaimsPass(...args);
  }

  function moveOnInOneClaimsPass(systemIDArg, scene, contracts, observerSession, runtimeOptions = {}) {
    if (!on("industrialHirelings.remoteSites")) return 0;
    const catalog = getSiteCatalog();
    if (typeof catalog.listOreAnomaliesForSystem !== "function") return 0;
    const systemID = toPositiveInt(systemIDArg, 0);
    if (!systemID) return 0;
    // Only an active site miner in this system can need a move. Most passes
    // have none, and then the dungeon runtime is not read at all.
    const eligible = contracts.filter((contract) => (
      String(contract && contract.state || "") === "active" &&
      contract.role === ROLE.MINER &&
      // A gas crew moves on in reconcileGasSearches, to gas sites only.
      !isGasCrewContract(contract) &&
      contract.order === ORDER.SUPPORT_MINING &&
      toPositiveInt(contract.assignedSiteID, 0) > 0 &&
      !isNavigationInTransit(contract) &&
      isNavigationAtAssignedSystem(contract) &&
      toPositiveInt(contract.assignedSystemID, 0) === systemID
    ));
    if (eligible.length === 0) return 0;
    const anomalies = catalog.listOreAnomaliesForSystem(systemID);
    if (!anomalies) return 0;
    const liveAnomalyIDs = new Set(anomalies.map((site) => site.itemID));
    // Belts are static: one read answers both "is this crew's site a belt"
    // and "which belts could it move to", with no second dungeon read.
    const beltIDs = catalog.listSitesForSystem(systemID).map((site) => site.siteID);
    const beltIDSet = new Set(beltIDs);
    // Every listed crew holds its site, a paused one included: it keeps its
    // assignment and returns to it when resumed.
    const taken = new Set(
      contracts
        .map((contract) => toPositiveInt(contract && contract.assignedSiteID, 0))
        .filter(Boolean),
    );
    let moved = 0;
    let usableIDs;
    for (const contract of eligible) {
      const finishedSiteID = toPositiveInt(contract.assignedSiteID, 0);
      if (liveAnomalyIDs.has(finishedSiteID) || beltIDSet.has(finishedSiteID)) continue;
      if (usableIDs === undefined) {
        usableIDs = typeof catalog.listUsableOreAnomalyIDs === "function"
          ? catalog.listUsableOreAnomalyIDs(systemID)
          : null;
      }
      const freeAnomalyIDs = anomalies
        .filter((site) => !taken.has(site.itemID) && usableIDs && typeof catalog.checkOreAnomalyChoice === "function" &&
          catalog.checkOreAnomalyChoice(site, contract.contractID, { usableIDs }).success === true)
        .map((site) => site.itemID);
      const candidates = freeAnomalyIDs
        .concat(beltIDs)
        .filter((siteID) => !taken.has(siteID));
      const bound = toPositiveInt(contract.runtimeFleetID, 0) > 0 ||
        (Array.isArray(contract.runtimeEntityIDs) && contract.runtimeEntityIDs.length > 0);
      if (bound) {
        const down = standDown(observerSession, contract, { ...runtimeOptions, scene: scene || undefined });
        if (!down || down.success !== true) continue;
      }
      const nowMs = Number(runtimeOptions.nowMs) || Date.now();
      for (const next of candidates) {
        const assigned = contractService.assignSite({
          ownerCharacterID: contract.ownerCharacterID,
          contractID: contract.contractID,
          assignedSiteID: next,
          commandID: `ore-anomaly-move-on:${finishedSiteID}:${next}:${nowMs}`,
        }, nowMs);
        if (!assigned || assigned.success !== true) continue;
        taken.add(next);
        moved += 1;
        try {
          syncBookmark(assigned.data || { ...contract, assignedSiteID: next });
        } catch (_error) {
          // The bookmark catches up on the next order; the move stands.
        }
        break;
      }
    }
    return moved;
  }

  // The move-on also runs on the hireling scheduler pass, so it does not wait
  // for a player to enter the system. At most once per
  // ORE_ANOMALY_CHECK_INTERVAL_MS and for at most maxJobs systems per run, in
  // turn. Cost per run: a belt lookup (in memory) per site miner in the active
  // contract list, then one dungeon summary-index read per system that holds
  // a crew at a non-belt site; the rules' site list only when a crew must
  // move. A crew moved in a watched system is deployed by the scene lifecycle;
  // in an empty one it deploys when a player arrives, as any remote site crew.
  // A crew stood down whose new site was refused keeps its dead site and is
  // tried again on the next run.
  let nextOreAnomalyCheckAtMs = 0;
  let oreAnomalySystemCursor = 0;
  function reconcileFinishedOreAnomalies(runtimeOptions = {}) {
    if (!on("industrialHirelings.remoteSites")) return { success: true, data: { skipped: true, reason: "remote_sites_off" } };
    const nowMs = Number(runtimeOptions.nowMs) || Date.now();
    if (nowMs < nextOreAnomalyCheckAtMs) return { success: true, data: { skipped: true, reason: "not_due" } };
    nextOreAnomalyCheckAtMs = nowMs + ORE_ANOMALY_CHECK_INTERVAL_MS;
    if (typeof contractService.listActiveContracts !== "function") {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_ACTIVE_CONTRACT_LIST_UNAVAILABLE" };
    }
    const listed = contractService.listActiveContracts();
    if (!listed || listed.success !== true) return listed;
    const catalog = getSiteCatalog();
    const contracts = listed.data && listed.data.contracts || [];
    const systemIDs = [...new Set(contracts
      .filter((contract) => (
        isSiteMiningAtAssignedSystem(contract) &&
        !isGasCrewContract(contract) &&
        !(typeof catalog.isAsteroidBelt === "function" && catalog.isAsteroidBelt(contract.assignedSiteID))
      ))
      .map((contract) => toPositiveInt(contract.assignedSystemID, 0)))]
      .sort((left, right) => left - right);
    const maxSystems = Math.max(1, Math.trunc(Number(runtimeOptions.maxSystems) ||
      Number(config.industrialHirelingsMaxJobsPerPass) || 4));
    const start = systemIDs.findIndex((systemID) => systemID > oreAnomalySystemCursor);
    const ordered = start > 0 ? systemIDs.slice(start).concat(systemIDs.slice(0, start)) : systemIDs;
    const due = ordered.slice(0, maxSystems);
    if (due.length > 0) oreAnomalySystemCursor = due[due.length - 1];
    let movedCount = 0;
    for (const systemID of due) {
      const scene = getLoadedScene(systemID);
      const observer = hasObservers(scene) ? scene.sessions.values().next().value : null;
      const moved = moveOnFromFinishedOreAnomalies(
        systemID,
        scene,
        contracts.filter((contract) => toPositiveInt(contract.assignedSystemID, 0) === systemID),
        observer,
        { nowMs },
      );
      movedCount += moved;
      if (moved > 0 && observer) {
        try {
          getSceneLifecycle().handleSceneObserved(scene, observer, { nowMs });
        } catch (_error) {
          // The next session to enter the system deploys it instead.
        }
      }
    }
    return { success: true, data: { checkedSystems: due.length, movedCount } };
  }

  // Gas crews on the scheduler pass: step each search (survey, take a site,
  // fly on, stand by), and move a crew on whose gas site ran out, expired or
  // went. At most once per GAS_SEARCH_CHECK_INTERVAL_MS and maxJobs contracts a
  // run, in turn by a cursor. The gas crew list is rebuilt only when a contract
  // is written (the store's write count), so a world with no gas crew pays one
  // cached-list check a run; a site check reads one system's gas sites.
  let nextGasSearchCheckAtMs = 0;
  let gasSearchCursor = "";
  let gasCrewListCache = null;
  function listGasCrewContracts() {
    const store = typeof contractService.getContractWriteCount === "function"
      ? contractService
      : null;
    const writeCount = store ? store.getContractWriteCount() : null;
    if (writeCount !== null && gasCrewListCache && gasCrewListCache.writeCount === writeCount) {
      return gasCrewListCache.contracts;
    }
    const listed = contractService.listActiveContracts();
    if (!listed || listed.success !== true) return null;
    const contracts = (listed.data && listed.data.contracts || [])
      .filter((contract) => (
        isGasCrewContract(contract) &&
        String(contract.state || "") === "active" &&
        contract.order === ORDER.SUPPORT_MINING
      ));
    if (writeCount !== null) gasCrewListCache = { writeCount, contracts };
    return contracts;
  }

  function reconcileGasSearches(runtimeOptions = {}) {
    if (!on("industrialHirelings.remoteSites")) return { success: true, data: { skipped: true, reason: "remote_sites_off" } };
    // #577: gas crews off pauses every search and move-on (no survey, so no site seeding).
    if (!on("industrialHirelings.gasSites")) return { success: true, data: { skipped: true, reason: "gas_sites_off" } };
    const nowMs = Number(runtimeOptions.nowMs) || Date.now();
    if (nowMs < nextGasSearchCheckAtMs) return { success: true, data: { skipped: true, reason: "not_due" } };
    nextGasSearchCheckAtMs = nowMs + GAS_SEARCH_CHECK_INTERVAL_MS;
    if (typeof contractService.listActiveContracts !== "function") {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_ACTIVE_CONTRACT_LIST_UNAVAILABLE" };
    }
    const all = listGasCrewContracts();
    if (!all) return { success: false, errorMsg: "INDUSTRIAL_HIRELING_ACTIVE_CONTRACT_LIST_FAILED" };
    // A siteless gas mine order with no search and no note is one whose search
    // never got saved (the process stopped between the order and its start):
    // it is started here, or it would wait for a site forever. One with a note
    // is a search that ended and could not stand by; it waits for an order.
    const unstarted = (contract) => (
      !contract.gasSearch && !contract.siteNote &&
      toPositiveInt(contract.assignedSiteID, 0) <= 0 &&
      !isNavigationInTransit(contract)
    );
    const work = all.filter((contract) => (
      contract.gasSearch || unstarted(contract) ||
      (toPositiveInt(contract.assignedSiteID, 0) > 0 && isSiteMiningAtAssignedSystem(contract))
    ));
    if (work.length === 0) return { success: true, data: { checked: 0, steps: {}, movedCount: 0 } };
    const maxJobs = Math.max(1, Math.trunc(Number(runtimeOptions.maxContracts) ||
      Number(config.industrialHirelingsMaxJobsPerPass) || 4));
    const start = work.findIndex((contract) => String(contract.contractID) > gasSearchCursor);
    const ordered = start > 0 ? work.slice(start).concat(work.slice(0, start)) : work;
    const due = ordered.slice(0, maxJobs);
    if (due.length > 0) gasSearchCursor = String(due[due.length - 1].contractID);
    const catalog = getSiteCatalog();
    const sitesBySystem = new Map();
    const steps = {};
    let movedCount = 0;
    const observe = (contract) => {
      const scene = getLoadedScene(toPositiveInt(contract && contract.assignedSystemID, 0));
      const observer = hasObservers(scene) ? scene.sessions.values().next().value : null;
      if (!observer) return;
      try {
        getSceneLifecycle().handleSceneObserved(scene, observer, { nowMs });
      } catch (_error) {
        // The next session to enter the system deploys it instead.
      }
    };
    for (const listedContract of due) {
      // Re-read: the cached list may predate this run's own writes.
      const contract = typeof contractService.getContract === "function"
        ? contractService.getContract(listedContract.contractID) || listedContract
        : listedContract;
      try {
        if (contract.state === "active" && contract.order === ORDER.SUPPORT_MINING && unstarted(contract)) {
          const started = getGasSearch().start(contract, nowMs);
          steps.started = (steps.started || 0) + 1;
          if (!started || started.success !== true) {
            getLogger().warn(`[IndustrialHirelings] gas search start failed contract=${contract.contractID}: ${started && started.errorMsg}`);
            // A note, so a start that cannot succeed is not tried every pass.
            contractService.setGasSearch({ contractID: contract.contractID, gasSearch: null,
              siteNote: `could not start a gas search (${started && started.errorMsg || "unknown"})` }, nowMs);
          }
          continue;
        }
        if (contract.gasSearch && toPositiveInt(contract.assignedSiteID, 0) <= 0) {
          const outcome = getGasSearch().step(contract, nowMs);
          if (outcome) steps[outcome] = (steps[outcome] || 0) + 1;
          if (outcome === "found") {
            const found = typeof contractService.getContract === "function"
              ? contractService.getContract(contract.contractID)
              : null;
            observe(found || contract);
          }
          continue;
        }
        const siteID = toPositiveInt(contract.assignedSiteID, 0);
        const systemID = toPositiveInt(contract.assignedSystemID, 0);
        if (!siteID || !systemID || !isSiteMiningAtAssignedSystem(contract)) continue;
        if (!sitesBySystem.has(systemID)) sitesBySystem.set(systemID, catalog.listGasSitesForSystem(systemID));
        const sites = sitesBySystem.get(systemID);
        if (!sites) continue; // unreadable now: nothing moves
        const site = sites.find((entry) => entry.itemID === siteID) || null;
        const finished = !site || site.totalRemainingQuantity <= 0 ||
          (site.expiresAtMs > 0 && nowMs >= site.expiresAtMs);
        if (!finished) continue;
        const bound = toPositiveInt(contract.runtimeFleetID, 0) > 0 ||
          (Array.isArray(contract.runtimeEntityIDs) && contract.runtimeEntityIDs.length > 0);
        if (bound) {
          const scene = getLoadedScene(systemID);
          const observer = hasObservers(scene) ? scene.sessions.values().next().value : null;
          const down = standDown(observer, contract, { nowMs, scene: scene || undefined });
          if (!down || down.success !== true) continue;
        }
        const refreshed = typeof contractService.getContract === "function"
          ? contractService.getContract(contract.contractID) || contract
          : contract;
        const moved = getGasSearch().moveOn(refreshed, siteID, nowMs);
        if (moved && moved.success === true) {
          movedCount += 1;
          if (moved.data && moved.data.siteID) observe(moved.data.contract);
        }
      } catch (error) {
        getLogger().warn(`[IndustrialHirelings] gas search pass failed contract=${contract.contractID}: ${error.message}`);
      }
    }
    return { success: true, data: { checked: due.length, steps, movedCount } };
  }

  function reconcileForObservedScene(scene, runtimeOptions = {}) {
    // Remote sites gate the mining predicate inside
    // isPersistentSiteMiningContract; follow contracts need no sites, so the
    // pass itself only requires the module to be on.
    if (!on("industrialHirelings")) return off("industrialHirelings");
    const systemID = toPositiveInt(scene && scene.systemID, 0);
    if (!systemID) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_SYSTEM_REQUIRED" };
    }
    if (!hasObservers(scene)) {
      return {
        success: true,
        data: {
          enabled: true,
          systemID,
          totalMatchingCount: 0,
          processedCount: 0,
          deployedCount: 0,
          staleCount: 0,
          rematerializedCount: 0,
          hasMore: false,
          skippedReason: "scene_unobserved",
        },
      };
    }
    if (typeof contractService.listForAssignedSystem !== "function") {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_SYSTEM_LIST_UNAVAILABLE" };
    }
    let listed = contractService.listForAssignedSystem(systemID);
    if (!listed || listed.success !== true) return listed;
    const observerSession = runtimeOptions.observerSession ||
      (scene.sessions instanceof Map ? scene.sessions.values().next().value : null) ||
      null;
    // Once per pass: a paginated pass's later batches skip it. The scene
    // lifecycle resets offset to 0 between batches and excludes what it has
    // done through processedContractIDs, so either marks a later batch.
    const firstBatch = !(Math.trunc(Number(runtimeOptions.offset) || 0) > 0) &&
      !(Array.isArray(runtimeOptions.processedContractIDs) && runtimeOptions.processedContractIDs.length > 0);
    if (firstBatch && moveOnFromFinishedOreAnomalies(systemID, scene, listed.data.contracts || [], observerSession, runtimeOptions) > 0) {
      listed = contractService.listForAssignedSystem(systemID);
      if (!listed || listed.success !== true) return listed;
    }
    const processedContractIDs = new Set(
      (Array.isArray(runtimeOptions.processedContractIDs)
        ? runtimeOptions.processedContractIDs
        : [])
        .map((value) => String(value || "").trim())
        .filter(Boolean),
    );
    const matchingContracts = (listed.data.contracts || [])
      .filter(isSceneLifecycleContract)
      .filter((contract) => !processedContractIDs.has(String(contract.contractID || "")));
    const offset = Math.max(0, Math.trunc(Number(runtimeOptions.offset) || 0));
    const maxContracts = getReconcileBatchSize(runtimeOptions);
    const contracts = matchingContracts.slice(offset, offset + maxContracts);
    let deployedCount = 0;
    let staleCount = 0;
    let rematerializedCount = 0;
    const failures = [];
    for (const contract of contracts) {
      const fleetID = toPositiveInt(contract.runtimeFleetID, 0);
      const hasRuntimeBinding = fleetID > 0 ||
        (Array.isArray(contract.runtimeEntityIDs) && contract.runtimeEntityIDs.length > 0);
      const fleet = fleetID > 0 && typeof miningOperations.getManagedMiningFleet === "function"
        ? miningOperations.getManagedMiningFleet(fleetID, getOwnerOptions(contract))
        : null;
      if (fleet) {
        if (isCrewContract(contract)) {
          const reconciledCrew = materializeMiningCrew(
            observerSession,
            contract,
            {
              ...runtimeOptions,
              scene,
            },
          );
          if (
            !reconciledCrew ||
            reconciledCrew.success !== true ||
            (reconciledCrew.data && reconciledCrew.data.deferred === true)
          ) {
            failures.push({
              contractID: contract.contractID,
              errorMsg: reconciledCrew && reconciledCrew.errorMsg ||
                "INDUSTRIAL_MINING_CREW_RECONCILE_FAILED",
            });
            continue;
          }
          deployedCount += 1;
          if (reconciledCrew.data && reconciledCrew.data.reused !== true) {
            staleCount += 1;
            rematerializedCount += 1;
          }
          continue;
        }
        deployedCount += 1;
        continue;
      }
      let current = contract;
      if (hasRuntimeBinding) {
        releasePhysicalShip(contract);
        const cleared = clearBinding(contract, runtimeOptions.nowMs);
        if (!cleared || cleared.success !== true) {
          failures.push({ contractID: contract.contractID, errorMsg: cleared && cleared.errorMsg });
          continue;
        }
        markContractDocked(cleared.data, runtimeOptions.nowMs);
        current = cleared.data;
        staleCount += 1;
      }
      // getManagedMiningFleet can prune a fleet whose entities disappeared. Its
      // cleanup callback records a hull loss, which transitions the persisted
      // contract to standby. Re-check the freshly loaded contract before trying
      // to replace the missing hull; otherwise reconciliation immediately
      // resurrects a standby hireling and re-reserves its physical-ship budget.
      if (!isSceneLifecycleContract(current)) {
        continue;
      }
      const materialized = materializeMiner(observerSession, current, {
        ...runtimeOptions,
        scene,
      });
      if (
        !materialized ||
        materialized.success !== true ||
        (materialized.data && materialized.data.deferred === true)
      ) {
        failures.push({
          contractID: contract.contractID,
          errorMsg: materialized && materialized.errorMsg ||
            "INDUSTRIAL_HIRELING_MINER_SPAWN_FAILED",
        });
        continue;
      }
      deployedCount += 1;
      rematerializedCount += 1;
    }
    const nextOffset = offset + contracts.length;
    return {
      success: failures.length === 0,
      errorMsg: failures.length > 0 ? "INDUSTRIAL_HIRELING_SCENE_RECONCILE_FAILED" : null,
      data: {
        enabled: true,
        systemID,
        totalMatchingCount: matchingContracts.length,
        processedCount: contracts.length,
        deployedCount,
        staleCount,
        rematerializedCount,
        failures,
        processedContractIDs: contracts.map((contract) => contract.contractID),
        nextOffset,
        hasMore: nextOffset < matchingContracts.length,
      },
    };
  }

  function virtualizeForUnobservedScene(scene, runtimeOptions = {}) {
    const systemID = toPositiveInt(scene && scene.systemID, 0);
    if (!systemID) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_SYSTEM_REQUIRED" };
    }
    if (hasObservers(scene)) {
      return {
        success: true,
        data: {
          enabled: true,
          systemID,
          processedCount: 0,
          virtualizedCount: 0,
          hasMore: false,
          skippedReason: "scene_observed",
        },
      };
    }
    if (typeof contractService.listForAssignedSystem !== "function") {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_SYSTEM_LIST_UNAVAILABLE" };
    }
    const listed = contractService.listForAssignedSystem(systemID);
    if (!listed || listed.success !== true) return listed;
    const processedContractIDs = new Set(
      (Array.isArray(runtimeOptions.processedContractIDs)
        ? runtimeOptions.processedContractIDs
        : [])
        .map((value) => String(value || "").trim())
        .filter(Boolean),
    );
    const matchingContracts = (listed.data.contracts || [])
      .filter(isUnobservedLifecycleContract)
      .filter((contract) => !processedContractIDs.has(String(contract.contractID || "")));
    const offset = Math.max(0, Math.trunc(Number(runtimeOptions.offset) || 0));
    const maxContracts = getReconcileBatchSize(runtimeOptions);
    const contracts = matchingContracts.slice(offset, offset + maxContracts);
    let virtualizedCount = 0;
    const failures = [];
    for (const contract of contracts) {
      const hasRuntimeBinding =
        toPositiveInt(contract.runtimeFleetID, 0) > 0 ||
        (Array.isArray(contract.runtimeEntityIDs) && contract.runtimeEntityIDs.length > 0);
      if (!hasRuntimeBinding) continue;
      const result = standDown(null, contract, {
        ...runtimeOptions,
        scene,
      });
      if (!result || result.success !== true) {
        failures.push({ contractID: contract.contractID, errorMsg: result && result.errorMsg });
        continue;
      }
      virtualizedCount += 1;
    }
    const nextOffset = offset + contracts.length;
    return {
      success: failures.length === 0,
      errorMsg: failures.length > 0 ? "INDUSTRIAL_HIRELING_SCENE_VIRTUALIZE_FAILED" : null,
      data: {
        enabled: true,
        systemID,
        totalMatchingCount: matchingContracts.length,
        processedCount: contracts.length,
        virtualizedCount,
        failures,
        processedContractIDs: contracts.map((contract) => contract.contractID),
        nextOffset,
        hasMore: nextOffset < matchingContracts.length,
      },
    };
  }

  function reconcileForSession(session, runtimeOptions = {}) {
    if (!on("industrialHirelings")) return off("industrialHirelings");
    const ownerCharacterID = toPositiveInt(session && session.characterID, 0);
    if (!ownerCharacterID) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_EMPLOYER_REQUIRED" };
    }
    const listed = contractService.listForCharacter(ownerCharacterID);
    if (!listed || listed.success !== true) return listed;
    const maxContracts = Math.max(
      1,
      Math.min(8, toPositiveInt(config.industrialHirelingsMaxActivePerCharacter, 2)),
    );
    const contracts = (listed.data.contracts || []).slice(0, maxContracts);
    let deployedCount = 0;
    let staleCount = 0;
    let rematerializedCount = 0;
    let deferredCount = 0;
    const failures = [];
    for (const contract of contracts) {
      const fleetID = toPositiveInt(contract.runtimeFleetID, 0);
      const hasRuntimeBinding = fleetID > 0 ||
        (Array.isArray(contract.runtimeEntityIDs) && contract.runtimeEntityIDs.length > 0);
      const fleet = fleetID > 0 && typeof miningOperations.getManagedMiningFleet === "function"
        ? miningOperations.getManagedMiningFleet(fleetID, getOwnerOptions(contract))
        : null;
      if (fleet) {
        if (isCrewContract(contract)) {
          const observedScene = getObservedSceneForContract(contract);
          if (!observedScene) {
            deferredCount += 1;
            continue;
          }
          const reconciledCrew = materializeMiningCrew(session, contract, {
            ...runtimeOptions,
            scene: observedScene,
          });
          if (!reconciledCrew || reconciledCrew.success !== true) {
            failures.push({
              contractID: contract.contractID,
              errorMsg: reconciledCrew && reconciledCrew.errorMsg ||
                "INDUSTRIAL_MINING_CREW_RECONCILE_FAILED",
            });
            continue;
          }
          deployedCount += 1;
          if (reconciledCrew.data && reconciledCrew.data.reused !== true) {
            staleCount += 1;
            rematerializedCount += 1;
          }
          continue;
        }
        deployedCount += 1;
        continue;
      }
      let current = contract;
      if (hasRuntimeBinding) {
        releasePhysicalShip(contract);
        const cleared = clearBinding(contract, runtimeOptions.nowMs);
        if (!cleared || cleared.success !== true) {
          failures.push({ contractID: contract.contractID, errorMsg: cleared && cleared.errorMsg });
          continue;
        }
        markContractDocked(cleared.data, runtimeOptions.nowMs);
        current = cleared.data;
        staleCount += 1;
      }
      // Fleet lookup may prune a missing fleet and move its contract to standby.
      // Use the post-cleanup record instead of the pre-lookup snapshot.
      if (!isSceneLifecycleContract(current)) {
        continue;
      }
      const observedScene = getObservedSceneForContract(current);
      if (!observedScene) {
        deferredCount += 1;
        continue;
      }
      const materialized = materializeMiner(session, current, {
        ...runtimeOptions,
        scene: observedScene,
      });
      if (!materialized || materialized.success !== true) {
        failures.push({
          contractID: contract.contractID,
          errorMsg: materialized && materialized.errorMsg ||
            "INDUSTRIAL_HIRELING_MINER_SPAWN_FAILED",
        });
        continue;
      }
      deployedCount += 1;
      rematerializedCount += 1;
    }
    return {
      success: failures.length === 0,
      errorMsg: failures.length > 0 ? "INDUSTRIAL_HIRELING_RECONCILE_FAILED" : null,
      data: {
        enabled: true,
        inspectedCount: contracts.length,
        deployedCount,
        staleCount,
        rematerializedCount,
        deferredCount,
        failures,
      },
    };
  }

  // Cross-system following. In-system, an escort fleet's own tick keeps the
  // wing glued to the owner's ship. When the owner jumps, the wing's
  // materialized hulls are stood down by the unobserved-scene lifecycle; this
  // pass, run from the hireling scheduler, re-aims the assignment at the
  // owner's new system and plans a real stargate route, so the wing travels
  // virtually and rematerializes when it arrives on the owner's grid.
  function reconcileFollowAssignments(runtimeOptions = {}) {
    if (!on("industrialHirelings")) return off("industrialHirelings");
    if (typeof contractService.listActiveContracts !== "function") {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_ACTIVE_CONTRACT_LIST_UNAVAILABLE",
      };
    }
    const listed = contractService.listActiveContracts();
    if (!listed || listed.success !== true) {
      return listed || {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_ACTIVE_CONTRACT_LIST_FAILED",
      };
    }
    const registry = getSessionRegistry();
    if (!registry || typeof registry.findSessionByCharacterID !== "function") {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_SESSION_REGISTRY_UNAVAILABLE",
      };
    }
    const followContracts = (listed.data && listed.data.contracts || []).filter(
      (contract) =>
        isCombatCrewContract(contract) &&
        String(contract.state || "") === "active" &&
        contract.order === ORDER.FOLLOW_OWNER &&
        !isNavigationInTransit(contract),
    );
    let replannedCount = 0;
    const failures = [];
    for (const contract of followContracts) {
      const ownerSession = registry.findSessionByCharacterID(
        toPositiveInt(contract.ownerCharacterID, 0),
      );
      const ownerSystemID = toPositiveInt(
        ownerSession && ownerSession._space && ownerSession._space.systemID,
        0,
      );
      // No live owner, or an owner who is docked/undetermined: the wing holds
      // its last assignment. Log-off is handled by session detach.
      if (!ownerSession || !ownerSystemID) continue;
      if (ownerSystemID === toPositiveInt(contract.assignedSystemID, 0)) continue;
      // The owner moved. Despawn anything still standing in the old system,
      // then re-aim the assignment with a planned stargate route. A fresh
      // commandID per hop keeps the navigation command ledger clean.
      if (
        toPositiveInt(contract.runtimeFleetID, 0) > 0 ||
        (Array.isArray(contract.runtimeEntityIDs) && contract.runtimeEntityIDs.length > 0)
      ) {
        const stood = standDown(ownerSession, contract, runtimeOptions);
        if (!stood || stood.success !== true) {
          failures.push({ contractID: contract.contractID, errorMsg: stood && stood.errorMsg });
          continue;
        }
      }
      const nowMs = Math.max(0, Math.trunc(Number(runtimeOptions.nowMs) || Date.now()));
      const reissued = contractService.issueOrder({
        ownerCharacterID: contract.ownerCharacterID,
        contractID: contract.contractID,
        order: ORDER.FOLLOW_OWNER,
        assignedSystemID: ownerSystemID,
        assignedTargetID: toPositiveInt(
          ownerSession._space && ownerSession._space.shipID,
          0,
        ),
        navigateToAssignedSystem: true,
        commandID: `follow.${contract.contractID}.${nowMs}`,
      }, nowMs);
      if (!reissued || reissued.success !== true) {
        failures.push({
          contractID: contract.contractID,
          errorMsg: reissued && reissued.errorMsg || "INDUSTRIAL_HIRELING_FOLLOW_REPLAN_FAILED",
        });
        continue;
      }
      replannedCount += 1;
    }
    return {
      success: failures.length === 0,
      errorMsg: failures.length > 0
        ? "INDUSTRIAL_HIRELING_FOLLOW_RECONCILE_FAILED"
        : null,
      data: {
        enabled: true,
        inspectedCount: followContracts.length,
        replannedCount,
        failures,
      },
    };
  }

  // The other half of crossing systems, for both crew kinds. A crew that
  // finishes its route is only virtual: the scene-observed hook that turns
  // contracts into hulls fires when a system gains its *first* observer, and
  // the employer has been standing in that system since before the crew left
  // the last one. Nothing else fires either -- so without this pass the crew
  // arrives, appears in Local, and never becomes ships until the owner types
  // a /hireling command.
  function reconcileArrivedCrewPresence(runtimeOptions = {}) {
    if (!on("industrialHirelings")) return off("industrialHirelings");
    if (typeof contractService.listActiveContracts !== "function") {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_ACTIVE_CONTRACT_LIST_UNAVAILABLE",
      };
    }
    const listed = contractService.listActiveContracts();
    if (!listed || listed.success !== true) {
      return listed || {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_ACTIVE_CONTRACT_LIST_FAILED",
      };
    }
    const registry = getSessionRegistry();
    if (!registry || typeof registry.findSessionByCharacterID !== "function") {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_SESSION_REGISTRY_UNAVAILABLE",
      };
    }
    const arrived = (listed.data && listed.data.contracts || [])
      .filter((contract) => (
        isActiveFollowContract(contract) ||
        isArrivedOwnerAnchoredMiningContract(contract)
      ));
    let materializedCount = 0;
    let deferredCount = 0;
    let lostCount = 0;
    const failures = [];
    for (const contract of arrived) {
      // A wing already flying needs nothing: its own fleet tick is what keeps
      // it on the owner's ship. Only a contract with no live fleet is one this
      // pass has to stand up.
      const fleetID = toPositiveInt(contract.runtimeFleetID, 0);
      const fleet = fleetID > 0 && typeof miningOperations.getManagedMiningFleet === "function"
        ? miningOperations.getManagedMiningFleet(fleetID, getOwnerOptions(contract))
        : null;
      if (fleet) continue;
      // A wing that lost hulls is not something to rebuild on a timer. The
      // roster is authored from the catalog, so redeploying one hands back
      // every hull it just lost -- free, since the loss escrow is quoted and
      // never charged. That call stays with the owner and their next order.
      if ((Array.isArray(contract.members) ? contract.members : []).some(
        (member) => String(member && member.state || "") === "lost",
      )) {
        lostCount += 1;
        continue;
      }
      const ownerSession = registry.findSessionByCharacterID(
        toPositiveInt(contract.ownerCharacterID, 0),
      );
      if (!ownerSession) continue;
      // Only deploy onto the grid the employer is actually flying on. A docked
      // owner, or one whose session has not caught up to the wing's assignment
      // yet, leaves the wing virtual until the next pass.
      if (
        toPositiveInt(ownerSession._space && ownerSession._space.systemID, 0) !==
          toPositiveInt(contract.assignedSystemID, 0) ||
        toPositiveInt(ownerSession._space && ownerSession._space.shipID, 0) <= 0
      ) {
        deferredCount += 1;
        continue;
      }
      const scene = getObservedSceneForContract(contract);
      if (!scene) {
        deferredCount += 1;
        continue;
      }
      const materialized = materializeMiningCrew(ownerSession, contract, {
        ...runtimeOptions,
        scene,
      });
      if (!materialized || materialized.success !== true) {
        failures.push({
          contractID: contract.contractID,
          errorMsg: materialized && materialized.errorMsg ||
            "INDUSTRIAL_HIRELING_ARRIVAL_MATERIALIZE_FAILED",
        });
        continue;
      }
      if (materialized.data && materialized.data.deferred === true) {
        deferredCount += 1;
        continue;
      }
      materializedCount += 1;
    }
    return {
      success: failures.length === 0,
      errorMsg: failures.length > 0
        ? "INDUSTRIAL_HIRELING_ARRIVAL_PRESENCE_FAILED"
        : null,
      data: {
        enabled: true,
        inspectedCount: arrived.length,
        materializedCount,
        deferredCount,
        lostCount,
        failures,
      },
    };
  }

  function handleEmployerSessionDetaching(session, runtimeOptions = {}) {
    if (!on("industrialHirelings")) return off("industrialHirelings");
    const ownerCharacterID = toPositiveInt(session && session.characterID, 0);
    if (!ownerCharacterID) {
      return { success: true, data: { enabled: true, inspectedCount: 0, stoodDownCount: 0 } };
    }
    const listed = contractService.listForCharacter(ownerCharacterID);
    if (!listed || listed.success !== true) return listed;
    const maxContracts = Math.max(
      1,
      Math.min(8, toPositiveInt(config.industrialHirelingsMaxActivePerCharacter, 2)),
    );
    const contracts = (listed.data.contracts || []).slice(0, maxContracts);
    let stoodDownCount = 0;
    let preservedCount = 0;
    const failures = [];
    for (const contract of contracts) {
      if (isPersistentSiteMiningContract(contract)) {
        preservedCount += 1;
        continue;
      }
      const hasRuntimeBinding =
        toPositiveInt(contract.runtimeFleetID, 0) > 0 ||
        (Array.isArray(contract.runtimeEntityIDs) && contract.runtimeEntityIDs.length > 0);
      const hasUncollectedCargo = ["reserved", "collecting"].includes(
        String(contract.cargoStatus || ""),
      );
      if (!hasRuntimeBinding && !hasUncollectedCargo) continue;
      const result = standDown(session, contract, runtimeOptions);
      if (!result || result.success !== true) {
        failures.push({ contractID: contract.contractID, errorMsg: result && result.errorMsg });
        continue;
      }
      stoodDownCount += 1;
    }
    return {
      success: failures.length === 0,
      errorMsg: failures.length > 0 ? "INDUSTRIAL_HIRELING_STAND_DOWN_FAILED" : null,
      data: {
        enabled: true,
        inspectedCount: contracts.length,
        stoodDownCount,
        preservedCount,
        reason: String(runtimeOptions.reason || "session_detach"),
        failures,
      },
    };
  }

  return Object.freeze({
    OPERATOR_KIND,
    applyOrder,
    handleEmployerSessionDetaching,
    materializeCombatCrew,
    materializeHauler,
    materializeMiningCrew,
    materializeMiner,
    reconcileArrivedCrewPresence,
    reconcileContractPresence,
    reconcileFinishedOreAnomalies,
    reconcileFollowAssignments,
    reconcileGasSearches,
    describeGasSearch,
    reconcileForObservedScene,
    reconcileIdentityPresence,
    reconcileMiningSupportState,
    flushPendingOreMined,
    buildOreMined,
    reconcileOreHandovers,
    reconcileForSession,
    releaseContractPresence,
    standDown,
    virtualizeForUnobservedScene,
  });
}

let defaultRuntime = null;
function getDefaultIndustrialHirelingRuntime() {
  if (!defaultRuntime) {
    defaultRuntime = createIndustrialHirelingRuntime();
  }
  return defaultRuntime;
}

module.exports = {
  OPERATOR_KIND,
  createIndustrialHirelingRuntime,
  getDefaultIndustrialHirelingRuntime,
  isGasCrewContract,
  isNavigationAtAssignedSystem,
};
