"use strict";

// Living Universe's own gas sites in known space, beside stock's scanner signatures: one anomaly (no probes)
// per four neighbouring systems of a band, also the fullerite reservoirs. Amounts, bands and prices:
// gasSiteCatalog.js SITE_ROWS. Each site lives 24 h; 24 h after it ended the next one opens in the group's
// next system. A group starts when a ship first enters its lowest-ID system. Wormhole space is stock's.
// A world saved by LU 1.0.2: each group still has its old site. It is worked until its own time is up; 24 h
// after that the group's next site opens here, with no ship needed ("waiting", below). That pause is what
// keeps about half of the groups open at any time: without it all open and end together, for ever.
// The old row is the memory of all this, also over a restart, so at the first look it is taken off stock's
// lifecycle clock and becomes a site stock's planner leaves alone (offStockClock, asOwnSite).
// Four kinds of running old sites cannot: an open gas load, living guards, a mined cloud that is not in the gas
// list, no gas pack (or one with other amounts). Such a site keeps stock's number and origin; it runs to its end
// only because evejsGasShare.js runningOut keeps it, and the group's next one may open without the pause. They are
// asked again at every start, after the open loads are paid (takeOver), so a load keeps a site out only until then.
// The dungeon row is the only record: no ledger, nothing saved beside it. Stock never plans, counts or removes
// these rows (runtimeFlags.luOwnedSite, see dungeonRuntimeSeams.isOwnSite).

const api = require("../modApi");
const catalog = require("./gasSiteCatalog");

// THE switch: false = no new LU gas site; those open now run out and are cleared away.
const LU_KNOWN_SPACE_GAS = true;

const PREFIX = catalog.LU_SITE_PREFIX;
const FAMILY = "lu_known_gas"; // not a stock family, so it never counts against stock's own numbers
const ORIGIN = "living_universe_authored"; // stock's planner and its start-up sweep read only their own origins
const SITE_ID_BASE = 8_300_000_000_000; // stock's last range (Homefront) ends below 8.2e12
const ANOMALY_TYPE_ID = 28356;
const DAY_MS = 86_400_000;
const PASS_MS = 10_000, MAX_CHANGES_PER_PASS = 6, RETRY_MS = 60_000;
const TERMINAL = new Set(["completed", "failed", "despawned"]);

// Guards of the reservoirs in known space, as 1.0.2 had them (gas pack 1.2.1): pirates, not Sleepers.
// siteQuietWindow.js turns the arrival wave into one that comes after 15-20 minutes.
const wave = (key, label, amount, more = {}) => ({ key, label, supported: true, spawnQuery: "npc_deadspace_hostiles",
  amount, deadspace: false, trigger: "on_load", countdownSeconds: null, lootProfile: "sleeper_blue_loot",
  lootTags: ["blue_loot", "salvage"], waveIndex: 1, roomKey: null, ...more });
const perimeter = amount => [wave("perimeter_sleepers", "Site Guards", amount)];
const frontier = () => [wave("frontier_initial_sleepers", "Site Guards", 5),
  wave("frontier_second_sleepers", "Second Wave", 5, { trigger: "wave_cleared", waveIndex: 2 })];
const GUARDS = { 3555: perimeter(5), 3556: perimeter(3), 3557: perimeter(2), 3558: perimeter(4), 3559: perimeter(3),
  3560: frontier(), 3561: frontier(), 3562: [wave("instrumental_core_sleepers", "Site Guards", 4)],
  3563: [wave("vital_core_delayed_sleepers", "Delayed Response", 8, { trigger: "visible_countdown", countdownSeconds: 900 })] };

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

// The amounts must be the reviewed ones; a pack that changed them is not used.
function amountsMatch(row, hints) {
  const found = {};
  for (const cloud of hints?.miningRocks || []) {
    found[cloud.typeID] = (found[cloud.typeID] || 0) + Number(cloud.quantity) * Number(cloud.count ?? 1);
  }
  const types = Object.keys(row.quantities);
  return types.length === Object.keys(found).length && types.every(typeID => found[typeID] === row.quantities[typeID]);
}

