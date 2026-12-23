"use strict";

// Explorers' idle work (step 3, phase 5). In a simulation window an explorer
// with an explorer hull whose fit carries a probe launcher, probes and a data
// or relic analyzer scans out sites in jump range of its home and hacks them
// off grid (lib/explore/exploreSites). Decided 2026-11-10:
// - no scan gate, a scan timer: one site costs scanTime (lib/explore/scanTime,
//   quicker with Astrometrics, Astrometric Acquisition, implants) of the
//   window, so better skills scan more sites in a window;
// - the CEO sets the range in jumps (default 1) and a cap of loaded systems;
// - hacking sites go first by distance; combat signatures found on the way
//   are bookmarked in the corp's Combat Sites folder for combat pilots;
// - sites with a player in their system wait (exploreSites refuses them).
// The window earns no ISK: loot goes to the corp hangar.
// Ice and gas mining (step 3): with the window's time left after hacking, an
// explorer also scans out gas sites in range (core.sites.listGasSites), one
// scan time each, files each in the corp's Gas Sites folder (4 hour expiry)
// for the corp's gas miners, who never scan, and records it as scanned by
// the corporation in core (core.scan.markScanned). A Gas Sites bookmark
// whose site core no longer reports as active is deleted.

const statsHooks = require("../stats/statsHooks");
const { scanTimeMs } = require("./scanTime");
const { metaOf, siteKeyOf } = require("../bookmarks/corpFolders");
const { DEFAULT_JUMPS, DEFAULT_MAX_SYSTEMS } = require("./exploreSettings");
const { pace: sharedPace } = require("../pace");

const HACK_OVERHEAD_MS = 60_000; // time a member is busy hacking one site
const MAX_SITES_PER_WINDOW = 4;
// LU 102: a site's first visit saves its can layout and waits for it, at most 5 s. Behind a big or an old
// save queue that wait runs out, so no site is started then.
const SAVES_BEHIND_BYTES = 8 * 1024 * 1024;
const SAVES_BEHIND_AGE_MS = 1500;
const toPositiveInt = (value, fallback = 0) => {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
};

