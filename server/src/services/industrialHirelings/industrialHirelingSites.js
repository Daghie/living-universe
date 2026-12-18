"use strict";

const path = require("path");
const { isUsableOreAnomaly } = require("../../_secondary/oreAnomalyMining");
const { isHomeBackup } = require("../../_secondary/pirateMiningSources");

function getDefaultWorldData() {
  return require(path.join(__dirname, "../../space/worldData"));
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function toFiniteNumberOrNull(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

// LU's ambient gas sites (Cosmic Anomalies anyone can see). Read through the
// gas site service itself, as the ore anomaly rule above is read: no new mod API
// domain, and nothing here seeds or materializes a site.
function getDefaultGasSites() {
  return require("../../_secondary/gasSites");
}

function getDefaultDungeonRuntime() {
  return require(path.join(__dirname, "../dungeon/dungeonRuntime"));
}

// The saved lowsec/ore site list the NPC anomaly picker reads (#478): each
// site with its anchor, rocks with ore left, and whether its rats are there.
function getDefaultAnomalyResources() {
  return require(path.join(__dirname, "../mining/lowsecAnomalyResources"));
}

// The NPC mining dispatch's claim rule, when the Living Universe runtime runs.
// Not started: no NPC wing holds an anomaly, so nothing to ask.
function getDefaultNpcAnomalyClaims() {
  const runtime = require(path.join(__dirname, "../../space/npc/ambientTraffic/livingUniverseRuntime"))
    .getDefaultLivingUniverseRuntime({ create: false });
  return runtime && runtime.oreAnomalyClaims || null;
}

const ORE_ANOMALY_SITE_TYPE = "ore_anomaly";
const GAS_SITE_SITE_TYPE = "gas_site";
// The dungeon runtime's own active states (dungeonRuntimeState
// ACTIVE_LIFECYCLE_STATES): a seeded or paused anomaly is still there.
const LIVE_LIFECYCLE_STATES = new Set(["seeded", "active", "paused"]);

// An ore anomaly is a universe dungeon instance of the ore family; its siteID is
// the id players see in the scanner and warp to. Only an active one is a site.
function oreAnomalySiteIDOf(summary) {
  return toPositiveInt(summary && summary.metadata && summary.metadata.siteID, 0);
}

function isActiveOreAnomaly(summary) {
  return Boolean(summary) &&
    String(summary.siteFamily || "").toLowerCase() === "ore" &&
    String(summary.siteKind || "").toLowerCase() === "anomaly" &&
    LIVE_LIFECYCLE_STATES.has(summary.lifecycleState) &&
    oreAnomalySiteIDOf(summary) > 0 &&
    Boolean(summary.position);
}

function createIndustrialMiningSiteCatalog(options = {}) {
  const worldData = options.worldData || getDefaultWorldData();
  let dungeonRuntime = options.dungeonRuntime || null;
  function getDungeonRuntime() {
    if (!dungeonRuntime) dungeonRuntime = getDefaultDungeonRuntime();
    return dungeonRuntime;
  }
  const anomalyResources = () => options.anomalyResources || getDefaultAnomalyResources();
  const gasSites = () => options.gasSites || getDefaultGasSites();
  const now = typeof options.now === "function" ? options.now : Date.now;
  // #530: the industrialHirelingOreAnomaliesEnabled switch, read per call (default on).
  const oreAnomaliesEnabled = () => (typeof options.oreAnomaliesEnabled === "function"
    ? options.oreAnomaliesEnabled() !== false
    : require(path.join(__dirname, "../../config")).industrialHirelingOreAnomaliesEnabled !== false);
  const npcAnomalyClaims = () => (
    options.npcAnomalyClaims !== undefined ? options.npcAnomalyClaims : getDefaultNpcAnomalyClaims()
  );

  // The site object an ore anomaly stands in as: the fields a belt row has
  // (itemID, itemName, solarSystemID, position), plus what it is.
  function toOreAnomalySite(summary) {
    const siteID = oreAnomalySiteIDOf(summary);
    const label = String(summary.metadata && summary.metadata.label || "").trim();
    return {
      itemID: siteID,
      itemName: label || `Ore Anomaly ${siteID}`,
      solarSystemID: toPositiveInt(summary.solarSystemID, 0),
      position: { x: Number(summary.position.x) || 0, y: Number(summary.position.y) || 0, z: Number(summary.position.z) || 0 },
      siteType: ORE_ANOMALY_SITE_TYPE,
      instanceID: toPositiveInt(summary.instanceID, 0),
    };
  }

  // Active ore anomalies in one system, by siteID; null when the dungeon
  // runtime could not be read (not the same as "none there").
  function listOreAnomaliesForSystem(systemIDArg) {
    const systemID = toPositiveInt(systemIDArg, 0);
    if (!systemID || !oreAnomaliesEnabled()) return [];
    let summaries = [];
    try {
      summaries = getDungeonRuntime().listActiveInstancesBySystem(systemID) || [];
    } catch (_error) {
      return null;
    }
    return summaries
      .filter(isActiveOreAnomaly)
      .map(toOreAnomalySite)
      .sort((left, right) => left.itemID - right.itemID);
  }

  // An active ore anomaly by its siteID. With a system it reads that system's
  // instances only; without one (an order that names just an id) it reads the
  // ore family's summaries.
  function getOreAnomaly(siteIDArg, systemIDArg = 0) {
    const siteID = toPositiveInt(siteIDArg, 0);
    if (!siteID) return null;
    const systemID = toPositiveInt(systemIDArg, 0);
    if (systemID) {
      return (listOreAnomaliesForSystem(systemID) || []).find((site) => site.itemID === siteID) || null;
    }
    let summaries = [];
    try {
      summaries = getDungeonRuntime().listInstancesByFamily("ore") || [];
    } catch (_error) {
      return null;
    }
    const summary = summaries.find((entry) => isActiveOreAnomaly(entry) && oreAnomalySiteIDOf(entry) === siteID);
    return summary ? toOreAnomalySite(summary) : null;
  }

  // The site object a gas site stands in as: a belt row's fields plus what the
  // gas site service describes about it.
  function toGasSite(described) {
    const siteID = toPositiveInt(described && described.siteID, 0);
    const position = described && described.position || {};
    return {
      itemID: siteID,
      itemName: String(described.name || "").trim() || `Gas Site ${siteID}`,
      solarSystemID: toPositiveInt(described.systemID, 0),
      position: { x: Number(position.x) || 0, y: Number(position.y) || 0, z: Number(position.z) || 0 },
      siteType: GAS_SITE_SITE_TYPE,
      instanceID: toPositiveInt(described.instanceID, 0),
      defendersPresent: described.defendersPresent === true,
      totalRemainingQuantity: Math.max(0, Number(described.totalRemainingQuantity) || 0),
      expiresAtMs: Number(described.expiresAtMs) || 0,
      valueBand: described.valueBand || null,
      clouds: (Array.isArray(described.clouds) ? described.clouds : [])
        .map((cloud) => ({ typeID: toPositiveInt(cloud && cloud.typeID, 0) }))
        .filter((cloud) => cloud.typeID > 0),
    };
  }

  // Live gas sites in one system, by siteID; null when the gas sites could not
  // be read (not the same as "none there").
  function listGasSitesForSystem(systemIDArg) {
    const systemID = toPositiveInt(systemIDArg, 0);
    if (!systemID) return [];
    let described = [];
    try {
      described = gasSites().findGasSites(systemID) || [];
    } catch (_error) {
      return null;
    }
    return described
      .filter((row) => toPositiveInt(row && row.siteID, 0) > 0 && row.position)
      .map(toGasSite)
      .sort((left, right) => left.itemID - right.itemID);
  }

  // A live gas site by its siteID. With a system it reads that system only;
  // without one (an order that names just an id) every gas site in the world.
  function getGasSite(siteIDArg, systemIDArg = 0) {
    const siteID = toPositiveInt(siteIDArg, 0);
    if (!siteID) return null;
    const systemID = toPositiveInt(systemIDArg, 0);
    if (systemID) {
      return (listGasSitesForSystem(systemID) || []).find((site) => site.itemID === siteID) || null;
    }
    let described = [];
    try {
      described = typeof gasSites().listGasSites === "function" ? gasSites().listGasSites() || [] : [];
    } catch (_error) {
      return null;
    }
    const found = described.find((row) => (
      toPositiveInt(row && row.siteID, 0) === siteID && row.position &&
      ["seeded", "active", "paused"].includes(String(row.lifecycleState || "active"))
    ));
    return found ? toGasSite(found) : null;
  }

  function isGasSite(site) {
    return Boolean(site && site.siteType === GAS_SITE_SITE_TYPE);
  }

  // Whether a crew could work this gas site now: not expired, gas left, no
  // defenders on it.
  function isUsableGasSite(site, nowMs = now()) {
    return Boolean(
      isGasSite(site) &&
      !(site.expiresAtMs > 0 && Number(nowMs) >= site.expiresAtMs) &&
      site.totalRemainingQuantity > 0 &&
      site.defendersPresent !== true,
    );
  }

  // Site IDs of the gas sites in one system a crew may newly take. Null when the
  // gas sites cannot be read.
  function listUsableGasSiteIDs(systemIDArg, nowMs = now()) {
    const sites = listGasSitesForSystem(systemIDArg);
    if (!sites) return null;
    return sites.filter((site) => isUsableGasSite(site, nowMs)).map((site) => site.itemID);
  }

  function getSystem(systemIDArg) {
    const systemID = toPositiveInt(systemIDArg, 0);
    if (!systemID || typeof worldData.getSolarSystemByID !== "function") {
      return null;
    }
    return worldData.getSolarSystemByID(systemID) || null;
  }

  // A belt, or else an active ore anomaly, or else a live gas site with that siteID.
  function getSite(siteIDArg, systemIDArg = 0) {
    const siteID = toPositiveInt(siteIDArg, 0);
    if (!siteID) {
      return null;
    }
    const belt = typeof worldData.getAsteroidBeltByID === "function"
      ? worldData.getAsteroidBeltByID(siteID) || null
      : null;
    const systemID = toPositiveInt(belt && belt.solarSystemID, 0);
    if (belt && systemID && getSystem(systemID)) {
      return belt;
    }
    const anomaly = getOreAnomaly(siteID, systemIDArg);
    if (anomaly && getSystem(anomaly.solarSystemID)) return anomaly;
    const gasSite = getGasSite(siteID, systemIDArg);
    return gasSite && getSystem(gasSite.solarSystemID) ? gasSite : null;
  }

  // A static asteroid belt (world data only, never the dungeon runtime).
  function isAsteroidBelt(siteIDArg) {
    const siteID = toPositiveInt(siteIDArg, 0);
    return Boolean(siteID && typeof worldData.getAsteroidBeltByID === "function" &&
      worldData.getAsteroidBeltByID(siteID));
  }

  function isOreAnomalySite(site) {
    return Boolean(site && site.siteType === ORE_ANOMALY_SITE_TYPE);
  }

  // Site IDs of the ore anomalies in one system a crew may newly choose, by the
  // NPC picker's own rule (oreAnomalyMining.isUsableOreAnomaly): a real cosmic
  // ore anomaly with ore left, not a pirate home-backup deposit, no rats still
  // there. Null when the site list cannot be read (not the same as none).
  function listUsableOreAnomalyIDs(systemIDArg) {
    const systemID = toPositiveInt(systemIDArg, 0);
    if (!systemID) return new Set();
    try {
      return new Set(
        (anomalyResources().list(systemID, 0, { includeOre: true }) || [])
          .filter((site) => isUsableOreAnomaly(site, isHomeBackup))
          .map((site) => toPositiveInt(site.anchor && site.anchor.itemID, 0))
          .filter(Boolean),
      );
    } catch (_error) {
      return null;
    }
  }

  // Runs callback with every NPC-claim question inside it sharing one NPC
  // dispatch pass (one walk of the LU population), e.g. a whole move-on.
  function withOreAnomalyClaims(callback) {
    let claims = null;
    try {
      claims = npcAnomalyClaims();
    } catch (_error) {
      claims = null;
    }
    return claims && typeof claims.withPass === "function" ? claims.withPass(callback) : callback();
  }

  // Whether a crew may newly take this site. A belt always may. An ore anomaly
  // must pass the rule above, and the NPC mining dispatch must have room for
  // the crew as a wing (one wing and five solo NPC pilots per anomaly; the
  // other hired crews there count as wings too). `usableIDs` lets a caller
  // that tries several sites read the system's list once.
  function checkOreAnomalyChoice(site, contractID, choiceOptions = {}) {
    if (!isOreAnomalySite(site)) return { success: true };
    const usableIDs = choiceOptions.usableIDs !== undefined
      ? choiceOptions.usableIDs
      : listUsableOreAnomalyIDs(site.solarSystemID);
    if (!usableIDs) return { success: false, errorMsg: "INDUSTRIAL_HIRELING_SITE_UNREADABLE" };
    if (!usableIDs.has(site.itemID)) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_ORE_ANOMALY_NOT_WORKABLE" };
    }
    let claims = null;
    try {
      claims = npcAnomalyClaims();
      if (claims && typeof claims.allowsHiredCrew === "function" && claims.allowsHiredCrew({
        systemID: site.solarSystemID,
        siteID: site.itemID,
        instanceID: site.instanceID,
        contractID: String(contractID || ""),
      }) !== true) {
        return { success: false, errorMsg: "INDUSTRIAL_HIRELING_ORE_ANOMALY_TAKEN" };
      }
    } catch (_error) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_SITE_UNREADABLE" };
    }
    return { success: true };
  }

  function describeSite(siteArg) {
    const site = siteArg && typeof siteArg === "object" ? siteArg : getSite(siteArg);
    const siteID = toPositiveInt(site && site.itemID, 0);
    const systemID = toPositiveInt(site && site.solarSystemID, 0);
    if (!siteID || !systemID) return null;
    if (isOreAnomalySite(site)) {
      return {
        siteID,
        siteName: String(site.itemName),
        siteType: ORE_ANOMALY_SITE_TYPE,
        systemID,
        instanceID: site.instanceID,
      };
    }
    if (isGasSite(site)) {
      return {
        siteID,
        siteName: String(site.itemName),
        siteType: GAS_SITE_SITE_TYPE,
        systemID,
        instanceID: site.instanceID,
      };
    }
    return {
      siteID,
      siteName: String(site.itemName || `Asteroid Belt ${siteID}`),
      siteType: "asteroid_belt",
      systemID,
    };
  }

  function describeSystem(systemArg) {
    const system = systemArg && typeof systemArg === "object" ? systemArg : getSystem(systemArg);
    const systemID = toPositiveInt(system && system.solarSystemID, 0);
    if (!systemID) return null;
    return {
      systemID,
      systemName: String(system.solarSystemName || `System ${systemID}`),
      securityStatus: toFiniteNumberOrNull(system.security ?? system.securityStatus),
      securityClass: String(system.securityClass || "").trim() || null,
    };
  }

  function listSitesForSystem(systemIDArg) {
    const systemID = toPositiveInt(systemIDArg, 0);
    if (
      !systemID ||
      !getSystem(systemID) ||
      typeof worldData.getAsteroidBeltsForSystem !== "function"
    ) {
      return [];
    }
    return worldData.getAsteroidBeltsForSystem(systemID)
      .map(describeSite)
      .filter(Boolean)
      .sort((left, right) => left.siteID - right.siteID);
  }

  function surveySystems(systemIDsArg = [], surveyOptions = {}) {
    const assignedSiteIDs = new Set(
      (Array.isArray(surveyOptions.assignedSiteIDs) ? surveyOptions.assignedSiteIDs : [])
        .map((value) => toPositiveInt(value, 0))
        .filter(Boolean),
    );
    const assignedContractIDsBySiteID = new Map();
    const suppliedAssignments = surveyOptions.assignedContractIDsBySiteID;
    if (suppliedAssignments && typeof suppliedAssignments === "object") {
      const entries = suppliedAssignments instanceof Map
        ? [...suppliedAssignments.entries()]
        : Object.entries(suppliedAssignments);
      for (const [siteIDArg, contractIDsArg] of entries) {
        const siteID = toPositiveInt(siteIDArg, 0);
        if (!siteID) continue;
        const contractIDs = [...new Set(
          (Array.isArray(contractIDsArg) ? contractIDsArg : [contractIDsArg])
            .map((value) => String(value || "").trim())
            .filter(Boolean),
        )].sort();
        if (contractIDs.length > 0) {
          assignedSiteIDs.add(siteID);
          assignedContractIDsBySiteID.set(siteID, contractIDs);
        }
      }
    }
    const systemIDs = [...new Set(
      (Array.isArray(systemIDsArg) ? systemIDsArg : [])
        .map((value) => toPositiveInt(value, 0))
        .filter(Boolean),
    )].sort((left, right) => left - right);
    return systemIDs
      .map((systemID) => {
        const described = describeSystem(systemID);
        if (!described) return null;
        return {
          ...described,
          sites: listSitesForSystem(systemID).map((site) => {
            const assignedContractIDs = assignedContractIDsBySiteID.get(site.siteID) || [];
            const availability = assignedSiteIDs.has(site.siteID) ? "assigned" : "available";
            return {
              ...site,
              status: availability,
              availability,
              assignedContractID: assignedContractIDs[0] || null,
              assignedContractIDs,
            };
          }),
        };
      })
      .filter(Boolean);
  }

  // `assignedOnly`: the caller holds a site already assigned in that system
  // (the runtime's lifecycle checks), so a miss there is "gone" and the
  // world-wide ore read that tells a mismatch apart is skipped.
  function validateSite(siteIDArg, expectedSystemIDArg = 0, validateOptions = {}) {
    const siteID = toPositiveInt(siteIDArg, 0);
    const expectedSystemID = toPositiveInt(expectedSystemIDArg, 0);
    // Looked up in the expected system first (one system's summaries), then
    // anywhere, so an anomaly in another system is a mismatch, as a belt is.
    const site = getSite(siteID, expectedSystemID) ||
      (expectedSystemID > 0 && validateOptions.assignedOnly !== true ? getSite(siteID, 0) : null);
    if (!site) {
      return { success: false, errorMsg: "INDUSTRIAL_HIRELING_SITE_NOT_FOUND" };
    }
    const systemID = toPositiveInt(site.solarSystemID, 0);
    if (expectedSystemID > 0 && expectedSystemID !== systemID) {
      return {
        success: false,
        errorMsg: "INDUSTRIAL_HIRELING_SITE_SYSTEM_MISMATCH",
      };
    }
    return {
      success: true,
      data: {
        site,
        siteDescription: describeSite(site),
        system: getSystem(systemID),
        systemDescription: describeSystem(systemID),
      },
    };
  }

  function getSystemIDForLocation(locationIDArg) {
    const locationID = toPositiveInt(locationIDArg, 0);
    if (!locationID) return 0;
    const station = typeof worldData.getStationByID === "function"
      ? worldData.getStationByID(locationID) || null
      : null;
    if (station) return toPositiveInt(station.solarSystemID, 0);
    const structure = typeof worldData.getStructureByID === "function"
      ? worldData.getStructureByID(locationID) || null
      : null;
    return toPositiveInt(
      structure && (structure.solarSystemID || structure.systemID),
      0,
    );
  }

  return Object.freeze({
    describeSite,
    describeSystem,
    getSite,
    getSystem,
    getSystemIDForLocation,
    checkOreAnomalyChoice,
    getOreAnomaly,
    getGasSite,
    isAsteroidBelt,
    isGasSite,
    isOreAnomalySite,
    isUsableGasSite,
    listGasSitesForSystem,
    listUsableGasSiteIDs,
    listOreAnomaliesForSystem,
    listUsableOreAnomalyIDs,
    withOreAnomalyClaims,
    listSitesForSystem,
    surveySystems,
    validateSite,
  });
}

let defaultCatalog = null;
function getDefaultIndustrialMiningSiteCatalog() {
  if (!defaultCatalog) {
    defaultCatalog = createIndustrialMiningSiteCatalog();
  }
  return defaultCatalog;
}

module.exports = {
  GAS_SITE_SITE_TYPE,
  ORE_ANOMALY_SITE_TYPE,
  createIndustrialMiningSiteCatalog,
  getDefaultIndustrialMiningSiteCatalog,
};