// Stock's template of the same nebula, as an LU anomaly. Stock's own template is not touched.
const views = new WeakMap(); // stock's shared read-only template -> ours
function getTemplate(templateID, readOnly = false, engine = api) {
  const row = catalog.siteRow(templateID);
  if (!row || !String(templateID).startsWith(PREFIX)) return null;
  const stockID = `client-dungeon:${row.dungeonID}`;
  const view = engine.dungeonAuthority.getTemplateByIDReadOnly(stockID);
  if (!view || !amountsMatch(row, view.populationHints)) return null;
  if (readOnly && views.has(view)) return views.get(view);
  const base = readOnly ? view : engine.dungeonAuthority.getTemplateByID(stockID);
  const guards = GUARDS[row.dungeonID];
  const template = { ...base, templateID: String(templateID), source: "living-universe",
    siteKind: "anomaly", siteOrigin: ORIGIN, entryObjectTypeID: ANOMALY_TYPE_ID, spawnFamilyKey: FAMILY,
    populationHints: { ...base.populationHints, siteKind: "anomaly",
      ...(guards ? { encounters: structuredClone(guards), encounter: structuredClone(guards[0]) } : {}) } };
  if (readOnly) views.set(view, deepFreeze(template));
  return template;
}

function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

const isOurs = row => row?.runtimeFlags?.luOwnedSite === true && String(row.templateID || "").startsWith(PREFIX);
// A gas site LU 1.0.2 placed over stock's. While one is left, its group opens no new site.
const isOldLivingGas = row => row?.siteFamily === "gas" && row.metadata?.gasPolicyVersion != null && !isOurs(row);

// An old site the first look, or a later start, still has to take off stock's hands.
const isLeftOver = row => isOldLivingGas(row) && (row.runtimeFlags?.universePersistent === true ||
  (!TERMINAL.has(row.lifecycleState) && row.runtimeFlags?.luOwnedSite !== true));

