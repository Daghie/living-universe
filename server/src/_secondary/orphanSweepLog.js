"use strict";

// #520: the start-up sweep that removes sites whose template is gone names them in the log (template
// and system), one line per site, capped so a removed content pack stays readable. Called by one line
// in services/dungeon/dungeonUniverseRuntime.js:resetStartupOrphanedUniverseSites, after the purge.
const LOGGED_SITES = 25;

function name(orphans, { log, worldData }) {
  for (const purged of orphans.slice(0, LOGGED_SITES)) {
    const systemName = worldData.getSolarSystemByID(purged.solarSystemID)?.solarSystemName;
    log.info(
      `[Startup] Orphaned universe site purged: template=${purged.templateID || "none"} ` +
        `system=${purged.solarSystemID}${systemName ? ` (${systemName})` : ""} family=${purged.spawnFamilyKey || "none"} ` +
        `reason=${purged.reason} instance=${purged.instanceID}`,
    );
  }
  if (orphans.length > LOGGED_SITES) {
    log.info(`[Startup] Orphaned universe site purge: ${orphans.length - LOGGED_SITES} more not listed`);
  }
}

module.exports = { name };