// deps: { fits?, kitOf(moduleTypeIDs) -> { analyzerTypeID, launcherTypeID } | null,
//   analyzerStats({characterID, analyzerTypeID, skillLevels}) -> { coherence,
//   strength, slots, accessBonusPercent } | null, typeAttributes(typeID),
//   systemsInRange(homeSystemID, jumps) -> [{ systemID, jumps }],
//   sitesIn(systemID) -> [{ siteKey, siteID, instanceID, systemID, family,
//   hackable, combat, position, name }] (loaded scene, seeded),
//   settings(corporationID) -> { jumps, maxSystems }, exploreSites, siteBookmarks,
//   areaSystems?(member) -> [{ systemID, jumps }] | null (operation centers,
//   step 5: the systems of the member's base area; null falls back to the
//   CEO's jumps around home. The jumps setting is no longer used with it),
//   systemName?, log?,
//   scouting?: { record({ corporationID, systemID, atMs, sites: { data, relic,
//   combat, gas }, ore }) } and oreIn?(systemID) -> [typeID] (step 10: each
//   system of the area is recorded once per window; lib/centers/scouting),
//   now?(),
//   scanTimeMs?(cycleOptions) (default lib/explore/scanTime; createScanTimer
//   for core's), gasSitesIn?(systemID) -> [{ siteID, systemID, name,
//   position }] (core.sites.listGasSites), siteActive?(siteID) -> true |
//   false | null (unknown: kept), markScanned?({ ownerID, siteID, systemID,
//   family }) },
//   persistenceCounters?() (gameStore getPersistenceCounters; missing = no wait),
//   pace?() (pace.js: yields the thread when the slice ran long; a run awaits
//   it between systems and sites), memberActive?(characterID, corporationID)
//   -> boolean (after a yield: a member removed meanwhile hacks no more sites)
function createExploreWork(deps = {}) {
  for (const name of ["kitOf", "analyzerStats", "typeAttributes", "systemsInRange", "sitesIn", "exploreSites", "siteBookmarks"]) {
    if (typeof deps[name] !== "function" && !(deps[name] && typeof deps[name] === "object")) throw new TypeError(`createExploreWork requires ${name}`);
  }
  const settings = typeof deps.settings === "function" ? deps.settings : () => ({ jumps: DEFAULT_JUMPS, maxSystems: DEFAULT_MAX_SYSTEMS });
  const scouting = deps.scouting && typeof deps.scouting.record === "function" ? deps.scouting : null;
  const oreIn = typeof deps.oreIn === "function" ? deps.oreIn : null;
  const nowMs = typeof deps.now === "function" ? deps.now : () => Date.now();
  const systemName = typeof deps.systemName === "function" ? deps.systemName : (id) => String(id);
  const log = deps.log || null;
  const areaSystems = typeof deps.areaSystems === "function" ? deps.areaSystems : () => null;
  const pace = typeof deps.pace === "function" ? deps.pace : sharedPace;
  const memberActive = typeof deps.memberActive === "function" ? deps.memberActive : () => true;
  const persistenceCounters = typeof deps.persistenceCounters === "function" ? deps.persistenceCounters : () => null;
  const savesBehind = () => {
    const counters = persistenceCounters();
    return Boolean(counters) && (counters.direct.backlogBytes > SAVES_BEHIND_BYTES || counters.oldestBatchAgeMs > SAVES_BEHIND_AGE_MS);
  };
  // To Hack sites an explorer already finished: its bookmark is deleted, and
  // if that fails (it then stays up to 4 hours) the site is not walked again.
  const handled = new Set();

  // A member flying a site on grid (lib/explore/onGridExplore) does no other
  // work: a member runs one job at a time.
  const flyingOnGrid = typeof deps.flyingOnGrid === "function" ? deps.flyingOnGrid : () => null;
  const scanTime = typeof deps.scanTimeMs === "function" ? deps.scanTimeMs : scanTimeMs;
  const gasSitesIn = typeof deps.gasSitesIn === "function" ? deps.gasSitesIn : null;
  const siteActive = typeof deps.siteActive === "function" ? deps.siteActive : null;
  const markScanned = typeof deps.markScanned === "function" ? deps.markScanned : null;
  let gasWarned = false;
  const gasWarn = (text) => {
    if (!gasWarned && log) log.warn(`[ExploreWork] gas sites: ${text}`);
    gasWarned = true;
  };

  // Gas Sites bookmarks whose site is gone are deleted; returns the live
  // ones' siteKeys. Guarded: a failure leaves the folder as it is.
  function sweepGasSites(corporationID) {
    const live = new Set();
    if (typeof deps.siteBookmarks.list !== "function") return live;
    try {
      for (const bookmark of deps.siteBookmarks.list(corporationID, "Gas Sites") || []) {
        const meta = metaOf(bookmark);
        const key = siteKeyOf(bookmark);
        if (!key) continue;
        let active = null;
        if (siteActive) {
          try {
            active = siteActive(meta.siteID || key);
          } catch (error) {
            gasWarn(`site ${key} unreadable: ${error.message}`);
            active = null;
          }
        }
        if (active === false && typeof deps.siteBookmarks.removeSite === "function") {
          deps.siteBookmarks.removeSite({ corporationID, folderName: "Gas Sites", siteKey: key });
          continue;
        }
        live.add(key);
      }
    } catch (error) {
      gasWarn(error.message);
    }
    return live;
  }

  // Scans gas sites in range out with timeLeftMs of the window: nearest
  // first, ones already in the folder skipped at no cost. Returns the count
  // filed. Guarded: a failure files nothing more.
  function scanGasSites({ corporationID, characterID, systems, scanMs, timeLeftMs, offset }) {
    if (!gasSitesIn) return 0;
    const known = sweepGasSites(corporationID);
    let filed = 0;
    let spent = 0;
    try {
      const found = [];
      for (const { systemID, jumps: distance } of systems) {
        for (const site of gasSitesIn(systemID) || []) {
          if (site && site.siteID && site.active !== false) found.push({ ...site, jumps: distance });
        }
      }
      found.sort((left, right) => left.jumps - right.jumps || String(left.siteID).localeCompare(String(right.siteID)));
      // Explorers spread over equally near sites, as with hacking.
      const ordered = [];
      for (let start = 0; start < found.length;) {
        let end = start;
        while (end < found.length && found[end].jumps === found[start].jumps) end += 1;
        const tier = found.slice(start, end);
        const shift = offset % tier.length;
        ordered.push(...tier.slice(shift), ...tier.slice(0, shift));
        start = end;
      }
      for (const site of ordered) {
        if (filed >= MAX_SITES_PER_WINDOW || spent + scanMs > timeLeftMs) break;
        const siteKey = String(site.siteID);
        if (known.has(siteKey)) continue;
        spent += scanMs;
        const result = deps.siteBookmarks.bookmarkSite({
          corporationID,
          characterID,
          folderName: "Gas Sites",
          site: { siteKey, siteID: siteKey, instanceID: site.instanceID || null, systemID: site.systemID, position: site.position, name: site.name },
        });
        if (!result || !result.success) {
          gasWarn(`site ${siteKey} not bookmarked: ${(result && result.errorMsg) || "no answer"}`);
          continue;
        }
        known.add(siteKey);
        if (markScanned) {
          try {
            markScanned({ ownerID: corporationID, siteID: siteKey, systemID: site.systemID, family: "gas" });
          } catch (error) {
            gasWarn(`site ${siteKey} not marked scanned: ${error.message}`);
          }
        }
        if (!result.data || !result.data.existing) filed += 1;
      }
    } catch (error) {
      gasWarn(error.message);
    }
    return filed;
  }

  // The systems an explorer scans, nearest first: its base's area (step 5;
  // its radius is the range, the floor of its hull keeps it out of systems
  // under it), else the CEO's jumps around home; at most the CEO's
  // "Systems at most".
  function systemsOf(member) {
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    const { jumps = DEFAULT_JUMPS, maxSystems = DEFAULT_MAX_SYSTEMS } = settings(corporationID) || {};
    let area = null;
    try {
      area = areaSystems(member);
    } catch (error) {
      if (log) log.warn(`[ExploreWork] area of ${member && member.characterID} unreadable: ${error.message}`);
    }
    const list = Array.isArray(area) ? area : deps.systemsInRange(toPositiveInt(member && member.homeSystemID, 0), jumps);
    return list.slice(0, Math.max(1, maxSystems));
  }

  // Step 10: what the explorer saw here, for the proposals. Never throws.
  function scout(corporationID, systemID, found) {
    if (!scouting) return;
    try {
      const sites = { data: 0, relic: 0, combat: 0, gas: 0 };
      for (const site of found) {
        if (site.family === "data" || site.family === "relic") sites[site.family] += 1;
        else if (site.combat) sites.combat += 1;
      }
      sites.gas = gasSitesIn ? (gasSitesIn(systemID) || []).length : 0;
      scouting.record({ corporationID, systemID, atMs: nowMs(), sites, ore: oreIn ? oreIn(systemID) || [] : [] });
    } catch (error) {
      if (log) log.warn(`[ExploreWork] scouting of ${systemID} not recorded: ${error.message}`);
    }
  }

  // skillLevels: Map typeID -> level. windowMs: the window's length.
  // hull: the member's active hull, rung: its ladder step (fit modules).
  // Resolves { worked, note, systemID? }; it yields the thread between systems
  // and sites (each site's cans settle in eve.js as they are played).
  // shouldStop?() -> true: the caller stopped (the simulation's stop): the
  // run hacks no more, checked at every yield, down to each can.
  async function run({ member, hull, rung, skillLevels = new Map(), windowMs = 0, spread = 0, shouldStop = null } = {}) {
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    const characterID = toPositiveInt(member && member.characterID, 0);
    if (!corporationID || !characterID) return { worked: false, note: "no corp" };
    const stopping = () => typeof shouldStop === "function" && shouldStop() === true;
    const flying = flyingOnGrid(characterID);
    if (flying) return { worked: false, note: `exploring on grid${flying.where ? ` in ${flying.where}` : ""}` };
    if (!hull) return { worked: false, note: "no ship to explore in" };
    if (!rung || !Array.isArray(rung.modules) || rung.modules.length === 0) return { worked: false, note: "no explorer fit" };
    const kit = deps.kitOf(rung.modules.map((entry) => toPositiveInt(entry.typeID, 0)).filter(Boolean));
    if (!kit || !kit.analyzerTypeID) return { worked: false, note: "its fit has no data or relic analyzer" };
    if (!kit.launcherTypeID) return { worked: false, note: "its fit has no probe launcher" };
    const analyzer = deps.analyzerStats({ characterID, analyzerTypeID: kit.analyzerTypeID, skillLevels });
    if (!analyzer) return { worked: false, note: "not trained for its analyzer yet" };
    const cycleOptions = {
      launcherTypeID: kit.launcherTypeID,
      skillLevels,
      attrs: deps.typeAttributes,
      onlineModuleTypeIDs: kit.scanModuleTypeIDs || [],
    };
    const scanMs = scanTime(cycleOptions);
    const perSiteMs = scanMs + HACK_OVERHEAD_MS;
    const budget = Math.max(1, Math.min(MAX_SITES_PER_WINDOW, Math.floor((Number(windowMs) || perSiteMs) / perSiteMs)));

    const systems = systemsOf(member);
    const offset = Math.abs(Math.trunc(spread)) || 0;
    const hackable = [];
    const combat = [];
    for (const { systemID, jumps: distance } of systems) {
      await pace();
      if (stopping()) return { worked: false, note: "stopped" };
      const found = deps.sitesIn(systemID) || [];
      for (const site of found) {
        if (site.hackable) hackable.push({ ...site, jumps: distance });
        else if (site.combat) combat.push({ ...site, jumps: distance });
      }
      scout(corporationID, systemID, found);
    }
    // Nearest first; members spread over equally near sites (the rotation
    // stays inside one distance, so nobody leaves a near site for a far one).
    const bySiteKey = (left, right) => left.jumps - right.jumps || String(left.siteKey).localeCompare(String(right.siteKey));
    hackable.sort(bySiteKey);
    combat.sort(bySiteKey);
    const ordered = [];
    for (let start = 0; start < hackable.length;) {
      let end = start;
      while (end < hackable.length && hackable[end].jumps === hackable[start].jumps) end += 1;
      const tier = hackable.slice(start, end);
      const shift = offset % tier.length;
      ordered.push(...tier.slice(shift), ...tier.slice(0, shift));
      start = end;
    }

    // Sites the fleet cleared of rats whose cans wait in To Hack come first,
    // wherever they are: the CEO's range does not apply to them.
    const toHack = typeof deps.siteBookmarks.list === "function" ? deps.siteBookmarks.list(corporationID, "To Hack") : [];
    const handOff = [];
    const live = new Set();
    for (const bookmark of toHack) {
      const meta = (bookmark.metadata && bookmark.metadata.playerCorp) || {};
      if (meta.instanceID) live.add(meta.instanceID);
      if (!meta.instanceID || handled.has(meta.instanceID)) continue;
      handOff.push({
        siteKey: meta.siteKey || `to-hack:${meta.instanceID}`,
        instanceID: meta.instanceID,
        systemID: toPositiveInt(bookmark.locationID, 0),
        name: bookmark.memo,
        handOff: true,
      });
    }
    ordered.unshift(...handOff);
    // A site whose bookmark expired is forgotten with it.
    for (const instanceID of handled) if (!live.has(instanceID)) handled.delete(instanceID);

    const notes = [];
    let hacked = 0;
    let looted = 0;
    let blocked = 0;
    let lastSystemID = null;
    let waiting = false;
    for (const site of ordered) {
      if (hacked >= budget) break;
      await pace();
      // Removed while the thread was free: nothing more for that corp.
      if (stopping()) return { worked: false, note: "stopped" };
      if (!memberActive(characterID, corporationID)) return { worked: false, note: "no longer a member" };
      // No yield between this check and the site's save. The window's bookmarks below need no such save.
      if (savesBehind()) {
        waiting = true;
        break;
      }
      const done = await deps.exploreSites.hackSite({
        corporationID,
        characterID,
        systemID: site.systemID,
        instanceID: site.instanceID,
        analyzer,
        keepWorking: () => !stopping() && memberActive(characterID, corporationID),
      });
      // Stopped or removed partway through the site: nothing more this run.
      if (done.interrupted && stopping()) return { worked: false, note: "stopped" };
      if (done.interrupted && !memberActive(characterID, corporationID)) return { worked: false, note: "no longer a member" };
      if (!done.success) {
        // A hand-off whose site eve.js no longer has (it closed or rotated
        // away) has nothing left to hack: its bookmark is deleted.
        if (site.handOff && done.errorMsg === "INSTANCE_NOT_FOUND" && typeof deps.siteBookmarks.removeSite === "function") {
          deps.siteBookmarks.removeSite({ corporationID, folderName: "To Hack", siteKey: site.siteKey });
          continue;
        }
        if (done.errorMsg === "EXPLORE_PLAYER_IN_SYSTEM") blocked += 1;
        else if (done.pending) log?.info?.(`[ExploreWork] ${site.siteKey}: its save is still pending; tried again later`);
        else if (log) log.warn(`[ExploreWork] ${site.siteKey}: ${done.errorMsg}`);
        continue;
      }
      // A hand-off is done once every can is hacked or destroyed; a can left
      // (an unsettled outcome, a lockout) brings an explorer back, and so does
      // work stopped partway (interrupted: a player came in).
      if (site.handOff && !done.interrupted && done.data.cans.every((can) => can.outcome === "hacked" || can.outcome === "destroyed")) {
        handled.add(site.instanceID);
        if (typeof deps.siteBookmarks.removeSite === "function") {
          const removed = deps.siteBookmarks.removeSite({ corporationID, folderName: "To Hack", siteKey: site.siteKey });
          if (removed && removed.success === false && log) log.warn(`[ExploreWork] ${site.siteKey}: To Hack bookmark not deleted: ${removed.errorMsg}`);
        }
      }
      // A site with nothing left to do (every can already settled) costs the
      // member no time and is not reported as hacked.
      const didWork = done.data.cans.some((can) => can.attempts > 0) || done.data.loot.length > 0 || done.data.completed;
      if (!didWork) continue;
      hacked += 1;
      lastSystemID = site.systemID;
      const items = done.data.loot.reduce((sum, entry) => sum + entry.quantity, 0);
      looted += items;
      // Member history (lib/stats/statsHooks): never throws.
      statsHooks.recordSite(corporationID, characterID, { items, place: systemName(site.systemID) });
      const won = done.data.cans.filter((can) => can.outcome === "hacked").length;
      notes.push(`${site.name || "a site"} in ${systemName(site.systemID)}: ${won} of ${done.data.cans.length} cans${done.data.completed ? ", cleared" : ""}`);
    }
    // Combat signatures scanned out on the way go to the Combat Sites folder:
    // up to budget new ones, nearest first (ones already there are skipped,
    // not counted, so signatures past them still get their turn). A site
    // waiting in To Hack is not filed again: a fleet already cleared it and
    // deleted its Combat Sites bookmark.
    let bookmarked = 0;
    for (const site of combat) {
      if (bookmarked >= budget) break;
      if (live.has(site.instanceID)) continue;
      const result = deps.siteBookmarks.bookmarkSite({ corporationID, characterID, folderName: "Combat Sites", site });
      if (result.success && result.data && !result.data.existing) bookmarked += 1;
    }
    // Gas sites, with the window's time the hacking left (one scan each).
    const gasFiled = scanGasSites({
      corporationID,
      characterID,
      systems,
      scanMs,
      timeLeftMs: Math.max(0, (Number(windowMs) || perSiteMs) - hacked * perSiteMs),
      offset,
    });
    if (hacked === 0 && bookmarked === 0 && gasFiled === 0) {
      let note = "no sites to scan out in range";
      if (ordered.length) note = blocked === ordered.length ? "every site in range had a player in it" : "no site in range had work left";
      return { worked: false, note: waiting ? "waiting for saves" : note };
    }
    const parts = [];
    if (hacked) parts.push(`hacked ${notes.join("; ")}${looted ? ` (${looted} items to the corp hangar)` : ""}`);
    if (bookmarked) parts.push(`bookmarked ${bookmarked} combat site${bookmarked === 1 ? "" : "s"}`);
    if (gasFiled) parts.push(`bookmarked ${gasFiled} gas site${gasFiled === 1 ? "" : "s"}`);
    if (waiting) parts.push("waiting for saves");
    return { worked: true, note: parts.join("; "), ...(lastSystemID ? { systemID: lastSystemID } : {}) };
  }

  return Object.freeze({ run, systemsOf, kitOf: deps.kitOf, analyzerStats: deps.analyzerStats, settings });
}

module.exports = { createExploreWork, HACK_OVERHEAD_MS, MAX_SITES_PER_WINDOW };