function createKnownSpaceGas(d) {
  let groups = null, hosts = null;
  const leftovers = new Set(), retryAtMs = new Map();
  const waiting = new Map(); // group -> { systemID, ids } of its old 1.0.2 sites, until its next site is open

  function partition() {
    if (groups) return groups;
    const found = new Map(); // kept only when complete, as in index()
    const bands = new Map();
    for (const system of d.systems()) {
      if (!system.band) continue;
      if (!bands.has(system.band)) bands.set(system.band, []);
      bands.get(system.band).push(system.systemID);
    }
    for (const [band, ids] of bands) {
      ids.sort((a, b) => a - b);
      for (let offset = 0; offset < ids.length; offset += 4) {
        const members = ids.slice(offset, offset + 4);
        if (members.length < 2) continue; // a single system has nowhere to move on to
        const group = Object.freeze({ key: members[0], band, members: Object.freeze(members) });
        for (const id of members) found.set(id, group);
      }
    }
    return groups = found;
  }

  // Group -> its site, from the saved rows, once. A stop between opening the next site and clearing the old
  // one leaves two: the open one (else the newest) counts, the other is cleared away.
  // A look that fails half-way is no look: the next caller looks again. An empty map would open second sites.
  function index() {
    if (hosts) return hosts;
    const found = new Map();
    waiting.clear(); leftovers.clear();
    const best = new Map();
    const rank = row => (TERMINAL.has(row.lifecycleState) ? 0 : 1e9) + (Number(row.metadata?.rotationIndex) || 0);
    const saved = [];
    for (const row of d.list()) {
      const old = isOldLivingGas(row) && partition().get(Number(row.solarSystemID));
      if (old) {
        if (!waiting.has(old.key)) waiting.set(old.key, { systemID: Number(row.solarSystemID), ids: [] });
        waiting.get(old.key).ids.push(row.instanceID);
        if (isLeftOver(row)) saved.push(row.instanceID);
      }
      if (!isOurs(row)) continue;
      const key = Number(row.metadata?.gasGroup), other = best.get(key);
      if (other && rank(other) >= rank(row)) { leftovers.add(row.instanceID); continue; }
      if (other) leftovers.add(other.instanceID);
      best.set(key, row);
      found.set(key, row.instanceID);
    }
    hosts = found;
    takeOff(saved);
    return hosts;
  }

  function takeOff(ids) {
    if (!ids.length || d.enabled === false) return;
    try { d.offStockClock(ids); }
    catch (error) { d.warn(`[KnownSpaceGas] old sites stay on stock's clock: ${error.message}`); }
  }

  // The first look runs before the loads a stop cut off are paid, so it must leave those sites as saved. start()
  // comes after that, and before any grid exists: the site's entry point and clouds may still change numbers.
  function takeOver() {
    takeOff(d.list().filter(row => isLeftOver(row) && partition().has(Number(row.solarSystemID))).map(row => row.instanceID));
  }

  function pickTemplate(band, seed) {
    const pool = band === "lowsec" && hash(`pool|${seed}`) < 0.3 ? "nullsec" : band;
    const rows = catalog.SITE_ROWS.filter(row => row.valueBand === pool);
    const first = Math.floor(hash(`site|${seed}`) * rows.length);
    for (let i = 0; i < rows.length; i++) {
      const template = d.template(PREFIX + rows[(first + i) % rows.length].dungeonID);
      if (template) return template;
    }
    return null; // the gas pack is not installed
  }

  function open(group, systemID, lastGeneration, nowMs) {
    // Counted in days at least, so a group that starts anew never uses a site id again.
    const generation = Math.max(lastGeneration + 1, Math.floor(nowMs / DAY_MS));
    const template = pickTemplate(group.band, `${group.key}|${generation}`);
    if (!template) return null;
    const siteID = SITE_ID_BASE + (systemID - 30_000_000) * 1_000 + generation % 1_000;
    const label = template.resolvedName + (template.populationHints.encounters?.length ? " (Defended)" : "");
    const row = d.create({ templateID: template.templateID, solarSystemID: systemID,
      siteKey: `lu:known-gas:${group.key}:${generation}`, lifecycleState: "active", instanceScope: "shared",
      nowMs, expiresAtMs: nowMs + DAY_MS, position: d.position(systemID, generation),
      runtimeFlags: { universeSeeded: true, universePersistent: false, luOwnedSite: true },
      spawnState: { siteID, spawnFamilyKey: FAMILY, rotationIndex: generation, groupID: 885, entryObjectTypeID: ANOMALY_TYPE_ID },
      metadata: { siteID, providerID: "sceneAnomalySite", spawnFamilyKey: FAMILY, label, rotationIndex: generation,
        gasGroup: group.key, securityBand: group.band } });
    index().set(group.key, row.instanceID);
    return row;
  }

  function onSystemWake(systemID, nowMs) {
    if (d.enabled === false) return null;
    const group = partition().get(Number(systemID));
    if (!group || group.members[0] !== Number(systemID) || index().has(group.key)) return null;
    if (group.members.some(id => d.inSystem(id).some(isOldLivingGas))) return null;
    return open(group, group.members[0], 0, nowMs);
  }

  // The last gas load must be in its hold, and its receipt gone, before the row goes.
  function clear(instanceID, nowMs) {
    if (!d.read(instanceID)) return;
    settle(instanceID, nowMs);
    if (!(d.remove(instanceID) > 0)) throw new Error("GAS_SITE_KEPT");
  }

  function settle(id, nowMs) {
    const settled = d.settle(id, nowMs);
    if (!settled?.success) throw new Error(settled?.errorMsg || "GAS_RECOVERY_FAILED");
  }

  function advance(key, row, nowMs) {
    settle(row.instanceID, nowMs); // a site with an open load neither ends nor moves on
    if (!TERMINAL.has(row.lifecycleState)) { d.expire(row.instanceID, nowMs); return; }
    const group = partition().get(key);
    const at = group ? group.members.indexOf(Number(row.solarSystemID)) : -1;
    const next = group && d.enabled !== false
      ? open(group, group.members[(at + 1) % group.members.length], Number(row.metadata?.rotationIndex) || 0, nowMs) : null;
    if (!next) hosts.delete(key);
    leftovers.add(row.instanceID); // cleared next; a failure there is retried and never opens a second site
  }

  // An old 1.0.2 site whose time is up ends, and 24 h later makes room for the group's next site, once its grid
  // is empty. Its last gas load is paid first, else it stays and is asked again. Removed from outside: same result.
  // The next site opens before the old row goes, so a stop between the two leaves the group a site.
  function convert(key, { systemID, ids }, nowMs) {
    const group = partition().get(key), old = ids.filter(isOldRow);
    for (const id of old) settle(id, nowMs);
    const running = old.filter(id => !TERMINAL.has(d.read(id).lifecycleState));
    if (running.length) { running.forEach(id => d.expire(id, nowMs)); return; }
    const at = group.members.indexOf(systemID);
    // No site opened = switched off or no gas pack: the group starts at a visit, like a new one.
    if (d.enabled !== false && !index().has(key)) open(group, group.members[(at + 1) % group.members.length], 0, nowMs);
    waiting.delete(key);
    old.forEach(id => leftovers.add(id)); // a failure below is retried there
    for (const id of old) { clear(id, nowMs); leftovers.delete(id); }
  }
  // An open site ends at its own time; an ended one is followed by the next a day later.
  const dueAt = row => TERMINAL.has(row.lifecycleState) ? catalog.respawnAt(row) : Number(row.timers?.expiresAtMs) || 0;
  const isOldRow = id => isOldLivingGas(d.read(id));
  const isOver = (id, nowMs) => {
    const row = d.read(id), dueAtMs = dueAt(row);
    return dueAtMs > 0 && dueAtMs <= nowMs && !(TERMINAL.has(row.lifecycleState) && d.gridHeld(row));
  };

  function pass(nowMs) {
    let changes = 0;
    const attempt = (id, work) => {
      if (changes >= MAX_CHANGES_PER_PASS || (retryAtMs.get(id) || 0) > nowMs) return;
      changes += 1;
      try { work(); retryAtMs.delete(id); }
      catch (error) { retryAtMs.set(id, nowMs + RETRY_MS); d.warn(`[KnownSpaceGas] ${id} waits: ${error.message}`); }
    };
    const clearLeftover = id => attempt(id, () => { clear(id, nowMs); leftovers.delete(id); });
    const jobs = [];
    for (const [key, id] of [...index()]) {
      const row = d.read(id);
      if (!row) { hosts.delete(key); continue; } // gone from outside: opens again at the next visit
      if (isOver(id, nowMs)) jobs.push([id, () => attempt(id, () => advance(key, row, nowMs))]);
    }
    for (const [key, old] of waiting) {
      const name = `group ${key}`;
      if (old.ids.filter(isOldRow).every(id => isOver(id, nowMs))) jobs.push([name, () => attempt(name, () => convert(key, old, nowMs))]);
    }
    for (const id of leftovers) jobs.push([id, () => clearLeftover(id)]);
    // What failed last is tried last, else a few that always fail would take every turn of all the others.
    jobs.sort((a, b) => (retryAtMs.get(a[0]) || 0) - (retryAtMs.get(b[0]) || 0));
    for (const [, run] of jobs) run();
    for (const id of [...leftovers]) clearLeftover(id); // the rows replaced in this pass
    return changes;
  }

  // LU Monitor's Atlas: every group once, and where its site is.
  function listGroups() {
    return [...new Set(partition().values())].map(group => {
      const row = d.read(index().get(group.key));
      return { band: group.band, members: [...group.members], hostSystemIDs: row ? [Number(row.solarSystemID)] : [] };
    });
  }
  return { index, listGroups, onSystemWake, pass, takeOver };
}

