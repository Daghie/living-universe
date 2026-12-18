"use strict";

// Ore anomalies for corp miners: the same rule the NPC ore picker and hired
// crews use (oreAnomalyMining.isUsableOreAnomaly) - a real cosmic anomaly (not
// a signature, not a living-universe:moon-ore field), no rats still there,
// not a pirate home-backup deposit, and ore left. Sites come from the saved
// lowsec/ore site list (lowsecAnomalyResources.list, the list the NPC picker
// reads); seed() writes a chosen site's rocks to the persisted mining table
// before a trip can list them, as the NPC picker seeds the anomaly it picks.
//
// deps: {
//   listSites(systemID) -> [site]     (lowsecAnomalyResources.list)
//   seedSite(systemID, site)          (lowsecAnomalyResources.seed)
//   isUsable?(site, isHomeBackup)     default oreAnomalyMining.isUsableOreAnomaly
//   isHomeBackup?(site)               default pirateMiningSources.isHomeBackup
//   percent?() -> number              share of ore windows that try an anomaly first
//   log?
// }

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createOreAnomalySites(deps = {}) {
  const { listSites, seedSite } = deps;
  if (typeof listSites !== "function" || typeof seedSite !== "function") {
    throw new TypeError("createOreAnomalySites requires listSites and seedSite");
  }
  const isUsable = typeof deps.isUsable === "function"
    ? deps.isUsable
    : require("../../oreAnomalyMining").isUsableOreAnomaly;
  const isHomeBackup = typeof deps.isHomeBackup === "function"
    ? deps.isHomeBackup
    : require("../../pirateMiningSources").isHomeBackup;
  const percentOf = typeof deps.percent === "function" ? deps.percent : () => 0;
  const log = deps.log || null;

  // A site's ID is its anchor's itemID: the ID its persisted rocks carry as
  // beltID (dungeonUniverseSiteService buildMiningRockEntities).
  function siteIDOf(site) {
    return toPositiveInt(site && site.anchor && site.anchor.itemID, 0);
  }

  // The usable ore anomalies of one system: [{ siteID, site }]. An unreadable
  // list is "none" for the trip (a trip never waits on a read).
  // The strict read: the usable sites, or null when the list could not be read (P8: "unreadable" is never "none").
  function listStrict(systemID) {
    let sites;
    try {
      sites = listSites(toPositiveInt(systemID, 0));
    } catch (error) {
      if (log) log.warn(`[CorpMining] ore anomalies of ${systemID} unreadable: ${error.message}`);
      return null;
    }
    if (sites == null) return [];
    if (!Array.isArray(sites)) return null;
    return sites
      .filter((site) => site && siteIDOf(site) > 0 && isUsable(site, isHomeBackup))
      .map((site) => ({ siteID: siteIDOf(site), site }));
  }

  function list(systemID) {
    return listStrict(systemID) || [];
  }

  function seed(systemID, site) {
    try {
      seedSite(toPositiveInt(systemID, 0), site);
      return true;
    } catch (error) {
      if (log) log.warn(`[CorpMining] ore anomaly seed failed system=${systemID}: ${error.message}`);
      return false;
    }
  }

  function percent() {
    try {
      return Math.min(100, Math.max(0, Number(percentOf()) || 0));
    } catch (_error) {
      return 0;
    }
  }

  return Object.freeze({ list, listStrict, percent, seed });
}

module.exports = { createOreAnomalySites };