// What makes a running 1.0.2 row a site of LU's own, so that a visit leaves it alone until its time is up.
// - A free number. Stock plans gas in every system under the very site number 1.0.2 used there, and that number is
//   also the number of the site's entry point and clouds: side by side the two would share them. The half-mined
//   clouds move along; the row remembers the number it had, for the ships saved inside (fitSavedShip).
// - LU's own origin. Stock's planner takes a running row of its own origin for the holder of the slot and builds
//   its next site from it: the same nebula, on the very same spot.
// null = it stays as saved (evejsGasShare.js runningOut keeps it at a visit): a load on its way, living guards in
// space, clouds that are not in the gas list. Asked again at the next start.
const OLD_SITE_ID_BASE = 8_310_000_000_000; // + instance ID
function asOwnSite(row, engine) {
  const spawn = row.spawnState || {}, dungeonID = catalog.siteRow(row.templateID)?.dungeonID;
  const guarded = Object.values(spawn.encounterStatesByKey || {}).some(wave => Number(wave?.spawnedAtMs) > 0 && !(Number(wave.completedAtMs) > 0));
  if (spawn.gasExtraction || guarded) return null;
  const hints = getTemplate(PREFIX + dungeonID, true, engine)?.populationHints;
  if (!hints) return null;
  const siteID = OLD_SITE_ID_BASE + Number(row.instanceID);
  const moved = { siteOrigin: ORIGIN, metadata: { ...row.metadata, siteID, luFormerSiteID: Number(row.metadata.siteID) }, spawnState: { ...spawn, siteID,
    // Stock's reservoirs have Sleepers now; this one keeps 1.0.2's pirates.
    ...(GUARDS[dungeonID] && !spawn.populationHints ? { populationHints: structuredClone(hints) } : {}) } };
  const mined = Object.entries(spawn.miningRockRemainingByID || {});
  if (mined.length) {
    const cloudIDs = site => engine.dungeonUniverseSiteService.listGasCloudDescriptors(site, spawn.populationHints || hints)
      .map(cloud => String(cloud.cloudID));
    const from = cloudIDs(row), to = cloudIDs({ ...row, ...moved });
    if (!mined.every(([id]) => from.includes(id))) return null;
    moved.spawnState.miningRockRemainingByID = Object.fromEntries(mined.map(([id, left]) => [to[from.indexOf(id)], left]));
  }
  return moved;
}

// A pilot who logged off inside an LU gas site, or in warp to one: called at login, before stock compares the ship's
// saved instance and site number with the row (space/runtime/scene/sessions.js attachSession). A ship that check
// refuses can no longer lock, mine, dock or jump. Two cases stock cannot know:
// - an old site that got a free number (asOwnSite): the ship takes the new one. The instance ID is the same; the
//   former number alone is no proof, stock's own site of that system has it now.
// - a site that ended meanwhile. Stock lets go of a ship whose site is gone, but LU keeps the ended row for 24 h as
//   the memory of its group. If its grid still stands (a ship is on it), stock's own rule for that holds.
function fitSavedShip(scene, ship, tracking, engine = api) {
  const siteOf = id => {
    const row = Number(id) > 0 ? engine.dungeonRuntime.getInstanceRef(Number(id)) : null;
    return row && (isOurs(row) || isOldLivingGas(row)) ? row : null;
  };
  const isOver = row => TERMINAL.has(row.lifecycleState) && !scene.hasParkedDungeonSiteTeardownForInstance(row.instanceID);
  const number = (row, saved) => Number(row.metadata.luFormerSiteID) > 0 && Number(saved) === Number(row.metadata.luFormerSiteID)
    ? row.metadata.siteID : saved;
  const inside = siteOf(ship.dungeonCurrentInstanceID);
  if (inside && isOver(inside)) tracking.clearShipCurrentDungeonRoom(ship, { nowMs: scene.getCurrentSimTimeMs() });
  else if (inside) ship.dungeonCurrentSiteID = number(inside, ship.dungeonCurrentSiteID);
  const landing = ship.savedWarpLanding, ahead = landing && siteOf(landing.destinationStaticInstanceID);
  if (ahead) {
    ship.savedWarpLanding = { ...landing, ...(isOver(ahead)
      ? { destinationStaticInstanceID: null, destinationDungeonRoomKey: null, destinationDungeonSiteID: null }
      : { destinationDungeonSiteID: number(ahead, landing.destinationDungeonSiteID) }) };
  }
}

function defaults(engine = api) {
  const dungeon = () => engine.dungeonRuntime;
  return {
    enabled: LU_KNOWN_SPACE_GAS,
    warn: line => require("../utils/logger").warn(line),
    systems: () => engine.worldData.getSolarSystems().map(system => {
      const systemID = Number(system.solarSystemID);
      const known = systemID >= 30_000_000 && systemID < 31_000_000 && Number(system.regionID) !== 10000004 &&
        !engine.pirateFactionPolicy.isSpecialSpaceSystem(systemID, system);
      return { systemID, band: known ? engine.securityBands.classifySystem(system) : null };
    }),
    template: id => getTemplate(id, true, engine),
    position: (systemID, generation) => ({
      ...engine.dungeonUniverseRuntime.buildUniverseSitePlacement(systemID, "gas", 100, generation).position }),
    list: () => dungeon().listInstancesByFamily("gas"),
    inSystem: systemID => dungeon().listInstancesBySystem(systemID),
    read: id => id ? dungeon().getInstanceRef(id) : null,
    create: options => dungeon().createInstance(options),
    expire: (id, nowMs) => dungeon().setLifecycleState(id, "despawned", { nowMs, lifecycleReason: "expired" }),
    settle: (id, nowMs) => require("./gasSites").recover(id, nowMs),
    // The flag is read only by stock's site scheduler; the site stays open, minable and on the scanner
    // (gasSiteCatalog.isAmbientGas). An ended row is on no grid: it only has to stay, as the memory of its group.
    offStockClock: ids => {
      const own = new Map(), changed = [];
      for (const id of ids) {
        const row = dungeon().getInstanceRef(id);
        try { if (row) own.set(id, TERMINAL.has(row.lifecycleState) ? {} : asOwnSite(row, engine)); }
        catch (error) { require("../utils/logger").warn(`[KnownSpaceGas] old site ${id} stays as saved: ${error.message}`); }
        if (own.get(id) || row?.runtimeFlags?.universePersistent === true) changed.push(id);
      }
      if (!changed.length) return; // asked again at a start, and still not possible: nothing to save
      const result = require("../services/dungeon/dungeonRuntimeState").mutateState(table => {
        for (const id of changed) {
          const row = table.instancesByID[String(id)];
          if (!row) continue;
          row.runtimeFlags = { ...row.runtimeFlags, universePersistent: false, ...(own.get(id) ? { luOwnedSite: true } : {}) };
          Object.assign(row, own.get(id));
        }
        return table;
      });
      if (result?.success !== true) throw new Error(result?.errorMsg || "DUNGEON_RUNTIME_STATE_WRITE_FAILED");
    },
    remove: id => dungeon().purgeInstances([id], { source: "knownSpaceGasSites" }).removedCount,
    gridHeld: row => engine.dungeonUniverseSiteService.isUniverseSiteTeardownParked?.(row.solarSystemID, row.instanceID) === true,
  };
}

let singleton = null, ticker = null;
const service = () => (singleton ||= createKnownSpaceGas(defaults()));
const guarded = (work, what) => {
  try { return work(); }
  catch (error) { require("../utils/logger").warn(`[KnownSpaceGas] ${what} deferred: ${error.message}`); return null; }
};

module.exports = {
  LU_KNOWN_SPACE_GAS, PREFIX, createKnownSpaceGas, defaults, getTemplate, isOldLivingGas,
  listGroups: () => guarded(() => service().listGroups(), "list") || [],
  onSystemWake: (systemID, nowMs) => guarded(() => service().onSystemWake(systemID, nowMs), `system ${systemID}`),
  // Before stock's scheduler starts (luBoot.js), else it clears old 1.0.2 sites nobody has counted.
  firstLook: () => { guarded(() => service().index(), "first look"); },
  fitSavedShip: (scene, ship, tracking) => guarded(() => fitSavedShip(scene, ship, tracking), `saved ship ${ship?.itemID}`),
  start() {
    if (ticker) return;
    module.exports.firstLook();
    guarded(() => service().takeOver(), "old sites");
    ticker = setInterval(() => {
      if (require("../gameStore").isShutdownInProgress()) { clearInterval(ticker); ticker = null; return; }
      guarded(() => service().pass(Date.now()), "pass");
    }, PASS_MS);
    ticker.unref?.();
  },
};
