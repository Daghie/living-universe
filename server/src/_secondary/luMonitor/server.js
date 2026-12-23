/**
 * LU-Monitor bridge: lets tools/lu-monitor issue /hireling commands.
 *
 * The panel reads the game store directly and never needs this to show you a
 * crew. Hiring is different: hire() needs a live session, because it takes the
 * home station from wherever that character is docked. So the button has to be
 * pressed from inside the server, and this is the smallest thing that can press
 * it -- an HTTP listener on loopback that resolves a character to its session
 * and calls the same entry point chat does.
 *
 *   GET  /health    liveness, no auth
 *   GET  /context   crew catalog, feature switches, and who is logged in
 *   GET  /fit       ?characterID=  -- your ship and every ship you have locked,
 *                   slot by slot
 *   GET  /fitdetail ?actorID= | ?characterID=&entityID=  -- one ship in full:
 *                   slots, hardpoints and every hold with its contents. Works
 *                   for a virtual pilot, whose fit is its doctrine's
 *   GET  /pilots    ?q=&system=&limit=  -- every ambient pilot in the cluster,
 *                   as a list you can click through to /fitdetail
 *   POST /hire      { characterID, crewTypeID } or { characterID, role }
 *   POST /order     { characterID, contract, order }  -- mine|haul|follow|...
 *   POST /dismiss   { characterID, contract }  -- stands the crew down and
 *                   archives the contract, freeing its slot
 *   POST /rats      { characterID, poolID, amount, delivery }  -- hostile NPCs
 *                   on the character's own grid
 *   POST /ratclear  { characterID, scope }  -- grid|system
 *   POST /wreckclear { characterID, scope }  -- grid|system, wrecks and
 *                   containers via /testclear and /sysjunkclear
 *   POST /teleport  { characterID, systemID }  -- moves that character to the
 *                   system, via /solar
 *   GET  /battles   ?limit=&minLosses=&kind=  -- battles, newest first, from
 *                   the killmail table and the loss log's off-grid encounters
 *   GET  /battle    ?id=  -- one battle's report: both sides, every pilot
 *   GET  /alliance  what the two AI alliances are doing right now
 *   GET  /universe  the whole ambient population at once: live counts, the
 *                   economy, the conflict layer, and this process's memory
 *   GET  /universe/settings   the settings the panel may write, each with
 *                   where its value came from
 *   POST /universe/settings   { expectedRevision, changes }  -- 409 when the
 *                   values moved under the page
 *   POST /allianceskirmish  { characterID, hullsPerSide?, shipClass?,
 *                   separationMeters? }  -- a raid wing and a defence wing on
 *                   the character's grid, fighting
 *   POST /fcduel    { characterID, hullsPerSide?, shipClass?, separationMeters?,
 *                   stationStepMeters? }  -- both alliances' FC fleets on the
 *                   character's grid: commanders, anchored lines, one fight
 *   GET  /player/market/orders  the order book without debug data, ever (O6)
 *   GET  /market/station, /player/market/station  ?stationID=  -- one station's
 *                   orders and NPC shop stock (b26 L5, marketBrowserRoutes.js)
 *   GET  /market/type, /player/market/type  ?typeID=&regionID=  -- one item's
 *                   order book in one region (#531 M2)
 *   GET  /market/type/regions, /player/market/type/regions  ?typeID=  -- one
 *                   item's best sell and buy in every K-space region (#531 M3)
 *   GET  /market/history, /player/market/history  ?typeID=  -- one item's daily
 *                   history, all regions together; on by default, off when luMonitorMarketHistoryEnabled is false (#531 M4)
 *   GET  /market/pulse, /player/market/pulse  ?regionID=  -- one region's widest
 *                   spreads and most stock by value (#531 polish)
 *   GET  /player/killmails  ?page=&kind=all|grid|offgrid  -- grid and off-grid
 *                   killmails merged, newest first, 50 a page (Monitor UI v1)
 *   GET  /killmail, /player/killmail  ?id= or ?ref=  -- one killmail in full (b26 #532,
 *                   killmailViewRoutes.js; ?ref= is an off-grid kill); the player one only for player/LU kills
 *   GET  /player/market/items  ?regionID=  -- every item with an order in a region, compact rows (Monitor UI v1)
 *   GET  /player/settings   the four sandbox options a player may change
 *   GET/POST /features, /player/features  -- the outside-PR features' settings
 *                   (b26 #530, featureSettings.js); the player list is a subset
 *   POST /player/settings   { expectedRevision, changes }  -- out of range is
 *                   refused, never clamped
 *
 * Every hire goes through executeIndustrialHirelingCommand, the function
 * services/chat/chatCommands.js calls for "/hireling". The docked check, the
 * security-band rules, the contract limit, the runtime presence reconcile and
 * the error wording are all its work, not ours. A button and a slash command
 * therefore cannot drift apart.
 *
 * The rat routes hold the same line one level up: they go through
 * executeChatCommand itself, so /npc, /npcw, /wnpc and /npcclear keep every
 * rule they have -- the in-space check, the spawn caps, the pool resolver and
 * all of the error wording.
 *
 * Auth is a token written to _local/luMonitor/bridge.json at startup, which is
 * also how the panel discovers the port. Anything that can read that file can
 * already read the game store beside it.
 *
 * Set EVEJS_LU_MONITOR_BRIDGE=0 to keep it off.
 */

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
// LU JOB M4: the Monitor's own whole-world reads run in time slices (see cachedUniversePilots, the /industry refresh).
const { runSliced, drain: drainSteps } = require(path.join(__dirname, "../slicedRun"));
const engine = require(path.join(__dirname, "../../modApi"));
const { createBattleReports } = require(path.join(__dirname, "battleReports"));

// Everything the server proper provides is required lazily, the logger
// included. That keeps this file loadable under a bare `node` with no
// node_modules and no native build, which is what lets tools/lu-monitor test
// it directly instead of only through a booted server.
let logModule = null;
function log() {
  if (!logModule) {
    try {
      logModule = require(path.join(__dirname, "../../utils/logger"));
    } catch (_error) {
      logModule = { debug() {}, warn() {}, err() {} };
    }
  }
  return logModule;
}

const TREE_ROOT = path.resolve(__dirname, "../../../..");
const DEFAULT_HANDSHAKE_PATH = path.join(TREE_ROOT, "_local", "luMonitor", "bridge.json");

// Overridable so that anything running this module outside a live server --
// tools/lu-monitor/bridge_service.test.js, in the tree it is testing -- can be
// pointed somewhere harmless. Without it, a test run beside a running server
// deletes that server's real handshake and takes its hire buttons down.
function handshakePath() {
  const override = String(process.env.EVEJS_LU_MONITOR_BRIDGE_HANDSHAKE || "").trim();
  return override || DEFAULT_HANDSHAKE_PATH;
}

// Clear of everything docs/RUNNING.md lists, and of 26050 which the panel
// itself serves on.
const DEFAULT_PORT = 26051;
const DEFAULT_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 16 * 1024;

let httpServer = null;
let bridgeToken = null;
let unregisterShutdownHook = null;

function isDisabledByEnvironment() {
  const raw = String(process.env.EVEJS_LU_MONITOR_BRIDGE || "").trim().toLowerCase();
  return ["0", "false", "off", "no"].includes(raw);
}

function resolvePort() {
  const configured = Math.trunc(Number(process.env.EVEJS_LU_MONITOR_BRIDGE_PORT) || 0);
  return configured > 0 && configured < 65536 ? configured : DEFAULT_PORT;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A timestamp or a duration as the runtime wrote it, or the fallback. Zero is
// a legitimate answer here where it is not for an ID, which is why this is not
// toPositiveInt.
function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

// ---------- Living Universe seams ----------
// Required lazily and defensively: a stock EveJS tree has no industrialHirelings
// module at all, and a bridge that throws at boot would take the whole secondary
// service loader's log with it.

function loadHirelingSeams() {
  try {
    return {
      command: engine.industrialHirelingCommand,
      catalog: engine.industrialMiningCrewCatalog,
      contracts: engine.industrialHirelingContracts,
      structureLocation: engine.structureLocation,
      sessionRegistry: engine.sessionRegistry,
      worldData: engine.worldData,
      config: require(path.join(__dirname, "../../config")),
      skillTrainingControl: engineOrNull("skillTrainingControl", "skill training control"),
      // #529: re-times running industry jobs when the player Sandbox changes the job speed.
      industryJobs: engineOrNull("industryRuntimeState", "industry runtime state"),
      // The rat buttons are an add-on and must not be able to stop the bridge
      // starting: a tree without them loses one section of the panel, not
      // hiring. chatCommands reaches space/runtime, which is already
      // constructed by the time secondary services load.
      chat: engineOrNull("chatCommands", "chat commands"),
      npcData: engineOrNull("npcData", "NPC data"),
      // The fit readout's four seams. All optional for the same reason as the
      // rat buttons, and all already in chatCommands' require graph, so naming
      // them here costs nothing at boot. space/runtime is the one to watch:
      // requiring it constructs the world, which is why it is never the thing
      // that decides whether this bridge starts.
      space: engineOrNull("space", "space runtime"),
      fitting: engineOrNull("liveFittingState", "live fitting state"),
      npcEquipment: engineOrNull("npcEquipment", "NPC equipment"),
      itemTypes: engineOrNull("itemTypeRegistry", "item type registry"),
      // The fitting view's four extra seams, all optional for the same reason
      // as the rest of the fit readout. `fittedShipProfile` is what turns a
      // virtual pilot's doctrine into a real fit, and is the only reason a
      // pilot that has never been a ship can be inspected at all. `itemStore`
      // and `specialShipHolds` are the cargo half: what is actually in the
      // holds, and which holds a hull has.
      fittedShipProfile: engineOrNull("fittedShipProfile", "fitted ship profile"),
      // The doctrine catalogs, for the Doctrines view's walk and its lint. The
      // registry only names the six catalogs; each loads on first read.
      npcCatalogs: engineOrNull("npcCatalogRegistry", "NPC doctrine catalogs"),
      itemStore: engineOrNull("itemStore", "item store"),
      gasSites: engineOrNull("gasSites", "gas site inspection"),
      // The Atlas ice/gas site list's other three reads, all already loaded by
      // the dungeon and mining services; optional like the rest.
      dungeonRuntime: engineOrNull("dungeonRuntime", "dungeon runtime"),
      dungeonUniverse: engineOrNull("dungeonUniverseRuntime", "dungeon universe runtime"),
      iceAuthority: engineOrNull("iceSystemAuthority", "ice system authority"),
      specialShipHolds: engineOrNull("specialShipHoldRegistry", "special ship hold registry"),
      // The alliance AI keeps its whole state in memory, so unlike everything
      // else the panel shows there is no row in the game store to read. The
      // only way to see it is from inside the process running it, which is
      // what this bridge already is. Optional like the rat buttons: a tree
      // without it loses a tab, not the panel.
      allianceAi: requireOrNull("../allianceAi/server", "alliance AI"),
      // b26 Incursion avoidance: the blocked-system set and the danger map's answers about it.
      // Memory-only like the alliance AI; optional: a tree without it loses one tile.
      incursionAvoid: requireOrNull("../livingIncursionAvoid", "Incursion avoidance"),
      dangerMap: requireOrNull("../livingDangerMap", "danger map"),
      // b26 LU missions (framework + supply missions): counters for the run's proof rows; null while off.
      luMissions: requireOrNull("../luMissions", "LU missions"),
      // Where a corporation is registered, which is the only place the panel
      // can learn a corporation's headquarters from. The living universe knows
      // which corporation a pilot flies for and nothing about where that
      // corporation *is*; the corporation table is the other half. Optional
      // like the rest: a tree that cannot answer loses the HQ ring on the
      // fitting map and keeps every other highlight on it.
      corporations: engineOrNull("corporationState", "corporation state"),
      // The universe tab's three seams. Living Universe holds the population in
      // memory and writes it to the game store every 25 s, so the panel can
      // read a stale copy without us; what it cannot get from disk is the live
      // count, the scheduler's own metrics and this process's memory. All
      // three are already in space/runtime's require graph, so naming them
      // costs nothing at boot beyond the lookup.
      livingUniverse: engineOrNull("livingUniverseRuntime", "living universe runtime"),
      hunterReports: engineOrNull("livingUniverseInspector", "help-call inspection"),
      livingEconomy: engineOrNull("livingEconomyRuntime", "living economy runtime"),
      moduleHost: engineOrNull("livingModuleHost", "living module host"),
      // Battle reports: the killmail table is the on-grid record, and the pilot
      // directory is the only place a Living Universe pilot's name lives.
      killmails: engineOrNull("killmailState", "killmail state"),
      pilotDirectory: engineOrNull("livingUniversePilotDirectory", "pilot directory"),
      // b26 #532: an offline player's name for the killmails (killmailViewRoutes.js).
      characterState: engineOrNull("characterState", "character state"),
      // The player Monitor's header: the logged-in character's wallet (collectPlayerCharacter).
      walletState: engineOrNull("walletState", "wallet state"),
      // b26 L5: the market daemon, for the station view's one read-only call (marketBrowser.js).
      // The modApi domain is the MODULE; the client is its marketDaemonClient export (b26 GC-FINAL
      // live bug: the station view answered "no market daemon client" on a real server).
      marketDaemon: (engineOrNull("marketDaemonClient", "market daemon client") || {}).marketDaemonClient || null,
    };
  } catch (error) {
    log().debug(`[LUMonitor] industrial hirelings not present: ${error.message}`);
    return null;
  }
}

function engineOrNull(name, label) {
  try {
    return engine[name];
  } catch (error) {
    log().debug(`[LUMonitor] ${label} not present: ${error.message}`);
    return null;
  }
}

function requireOrNull(relativePath, label) {
  try {
    return require(path.join(__dirname, relativePath));
  } catch (error) {
    log().debug(`[LUMonitor] ${label} not present: ${error.message}`);
    return null;
  }
}

/**
 * The player Monitor's header: the first logged-in character (session registry order) with the wallet.
 * Only what the header shows: no system, ship or station. `character` is null while nobody is logged in;
 * a missing or failing wallet is a null balance, not an error.
 */
// Everyone logged in (one entry per character, registry order), names only.
function loggedInCharacters(seams) {
  const list = [];
  const seen = new Set();
  for (const session of seams.sessionRegistry.getSessions()) {
    const characterID = toPositiveInt(session && session.characterID, 0);
    if (!characterID || seen.has(characterID)) continue;
    seen.add(characterID);
    list.push({
      characterID,
      characterName: String((session && (session.characterName || session.userName)) || `Character ${characterID}`),
    });
  }
  return list;
}

// `characterID` picks one of several logged-in characters; an unknown or absent one is the first.
function pickCharacter(list, characterID) {
  const wanted = toPositiveInt(characterID, 0);
  return list.find((entry) => entry.characterID === wanted) || list[0] || null;
}

function collectPlayerCharacter(seams, nowMs = Date.now(), characterID = 0) {
  const players = loggedInCharacters(seams);
  const first = pickCharacter(players, characterID);
  if (!first) return { ok: true, serverTime: nowMs, character: null, characters: [] };
  let balance = null;
  try {
    const wallet = seams.walletState && typeof seams.walletState.getCharacterWallet === "function"
      ? seams.walletState.getCharacterWallet(first.characterID) : null;
    if (wallet && Number.isFinite(Number(wallet.balance))) balance = Number(wallet.balance);
  } catch (_error) { balance = null; }
  return { ok: true, serverTime: nowMs,
    character: { characterID: first.characterID, characterName: first.characterName, balance },
    // Everyone logged in, for the header's character picker (names only).
    characters: players };
}

function describeSystem(seams, systemID) {
  if (!systemID) return { systemID: 0, systemName: null, security: null };
  try {
    const row = seams.worldData.getSolarSystemByID(systemID);
    if (row) {
      return {
        systemID,
        systemName: row.solarSystemName ? String(row.solarSystemName) : null,
        security: Number.isFinite(Number(row.security)) ? Number(row.security) : null,
      };
    }
  } catch (_error) { /* worldData is optional here; IDs still work */ }
  return { systemID, systemName: null, security: null };
}

// A player's name off the session registry, for the loss log's final-blow
// column. Only a logged-in character can be named this way; one who has since
// logged out is the ID, which is still the honest handle for a killboard.
function describeCharacterName(seams, characterID) {
  const numeric = toPositiveInt(characterID, 0);
  if (!numeric) return null;
  try {
    const sessions = seams.sessionRegistry && seams.sessionRegistry.getSessions
      ? seams.sessionRegistry.getSessions()
      : [];
    for (const session of sessions) {
      if (toPositiveInt(session && session.characterID, 0) !== numeric) continue;
      const name = String(session.characterName || session.userName || "").trim();
      if (name) return name;
    }
  } catch (_error) { /* the registry is optional; the ID still names them */ }
  return `Character ${numeric}`;
}

/**
 * One entry per logged-in character, with everything the hire buttons need to
 * decide what is possible before the player clicks: docked or not, the security
 * band they are docked in, and how much of their contract allowance is spent.
 */
function collectPilots(seams, nowMs) {
  const service = seams.contracts.getDefaultContractService();
  const maxActive = Math.max(
    1,
    toPositiveInt(seams.config.industrialHirelingsMaxActivePerCharacter, 2),
  );
  const pilots = [];
  const seen = new Set();

  for (const session of seams.sessionRegistry.getSessions()) {
    const characterID = toPositiveInt(session && session.characterID, 0);
    if (!characterID || seen.has(characterID)) continue;
    seen.add(characterID);

    const systemID = toPositiveInt(
      session && session._space && session._space.systemID,
      toPositiveInt(session && (session.solarsystemid2 || session.solarsystemid), 0),
    );
    const system = describeSystem(seams, systemID);
    const docked = seams.structureLocation.isDockedSession(session) === true;

    let activeContracts = 0;
    try {
      const listed = service.listForCharacter(characterID);
      const contracts = (listed && listed.success === true &&
        Array.isArray(listed.data && listed.data.contracts))
        ? listed.data.contracts
        : [];
      activeContracts = contracts.filter(
        (contract) => ["active", "paused"].includes(String(contract.state || "")),
      ).length;
    } catch (_error) { /* a read failure must not hide the pilot */ }

    pilots.push({
      characterID,
      characterName: String(
        (session && (session.characterName || session.userName)) || `Character ${characterID}`,
      ),
      docked,
      dockedLocationID: docked ? toPositiveInt(seams.structureLocation.getDockedLocationID(session), 0) : 0,
      dockedLocationKind: seams.structureLocation.getDockedLocationKind(session),
      ...system,
      // Which of the six tiers the security rules permit here. Null when
      // undocked, because hire() reads the band from the docked system.
      securityBand: docked && system.security !== null
        ? seams.catalog.resolveSecurityBand(system.security)
        : null,
      activeContracts,
      maxActiveContracts: maxActive,
      atContractLimit: activeContracts >= maxActive,
      nowMs,
    });
  }

  pilots.sort((a, b) => a.characterName.localeCompare(b.characterName));
  return pilots;
}

const HANGAR_FLAG_ID = 4; // ITEM_FLAGS.HANGAR in services/inventory/itemStore.js

function sessionShipID(session) {
  return toPositiveInt(
    session && (session.activeShipID || session.shipID || session.shipid ||
      (session._space && session._space.shipID)),
    0,
  );
}

/**
 * My Orders: the logged-in character's own open market orders (corporation orders are not included),
 * read from the market daemon. The same character as the header; no IDs but the item's.
 */
async function collectPlayerOrders(seams, nowMs = Date.now(), characterID = 0) {
  const first = pickCharacter(loggedInCharacters(seams), characterID);
  if (!first) return { ok: true, serverTime: nowMs, available: true, character: null, orders: [] };
  const answer = { ok: true, serverTime: nowMs, available: true, character: first.characterName, orders: [] };
  if (!seams.marketDaemon || typeof seams.marketDaemon.call !== "function") {
    return { ...answer, available: false, reason: "This server has no market daemon client." };
  }
  let rows;
  try {
    rows = await seams.marketDaemon.call("GetCharOrders", { owner_id: first.characterID, is_corp: false });
  } catch (error) {
    return { ...answer, available: false, reason: "The market did not answer: " + error.message };
  }
  for (const entry of Array.isArray(rows) ? rows : []) {
    const row = (entry && entry.row) || entry || {};
    if (String((entry && entry.state) || "open") !== "open") continue;
    const typeID = toPositiveInt(row.type_id, 0);
    const item = seams.itemTypes && typeof seams.itemTypes.resolveItemByTypeID === "function"
      ? seams.itemTypes.resolveItemByTypeID(typeID) : null;
    const issuedMs = Date.parse(row.issued_at);
    const days = Number(row.duration_days) || 0;
    answer.orders.push({
      typeID,
      typeName: item && item.name ? String(item.name) : "Type " + typeID,
      buy: Boolean(row.bid),
      price: Number(row.price) || 0,
      remaining: Number(row.vol_remaining) || 0,
      entered: Number(row.vol_entered) || 0,
      stationName: describeStationName(seams, toPositiveInt(row.station_id, 0)),
      expiresAtMs: Number.isFinite(issuedMs) && days > 0 ? issuedMs + days * 86_400_000 : null,
    });
  }
  answer.orders.sort((left, right) => left.typeName.localeCompare(right.typeName) || left.price - right.price);
  return answer;
}

// What the character could sell. `cargo` is the active ship's holds, `hangar`
// the item hangar of the station they are docked in, `all` every hangar they
// own. All three read the item store, so none needs the ship to be in space.
function collectPlayerInventory(seams, { characterID = 0, source = "cargo" } = {}, nowMs = Date.now()) {
  const numericID = toPositiveInt(characterID, 0);
  if (!numericID) return { ok: false, error: "A characterID is required." };
  const kind = ["cargo", "hangar", "all"].includes(source) ? source : "cargo";
  const session = seams.sessionRegistry.findSessionByCharacterID(numericID);
  if (!session) {
    return { ok: true, serverTime: nowMs, source: kind, loggedIn: false, items: [],
      reason: "That character is not logged in." };
  }
  const store = seams.itemStore;
  if (!store || typeof store.listContainerItems !== "function") {
    return { ok: true, serverTime: nowMs, source: kind, loggedIn: true, items: [],
      reason: "This tree has no item store loaded." };
  }
  const shipID = sessionShipID(session);
  const row = (item, extra = {}) => ({
    ...describeCargoItem(seams, item),
    locationID: toPositiveInt(item && item.locationID, 0),
    ...extra,
  });
  let items = [];
  let reason = null;

  if (kind === "cargo") {
    if (!shipID) {
      reason = "This character has no active ship.";
    } else {
      for (const hold of listHoldDefinitions(seams)) {
        let rows = [];
        try { rows = store.listContainerItems(null, shipID, hold.flagID) || []; } catch (_error) { /* skip one hold */ }
        for (const item of rows) items.push(row(item, { hold: holdLabel(hold.key) }));
      }
    }
  } else {
    const docked = seams.structureLocation.isDockedSession(session) === true;
    const dockedID = docked ? toPositiveInt(seams.structureLocation.getDockedLocationID(session), 0) : 0;
    if (kind === "hangar" && !dockedID) {
      reason = "Not docked, so there is no hangar to read.";
    } else if (typeof store.listOwnedItems !== "function") {
      reason = "This tree's item store cannot list owned items.";
    } else {
      let rows = [];
      try {
        rows = store.listOwnedItems(numericID,
          kind === "hangar" ? { locationID: dockedID, flagID: HANGAR_FLAG_ID } : { flagID: HANGAR_FLAG_ID }) || [];
      } catch (_error) { /* an unreadable store reads as empty */ }
      for (const item of rows) {
        // The hull being flown sits in the hangar flag while docked; it is not stock.
        if (toPositiveInt(item && item.itemID, 0) === shipID) continue;
        let systemID = 0;
        try {
          const station = seams.worldData.getStationByID(toPositiveInt(item && item.locationID, 0));
          systemID = toPositiveInt(station && station.solarSystemID, 0);
        } catch (_error) { /* a structure or unknown location has no system here */ }
        items.push(row(item, {
          stationName: describeStationName(seams, item && item.locationID),
          systemID,
        }));
      }
    }
  }
  return { ok: true, serverTime: nowMs, source: kind, loggedIn: true, items, reason };
}

function collectCatalog(seams) {
  return seams.catalog.listIndustrialMiningCrewPackages().map((entry) => ({
    crewTypeID: entry.crewTypeID,
    tier: entry.tier,
    tierLabel: entry.tierLabel,
    name: entry.name,
    composition: entry.composition,
    hullCount: entry.hullCount,
    pricing: entry.pricing,
    allowedSecurityClasses: entry.security.allowedSecurityClasses,
    requiredCrewOvermatch: entry.threatDoctrine.requiredCrewOvermatch,
    maximumThreatBountyISK: entry.threatDoctrine.maximumThreatBountyISK,
    hulls: entry.memberSlots.reduce((tally, slot) => {
      const existing = tally.find((row) => row.shipTypeName === slot.shipTypeName);
      if (existing) existing.count += 1;
      else tally.push({ shipTypeName: slot.shipTypeName, role: slot.role, count: 1 });
      return tally;
    }, []),
  }));
}

// ---------- rats ----------
// Hostile NPCs on your own grid, for testing a fit or giving an escort wing
// something to shoot. These are the NPC engine's authored pirates, not crews
// and not bots: they arrive hostile, they shoot back, and they are transient.
//
// The 81 spawn pools in npcSpawnPools cover missions, abyssal rooms, sentry
// guns and incursions as well as pirates. Putting all of them on a page would
// be a worse tool than a text box, so this is a curated grid: five pirate
// factions plus rogue drones and a mixed pool, each at three grades. Anything
// else is still a slash command away.

const RAT_FACTIONS = [
  { factionID: "guristas", name: "Guristas", damage: "missile / kinetic",
    grades: { standard: "guristas", deadspace: "guristas_deadspace", officer: "guristas_officer" } },
  { factionID: "serpentis", name: "Serpentis", damage: "hybrid / kinetic-thermal",
    grades: { standard: "serpentis", deadspace: "serpentis_deadspace", officer: "serpentis_officer" } },
  { factionID: "angels", name: "Angel Cartel", damage: "projectile / explosive",
    grades: { standard: "angels", deadspace: "angels_deadspace", officer: "angels_officer" } },
  { factionID: "blood", name: "Blood Raiders", damage: "laser / EM-thermal",
    grades: { standard: "blood", deadspace: "blood_deadspace", officer: "blood_officer" } },
  { factionID: "sanshas", name: "Sansha's Nation", damage: "laser / EM-thermal",
    grades: { standard: "sanshas", deadspace: "sanshas_deadspace", officer: "sanshas_officer" } },
  { factionID: "rogue_drones", name: "Rogue Drones", damage: "mixed",
    grades: { standard: "rogue_drones", deadspace: "rogue_drones_deadspace_pve" } },
  { factionID: "mixed", name: "Mixed pirates", damage: "whatever turns up",
    grades: { standard: "npc_hostiles", deadspace: "npc_deadspace_hostiles", officer: "npc_officer_hostiles" } },
];

const RAT_GRADES = [
  { gradeID: "standard", name: "Belt", note: "The faction's own frigate-to-battleship ladder." },
  { gradeID: "deadspace", name: "Deadspace", note: "Pocket and mission variants. Tougher, and worth more." },
  { gradeID: "officer", name: "Officer", note: "Named officer hulls. These kill most solo ships." },
];

// The three ways a spawn can arrive, and the cap each one carries.
//
// MAX_NPC_COMMAND_SPAWN_COUNT is 50 and MAX_NPC_WARP_COMMAND_SPAWN_COUNT is 25
// in chatCommands.js. Note that the warp path checks the amount against 50 and
// then quotes 25 in the refusal, so 26-50 warp-ins are accepted by a command
// that says they are not; capping the buttons at 25 keeps the panel on the side
// of the documented limit.
const RAT_DELIVERIES = [
  { deliveryID: "beside", command: "npc", name: "Beside me", maxAmount: 50,
    note: "Appear about 20 km off, already hostile." },
  { deliveryID: "warp", command: "npcw", name: "Warp in", maxAmount: 25,
    note: "Warp to you from off-grid, the way a response fleet would." },
  { deliveryID: "chase", command: "wnpc", name: "Warp in and chase", maxAmount: 25,
    note: "As Warp in, plus a propulsion override so they run you down." },
];

const RAT_AMOUNTS = [1, 3, 5, 10, 20, 50];

// How far "on my grid" reaches for a clear. Command spawns land ~20 km out and
// warp-ins a little further, so this covers them with room to spare while
// staying well short of the system.
const RAT_CLEAR_RADIUS_METERS = 250_000;

const RAT_POOL_ID_PATTERN = /^[a-z0-9_]{1,64}$/;

/**
 * executeChatCommand answers every command with {handled, message} and no
 * success flag, so unlike a hireling call there is nothing to read but the
 * text. Both spawn paths and the clear open their success message with a verb
 * no refusal in those handlers starts with ("Spawned n hulls...", "Cleared n
 * NPC controllers..."), and every refusal opens with "Usage:", "You must be",
 * "NPC ... failed" or "NPC profile or pool". The message itself is always
 * passed through verbatim -- this only decides what colour to draw it in.
 */
function ratCommandSucceeded(message) {
  return /^(Spawned|Cleared) /.test(String(message || "").trim());
}

/**
 * The same trick for /solar, which has the same shape of answer: one success
 * line opening "Teleported to <system> (<id>)", and every refusal opening with
 * "Usage:", "Select a character", "Solar system not found", "Solar system name
 * is ambiguous", "Active ship not found" or "Solar-system jump failed".
 */
function teleportCommandSucceeded(message) {
  return /^Teleported to /.test(String(message || "").trim());
}

function ratsAreAvailable(seams) {
  return Boolean(
    seams.chat && typeof seams.chat.executeChatCommand === "function" &&
    seams.npcData && typeof seams.npcData.listNpcSpawnPools === "function",
  );
}

// listNpcSpawnPools() deep-clones the whole table on every call -- 81 pools and
// some seven thousand weighted entries -- and the panel polls /context every
// five seconds for twenty pool IDs and their entry counts. The rows themselves
// are authored static data, so a minute of staleness costs nothing. Keyed on
// the seams object so tests with their own stubs never share an answer.
const RAT_CATALOG_CACHE = new WeakMap();
const RAT_CATALOG_TTL_MS = 60_000;

function collectRatCatalog(seams, nowMs = Date.now()) {
  const cached = RAT_CATALOG_CACHE.get(seams);
  if (cached && nowMs - cached.builtAtMs < RAT_CATALOG_TTL_MS) {
    return cached.value;
  }
  const value = buildRatCatalog(seams);
  RAT_CATALOG_CACHE.set(seams, { builtAtMs: nowMs, value });
  return value;
}

/**
 * The curated grid, with every pool checked against the tree's own data.
 *
 * A grade whose pool is missing or empty here is dropped rather than drawn: a
 * button that resolves to nothing would fail with "the selected NPC pool has no
 * spawnable authored entries" after the click, and there is no reason to make
 * anyone find that out the hard way.
 */
function buildRatCatalog(seams) {
  if (!ratsAreAvailable(seams)) {
    return {
      available: false,
      reason: "This server has no NPC spawn data loaded, so the rat buttons are off.",
      factions: [], grades: [], deliveries: [], amounts: [],
    };
  }

  const pools = new Map();
  try {
    const listed = seams.npcData.listNpcSpawnPools();
    for (const row of Array.isArray(listed) ? listed : []) {
      const poolID = String((row && row.spawnPoolID) || "").trim().toLowerCase();
      if (poolID) pools.set(poolID, row);
    }
  } catch (error) {
    return {
      available: false,
      reason: `NPC spawn pools could not be read: ${error.message}`,
      factions: [], grades: [], deliveries: [], amounts: [],
    };
  }

  const factions = [];
  for (const faction of RAT_FACTIONS) {
    const grades = {};
    for (const grade of RAT_GRADES) {
      const poolID = faction.grades[grade.gradeID];
      const row = poolID ? pools.get(poolID) : null;
      const entryCount = Array.isArray(row && row.entries) ? row.entries.length : 0;
      if (!row || entryCount === 0) continue;
      grades[grade.gradeID] = {
        poolID,
        poolName: String(row.name || poolID),
        entryCount,
      };
    }
    if (Object.keys(grades).length > 0) {
      factions.push({
        factionID: faction.factionID,
        name: faction.name,
        damage: faction.damage,
        grades,
      });
    }
  }

  return {
    available: factions.length > 0,
    reason: factions.length > 0
      ? null
      : "None of the pirate spawn pools this panel knows about are in this server's NPC data.",
    factions,
    grades: RAT_GRADES,
    deliveries: RAT_DELIVERIES,
    amounts: RAT_AMOUNTS,
    clearRadiusMeters: RAT_CLEAR_RADIUS_METERS,
  };
}

/**
 * Spawn hostiles on a character's grid.
 *
 * The pool has to be one this panel offers, which is the whole of the
 * validation worth doing here: the amount cap, the in-space check and the pool
 * resolver all belong to the command, and it says no in its own words.
 */
function performSpawnRats(seams, body) {
  const characterID = toPositiveInt(body && body.characterID, 0);
  if (!characterID) {
    return { statusCode: 400, body: { success: false, message: "A characterID is required." } };
  }
  if (!ratsAreAvailable(seams)) {
    return {
      statusCode: 400,
      body: { success: false, message: "This server has no NPC spawn data loaded." },
    };
  }

  const deliveryID = String((body && body.delivery) || "beside").trim().toLowerCase();
  const delivery = RAT_DELIVERIES.find((entry) => entry.deliveryID === deliveryID);
  if (!delivery) {
    return {
      statusCode: 400,
      body: {
        success: false,
        message: `Unknown delivery. Use one of: ${RAT_DELIVERIES.map((e) => e.deliveryID).join("|")}.`,
      },
    };
  }

  const poolID = String((body && body.poolID) || "").trim().toLowerCase();
  // Whitespace in the pool would garble the command tokenizer the same way a
  // contract selector would, and an unlisted pool is not this panel's to offer.
  if (!RAT_POOL_ID_PATTERN.test(poolID) || !isOfferedRatPool(seams, poolID)) {
    return {
      statusCode: 400,
      body: { success: false, message: `Unknown or unoffered NPC spawn pool: ${poolID || "(none)"}.` },
    };
  }

  const amount = toPositiveInt(body && body.amount, 0);
  if (!amount || amount > delivery.maxAmount) {
    return {
      statusCode: 400,
      body: {
        success: false,
        message: `Amount must be between 1 and ${delivery.maxAmount} for ${delivery.name}.`,
      },
    };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(characterID);
  if (!session) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not logged in. Rats spawn on the grid the " +
          "character is sitting on, so the character has to be online and in space.",
      },
    };
  }

  return runPanelCommand(seams, session, `/${delivery.command} ${amount} ${poolID}`);
}

function isOfferedRatPool(seams, poolID) {
  const catalog = collectRatCatalog(seams);
  return catalog.factions.some((faction) =>
    Object.values(faction.grades).some((grade) => grade.poolID === poolID));
}

/**
 * Clear NPCs, either around the character or across the whole system.
 *
 * Worth knowing before pressing either: /npcclear does not only remove what a
 * command spawned. clearNpcControllersInSystem walks every NPC controller in
 * scope and filters on entity type, not on who created it, so belt rats,
 * ambient Living Universe hostiles and any dungeon spawn in range go with them.
 * They come back on their own schedule. The panel says so on the button.
 */
function performClearRats(seams, body) {
  const characterID = toPositiveInt(body && body.characterID, 0);
  if (!characterID) {
    return { statusCode: 400, body: { success: false, message: "A characterID is required." } };
  }
  if (!ratsAreAvailable(seams)) {
    return {
      statusCode: 400,
      body: { success: false, message: "This server has no NPC spawn data loaded." },
    };
  }

  const scope = String((body && body.scope) || "").trim().toLowerCase();
  if (!["grid", "system"].includes(scope)) {
    return {
      statusCode: 400,
      body: { success: false, message: "Scope must be grid or system." },
    };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(characterID);
  if (!session) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not logged in. A clear is scoped to where " +
          "the character is, so the character has to be online.",
      },
    };
  }

  const argumentText = scope === "grid"
    ? `/npcclear radius ${RAT_CLEAR_RADIUS_METERS} npc`
    : "/npcclear system npc";
  return runPanelCommand(seams, session, argumentText);
}

/**
 * Clear wrecks and containers, either around the character or across the
 * whole system, via /testclear and /sysjunkclear -- the same commands chat
 * runs, so a button and a slash command cannot drift apart. Unlike the rat
 * routes this needs no NPC catalog, only a chat command handler.
 */
function performClearWrecks(seams, body) {
  const characterID = toPositiveInt(body && body.characterID, 0);
  if (!characterID) {
    return { statusCode: 400, body: { success: false, message: "A characterID is required." } };
  }
  if (!seams.chat || typeof seams.chat.executeChatCommand !== "function") {
    return {
      statusCode: 400,
      body: { success: false, message: "This server has no chat command handler loaded." },
    };
  }

  const scope = String((body && body.scope) || "").trim().toLowerCase();
  if (!["grid", "system"].includes(scope)) {
    return {
      statusCode: 400,
      body: { success: false, message: "Scope must be grid or system." },
    };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(characterID);
  if (!session) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not logged in. A clear is scoped to where " +
          "the character is, so the character has to be online.",
      },
    };
  }

  return runPanelCommand(seams, session, scope === "grid" ? "/testclear" : "/sysjunkclear");
}

/**
 * Move a character to a solar system, via /solar -- the GM jump the command
 * guide calls a teleport.
 *
 * The system is passed as an ID rather than a name on purpose:
 * resolveSolarSystemByName takes either, and a name has two failure modes an ID
 * has none of. Anything the panel could offer here it learned from a route that
 * already answered in IDs, and "Otosela" is one partial match away from being
 * ambiguous.
 *
 * Everything else is /solar's: the Abyssal abort, the docked case, the jump
 * itself, the anchor it lands you on and all of the wording. countsTowardJumpGoal
 * is false in that handler, so a panel jump does not count as one the pilot made.
 */
function performTeleport(seams, body) {
  const characterID = toPositiveInt(body && body.characterID, 0);
  if (!characterID) {
    return { statusCode: 400, body: { success: false, message: "A characterID is required." } };
  }
  if (!seams.chat || typeof seams.chat.executeChatCommand !== "function") {
    return {
      statusCode: 400,
      body: { success: false, message: "This server has no chat command handler loaded." },
    };
  }

  const systemID = toPositiveInt(body && body.systemID, 0);
  if (!systemID) {
    return {
      statusCode: 400,
      body: { success: false, message: "A systemID is required." },
    };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(characterID);
  if (!session) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not logged in. A jump moves the ship that " +
          "character is flying, so the character has to be online.",
      },
    };
  }

  // An anchor is where in the system to land. Without one /solar drops you at
  // stargates[0], which is the same spot every time and nowhere near a belt --
  // the reason "teleport me to this fleet" read as teleporting to the start.
  // /solar falls back to that gate when the anchor is not in the system, so a
  // stale belt costs the landing spot rather than the jump.
  const anchorID = toPositiveInt(body && body.anchorID, 0);
  const command = anchorID
    ? `/solar ${systemID} anchor=${anchorID}`
    : `/solar ${systemID}`;

  // Going to look at a fleet is a reason for that fleet to be hulls. Arriving
  // already makes it stand up, but on whichever tick it wins the two-a-tick
  // materialization batch, and an operator who finds an empty belt does not
  // wait. The pin lapses on its own; it is not a lease anything has to return.
  const flightID = String((body && body.flightID) || "");
  if (flightID) {
    const machines = seams.livingUniverse && seams.livingUniverse.machines;
    if (machines && typeof machines.pinFlightForMaterialization === "function") {
      try {
        machines.pinFlightForMaterialization(flightID);
      } catch (_error) {
        // A pin is a courtesy. Losing it costs a slower arrival, not the jump.
      }
    }
  }

  return runPanelCommand(seams, session, command, teleportCommandSucceeded);
}

/**
 * Drop an alliance raid wing and defence wing on the character's own grid.
 *
 * The point of the button is that watching the war used to mean flying to
 * Otosela and waiting for the brain to decide a raid was due. This puts the
 * fight where the observer already is, and leaves the brain's own fleets alone
 * -- the war goes on around it.
 *
 * The character has to be in space, because "on grid with me" is a position and
 * a docked pilot has not got one.
 */
function performAllianceSkirmish(seams, body) {
  const characterID = toPositiveInt(body && body.characterID, 0);
  if (!characterID) {
    return { statusCode: 400, body: { success: false, message: "A characterID is required." } };
  }
  if (!seams.allianceAi || typeof seams.allianceAi.spawnSkirmish !== "function") {
    return {
      statusCode: 400,
      body: { success: false, message: "This tree has no alliance AI loaded." },
    };
  }
  if (!seams.space) {
    return {
      statusCode: 400,
      body: { success: false, message: "This tree has no space runtime loaded." },
    };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(characterID);
  if (!session) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not logged in. The wings spawn on the grid " +
          "the character is sitting on, so the character has to be online and in space.",
      },
    };
  }

  const scene = typeof seams.space.getSceneForSession === "function"
    ? seams.space.getSceneForSession(session)
    : null;
  const shipEntity = scene && typeof scene.getShipEntityForSession === "function"
    ? scene.getShipEntityForSession(session)
    : null;
  if (!scene || !shipEntity || !shipEntity.position) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not in space. Undock first -- the two wings " +
          "spawn either side of where the ship is.",
      },
    };
  }

  let result;
  try {
    result = seams.allianceAi.spawnSkirmish({
      systemID: toPositiveInt(scene.systemID, 0),
      position: shipEntity.position,
      hullsPerSide: toPositiveInt(body && body.hullsPerSide, 0) || undefined,
      shipClass: String((body && body.shipClass) || "") || undefined,
      separationMeters: toPositiveInt(body && body.separationMeters, 0) || undefined,
    });
  } catch (error) {
    return {
      statusCode: 500,
      body: { success: false, message: `The skirmish spawn threw: ${error.message}` },
    };
  }

  if (!result || result.success !== true) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: `Could not stage the skirmish: ${(result && result.errorMsg) || "unknown reason"}.`,
      },
    };
  }

  const raid = result.skirmish.raid;
  const defence = result.skirmish.defence;
  // Debug, not info: allianceSkirmish.js already writes the [AllianceAI] line
  // that says what was staged and where. This one only records who pressed it.
  log().debug(
    `[LUMonitor] ${session.characterName || characterID} staged a skirmish: ` +
    `${raid.hulls} raid vs ${defence.hulls} defence in ${scene.systemID}`,
  );
  return {
    statusCode: 200,
    body: {
      success: true,
      message:
        `${raid.allianceName} raid (${raid.hulls}) against ` +
        `${defence.allianceName} defence (${defence.hulls}), ` +
        `${Math.round(Number(result.separationMeters) / 100) / 10} km apart on your grid` +
        (result.cleared > 0 ? `. Cleared ${result.cleared} hulls from the last one.` : "."),
      skirmish: result.skirmish,
    },
  };
}

/**
 * Drop both alliances' FC fleets on the character's grid and let them fight.
 *
 * The FC fleet is the other combat doctrine the POC carries: one max-tank
 * commander a side, a line of identical hulls anchored on it, formed up and
 * fighting as one called-target fleet. allianceFcFleet.js owns the behaviour;
 * this handler owns nothing but "where is the observer".
 */
function performFcDuel(seams, body) {
  const characterID = toPositiveInt(body && body.characterID, 0);
  if (!characterID) {
    return { statusCode: 400, body: { success: false, message: "A characterID is required." } };
  }
  if (!seams.allianceAi || typeof seams.allianceAi.spawnFcDuel !== "function") {
    return {
      statusCode: 400,
      body: { success: false, message: "This tree has no alliance AI loaded." },
    };
  }
  if (!seams.space) {
    return {
      statusCode: 400,
      body: { success: false, message: "This tree has no space runtime loaded." },
    };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(characterID);
  if (!session) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not logged in. The fleets spawn on the grid " +
          "the character is sitting on, so the character has to be online and in space.",
      },
    };
  }

  const scene = typeof seams.space.getSceneForSession === "function"
    ? seams.space.getSceneForSession(session)
    : null;
  const shipEntity = scene && typeof scene.getShipEntityForSession === "function"
    ? scene.getShipEntityForSession(session)
    : null;
  if (!scene || !shipEntity || !shipEntity.position) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not in space. Undock first -- the two fleets " +
          "spawn either side of where the ship is.",
      },
    };
  }

  let result;
  try {
    result = seams.allianceAi.spawnFcDuel({
      systemID: toPositiveInt(scene.systemID, 0),
      position: shipEntity.position,
      lineHullsPerSide: toPositiveInt(body && body.hullsPerSide, 0) || undefined,
      shipClass: String((body && body.shipClass) || "") || undefined,
      separationMeters: toPositiveInt(body && body.separationMeters, 0) || undefined,
      // Zero is a real answer here -- it puts the whole line back on one
      // station -- so this reads the absence of the field, not its falsiness.
      stationStepMeters:
        body && body.stationStepMeters !== undefined && body.stationStepMeters !== null
          ? toPositiveInt(body.stationStepMeters, 0)
          : undefined,
    });
  } catch (error) {
    return {
      statusCode: 500,
      body: { success: false, message: `The FC duel spawn threw: ${error.message}` },
    };
  }

  if (!result || result.success !== true) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: `Could not stage the FC duel: ${(result && result.errorMsg) || "unknown reason"}.`,
      },
    };
  }

  const sides = (result.duel && result.duel.fleets) || [];
  log().debug(
    `[LUMonitor] ${session.characterName || characterID} staged an FC duel in ${scene.systemID}`,
  );
  return {
    statusCode: 200,
    body: {
      success: true,
      message:
        sides
          .map((fleet) => `${fleet.allianceName} FC fleet (1+${fleet.lineHulls})`)
          .join(" against ") +
        `, ${Math.round(Number(result.duel && result.duel.separationMeters) / 100) / 10} km ` +
        "apart on your grid. Each line anchors on its commander " +
        `${Number(result.duel && result.duel.stationStepMeters) > 0
          ? `in ${Number(result.duel.stationStepMeters)} m steps`
          : "on one station"}` +
        ", then they fight as fleets" +
        (result.cleared > 0 ? `. Cleared ${result.cleared} hulls from the last duel.` : "."),
      duel: result.duel,
    },
  };
}

// Class and role names are forwarded as sent (amounts are forced to positive integers). The
// spawner owns the list of what it has doctrine for and refuses anything else by name, so a
// stale panel or curl order is answered, never silently trimmed here.
// Read the order of battle off the request, or return undefined if the caller
// did not send one -- which is what makes the old hullsPerSide form still work.
function mixedSidesFromBody(body) {
  const asked = body && Array.isArray(body.sides) ? body.sides : null;
  if (!asked) return undefined;
  return [0, 1].map((index) => {
    const side = asked[index] || {};
    // Null-prototype maps: a "__proto__" key from a JSON body is an own key and must stay one.
    const order = Object.create(null);
    for (const [shipClass, counts] of Object.entries(side)) {
      if (!counts || typeof counts !== "object") continue;
      for (const [role, raw] of Object.entries(counts)) {
        const amount = toPositiveInt(raw, 0);
        if (amount <= 0) continue;
        order[shipClass] = order[shipClass] || Object.create(null);
        order[shipClass][role] = amount;
      }
    }
    return order;
  });
}

/**
 * Drop Amarr against Caldari on the character's grid, each side a commander
 * plus the mix of sniper and brawler hulls the panel asked for.
 *
 * This is the fleet-movement doctrine's role-band demonstration: the brawlers
 * close to their own short range while the snipers hold the back line off the
 * commander. Left is always Amarr and right always Caldari, and the two orders
 * of battle are independent. Not a slash command and not a fleet record -- the
 * same discipline as performFcDuel, and the same "one staged fight at a time"
 * shared slot.
 */
function performMixedDuel(seams, body) {
  const characterID = toPositiveInt(body && body.characterID, 0);
  if (!characterID) {
    return { statusCode: 400, body: { success: false, message: "A characterID is required." } };
  }
  if (!seams.allianceAi || typeof seams.allianceAi.spawnMixedDuel !== "function") {
    return {
      statusCode: 400,
      body: { success: false, message: "This tree has no alliance AI loaded." },
    };
  }
  if (!seams.space) {
    return {
      statusCode: 400,
      body: { success: false, message: "This tree has no space runtime loaded." },
    };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(characterID);
  if (!session) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not logged in. The fleets spawn on the grid " +
          "the character is sitting on, so the character has to be online and in space.",
      },
    };
  }

  const scene = typeof seams.space.getSceneForSession === "function"
    ? seams.space.getSceneForSession(session)
    : null;
  const shipEntity = scene && typeof scene.getShipEntityForSession === "function"
    ? scene.getShipEntityForSession(session)
    : null;
  if (!scene || !shipEntity || !shipEntity.position) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not in space. Undock first -- the two fleets " +
          "spawn either side of where the ship is.",
      },
    };
  }

  let result;
  try {
    result = seams.allianceAi.spawnMixedDuel({
      systemID: toPositiveInt(scene.systemID, 0),
      position: shipEntity.position,
      // The order of battle, left side first. Absent, the spawner falls back to
      // the old symmetric hullsPerSide/shipClass split.
      sides: mixedSidesFromBody(body),
      lineHullsPerSide: toPositiveInt(body && body.hullsPerSide, 0) || undefined,
      shipClass: String((body && body.shipClass) || "") || undefined,
      separationMeters: toPositiveInt(body && body.separationMeters, 0) || undefined,
    });
  } catch (error) {
    return {
      statusCode: 500,
      body: { success: false, message: `The mixed doctrine spawn threw: ${error.message}` },
    };
  }

  if (!result || result.success !== true) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: `Could not stage the mixed doctrine duel: ` +
          `${(result && result.errorMsg) || "unknown reason"}.`,
      },
    };
  }

  const sides = (result.duel && result.duel.fleets) || [];
  log().debug(
    `[LUMonitor] ${session.characterName || characterID} staged a mixed doctrine duel in ${scene.systemID}`,
  );
  return {
    statusCode: 200,
    body: {
      success: true,
      message:
        sides
          .map((fleet) => `${fleet.allianceName} (1+${fleet.lineHulls}` +
            `${fleet.compositionText ? `: ${fleet.compositionText}` : ""})`)
          .join(" against ") +
        `, ${Math.round(Number(result.duel && result.duel.separationMeters) / 100) / 10} km ` +
        "apart on your grid. Each side is a commander plus its line -- the snipers " +
        "hold range off the commander while the brawlers close" +
        (result.cleared > 0 ? `. Cleared ${result.cleared} hulls from the last fight.` : "."),
      duel: result.duel,
    },
  };
}

/**
 * One slash command, run as the character.
 *
 * chatHub is null on purpose: this is a button press, and the answer belongs in
 * the panel that pressed it rather than in the player's chat window. Every
 * handler in chatCommands.js reaches chat through emitChatFeedback, which does
 * nothing without a hub.
 *
 * `succeeded` is how each caller reads a boolean off wording that carries none
 * -- executeChatCommand returns {handled, message} and no success flag.
 *
 * Since EVE.js 0.12.9 a handler may be async, and /ratclear sends one: /npcclear
 * clears controllers in chunks and yields between them. Reading .success off the
 * unsettled promise gave undefined, so the wording fallback ran against an empty
 * message and reported a refusal for a clear that had in fact started.
 *
 * Settled conditionally rather than by making this async, so a synchronous
 * command still answers synchronously and only /npcclear hands back a promise.
 * Same shape lscService uses for the same reason.
 */
function runPanelCommand(seams, session, commandLine, succeeded = ratCommandSucceeded) {
  const settle = (result) => {
    const message = String((result && result.message) || "").trim();
    const success = result && typeof result.success === "boolean"
      ? result.success
      : succeeded(message);
    log().debug(
      `[LUMonitor] ${session.characterName || session.characterID} ${commandLine} -> ` +
        `${success ? "ok" : "refused"}`,
    );
    return {
      statusCode: 200,
      body: { success, message, command: commandLine },
    };
  };
  const result = seams.chat.executeChatCommand(session, commandLine, null, {});
  return result && typeof result.then === "function" ? result.then(settle) : settle(result);
}

function buildContext(seams, nowMs = Date.now()) {
  const service = seams.contracts.getDefaultContractService();
  const featureState = typeof service.getMiningCrewFeatureState === "function"
    ? service.getMiningCrewFeatureState()
    : null;
  const crewModeEnabled = featureState
    ? featureState.crewModeEnabled === true
    : seams.config.industrialMiningCrewsEnabled === true;
  return {
    ok: true,
    serverTime: nowMs,
    hirelingsEnabled: seams.config.industrialHirelingsEnabled === true,
    crewModeEnabled,
    // Mirrors the reasoning in buildHelpText(): legacy hiring only disappears
    // when crew mode is on and the legacy switch is explicitly false.
    legacyHiringEnabled: !(
      crewModeEnabled &&
      seams.config.industrialMiningCrewsLegacyHiringEnabled === false
    ),
    contractHours: toPositiveInt(seams.config.industrialHirelingsDefaultContractHours, 0),
    catalog: collectCatalog(seams),
    rats: collectRatCatalog(seams, nowMs),
    pilots: collectPilots(seams, nowMs),
  };
}

/**
 * Hire on behalf of a character. Returns the slash command's own message,
 * verbatim, so a failure here reads the same as a failure in chat.
 */
function performHire(seams, body) {
  const characterID = toPositiveInt(body && body.characterID, 0);
  if (!characterID) {
    return { statusCode: 400, body: { success: false, message: "A characterID is required." } };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(characterID);
  if (!session) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not logged in. Hiring takes the home station " +
          "from wherever you are docked, so the character has to be online.",
      },
    };
  }

  const crewTypeID = String((body && body.crewTypeID) || "").trim().toLowerCase();
  const role = String((body && body.role) || "").trim().toLowerCase();
  let argumentText;
  if (crewTypeID) {
    if (!seams.catalog.resolveIndustrialMiningCrewPackage(crewTypeID)) {
      return {
        statusCode: 400,
        body: { success: false, message: `Unknown crew package: ${crewTypeID}.` },
      };
    }
    argumentText = `hire crew ${crewTypeID}`;
  } else if ([seams.contracts.ROLE.MINER, seams.contracts.ROLE.HAULER].includes(role)) {
    argumentText = `hire ${role}`;
  } else {
    return {
      statusCode: 400,
      body: { success: false, message: "Supply a crewTypeID, or a role of miner or hauler." },
    };
  }

  const result = seams.command.executeIndustrialHirelingCommand(session, argumentText);
  const success = result && result.success === true;
  log().debug(
    `[LUMonitor] ${session.characterName || characterID} /hireling ${argumentText} -> ` +
      `${success ? "ok" : "refused"}`,
  );
  return {
    // A refusal is a well-formed answer about game state, not a protocol error:
    // 200 keeps the panel's one error path for things that actually broke.
    statusCode: 200,
    body: {
      success,
      message: String((result && result.message) || "").trim(),
      command: `/hireling ${argumentText}`,
    },
  };
}

/**
 * A serial number, "#<serial>", or a contract ID -- resolveContract's own
 * selector grammar. Whitespace would garble the command tokenizer, so the
 * selector is validated here rather than trusted. Empty means unusable.
 */
function readContractSelector(body) {
  const selector = String((body && body.contract) || "").trim();
  return /^[A-Za-z0-9#._:-]{1,64}$/.test(selector) ? selector : "";
}

/**
 * Issue an order to one contract on behalf of a character. Exactly the same
 * discipline as performHire: the verb list, the per-role rules, the session
 * binding of assignedSystemID/assignedTargetID and the error wording all
 * belong to executeIndustrialHirelingCommand. Note that mine, haul and follow
 * bind to the system and ship the character occupies at this instant -- the
 * panel says so on the button.
 */
function performOrder(seams, body) {
  const characterID = toPositiveInt(body && body.characterID, 0);
  if (!characterID) {
    return { statusCode: 400, body: { success: false, message: "A characterID is required." } };
  }

  const contractSelector = readContractSelector(body);
  if (!contractSelector) {
    return {
      statusCode: 400,
      body: { success: false, message: "Supply a contract serial or contract ID." },
    };
  }

  const orderVerb = String((body && body.order) || "").trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(seams.command.ORDER_ALIASES, orderVerb)) {
    const verbs = Object.keys(seams.command.ORDER_ALIASES).join("|");
    return {
      statusCode: 400,
      body: { success: false, message: `Unknown order. Use one of: ${verbs}.` },
    };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(characterID);
  if (!session) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not logged in. Orders bind to the system and " +
          "ship the character occupies, so the character has to be online.",
      },
    };
  }

  const argumentText = `order ${contractSelector} ${orderVerb}`;
  const result = seams.command.executeIndustrialHirelingCommand(session, argumentText);
  const success = result && result.success === true;
  log().debug(
    `[LUMonitor] ${session.characterName || characterID} /hireling ${argumentText} -> ` +
      `${success ? "ok" : "refused"}`,
  );
  return {
    statusCode: 200,
    body: {
      success,
      message: String((result && result.message) || "").trim(),
      command: `/hireling ${argumentText}`,
    },
  };
}

/**
 * Dismiss one contract on behalf of a character, which is what frees a
 * contract slot. The command stands the crew down first -- ships destroyed,
 * physical budget released, chat presence withdrawn -- and only then archives
 * the contract, so a dismissal that cannot stand down safely is refused rather
 * than half-applied. Cargo in transit is the usual reason.
 *
 * Unlike hire and order this needs no live session to be correct; dismissal
 * binds to nothing the character is currently doing. It still requires one,
 * because executeIndustrialHirelingCommand resolves the owner from the session
 * and that is the check keeping one player from dismissing another's crew.
 */
function performDismiss(seams, body) {
  const characterID = toPositiveInt(body && body.characterID, 0);
  if (!characterID) {
    return { statusCode: 400, body: { success: false, message: "A characterID is required." } };
  }

  const contractSelector = readContractSelector(body);
  if (!contractSelector) {
    return {
      statusCode: 400,
      body: { success: false, message: "Supply a contract serial or contract ID." },
    };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(characterID);
  if (!session) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not logged in. Dismissing resolves the contract " +
          "through the owner's session, so the character has to be online.",
      },
    };
  }

  const argumentText = `dismiss ${contractSelector}`;
  const result = seams.command.executeIndustrialHirelingCommand(session, argumentText);
  const success = result && result.success === true;
  log().debug(
    `[LUMonitor] ${session.characterName || characterID} /hireling ${argumentText} -> ` +
      `${success ? "ok" : "refused"}`,
  );
  return {
    statusCode: 200,
    body: {
      success,
      message: String((result && result.message) || "").trim(),
      command: `/hireling ${argumentText}`,
    },
  };
}

// ---------- fits ----------
// What is actually bolted to a ship you have locked, slot by slot.
//
// This is the full fit, always, with no scan and no resistance roll -- it is an
// operator's readout, not a game mechanic. The game mechanic exists and is
// separate: Ship Scanner I/II (effect 46 `shipScan`) is implemented in
// space/modules/scannerModuleRuntime.js, honours shipScanResistance, and answers
// into the client's own scan window. If this panel is ever handed to players,
// this route is the thing to gate; the scanner is the thing to point them at.
//
// Nothing here reads the game store the way the rest of the panel does. A fit
// only exists while the ship is a live entity in a scene, so a stopped server
// costs you this card and nothing else, and a crew that is still virtual --
// travelling, or in a system with no observer -- has a doctrine but no modules.

const SLOT_FAMILY_ORDER = ["high", "med", "low", "rig", "subsystem", "service"];
const SLOT_FAMILY_LABELS = Object.freeze({
  high: "High", med: "Mid", low: "Low",
  rig: "Rig", subsystem: "Subsystem", service: "Service",
});

function fitsAreAvailable(seams) {
  return Boolean(
    seams.space && typeof seams.space.getTargets === "function" &&
    seams.fitting && typeof seams.fitting.listFittedItemsForLocation === "function",
  );
}

/**
 * typeID -> { name, groupName }. resolveItemByTypeID reads a registry that is
 * built once and cached, so this is a Map lookup after the first call.
 */
function describeType(seams, typeID) {
  const numericTypeID = toPositiveInt(typeID, 0);
  if (!numericTypeID || !seams.itemTypes) {
    return { typeID: numericTypeID, typeName: null, groupName: null };
  }
  try {
    const record = seams.itemTypes.resolveItemByTypeID(numericTypeID);
    return {
      typeID: numericTypeID,
      typeName: record && record.name ? String(record.name) : null,
      groupName: record && record.groupName ? String(record.groupName) : null,
    };
  } catch (_error) {
    return { typeID: numericTypeID, typeName: null, groupName: null };
  }
}

/**
 * Which of the six slot families a fitting flag belongs to, and where in that
 * family it sits. SLOT_FAMILY_FLAGS is the same table the fitting service uses,
 * so a flag this cannot place is a flag the server would not have accepted.
 */
function placeFittingFlag(seams, flagID) {
  const numericFlagID = toPositiveInt(flagID, 0);
  const families = (seams.fitting && seams.fitting.SLOT_FAMILY_FLAGS) || {};
  for (const family of SLOT_FAMILY_ORDER) {
    const flags = families[family];
    const index = Array.isArray(flags) ? flags.indexOf(numericFlagID) : -1;
    if (index >= 0) return { family, position: index + 1 };
  }
  return { family: "other", position: 0 };
}

/**
 * Every fitted item on one live entity, as flat rows.
 *
 * Two sources, because native NPCs have no inventory rows at all -- their hulls
 * are authored by the NPC engine and their modules live on the runtime entity.
 * npcEquipment knows that; everything else, players and character-backed NPCs
 * alike, is a real ship item with real contents, and listFittedItemsForLocation
 * reads it without needing to know whose it is.
 */
function listEntityFittedItems(seams, entity) {
  if (entity && entity.nativeNpc === true) {
    if (!seams.npcEquipment) return { modules: [], chargesByFlag: new Map() };
    const modules = seams.npcEquipment.getNpcFittedModuleItems(entity) || [];
    const chargesByFlag = new Map();
    for (const moduleItem of modules) {
      let charge = null;
      try {
        charge = seams.npcEquipment.getNpcLoadedChargeForModule(entity, moduleItem);
      } catch (_error) { /* a missing charge is not a missing module */ }
      if (charge) chargesByFlag.set(toPositiveInt(moduleItem.flagID, 0), charge);
    }
    return { modules, chargesByFlag };
  }

  const shipID = toPositiveInt(entity && entity.itemID, 0);
  if (!shipID) return { modules: [], chargesByFlag: new Map() };
  const items = seams.fitting.listFittedItemsForLocation(shipID) || [];
  const chargesByFlag = new Map();
  for (const item of items.filter((entry) => seams.fitting.isFittedChargeItem(entry))) {
    chargesByFlag.set(toPositiveInt(item.flagID, 0), item);
  }
  return {
    modules: items.filter((item) => seams.fitting.isFittedModuleItem(item)),
    chargesByFlag,
  };
}

function describeFittedModule(seams, moduleItem, chargeItem) {
  const slot = placeFittingFlag(seams, moduleItem && moduleItem.flagID);
  const type = describeType(seams, moduleItem && moduleItem.typeID);
  let online = true;
  let damage = 0;
  try {
    // A native NPC's module carries no moduleState, and isEffectivelyOnlineModule
    // treats a missing state as online -- which is right, since the NPC engine
    // does not model offlining.
    online = seams.fitting.isEffectivelyOnlineModule(moduleItem) === true;
    damage = Number(seams.fitting.getItemModuleState(moduleItem).damage) || 0;
  } catch (_error) { /* presentation only */ }
  const charge = chargeItem ? describeType(seams, chargeItem.typeID) : null;
  return {
    flagID: toPositiveInt(moduleItem && moduleItem.flagID, 0),
    slot: slot.family,
    slotLabel: SLOT_FAMILY_LABELS[slot.family] || "Other",
    position: slot.position,
    ...type,
    online,
    damage,
    chargeTypeID: charge ? charge.typeID : 0,
    chargeName: charge ? charge.typeName : null,
    chargeQuantity: chargeItem
      ? Math.max(1, Math.trunc(Number(chargeItem.quantity ?? chargeItem.stacksize) || 1))
      : 0,
  };
}

function entitySurfaceDistanceMeters(sourceEntity, targetEntity) {
  const source = sourceEntity && sourceEntity.position;
  const target = targetEntity && targetEntity.position;
  if (!source || !target) return null;
  const dx = Number(target.x) - Number(source.x);
  const dy = Number(target.y) - Number(source.y);
  const dz = Number(target.z) - Number(source.z);
  const centreDistance = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!Number.isFinite(centreDistance)) return null;
  const radii = (Number(sourceEntity.radius) || 0) + (Number(targetEntity.radius) || 0);
  return Math.max(0, centreDistance - radii);
}

/**
 * One ship, named and fitted.
 *
 * `emptySlots` is the difference between what the hull has and what is in it,
 * which is the one number that tells a half-fit crew hull from a full one at a
 * glance. It can read negative on nothing legal, so it is floored at zero.
 */
function describeEntityFit(seams, entity, viewerEntity = null) {
  const { modules, chargesByFlag } = listEntityFittedItems(seams, entity);
  const rows = modules
    .map((moduleItem) => describeFittedModule(
      seams, moduleItem, chargesByFlag.get(toPositiveInt(moduleItem.flagID, 0)) || null,
    ))
    .sort((left, right) =>
      SLOT_FAMILY_ORDER.indexOf(left.slot) - SLOT_FAMILY_ORDER.indexOf(right.slot) ||
      left.position - right.position);

  let slotCounts = {};
  try {
    slotCounts = seams.fitting.getShipSlotCounts(
      toPositiveInt(entity.typeID, 0), modules, toPositiveInt(entity.itemID, 0),
    ) || {};
  } catch (_error) { /* an unknown hull still lists its modules */ }

  const slots = {};
  const emptySlots = {};
  for (const family of SLOT_FAMILY_ORDER) {
    slots[family] = rows.filter((row) => row.slot === family);
    emptySlots[family] = Math.max(
      0, toPositiveInt(slotCounts[family], 0) - slots[family].length,
    );
  }
  const other = rows.filter((row) => row.slot === "other");

  const pilotCharacterID = toPositiveInt(entity.pilotCharacterID, 0);
  let pilotName = null;
  if (pilotCharacterID) {
    try {
      const pilotSession = seams.sessionRegistry.findSessionByCharacterID(pilotCharacterID);
      pilotName = pilotSession
        ? String(pilotSession.characterName || pilotSession.userName || "") || null
        : null;
    } catch (_error) { /* an offline pilot is nameless here, not an error */ }
  }

  return {
    entityID: toPositiveInt(entity.itemID, 0),
    ...describeType(seams, entity.typeID),
    shipName: entity.itemName ? String(entity.itemName) : null,
    pilotCharacterID,
    pilotName,
    npc: entity.nativeNpc === true || Boolean(entity.npcEntityType),
    nativeNpc: entity.nativeNpc === true,
    distanceMeters: viewerEntity ? entitySurfaceDistanceMeters(viewerEntity, entity) : 0,
    moduleCount: rows.length,
    slotCounts,
    slots,
    emptySlots,
    other,
  };
}

// ---------- cargo ----------
// What is in the holds, and how much room is left in each.
//
// A hull's holds are not one number. A Miasmos has 1,360 m3 of general cargo and
// a 63,000 m3 ore hold, and a unit cannot be split between them, so this reports
// a list rather than a total -- the same distinction `fittedShipProfile`'s
// `listHaulHolds` draws, and for the same reason.
//
// Capacity comes off the *fitted* attribute map wherever there is a real ship
// item to build one from, because a cargo expander is worth more than the hull's
// base number on every hauler in the game. Where there is no ship item -- a
// native NPC, whose hull is authored by the NPC engine and has no inventory rows
// at all -- it falls back to the hull's own attributes and says so in
// `capacitySource`, so a reader can tell a measured number from a catalogue one.

const CARGO_HOLD_LABELS = Object.freeze({
  cargo: "Cargo hold",
  drone: "Drone bay",
  fleet: "Fleet hangar",
  fuel: "Fuel bay",
  generalMining: "Mining hold",
  gas: "Gas hold",
  mineral: "Mineral hold",
  salvage: "Salvage hold",
  ship: "Ship maintenance bay",
  smallShip: "Small ship hold",
  mediumShip: "Medium ship hold",
  largeShip: "Large ship hold",
  industrialShip: "Industrial ship hold",
  ammo: "Ammo hold",
  commandCenter: "Command centre hold",
  planetaryCommodities: "Planetary commodities hold",
  material: "Material bay",
  quafe: "Quafe bay",
  ice: "Ice hold",
  asteroid: "Asteroid hold",
  mobileDepot: "Mobile depot hold",
  colonyResources: "Colony resources hold",
  expedition: "Expedition hold",
  subsystem: "Subsystem bay",
  booster: "Booster bay",
  corpse: "Corpse bay",
  infrastructure: "Infrastructure hold",
  hazardousMaterial: "Hazardous materials hold",
});

// The three holds every hull can have that are not in the special-hold registry:
// general cargo, the drone bay and the fleet hangar. Each names the attribute
// its capacity is published on, which is what lets one loop read all of them.
const BASE_CARGO_HOLDS = Object.freeze([
  { key: "cargo", flagID: 5, attributeNames: ["capacity"] },
  { key: "drone", flagID: 87, attributeNames: ["droneCapacity"] },
  { key: "fleet", flagID: 155, attributeNames: ["fleetHangarCapacity"] },
]);

function holdLabel(key) {
  return CARGO_HOLD_LABELS[key] ||
    // A hold added to the registry after this table was written still gets a
    // readable name rather than a bare key.
    String(key).replace(/([a-z])([A-Z])/gu, "$1 $2").replace(/^./u, (c) => c.toUpperCase());
}

/**
 * Every hold on this hull, with its capacity, in the order the game's own
 * inventory tree lists them: general cargo first, then the specialised holds,
 * then the drone bay and fleet hangar.
 */
function listHoldDefinitions(seams) {
  const registry = (seams.specialShipHolds &&
    seams.specialShipHolds.SPECIAL_SHIP_HOLD_DEFINITIONS) || [];
  const special = registry.map((definition) => ({
    key: String(definition.key),
    flagID: toPositiveInt(definition.flagID, 0),
    attributeNames: Array.isArray(definition.attributeNames)
      ? definition.attributeNames.slice()
      : [],
    attributeIDs: Array.isArray(definition.attributeIDs)
      ? definition.attributeIDs.slice()
      : [],
  })).filter((hold) => hold.flagID > 0);
  return [BASE_CARGO_HOLDS[0], ...special, BASE_CARGO_HOLDS[1], BASE_CARGO_HOLDS[2]];
}

/**
 * The effective ship attribute map, or null.
 *
 * `buildShipResourceState` is the same call the client's own fitting window
 * makes, so what comes back here is what the game believes -- modules, skills
 * and stacking penalties applied. It is also the expensive part of this file,
 * which is why the fitting detail route asks for one ship at a time rather than
 * every locked target on every poll.
 */
function buildEffectiveShipAttributes(seams, entity) {
  const shipID = toPositiveInt(entity && entity.itemID, 0);
  if (!shipID || !seams.itemStore || !seams.fitting) return null;
  let shipItem = null;
  try {
    shipItem = seams.itemStore.findShipItemById(shipID);
  } catch (_error) { /* a hull with no inventory row falls back below */ }
  if (!shipItem) return null;
  try {
    const state = seams.fitting.buildShipResourceState(
      toPositiveInt(entity.pilotCharacterID, 0), shipItem,
    );
    return (state && state.attributes) || null;
  } catch (_error) {
    // A hull the dogma engine refuses is a hull whose capacity we report from
    // the catalogue instead. Never a 500: this is one panel on one card.
    return null;
  }
}

function readHoldCapacity(seams, hold, attributes, shipTypeID) {
  if (attributes) {
    for (const attributeID of hold.attributeIDs || []) {
      const value = Number(attributes[attributeID] ?? attributes[String(attributeID)]);
      if (Number.isFinite(value) && value > 0) return value;
    }
    for (const name of hold.attributeNames || []) {
      const attributeID = seams.fitting.getAttributeIDByNames(name);
      const value = attributeID
        ? Number(attributes[attributeID] ?? attributes[String(attributeID)])
        : NaN;
      if (Number.isFinite(value) && value > 0) return value;
    }
    return 0;
  }
  const names = hold.attributeNames || [];
  if (!names.length || !shipTypeID) return 0;
  try {
    return Math.max(0, Number(seams.fitting.getTypeAttributeValue(shipTypeID, ...names)) || 0);
  } catch (_error) {
    return 0;
  }
}

// One inventory row, named and measured. `volumeM3` is the volume of the whole
// stack, because that is what fills a hold; the per-unit figure is on the type.
function describeCargoItem(seams, item) {
  const type = describeType(seams, item && item.typeID);
  const quantity = Math.max(
    1, Math.trunc(Number(item && (item.quantity ?? item.stacksize)) || 1),
  );
  let unitVolume = 0;
  try {
    unitVolume = Number(seams.itemStore.getInventoryItemUnitVolume(item)) || 0;
  } catch (_error) { /* an unmeasurable item still lists */ }
  return {
    itemID: toPositiveInt(item && item.itemID, 0),
    ...type,
    quantity,
    singleton: Number(item && item.singleton) === 1,
    unitVolumeM3: unitVolume,
    volumeM3: unitVolume * quantity,
  };
}

/**
 * The holds of one live ship, with their contents.
 *
 * Only holds that exist are returned -- a frigate has no ore hold and listing
 * one at 0 m3 would be a lie dressed as data -- except general cargo, which
 * every hull has and which reads as empty rather than absent.
 */
function describeLiveCargo(seams, entity) {
  const shipID = toPositiveInt(entity && entity.itemID, 0);
  if (!shipID || !seams.itemStore || typeof seams.itemStore.listContainerItems !== "function") {
    return { available: false, holds: [], reason: "This tree has no item store loaded." };
  }
  if (entity && entity.nativeNpc === true) {
    // Native NPC hulls are authored by the NPC engine and carry no inventory
    // rows at all, so there is no hold to read. Saying that is honest; showing
    // an empty cargo hold would suggest the ship is carrying nothing, which is
    // a different and unverified claim.
    return {
      available: false, holds: [],
      reason: "A native NPC hull has no inventory, so it has no cargo to read.",
    };
  }

  const attributes = buildEffectiveShipAttributes(seams, entity);
  const shipTypeID = toPositiveInt(entity && entity.typeID, 0);
  const holds = [];
  for (const hold of listHoldDefinitions(seams)) {
    const capacityM3 = readHoldCapacity(seams, hold, attributes, shipTypeID);
    let rows = [];
    try {
      rows = seams.itemStore.listContainerItems(null, shipID, hold.flagID) || [];
    } catch (_error) { /* one unreadable hold is not a blank card */ }
    if (capacityM3 <= 0 && rows.length === 0 && hold.key !== "cargo") continue;
    const items = rows.map((item) => describeCargoItem(seams, item))
      .sort((left, right) => right.volumeM3 - left.volumeM3);
    holds.push({
      key: hold.key,
      label: holdLabel(hold.key),
      flagID: hold.flagID,
      capacityM3,
      usedM3: items.reduce((sum, item) => sum + item.volumeM3, 0),
      items,
    });
  }

  return {
    available: true,
    // "fitted" means expanders and rigs are in the capacity; "hull" means the
    // catalogue number. The page prints the difference rather than hiding it.
    capacitySource: attributes ? "fitted" : "hull",
    holds,
    reason: null,
  };
}

// ---------- virtual pilots ----------
// The fit of a pilot that is not a ship.
//
// Most of the cluster's population is virtual: at the shipped 5,000 actors
// against a materialization cap of 180, a pilot you can see in Local is usually
// a row rather than an entity. It still has a fit, because `profileID` names an
// NPC profile, the profile names a loadout, and the loadout carries the modules
// -- and `fittedShipProfile` resolves exactly that chain when it needs to know
// how fast the pilot aligns.
//
// So this reports what *would* materialise if you warped to them, which is the
// truthful answer and not the same as a live one. Two differences matter and
// are published rather than smoothed over: the fit is per-doctrine, so every
// pilot on one loadout shows an identical one; and there is no module damage,
// no offline state and no half-burnt ammo, because none of those exist until an
// actor is materialized. A materialized actor takes the live path instead and
// gets the true fit for free.

function virtualFitsAreAvailable(seams) {
  return Boolean(
    seams.livingUniverse && seams.livingUniverse.inspect &&
    typeof seams.livingUniverse.inspect.getActorByID === "function" &&
    seams.fittedShipProfile &&
    typeof seams.fittedShipProfile.buildFittedItems === "function" &&
    seams.npcData && seams.fitting,
  );
}

/**
 * The loadout an actor's doctrine puts on its hull.
 *
 * `fittedShipProfile.resolveActorFittedProfile` walks the same chain to get
 * mass and cargo, but does not hand back the module list on the way, so this
 * repeats the two lookups rather than duplicating the fitting maths.
 */
function resolveActorLoadout(seams, actor) {
  const profileID = actor && actor.profileID;
  const profile = profileID ? seams.npcData.getNpcProfile(profileID) : null;
  const loadout = profile && profile.loadoutID
    ? seams.npcData.getNpcLoadout(profile.loadoutID)
    : null;
  return { profile, loadout };
}

/**
 * A doctrine's charges, matched to the modules that accept them.
 *
 * A loadout lists its charges flat -- "one of these per module" -- rather than
 * per slot, because that is all the spawner needs. Which module each belongs in
 * is therefore inferred, through the same compatibility check the fitting
 * service uses when a player drags ammo onto a gun. A charge that fits nothing
 * is dropped rather than guessed at.
 */
function assignLoadoutCharges(seams, fittedItems, charges) {
  const byFlag = new Map();
  for (const charge of Array.isArray(charges) ? charges : []) {
    const chargeTypeID = toPositiveInt(charge && charge.typeID, 0);
    if (!chargeTypeID) continue;
    const perModule = Math.max(1, toPositiveInt(charge && charge.quantityPerModule, 1));
    for (const item of fittedItems) {
      const flagID = toPositiveInt(item.flagID, 0);
      if (byFlag.has(flagID)) continue;
      let accepted = false;
      try {
        accepted = seams.fitting.isChargeCompatibleWithModule(item.typeID, chargeTypeID) === true;
      } catch (_error) { /* an unknown pairing is simply not a pairing */ }
      if (accepted) byFlag.set(flagID, { typeID: chargeTypeID, quantity: perModule });
    }
  }
  return byFlag;
}

/**
 * One virtual pilot, fitted, in the same shape `describeEntityFit` returns.
 *
 * Same shape on purpose: the ring, the icons and the cargo panel do not care
 * whether the numbers came from a live entity or from a doctrine, and giving
 * them two shapes to render would be the thing that made them care.
 */
function describeVirtualFit(seams, actor, flight) {
  const shipTypeID = toPositiveInt(actor && actor.shipTypeID, 0);
  const { profile, loadout } = resolveActorLoadout(seams, actor);
  const hullTypeID = shipTypeID || toPositiveInt(profile && profile.shipTypeID, 0);

  // A synthetic ship ID, never stored and never a real item. buildFittedItems
  // needs one to hang flags off; nothing downstream of here looks it up.
  const shipItem = { itemID: 1, typeID: hullTypeID, singleton: 1, stacksize: 1 };
  let fittedItems = [];
  let fitError = null;
  try {
    fittedItems = seams.fittedShipProfile.buildFittedItems(
      shipItem, (loadout && loadout.modules) || [],
    );
  } catch (error) {
    // An illegal doctrine is a doctrine bug worth naming, not a blank card.
    fitError = String((error && error.message) || error);
  }

  const chargesByFlag = assignLoadoutCharges(
    seams, fittedItems, (loadout && loadout.charges) || [],
  );
  const rows = fittedItems
    .map((item) => {
      const described = describeFittedModule(seams, item, null);
      const charge = chargesByFlag.get(toPositiveInt(item.flagID, 0));
      if (charge) {
        const chargeType = describeType(seams, charge.typeID);
        described.chargeTypeID = chargeType.typeID;
        described.chargeName = chargeType.typeName;
        described.chargeQuantity = charge.quantity;
      }
      // A virtual module has no state to be in. Reporting `online: true` is
      // right -- it is what would materialise -- and `damage: 0` is right for
      // the same reason.
      described.online = true;
      described.damage = 0;
      return described;
    })
    .sort((left, right) =>
      SLOT_FAMILY_ORDER.indexOf(left.slot) - SLOT_FAMILY_ORDER.indexOf(right.slot) ||
      left.position - right.position);

  let slotCounts = {};
  try {
    slotCounts = seams.fitting.getShipSlotCounts(hullTypeID, fittedItems, 0) || {};
  } catch (_error) { /* an unknown hull still lists its modules */ }

  const slots = {};
  const emptySlots = {};
  for (const family of SLOT_FAMILY_ORDER) {
    slots[family] = rows.filter((row) => row.slot === family);
    emptySlots[family] = Math.max(
      0, toPositiveInt(slotCounts[family], 0) - slots[family].length,
    );
  }

  return {
    entityID: 0,
    ...describeType(seams, hullTypeID),
    shipName: seams.livingUniverse.inspect.getActorShipDisplayName(actor),
    pilotCharacterID: toPositiveInt(actor && actor.pilot && actor.pilot.characterID, 0),
    pilotName: (actor && actor.pilot && actor.pilot.characterName) || null,
    npc: true,
    nativeNpc: false,
    distanceMeters: null,
    moduleCount: rows.length,
    slotCounts,
    slots,
    emptySlots,
    other: rows.filter((row) => row.slot === "other"),
    // Everything below this line exists only on the virtual path, and says so.
    virtual: true,
    doctrineID: (actor && actor.doctrineID) || null,
    profileID: (profile && profile.profileID) || (actor && actor.profileID) || null,
    loadoutID: (loadout && loadout.loadoutID) || null,
    loadoutName: (loadout && loadout.name) || null,
    fitError,
    fitNote:
      "This is the doctrine's fit -- what would materialise if you warped to " +
      "this pilot. Every pilot on the same loadout shows the same one, and " +
      "module damage and online state do not exist until it does.",
  };
}

/**
 * Whether a pilot is carrying anything, without describing what.
 *
 * The same two ledgers `describeVirtualCargo` reads and in the same order, but
 * only asked whether they are empty -- no SDE lookup, no volume arithmetic, no
 * hold assembly. That matters because this runs over the whole population when
 * the picker filters on it, where the full description runs over one pilot.
 *
 * Deliberately the *ledger* rather than the hold, so the answer does not change
 * when a pilot materializes. `getActorCargo` reads the freight job and
 * `getActorMiningHold` reads the actor, and neither cares whether there is a
 * ship in a scene yet -- so a hauler mid-run answers the same either side of
 * materialization, which is what stops the filter reshuffling under you as the
 * cap moves pilots in and out of being real.
 *
 * Both are asked of the *pilot*. A freight job belongs to a flight and only one
 * ship on that flight is holding it, so asking the flight directly counted a
 * convoy's two escorts as loaded alongside its hauler -- three carriers for one
 * manifest, on the list, in the filter and on the map.
 *
 * The consequence, and it is the honest one: this is "carrying a manifest", not
 * "has something in its hold". Loot a materialized ship picked up off a wreck
 * is in the hold and not in the ledger, and this will not count it.
 */
function pilotCarriesCargo(seams, actor, flight) {
  if (seams.livingEconomy && typeof seams.livingEconomy.getActorCargo === "function" && flight) {
    try {
      if ((seams.livingEconomy.getActorCargo(actor, flight) || []).length > 0) return true;
    } catch (_error) { /* a flight between jobs carries nothing */ }
  }
  if (seams.livingUniverse && seams.livingUniverse.machines &&
    typeof seams.livingUniverse.machines.getActorMiningHold === "function") {
    try {
      if ((seams.livingUniverse.machines.getActorMiningHold(actor) || []).length > 0) return true;
    } catch (_error) { /* not a miner */ }
  }
  return false;
}

/**
 * A virtual pilot's cargo, which is its job's manifest and nothing else.
 *
 * A hauler between ports carries a real freight manifest with a typeID and a
 * unit count; a miner carries the ore it has cut this cycle. A roaming combat
 * pilot has no cargo ledger at all, and the honest readout for that is "no
 * manifest", not an empty hold -- an empty hold would claim we looked inside a
 * ship that does not exist yet.
 *
 * The manifest is the pilot's, not the flight's: an escort flying beside a
 * loaded hauler is carrying nothing, and drawing the hauler's manifest against
 * the escort's own hold is what made a cruiser look like it had a packaged
 * cruiser aboard.
 */
function describeVirtualCargo(seams, actor, flight, profile) {
  const holds = [];
  const capacities = (profile && profile.holdCapacities) || {};
  const cargoCapacityM3 = Number(profile && profile.cargoCapacityM3) || 0;

  const manifestItems = [];
  if (seams.livingEconomy && typeof seams.livingEconomy.getActorCargo === "function" && flight) {
    let rows = [];
    try {
      rows = seams.livingEconomy.getActorCargo(actor, flight) || [];
    } catch (_error) { /* a flight between jobs carries nothing */ }
    for (const row of rows) {
      manifestItems.push(describeCargoItem(seams, {
        typeID: row.typeID, quantity: row.quantity, singleton: row.singleton ? 1 : 0,
      }));
      manifestItems[manifestItems.length - 1].flagID = Number(row.flagID) || 5;
    }
  }

  const oreItems = [];
  if (seams.livingUniverse && seams.livingUniverse.machines &&
    typeof seams.livingUniverse.machines.getActorMiningHold === "function") {
    let rows = [];
    try {
      rows = seams.livingUniverse.machines.getActorMiningHold(actor) || [];
    } catch (_error) { /* not a miner */ }
    for (const row of rows) {
      oreItems.push(describeCargoItem(seams, {
        typeID: row.typeID, quantity: row.quantity, singleton: 0,
      }));
    }
  }

  const itemsAt = flagID => manifestItems.filter(row => row.flagID === flagID);
  const cargoItems = itemsAt(5);
  if (cargoItems.length > 0 || cargoCapacityM3 > 0) {
    holds.push({
      key: "cargo",
      label: holdLabel("cargo"),
      flagID: 5,
      capacityM3: cargoCapacityM3,
      usedM3: cargoItems.reduce((sum, item) => sum + item.volumeM3, 0),
      items: cargoItems,
    });
  }
  if (oreItems.length > 0 || Number(capacities.generalMining) > 0) {
    holds.push({
      key: "generalMining",
      label: holdLabel("generalMining"),
      flagID: 134,
      capacityM3: Number(capacities.generalMining) || 0,
      usedM3: [...oreItems, ...itemsAt(134)].reduce((sum, item) => sum + item.volumeM3, 0),
      items: [...oreItems, ...itemsAt(134)],
    });
  }
  for (const [key, capacityM3] of Object.entries(capacities)) {
    if (key === "generalMining" || !(Number(capacityM3) > 0)) continue;
    const flagID = listHoldDefinitions(seams).find(hold => hold.key === key)?.flagID || 0;
    const items = itemsAt(flagID);
    holds.push({
      key, label: holdLabel(key), flagID,
      capacityM3: Number(capacityM3), usedM3: items.reduce((sum, item) => sum + item.volumeM3, 0), items,
    });
  }
  if (Number(profile?.fleetHangarM3) > 0 || itemsAt(155).length) {
    const items = itemsAt(155);
    holds.push({ key: "fleet", label: holdLabel("fleet"), flagID: 155,
      capacityM3: Number(profile?.fleetHangarM3) || 0,
      usedM3: items.reduce((sum, item) => sum + item.volumeM3, 0), items });
  }

  const hasManifest = manifestItems.length > 0 || oreItems.length > 0;
  return {
    available: true,
    capacitySource: profile && profile.source === "fitted" ? "fitted" : "hull",
    holds,
    virtual: true,
    reason: hasManifest
      ? null
      : "This pilot has no manifest. Only haulers on a freight job and miners " +
        "mid-cycle carry cargo while virtual; everything else has holds but " +
        "nothing recorded in them.",
  };
}

/**
 * Your ship, and every ship you have locked, in lock order.
 *
 * Locked is the anchor because it is the only selection the server has a word
 * for. getTargets is the same list the client's target bar draws from, so what
 * this returns is exactly what is on your screen -- nothing you have not
 * pointed at, and nothing you have let go of.
 */
function collectFits(seams, characterID, nowMs = Date.now()) {
  const numericCharacterID = toPositiveInt(characterID, 0);
  if (!numericCharacterID) {
    return { ok: false, available: false, reason: "A characterID is required.", targets: [] };
  }
  if (!fitsAreAvailable(seams)) {
    return {
      ok: true, available: false, serverTime: nowMs, targets: [],
      reason: "This tree has no space runtime or fitting service loaded, so fits are off.",
    };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(numericCharacterID);
  if (!session) {
    return {
      ok: true, available: true, serverTime: nowMs, inSpace: false, ship: null, targets: [],
      reason: "That character is not logged in.",
    };
  }

  const scene = typeof seams.space.getSceneForSession === "function"
    ? seams.space.getSceneForSession(session)
    : null;
  // getShipEntityForSession lives on the scene, not on the runtime singleton --
  // SpaceRuntime only re-exports the handful of scene methods it delegates.
  const viewerEntity = scene && typeof scene.getShipEntityForSession === "function"
    ? scene.getShipEntityForSession(session)
    : null;
  if (!scene || !viewerEntity) {
    return {
      ok: true, available: true, serverTime: nowMs, inSpace: false, ship: null, targets: [],
      reason: "That character is not in space. Fits are read off live ships, so " +
        "there is nothing to show while docked.",
    };
  }

  const targets = [];
  for (const targetID of seams.space.getTargets(session) || []) {
    const targetEntity = scene.getEntityByID(toPositiveInt(targetID, 0));
    // A lock can outlive its entity by a tick when the target dies or jumps.
    if (!targetEntity || targetEntity.kind !== "ship") continue;
    targets.push(describeEntityFit(seams, targetEntity, viewerEntity));
  }

  return {
    ok: true,
    available: true,
    serverTime: nowMs,
    inSpace: true,
    reason: targets.length > 0 ? null : "Nothing locked. Lock a ship to read its fit.",
    ship: describeEntityFit(seams, viewerEntity, viewerEntity),
    targets,
  };
}

// ---------- one ship, in full ----------
// The fitting view's own route: one hull, its slots, its hardpoints and its
// holds.
//
// Split from /fit deliberately. /fit answers "what am I looking at", is polled
// on a timer, and stays cheap by reading only what is already on the entity.
// This answers "show me that one" -- exactly one ship, the one selected -- and
// is allowed to build a dogma resource state to get the cargo capacities right.
// The tab still repolls it, so the cost is one resource state every few seconds
// rather than none; what the split avoids is paying it for every locked target
// on a poll that only wanted a name. Putting both behind one route would mean
// either a slow poll or a wrong capacity.

function hardpointCounts(seams, typeID, fittedItems) {
  try {
    return seams.fitting.getShipHardpointCounts(toPositiveInt(typeID, 0), fittedItems || []) || {};
  } catch (_error) {
    return {};
  }
}

/**
 * The live entity a materialized actor is flying, or null.
 *
 * `liveEntityID` is set by `adoptSpawnedFlight` when a flight materialises and
 * is stale the moment it dematerialises, so the scene lookup is the check that
 * matters, not the field's presence.
 */
function findActorEntity(seams, actor, flight) {
  const entityID = toPositiveInt(actor && actor.liveEntityID, 0);
  const systemID = toPositiveInt(
    flight && flight.currentSystemID, toPositiveInt(actor && actor.currentSystemID, 0),
  );
  if (!entityID || !systemID || !seams.space || !(seams.space.scenes instanceof Map)) {
    return null;
  }
  const scene = seams.space.scenes.get(systemID) || null;
  if (!scene || typeof scene.getEntityByID !== "function") return null;
  const entity = scene.getEntityByID(entityID);
  return entity && entity.kind === "ship" ? entity : null;
}

function detailFromEntity(seams, entity, viewerEntity, extra = {}) {
  const fit = describeEntityFit(seams, entity, viewerEntity);
  const { modules } = listEntityFittedItems(seams, entity);
  return {
    ...fit,
    virtual: false,
    hardpoints: hardpointCounts(seams, entity.typeID, modules),
    cargo: describeLiveCargo(seams, entity),
    ...extra,
  };
}

/**
 * One ship in full, addressed one of three ways.
 *
 * `actorID` is any pilot in the cluster, live or virtual -- the population is
 * five thousand strong and only a couple of hundred of them are entities, so
 * this is the address that works for almost all of them.
 *
 * `characterID` plus `entityID` is your own ship or something you have locked,
 * which keeps the same "locked is the selection" line /fit draws: this route
 * will not show you a ship you have not pointed at.
 */
function collectFitDetail(seams, { actorID = "", characterID = 0, entityID = 0 } = {}, nowMs = Date.now()) {
  if (!fitsAreAvailable(seams)) {
    return {
      ok: true, available: false, serverTime: nowMs, ship: null,
      reason: "This tree has no space runtime or fitting service loaded, so fits are off.",
    };
  }

  const wantedActorID = String(actorID || "").trim();
  if (wantedActorID) {
    if (!virtualFitsAreAvailable(seams)) {
      return {
        ok: true, available: false, serverTime: nowMs, ship: null,
        reason: "This tree has no Living Universe population, so there are no " +
          "ambient pilots to inspect.",
      };
    }
    const inspect = seams.livingUniverse.inspect;
    const actor = inspect.getActorByID(wantedActorID);
    if (!actor) {
      return {
        ok: true, available: true, serverTime: nowMs, ship: null,
        reason: "No pilot with that id. The population is rebuilt on a resize, " +
          "so an id from an older snapshot will not resolve.",
      };
    }
    const flight = inspect.getFlightForActor(actor);
    const presence = inspect.resolveActorPresence(actor);

    const common = {
      actorID: wantedActorID,
      presence,
      role: (actor && actor.role) || null,
      corporationName: (flight && flight.homeCorporationName) || null,
      corporationID: toPositiveInt(
        (flight && flight.homeCorporationID) || (actor && actor.corporationID), 0),
      factionName: (flight && flight.homeFactionName) || null,
      // The third system this pilot has: where it is, where it is going, and
      // where it is based. The map beside the ring rings all three, and they
      // are three different answers often enough that merging any two of them
      // would be a lie on most rows.
      homeSystemID: toPositiveInt(
        (flight && flight.homeSystemID) || (actor && actor.homeSystemID), 0),
      homeSystemName: (flight && flight.homeSystemName) || null,
      flightID: (flight && flight.flightID) || null,
      family: (flight && flight.family) || null,
      phase: (flight && flight.phase) || null,
      materialized: Boolean(flight && flight.materialized === true),
      state: presence ? presence.state : null,
      // The pilot's job and where it ends, which is what the detail card beside
      // the ring reads. Both come off the flight rather than the actor, for the
      // same reason the system does.
      assignment: presence ? presence.assignment : null,
      onAnomaly: flightWorksAnomaly(flight),
      shipLabel: inspect.getActorShipDisplayName(actor),
      ...describeDestination(seams, inspect, flight),
      // Named here rather than left as an ID: the panel's names.json can resolve
      // a system, but this route is the only one that knows which system this
      // pilot is in, and the flight's position leads the actor's own copy.
      ...describeSystem(seams, toPositiveInt(
        flight && flight.currentSystemID, toPositiveInt(actor.currentSystemID, 0),
      )),
    };

    // A materialized pilot is a real ship in a real scene, so it takes the live
    // path and gets module damage, online state and true cargo for free. This
    // is the one case where the two answers differ, and the live one wins.
    const entity = findActorEntity(seams, actor, flight);
    if (entity) {
      return {
        ok: true, available: true, serverTime: nowMs,
        ship: detailFromEntity(seams, entity, null, common),
      };
    }

    let profile = null;
    try {
      profile = seams.fittedShipProfile.resolveActorFittedProfile(actor);
    } catch (_error) { /* capacities fall back to zero, the fit still draws */ }
    const fit = describeVirtualFit(seams, actor, flight);
    return {
      ok: true, available: true, serverTime: nowMs,
      ship: {
        ...fit,
        ...common,
        hardpoints: {},
        cargo: describeVirtualCargo(seams, actor, flight, profile),
        profile: profile
          ? {
            source: profile.source,
            fallbackReason: profile.fallbackReason || null,
            maxVelocity: profile.maxVelocity,
            alignTimeSeconds: profile.alignTimeSeconds,
            warpSpeedAU: profile.warpSpeedAU,
          }
          : null,
      },
    };
  }

  const numericCharacterID = toPositiveInt(characterID, 0);
  if (!numericCharacterID) {
    return { ok: false, available: false, ship: null, reason: "An actorID or a characterID is required." };
  }
  const session = seams.sessionRegistry.findSessionByCharacterID(numericCharacterID);
  const scene = session && typeof seams.space.getSceneForSession === "function"
    ? seams.space.getSceneForSession(session)
    : null;
  const viewerEntity = scene && typeof scene.getShipEntityForSession === "function"
    ? scene.getShipEntityForSession(session)
    : null;
  if (!viewerEntity) {
    return {
      ok: true, available: true, serverTime: nowMs, ship: null,
      reason: "That character is not in space. Fits are read off live ships, so " +
        "there is nothing to show while docked.",
    };
  }

  const wantedEntityID = toPositiveInt(entityID, 0);
  if (!wantedEntityID || wantedEntityID === toPositiveInt(viewerEntity.itemID, 0)) {
    return {
      ok: true, available: true, serverTime: nowMs,
      ship: detailFromEntity(seams, viewerEntity, viewerEntity, { mine: true }),
    };
  }

  const locked = (seams.space.getTargets(session) || [])
    .map((targetID) => toPositiveInt(targetID, 0));
  if (!locked.includes(wantedEntityID)) {
    return {
      ok: true, available: true, serverTime: nowMs, ship: null,
      reason: "That ship is not locked. This route reads your own ship and what " +
        "you have a lock on, which is the same selection the target bar shows.",
    };
  }
  const targetEntity = scene.getEntityByID(wantedEntityID);
  if (!targetEntity || targetEntity.kind !== "ship") {
    return {
      ok: true, available: true, serverTime: nowMs, ship: null,
      reason: "That lock no longer has a ship behind it.",
    };
  }
  return {
    ok: true, available: true, serverTime: nowMs,
    ship: detailFromEntity(seams, targetEntity, viewerEntity, { mine: false }),
  };
}

// ---------- the cluster's pilots ----------
// Everyone in the universe, as a list you can click.
//
// The population is held in this process and written to the game store every
// 25 s, so the panel could read a stale copy of the *list* from disk -- but not
// the fit behind it, which is resolved here. Keeping both on this side means
// one address for a pilot rather than two that can disagree about which
// generation of the population they are talking about.

/**
 * Where a pilot is headed, named rather than left as an ID.
 *
 * Flat keys rather than a nested system, because the row this lands on already
 * carries `systemName` for where the pilot *is*; two objects called "system"
 * side by side is how a card ends up printing the wrong one.
 */
function describeDestination(seams, inspect, flight) {
  const destination = flight && typeof inspect.resolveFlightDestination === "function"
    ? inspect.resolveFlightDestination(flight)
    : null;
  if (!destination) {
    return {
      destinationSystemID: 0,
      destinationSystemName: null,
      destinationSecurity: null,
      destinationArrived: false,
      routeSystemIDs: [],
    };
  }
  const system = describeSystem(seams, toPositiveInt(destination.systemID, 0));
  return {
    destinationSystemID: system.systemID,
    destinationSystemName: system.systemName,
    destinationSecurity: system.security,
    // A flight sitting on its own endpoint is at the far end of its run rather
    // than on the way to one, and the card says so instead of drawing an arrow
    // to where the pilot already is.
    destinationArrived: destination.arrived === true,
    // The whole run, in travel order, so a map can draw the line rather than
    // the two ends of it. IDs only: naming five thousand pilots' worth of
    // waypoints would cost more than the rest of this route put together, and
    // the map already holds every system's name.
    routeSystemIDs: Array.isArray(destination.systemIDs) ? destination.systemIDs : [],
  };
}

/**
 * Where a corporation is registered, or null.
 *
 * "Headquarters" is the corporation table's own `solarSystemID` -- the system
 * its registered station is in -- and not something inferred from where its
 * pilots happen to be. The two disagree constantly and only one of them is a
 * fact about the corporation.
 *
 * Null rather than zero when it cannot be read: a map that ringed system 0
 * would ring nothing and still claim to have found the HQ.
 */
// ---------- the cluster's fleets ----------
// The same population, grouped the way the runtime already groups it.
//
// `/pilots/systems` answers "how many hulls are in Saminer" and cannot answer
// "which of them fly together": it counts actors, and a flight is the thing
// four actors share. The Territory map's fleet overlay draws one marker per
// flight with the route it is on, so it needs the walk done by flight rather
// than by system. It is the same walk -- one pass over the population, on
// demand from an operator's dropdown, never tick work.
//
// The runtime's word is "flight" and the panel's word is "fleet", because that
// is what a player calls four ships flying together. The rows carry the
// runtime's own field names and the runtime's own vocabulary for phase and
// activity; the panel owns the mapping from those to a badge and a state word,
// so a new phase lands on the map as an honest unknown rather than as a wrong
// picture.

// Where a flight is on its route, as an index into the travel-ordered list
// `resolveFlightDestination` hands back. A route walked backwards is reversed
// there, so `currentNodeIndex` has to be mirrored; a mission journey plans from
// the system the flight was in, so its list is already in travel order. Either
// way the answer is checked against the system the flight says it is in, and a
// disagreement falls back to searching -- a loop route can visit a system
// twice, and the first visit is the honest guess.
function flightRouteIndex(flight, systemIDs) {
  const here = toPositiveInt(flight && flight.currentSystemID, 0);
  if (!Array.isArray(systemIDs) || !systemIDs.length || !here) return -1;
  const node = Number(flight && flight.currentNodeIndex);
  if (Number.isInteger(node) && node >= 0 && node < systemIDs.length) {
    const mirrored = Number(flight.direction) < 0 ? systemIDs.length - 1 - node : node;
    if (toPositiveInt(systemIDs[mirrored], 0) === here) return mirrored;
  }
  return systemIDs.findIndex((systemID) => toPositiveInt(systemID, 0) === here);
}

// The four rungs, weakest first, as roleTaxonomy.js authors them. Only used to
// place a flight minted before `rung` was written down; a flight minted since
// carries the number itself, including the families that have no tier at all.
const FLEET_RUNGS = Object.freeze(["entry", "competent", "experienced", "specialist"]);
// A lowsec mining trip in one of these states is over (livingLowsecExpeditions CLOSED).
const CLOSED_EXPEDITION_STATUSES = new Set(["complete", "lost", "cancelled"]);

function fleetRung(flight) {
  const rung = toPositiveInt(flight && flight.rung, 0);
  if (rung > 0) return rung;
  return FLEET_RUNGS.indexOf(String(flight && flight.tier || "").trim().toLowerCase()) + 1;
}

// The hulls in a flight, named. The catalogue hull name is what a player
// recognises; the runtime's own display name is the fallback for a type the
// SDE join cannot resolve, so a row never prints an empty ship.
function describeFlightMembers(seams, inspect, flight) {
  const actorIDs = Array.isArray(flight && flight.actorIDs) ? flight.actorIDs : [];
  const members = [];
  for (const actorID of actorIDs) {
    let actor = null;
    try {
      actor = inspect.getActorByID(actorID);
    } catch (_error) {
      actor = null;
    }
    if (!actor) continue;
    const type = describeType(seams, toPositiveInt(actor.shipTypeID, 0));
    let fallback = null;
    if (!type.typeName && typeof inspect.getActorShipDisplayName === "function") {
      try {
        fallback = inspect.getActorShipDisplayName(actor);
      } catch (_error) {
        fallback = null;
      }
    }
    members.push({
      actorID: String(actor.actorID || actorID),
      hull: type.typeName || fallback || null,
      // The type behind the name, so the panel can draw the client's own icon
      // beside it. Resolved above already -- `describeType` was handed it to get
      // the name -- and discarding it here was what left the fleet cards a
      // column of words where every other list on the panel draws the hull.
      // Zero rather than absent for a type the SDE cannot place, which is what
      // `thumb()` treats as "no art" and the same shape `/pilots` sends.
      shipTypeID: toPositiveInt(actor.shipTypeID, 0),
      role: actor.role ? String(actor.role) : null,
      // What this pilot has earned, in roleTaxonomy's own four words -- entry,
      // competent, experienced, specialist. A fact about the pilot and not
      // about the fleet -- the badge draws `rung` -- and a pilot minted before
      // the axis existed declares none, which is legal and reads as no tier.
      skillTier: actor.skillTier ? String(actor.skillTier) : null,
      carryingCargo: pilotCarriesCargo(seams, actor, flight),
    });
  }
  return members;
}

// The ore a mining flight is holding, summed across its hulls by type, for the
// pinned card's "1,240 Gneiss held". Only the mining hold: a hauler's freight
// manifest is the living economy's and the Pilots page already prints it per
// hull, where it belongs.
function describeFlightOre(seams, inspect, flight) {
  const machines = seams.livingUniverse && seams.livingUniverse.machines;
  // A wing on grid mines into its hulls; the off-grid hold catches up only when it leaves,
  // so reading that alone showed a watched wing's ore frozen while it mined (#334).
  const readHold = machines && (typeof machines.getActorHeldMiningOre === "function"
    ? machines.getActorHeldMiningOre : machines.getActorMiningHold);
  if (typeof readHold !== "function") return [];
  const byType = new Map();
  for (const actorID of Array.isArray(flight && flight.actorIDs) ? flight.actorIDs : []) {
    let rows = [];
    try {
      const actor = inspect.getActorByID(actorID);
      rows = actor ? readHold(actor) || [] : [];
    } catch (_error) {
      rows = [];
    }
    for (const row of rows) {
      const typeID = toPositiveInt(row && row.typeID, 0);
      const quantity = toPositiveInt(row && row.quantity, 0);
      if (!typeID || !quantity) continue;
      const entry = byType.get(typeID) || {
        typeID, typeName: describeType(seams, typeID).typeName || String(row.typeName || ""), quantity: 0,
      };
      entry.quantity += quantity;
      byType.set(typeID, entry);
    }
  }
  return [...byType.values()];
}

/**
 * What a freight convoy is carrying, and what the shipment is worth.
 *
 * Asked of the flight rather than of each pilot: `getActorCargo` splits one
 * manifest across the hulls holding it, so summing it back up per flight would
 * be undoing arithmetic the runtime already did. The value is the job's own
 * estimate -- the number the escort sizing is already based on -- rather than a
 * price the panel would have to invent from the goods catalogue.
 *
 * A flight between jobs carries nothing and reports nothing, which is the
 * honest answer: an empty manifest is not the same as a manifest we cannot read.
 */
function describeFlightCargo(seams, flight) {
  const economy = seams.livingEconomy;
  if (!economy || typeof economy.getFlightCargo !== "function" || !flight) {
    return { items: [], valueISK: 0 };
  }
  let rows = [];
  try {
    rows = economy.getFlightCargo(flight) || [];
  } catch (_error) {
    rows = [];
  }
  const byType = new Map();
  for (const row of rows) {
    const typeID = toPositiveInt(row && row.typeID, 0);
    const quantity = toPositiveInt(row && row.quantity, 0);
    if (!typeID || !quantity) continue;
    const entry = byType.get(typeID) || {
      typeID, typeName: describeType(seams, typeID).typeName || String(row.typeName || ""), quantity: 0,
    };
    entry.quantity += quantity;
    byType.set(typeID, entry);
  }
  let valueISK = 0;
  if (typeof economy.getFlightFreightRisk === "function") {
    try {
      const risk = economy.getFlightFreightRisk(flight);
      valueISK = Math.max(0, toFiniteNumber(risk && risk.valueISK, 0));
    } catch (_error) {
      valueISK = 0;
    }
  }
  return { items: [...byType.values()], valueISK };
}

/**
 * Every fleet of a corporation, or of everybody, with the route each is on.
 *
 * The same rule `/pilots/systems` runs under: with no filter at all it answers
 * nothing rather than the whole cluster, because "every fleet everywhere" is a
 * walk an operator should have to ask for by name. `corp` matches the home
 * corporation by name or by ID, so the panel can send whichever it holds.
 *
 * A docked flight with no mission is not a fleet; it is a berth. It is left out.
 * A docked flight that *has* a mission is one that is forming -- waiting on a
 * hull, an escort or its departure time -- and is kept, because a mission that
 * never leaves is only visible as one if it is drawn.
 */
/**
 * The in-system anchor a mining wing is working, named.
 *
 * `currentSystemID` is true and not enough. A duty route is station, belt,
 * station within one system, and the runtime moves a wing between belts without
 * the system changing at all -- so a panel that knows only the system knows
 * where to send you to within a few hundred thousand kilometres, which is to
 * say nowhere. The belt lives on the live manifest rather than on the route,
 * because the route is the round trip and the manifest is this trip.
 *
 * Null for anything that is not mining, and for a miner between trips: a belt
 * it has finished with is not a place to go and watch it work.
 */
// A flight's ore trip is at an ore anomaly the anomaly picker chose (the site's `oreAnomaly` flag),
// rather than a belt. Ice, gas and expedition sites are instanced too and carry no flag.
// Every panel "(Anomaly)" label reads this one answer.
const oreAnomalySite = site => Boolean(site && site.oreAnomaly === true && toPositiveInt(site.instanceID, 0) > 0 &&
  String(site.resourceFamily || "ore") === "ore");
function flightWorksAnomaly(flight) {
  const manifest = flight && flight.miningManifest;
  if (manifest && typeof manifest === "object" && String(manifest.resourceFamily || "ore") === "ore" &&
      !toFiniteNumber(manifest.depositedAtMs, 0) && oreAnomalySite(manifest.currentSite)) {
    return true;
  }
  // A trip planned but not yet started (no manifest, or one already deposited) still names its anomaly
  // in the reservation, so the label shows during the trip out.
  const reserved = flight && flight.miningBeltReservation && flight.miningBeltReservation.site;
  return Boolean(flight && flight.family === "miner" && !(manifest && !toFiniteNumber(manifest.depositedAtMs, 0) && manifest.currentSite) &&
    oreAnomalySite(reserved));
}

function gasFlightWorking(flight, nowMs) {
  const gas = flight.gasExpedition, journey = flight.missionJourney;
  const held = flight.capsuleerTaskHold;
  return gas && gas.status === "mining" && !flight.capsuleerGroupRecovery &&
    !(held && held.taskID === `gas:${gas.ownerID}` && Number(held.holdUntilMs) > nowMs) &&
    journey && journey.status === "arrived" &&
    Number(journey.destination && journey.destination.anchorID) === Number(gas.site && (gas.site.anchorID || gas.site.siteID)) &&
    Number(flight.currentSystemID) === Number(gas.systemID);
}

function describeFlightDuty(seams, flight, oreCache = null, nowMs = Date.now()) {
  const manifest = flight && flight.miningManifest;
  const gas = flight && flight.gasExpedition;
  if (gas) {
    if (!gasFlightWorking(flight, nowMs)) return null;
    return { anchorID: toPositiveInt(gas.site && gas.site.siteID, 0),
      anchorSystemID: toPositiveInt(gas.systemID, 0), anchorName: String(gas.site && gas.site.name || "Gas site"),
      resourceFamily: "gas", cycleNumber: toPositiveInt(manifest && manifest.cycleNumber, 0),
      completed: false, ore: [] };
  }
  if (!manifest || typeof manifest !== "object") return null;
  const beltID = toPositiveInt(manifest.beltID, 0);
  const systemID = toPositiveInt(manifest.systemID, 0);
  if (!beltID || !systemID) return null;

  let beltName = "";
  try {
    const belt = seams.worldData && typeof seams.worldData.getAsteroidBeltByID === "function"
      ? seams.worldData.getAsteroidBeltByID(beltID)
      : null;
    beltName = String((belt && (belt.itemName || belt.name)) || "");
  } catch (_error) {
    beltName = "";
  }

  // An ore anomaly (an instanced site) rather than an asteroid belt; the panel prints "(Anomaly)".
  const anomaly = flightWorksAnomaly(flight);
  return {
    anchorID: beltID,
    anchorSystemID: systemID,
    anchorName: beltName || (anomaly ? "Ore anomaly" : null),
    anomaly,
    resourceFamily: String(manifest.resourceFamily || "ore"),
    cycleNumber: toPositiveInt(manifest.cycleNumber, 0),
    // "pending" until a cycle has run, then whatever the deposit settled as.
    // A completed manifest still names the belt it was mined at, which is what
    // makes "go and look" honest right up until the next trip is planned.
    completed: toFiniteNumber(manifest.completedAtMs, 0) > 0,
    // What is in the rocks this trip chose, so a wing whose hold is still empty
    // can still say what it is cutting. Belt composition, never a claim about
    // what has been mined -- see listFlightDutyOre.
    ore: describeDutyOre(seams, flight, manifest, oreCache),
  };
}

/**
 * The belt's remaining composition, named, and read once per belt per pass.
 *
 * Every wing in a system tends to be working the same few belts, and each read
 * is a game-store read, so the cache is what stops a twenty-wing corporation
 * paying for twenty reads of four belts on every five-second poll.
 */
function describeDutyOre(seams, flight, manifest, cache) {
  const machines = seams.livingUniverse && seams.livingUniverse.machines;
  if (!machines || typeof machines.listFlightDutyOre !== "function") return [];
  if (toFiniteNumber(manifest.completedAtMs, 0) > 0) return [];
  const key = toPositiveInt(manifest.systemID, 0) + ":" + toPositiveInt(manifest.beltID, 0) +
    ":" + toPositiveInt(flight && flight.missionTypeID, 0);
  if (cache && cache.has(key)) return cache.get(key);
  let rows = [];
  try {
    rows = machines.listFlightDutyOre(flight) || [];
  } catch (_error) {
    rows = [];
  }
  const named = rows.map((row) => ({
    typeID: toPositiveInt(row && row.typeID, 0),
    typeName: describeType(seams, toPositiveInt(row && row.typeID, 0)).typeName || "",
  })).filter((row) => row.typeID > 0);
  if (cache) cache.set(key, named);
  return named;
}

function collectFleets(seams, { all = false, corporation = "" } = {}, nowMs = Date.now()) {
  const empty = { ok: true, available: true, serverTime: nowMs, matched: 0, fleets: [] };
  const wanted = String(corporation || "").trim();
  if (!all && !wanted) return empty;
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  if (!inspect || typeof inspect.getActorByID !== "function") {
    return {
      ...empty, available: false,
      reason: "This tree has no Living Universe population, so there are no fleets to draw.",
    };
  }
  if (typeof inspect.listFlights !== "function") {
    return {
      ...empty, available: false,
      reason: "This server's runtime does not list its flights. The fleet overlay needs a newer build.",
    };
  }

  let flights;
  try {
    flights = inspect.listFlights() || [];
  } catch (_error) {
    return { ...empty, available: false, reason: "The population could not be read." };
  }

  // The joins between flights are made over the whole population before the
  // corporation filter, so a selected escort still names the pirate it is
  // fighting and a selected miner still names the escort flying beside it,
  // whether or not the other side is selected too.
  const byEncounter = new Map();
  const guardOf = new Map();
  for (const flight of flights) {
    if (!flight) continue;
    const encounterID = String(flight.encounterID || "");
    if (encounterID) {
      const list = byEncounter.get(encounterID) || [];
      list.push(String(flight.flightID || ""));
      byEncounter.set(encounterID, list);
    }
    const assignment = flight.securityAssignment;
    if (assignment && Array.isArray(assignment.flightIDs)) {
      for (const guardID of assignment.flightIDs) guardOf.set(String(guardID), String(flight.flightID || ""));
    }
  }
  const encounters = byEncounter.size > 0 ? readActiveEncounters(seams, nowMs) : new Map();

  const wantedID = toPositiveInt(wanted, 0);
  const matches = (flight) => {
    if (all || !wanted) return true;
    if (wantedID && toPositiveInt(flight.homeCorporationID, 0) === wantedID) return true;
    return String(flight.homeCorporationName || "").trim() === wanted;
  };

  const rows = [];
  // One belt read per belt per pass, not one per wing: a corporation's wings
  // cluster onto a handful of belts, and each read goes to the game store.
  const dutyOreCache = new Map();
  for (const flight of flights) {
    if (!flight || !matches(flight)) continue;
    const pilotCount = Array.isArray(flight.actorIDs) ? flight.actorIDs.length : 0;
    if (!pilotCount) continue;
    const journey = flight.missionJourney && typeof flight.missionJourney === "object"
      ? flight.missionJourney : null;
    if (String(flight.phase || "") === "docked" && !journey) continue;
    const flightID = String(flight.flightID || "");
    const encounterID = String(flight.encounterID || "");
    rows.push(buildFleetRow(seams, inspect, flight, {
      contacts: encounterID
        ? (byEncounter.get(encounterID) || []).filter((other) => other && other !== flightID) : [],
      guardedFlightID: guardOf.get(flightID) || null,
      encounter: encounters.get(encounterID) || null,
      dutyOreCache,
      nowMs,
    }));
  }

  return { ok: true, available: true, serverTime: nowMs, matched: rows.length, fleets: rows };
}

// The fights under way, by ID, off the universe status /universe already caches. A fleet
// row reads its encounter's phase here, because the flight record carries only the ID.
function readActiveEncounters(seams, nowMs = Date.now()) {
  let status = null;
  try {
    status = readUniverseLightStatus(seams, nowMs);
  } catch (_error) {
    status = null;
  }
  const byID = new Map();
  for (const encounter of (status && status.conflict && status.conflict.activeEncounters) || []) {
    if (encounter && encounter.encounterID) byID.set(String(encounter.encounterID), encounter);
  }
  return byID;
}

function encounterFlightIDs(encounter, side) {
  const plural = side === "attacker" ? encounter.attackerFlightIDs : encounter.defenderFlightIDs;
  const single = side === "attacker" ? encounter.attackerFlightID : encounter.defenderFlightID;
  return [...new Set([...(Array.isArray(plural) ? plural : []), single].filter(Boolean).map(String))];
}

// Which side of a fight a fleet is on and whether it has started. "staging" is a fight
// scheduled but not yet begun: the defender is threatened, nothing is in space yet.
function describeFleetEncounter(encounter, flightID) {
  if (!encounter) return null;
  return {
    phase: String(encounter.phase || ""),
    startsAtMs: toFiniteNumber(encounter.startsAtMs, 0) || 0,
    side: encounterFlightIDs(encounter, "attacker").includes(flightID) ? "attacker" : "defender",
  };
}

// The nearest static anchor (stargate, station, planet, moon, belt) to a materialized flight's lead hull,
// read-only off the live scene: what an operator's warpTo needs to reach ANY off-grid flight, not only an
// expedition. Null when the flight is not on a grid or the scene has no such anchor.
function describeNearestAnchor(seams, flight) {
  if (!flight || flight.materialized !== true) return null;
  try {
    const scene = seams.space && seams.space.scenes && typeof seams.space.scenes.get === "function"
      ? seams.space.scenes.get(toPositiveInt(flight.currentSystemID, 0)) : null;
    const leadID = toPositiveInt(flight.leadEntityID, 0) || toPositiveInt(Array.isArray(flight.entityIDs) && flight.entityIDs[0], 0);
    const ship = scene && leadID && typeof scene.getEntityByID === "function" ? scene.getEntityByID(leadID) : null;
    if (!ship || !ship.position) return null;
    let best = null;
    for (const entity of scene.staticEntities || []) {
      if (!entity || !entity.position || !NEAREST_ANCHOR_KINDS.has(entity.kind)) continue;
      const meters = Math.hypot(entity.position.x - ship.position.x, entity.position.y - ship.position.y,
        entity.position.z - ship.position.z);
      if (!best || meters < best.distanceMeters) best = { itemID: toPositiveInt(entity.itemID, 0), kind: String(entity.kind), distanceMeters: meters };
    }
    return best && best.itemID ? { ...best, distanceMeters: Math.round(best.distanceMeters) } : null;
  } catch (_error) {
    return null;
  }
}
function describePositionAnchor(inspect, flight) {
  try {
    const anchor = inspect && typeof inspect.getFlightPositionAnchor === "function" ? inspect.getFlightPositionAnchor(flight) : null;
    return anchor && toPositiveInt(anchor.itemID, 0) ? { itemID: toPositiveInt(anchor.itemID, 0), kind: String(anchor.kind || "anchor") } : null;
  } catch (_error) {
    return null;
  }
}
const NEAREST_ANCHOR_KINDS = new Set(["stargate", "station", "planet", "moon", "asteroidBelt"]);

// One fleet row, as /fleets and /fleet both send it. `context` carries what needs the
// whole population to know -- the other flights in its fight, the flight it guards -- so
// a caller that has only one flight can supply it another way.
function buildFleetRow(seams, inspect, flight, context = {}) {
  const phase = String(flight.phase || "");
  const journey = flight.missionJourney && typeof flight.missionJourney === "object"
    ? flight.missionJourney : null;
  let destination = null;
  try {
    destination = typeof inspect.resolveFlightDestination === "function"
      ? inspect.resolveFlightDestination(flight) : null;
  } catch (_error) {
    destination = null;
  }
  const routeSystemIDs = destination && Array.isArray(destination.systemIDs)
    ? destination.systemIDs.map((systemID) => toPositiveInt(systemID, 0)).filter(Boolean)
    : [];
  const routeIndex = flightRouteIndex(flight, routeSystemIDs);
  const nextSystemID = routeIndex >= 0 && routeIndex + 1 < routeSystemIDs.length
    ? routeSystemIDs[routeIndex + 1] : 0;

  let activity = null;
  if (typeof inspect.resolveActorPresence === "function" && typeof inspect.getActorByID === "function" &&
      Array.isArray(flight.actorIDs) && flight.actorIDs.length > 0) {
    try {
      const actor = inspect.getActorByID(flight.actorIDs[0]);
      const presence = actor ? inspect.resolveActorPresence(actor) : null;
      activity = presence && presence.assignment ? String(presence.assignment) : null;
    } catch (_error) {
      activity = null;
    }
  }

  const travel = flight.virtualTravel && typeof flight.virtualTravel === "object"
    ? flight.virtualTravel : null;
  const expedition = flight.lowsecExpedition && typeof flight.lowsecExpedition === "object"
    ? flight.lowsecExpedition : null;
  const flightID = String(flight.flightID || "");
  const encounterID = String(flight.encounterID || "");
  const guards = flight.securityAssignment && Array.isArray(flight.securityAssignment.flightIDs)
    ? flight.securityAssignment.flightIDs.map(String) : [];
  const ore = describeFlightOre(seams, inspect, flight);
  const gas = flight.gasExpedition;

  return {
    flightID,
    family: flight.family ? String(flight.family) : null,
    phase: phase || null,
    // What the runtime says the flight is doing, in resolveFlightAssignment's
    // own word -- "freight", "gate_camp", "mission_outbound", "combat".
    activity,
    homeCorporationID: toPositiveInt(flight.homeCorporationID, 0),
    homeCorporationName: flight.homeCorporationName ? String(flight.homeCorporationName) : null,
    homeFactionName: flight.homeFactionName ? String(flight.homeFactionName) : null,
    homeSystemID: toPositiveInt(flight.homeSystemID, 0),
    currentSystemID: toPositiveInt(flight.currentSystemID, 0),
    nextSystemID,
    routeSystemIDs,
    routeIndex,
    destinationSystemID: toPositiveInt(destination && destination.systemID, 0),
    destinationArrived: Boolean(destination && destination.arrived === true),
    materialized: flight.materialized === true,
    // Read-only: the closest anchor to the lead hull while it is on a grid (null otherwise), for warpTo.
    nearestAnchor: describeNearestAnchor(seams, flight),
    // Read-only: where a VIRTUAL flight is at or heading to (berth, journey anchor or leg gate), null once on a grid.
    positionAnchor: flight.materialized === true ? null : describePositionAnchor(inspect, flight),
    pilotCount: Array.isArray(flight.actorIDs) ? flight.actorIDs.length : 0,
    // How strong the fleet is, 1 to 4, as the runtime dealt it: Ventures,
    // barges, exhumers, exhumers under an Orca, and the same four steps for
    // every other family. A fact about the fleet, not about its crew -- the
    // panel used to roll the badge up from the best pilot aboard, which drew
    // a Venture wing with one veteran in it as a fourth-rung fleet.
    rung: fleetRung(flight),
    members: describeFlightMembers(seams, inspect, flight),
    // One leg at a time: the runtime never times a whole route, so the only
    // honest number is when the next transition is due, and -- while a gate
    // is being crossed -- how far along the crossing is.
    nextTransitionAtMs: toFiniteNumber(flight.nextTransitionAtMs, 0) || 0,
    virtualTravel: travel ? {
      phase: String(travel.phase || phase),
      startedAtMs: toFiniteNumber(travel.startedAtMs, 0) || 0,
      arrivesAtMs: toFiniteNumber(travel.arrivesAtMs, 0) || 0,
      durationMs: toFiniteNumber(travel.durationMs, 0) || 0,
    } : null,
    journey: journey ? {
      kind: String(journey.kind || ""),
      status: String(journey.status || ""),
      stage: String(journey.stage || ""),
      home: journey.home ? { systemID: toPositiveInt(journey.home.systemID, 0) } : null,
      startedAtMs: toFiniteNumber(journey.startedAtMs, 0) || 0,
    } : null,
    expedition: expedition ? {
      status: String(expedition.status || ""),
      siteSystemID: toPositiveInt(expedition.site && expedition.site.systemID, 0),
      // Read-only, for a scenario's warpTo: the site's anchor (its belt) and the belt the miner works now.
      siteAnchorID: toPositiveInt(expedition.site && expedition.site.anchorID, 0),
      beltID: toPositiveInt(flight.miningManifest && flight.miningManifest.beltID, 0) || toPositiveInt(expedition.site && (expedition.site.dutyAnchorID || expedition.site.anchorID), 0),
      oreTypeName: describeType(seams, toPositiveInt(expedition.typeID, 0)).typeName,
      requestedUnits: toPositiveInt(expedition.requestedUnits, 0),
      deliveredUnits: toPositiveInt(expedition.deliveredUnits, 0),
      startedAtMs: toFiniteNumber(expedition.startedAtMs, 0) || 0,
      escortFlightID: expedition.escortFlightID ? String(expedition.escortFlightID) : null,
      minerFlightID: expedition.minerFlightID ? String(expedition.minerFlightID) : null,
    } : null,
    // Saved task/custody only: reading a fleet never discovers, seeds or polls
    // its source. The finite site's current supply is on the Gas sites view.
    gas: gas ? {
      status: String(gas.status || ""), siteSystemID: toPositiveInt(gas.systemID, 0),
      working: Boolean(gasFlightWorking(flight, context.nowMs ?? Date.now())),
      crewRecoveryPhase: flight.capsuleerGroupRecovery ? String(flight.capsuleerGroupRecovery.phase || "recovering") : null,
      siteID: toPositiveInt(gas.site && gas.site.siteID, 0), instanceID: toPositiveInt(gas.instanceID, 0),
      generation: Math.max(0, toFiniteNumber(gas.rotationIndex, 0)),
      siteName: String(gas.site && gas.site.name || "Gas site"),
      typeID: toPositiveInt(gas.typeID, 0), typeName: describeType(seams, toPositiveInt(gas.typeID, 0)).typeName,
      requestedUnits: toPositiveInt(gas.requestedUnits, 0),
      heldUnits: ore.filter(row => row.typeID === Number(gas.typeID)).reduce((sum, row) => sum + row.quantity, 0),
      deliveredUnits: toPositiveInt(gas.deliveredUnits, 0),
      lostUnits: Object.values(gas.cargoLossReceipts || {}).reduce((sum, units) => sum + toPositiveInt(units, 0), 0),
      destinationStationID: toPositiveInt(gas.destinationStationID, 0),
      destinationStationName: describeStationName(seams, gas.destinationStationID),
      destinationSystemID: toPositiveInt(gas.destinationSystemID, 0),
      startedAtMs: toFiniteNumber(gas.startedAtMs, 0),
      holdUntilMs: flight.capsuleerTaskHold && flight.capsuleerTaskHold.taskID === `gas:${gas.ownerID}`
        ? toFiniteNumber(flight.capsuleerTaskHold.holdUntilMs, 0) : 0,
      blocker: gas.lastError ? String(gas.lastError) : null,
    } : null,
    ore,
    // The freight manifest, one entry per type, with the shipment's estimated
    // value. Only a convoy mid-job has one.
    cargo: describeFlightCargo(seams, flight),
    // Where in the system a miner is actually working. The system alone is
    // not a place you can be put: a wing changes belts without its system
    // ever changing, so this is the only field that answers "where is it".
    duty: describeFlightDuty(seams, flight, context.dutyOreCache || null, context.nowMs ?? Date.now()),
    roaming: flight.roamingGroupID ? {
      phase: flight.roamingPhase ? String(flight.roamingPhase) : null,
      gateID: toPositiveInt(flight.roamingGateID, 0),
    } : null,
    freight: Boolean(flight.freightJobID),
    encounterID: encounterID || null,
    // Which side of its fight this fleet is on, and whether the fight has begun.
    // Null for a fleet in no fight, and for one whose fight the status read missed.
    encounter: describeFleetEncounter(context.encounter || null, flightID),
    // The other flights in the same encounter, whoever they belong to.
    contactFlightIDs: context.contacts || [],
    // The escorts ordered onto this flight, and the flight this one is the
    // escort of -- the two ends of the same fact, named from both sides so
    // either card can print it. An expedition escort names its miner first:
    // that is the operation it was borrowed for, where a traffic escort
    // order is what it does on the way. A closed trip stays on the escort
    // (livingProtection releases it at the miner's berth), so it names
    // nothing: the wing is free for haulers again.
    guardFlightIDs: guards,
    escortsFlightID: (expedition && expedition.minerFlightID && expedition.minerFlightID !== flightID &&
      !CLOSED_EXPEDITION_STATUSES.has(String(expedition.status || ""))
      ? String(expedition.minerFlightID) : null) || context.guardedFlightID || null,
    lastTransitionReason: flight.lastTransitionReason ? String(flight.lastTransitionReason) : null,
    lastError: flight.lastError ? String(flight.lastError) : null,
  };
}

// What a fleet is called in the event log: its home corporation and what kind of fleet
// it is, "Gallente Mining Company miners". The kind follows the panel's fleet kinds.
const FLEET_FAMILY_NOUN = Object.freeze({
  miner: "miners", hauler: "haulers", shuttle: "haulers", convoy: "convoy",
  police: "patrol", escort: "escort", defence: "defence fleet", pirate: "raiders",
});

function describeFleetName(seams, flight) {
  if (!flight) return null;
  const corporationName = flight.homeCorporationName
    ? String(flight.homeCorporationName)
    : describeCorporationName(seams, toPositiveInt(flight.homeCorporationID, 0));
  const noun = String(flight.roamingPhase || "") === "camping"
    ? "gate camp"
    : FLEET_FAMILY_NOUN[String(flight.family || "")] || "fleet";
  return corporationName ? `${corporationName} ${noun}` : null;
}

function describeFleetRefName(seams, inspect, flightID) {
  if (!flightID || !inspect || typeof inspect.getFlightByID !== "function") return null;
  try {
    return describeFleetName(seams, inspect.getFlightByID(String(flightID)));
  } catch (_error) {
    return null;
  }
}

// One fleet by flight ID, in any state. /fleets leaves out a docked flight with no
// journey, so a link to one never resolved; this answers for it, and for a flight that
// is no longer in the population at all.
//   status "active"  the fleet is out; `fleet` is its /fleets row
//   status "docked"  in its berth at `systemID`; `fleet` is still its row
//   status "lost"    destroyed at `systemID`, from the loss log
//   status "gone"    nothing is known of it
function lookupFleet(seams, flightID, nowMs = Date.now()) {
  const id = String(flightID || "").trim();
  const base = { ok: true, available: true, serverTime: nowMs, flightID: id, fleet: null, systemID: 0 };
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  if (!inspect || typeof inspect.getFlightByID !== "function") {
    return {
      ...base, available: false, status: "gone",
      reason: "This tree has no Living Universe population, so there are no fleets to look up.",
    };
  }
  let flight = null;
  try {
    flight = id ? inspect.getFlightByID(id) : null;
  } catch (_error) {
    flight = null;
  }
  const loss = latestFleetLoss(seams, inspect, id, nowMs);
  if (!flight) {
    return loss
      ? { ...base, status: "lost", systemID: toPositiveInt(loss.systemID, 0), lostAtMs: toFiniteNumber(loss.lostAtMs, 0) }
      : { ...base, status: "gone" };
  }
  const encounterID = String(flight.encounterID || "");
  const encounter = encounterID ? readActiveEncounters(seams, nowMs).get(encounterID) || null : null;
  const contacts = encounter
    ? [...encounterFlightIDs(encounter, "attacker"), ...encounterFlightIDs(encounter, "defender")]
      .filter((other) => other !== id)
    : [];
  // A guard's journey is owned by "protection:<guarded flight>:<ms>", which names the
  // flight it guards without a walk of the population.
  const owner = String(flight.missionJourney && flight.missionJourney.ownerID || "");
  const guarded = owner.startsWith("protection:") ? owner.split(":")[1] || null : null;
  const fleet = buildFleetRow(seams, inspect, flight, { contacts, encounter, guardedFlightID: guarded, nowMs });
  const docked = fleet.phase === "docked" && !fleet.journey;
  // A virtual flight that lost its ships is sent home to wait for new hulls; the loss is
  // the news, so it reads as lost until it flies again.
  if (docked && loss && fleet.lastTransitionReason === "conflict-loss-replacement-scheduled") {
    return {
      ...base, status: "lost", fleet, systemID: toPositiveInt(loss.systemID, 0),
      lostAtMs: toFiniteNumber(loss.lostAtMs, 0),
    };
  }
  return { ...base, status: docked ? "docked" : "active", fleet, systemID: fleet.currentSystemID };
}

// The newest loss-log row for a flight's pilots, off the loss read /industry caches.
function latestFleetLoss(seams, inspect, flightID, nowMs) {
  if (!flightID || typeof inspect.getActorByID !== "function") return null;
  const log = cachedLossLog(seams, nowMs);
  if (!log || log.error) return null;
  for (const loss of log.losses || []) {
    if (!loss || !loss.actorID) continue;
    try {
      const actor = inspect.getActorByID(loss.actorID);
      if (actor && String(actor.flightID || "") === flightID) return loss;
    } catch (_error) {
      return null;
    }
  }
  return null;
}

function describeCorporationHome(seams, corporationID) {
  const numeric = toPositiveInt(corporationID, 0);
  if (!numeric || !seams.corporations ||
    typeof seams.corporations.getCorporationPublicInfo !== "function") return null;
  let info;
  try {
    info = seams.corporations.getCorporationPublicInfo(numeric);
  } catch (_error) {
    return null;
  }
  const systemID = toPositiveInt(info && info.solarSystemID, 0);
  if (!systemID) return null;
  const system = describeSystem(seams, systemID);
  return {
    corporationID: numeric,
    corporationName: (info && info.corporationName) || null,
    hqSystemID: system.systemID,
    hqSystemName: system.systemName,
    hqSecurity: system.security,
    hqStationID: toPositiveInt(info && info.stationID, 0) || null,
  };
}

/**
 * What a pilot's ship can actually do, off the fitted profile rather than the
 * hull row.
 *
 * The catalogue hull is the wrong answer and measurably so -- every doctrine in
 * the registry differs from its own fitted state by more than 5% on align time,
 * the median by 48%, purely because the pilot's skills are not on it. So this
 * reads `fittedShipProfile`, which is the authority the flight itself is flown
 * by, and says which of the two it got: a profile that fell back to the hull is
 * labelled rather than quietly printed as though it were the fit.
 *
 * The profile cache is per distinct fit, so a hundred rows cost a handful of
 * builds and the rest are map lookups.
 */
function describePilotPhysics(seams, actor) {
  if (!seams.fittedShipProfile ||
    typeof seams.fittedShipProfile.resolveActorFittedProfile !== "function") return null;
  let profile;
  try {
    profile = seams.fittedShipProfile.resolveActorFittedProfile(actor);
  } catch (_error) {
    // An unbuildable fit costs the row its physics column, not the row.
    return null;
  }
  if (!profile) return null;
  return {
    source: profile.source || null,
    cargoM3: Math.max(0, Number(profile.cargoCapacityM3) || 0),
    alignSeconds: Math.max(0, Number(profile.alignTimeSeconds) || 0),
    warpAU: Math.max(0, Number(profile.warpSpeedAU) || 0),
    maxVelocity: Math.max(0, Number(profile.maxVelocity) || 0),
    // Ore and mineral holds are most of why a Miasmos is worth flying, and the
    // general cargo number alone hides them.
    specialHoldM3: Object.values(profile.holdCapacities || {})
      .reduce((total, capacity) => total + (Number(capacity) || 0), 0),
  };
}

// The module names a pilot's ship carries, lower-cased, for the Pilots tab's module search. A virtual pilot's are its
// doctrine's loadout (the same chain the fit card walks), read once per profile; a ship in space also reports what is
// actually fitted, which can differ from the doctrine.
const PILOT_MODULE_NAMES = new Map();
function pilotModuleNames(seams, actor, flight) {
  const names = new Set();
  const profileID = actor && actor.profileID;
  if (profileID) {
    let cached = PILOT_MODULE_NAMES.get(profileID);
    if (!cached) {
      cached = [];
      try {
        const { loadout } = resolveActorLoadout(seams, actor);
        for (const entry of (loadout && loadout.modules) || []) {
          const name = describeType(seams, entry && entry.typeID).typeName;
          if (name) cached.push(name.toLowerCase());
        }
      } catch (_error) { cached = []; }
      if (PILOT_MODULE_NAMES.size > 4000) PILOT_MODULE_NAMES.clear();
      PILOT_MODULE_NAMES.set(profileID, cached);
    }
    for (const name of cached) names.add(name);
  }
  if (flight && flight.materialized === true) {
    const entity = findActorEntity(seams, actor, flight);
    for (const item of (entity && Array.isArray(entity.fittedItems) ? entity.fittedItems : [])) {
      const name = describeType(seams, item && item.typeID).typeName;
      if (name) names.add(name.toLowerCase());
    }
  }
  return [...names];
}

// An older runtime's rows, all of them, by paging rather than by asking for a
// bigger number. `listPilots` has always clamped its own page -- the pre-#91
// shape at a thousand rows -- so a single call for 100,000 came back with a
// thousand and the reductions below were computed over a truncated set that
// looked complete. Paging until a short page arrives is the only request shape
// that does not depend on knowing what the far side's cap is.
//
// `matched` is the far side's count of the whole selection where it reports one
// and is not the loop's business; the guard is a page that stops advancing,
// which is what an ancient runtime ignoring `offset` would look like.
const LEGACY_PAGE_SIZE = 1_000;
const LEGACY_PAGE_LIMIT = 100;

function readLegacyPilots(inspect, query) {
  const pilots = [];
  let matched = null;
  for (let page = 0; page < LEGACY_PAGE_LIMIT; page += 1) {
    const batch = inspect.listPilots({
      ...query, limit: LEGACY_PAGE_SIZE, offset: page * LEGACY_PAGE_SIZE,
    });
    const rows = (batch && batch.pilots) || [];
    if (matched === null && batch && Number.isFinite(Number(batch.matched))) {
      matched = toPositiveInt(batch.matched, 0);
    }
    pilots.push(...rows);
    if (rows.length < LEGACY_PAGE_SIZE) break;
  }
  return { pilots, matched: matched === null ? pilots.length : matched };
}

// The current inspector owns selection and reductions. Old runtimes return
// only rows; keep their fallback here and use the same reduction policy.
// LU JOB M4c (20 Nov 2026): a generator, so the whole-population walk behind it (inspect.listPilotsSteps) can be driven in time
// slices; `queryPanelPilots` drives it to the end (the answer it always gave). A runtime without the generator is read in one piece.
function queryPanelPilots(seams, options) {
  return drainSteps(queryPanelPilotsSteps(seams, options));
}

function* queryPanelPilotsSteps(seams, options) {
  const inspect = seams.livingUniverse.inspect;
  const query = {
    ...options,
    moduleNamesOf: (actor, flight) => pilotModuleNames(seams, actor, flight),
    describeHullGroup: (typeID) => describeType(seams, typeID).groupName,
    carriesCargo: (actor, flight) => pilotCarriesCargo(seams, actor, flight),
    resolvePresence: typeof inspect.resolveActorPresence === "function"
      ? (actor) => inspect.resolveActorPresence(actor) : null,
  };
  const result = typeof inspect.listPilotsSteps === "function"
    ? yield* inspect.listPilotsSteps(query) : inspect.listPilots(query);
  if (result.selectionVersion === 2 || (!options.hasCargo && !options.includeSystems)) return result;
  const legacy = readLegacyPilots(inspect, query);
  const reducePilotSelection = (...args) => engine.livingUniverseInspector.reducePilotSelection(...args);
  return {
    ...result,
    ...reducePilotSelection(legacy.pilots, query),
    ...(!options.hasCargo ? { matched: legacy.matched } : {}),
  };
}

// Whether this tree has an industrial workforce to offer at all. Asked before
// the dropdown grows an entry, because a Manufacturer option in a tree with no
// living economy is an option that always answers "nobody".
function hasIndustrialWorkforce(seams) {
  return Boolean(seams.livingEconomy &&
    typeof seams.livingEconomy.listIndustrialists === "function");
}

// Manufacturer is one public role even though the actor inspector still uses
// the lower-case internal role key.  Canonicalise the facet at this boundary so
// the wire contract cannot expose the same role twice (fitLabel() would render
// both values as the same visible label).
function canonicalPublicPilotRole(seams, value) {
  const role = String(value === null || value === undefined ? "" : value).trim();
  return hasIndustrialWorkforce(seams) &&
      ["manufacturer", "researcher", "research"].includes(role.toLowerCase())
    ? MANUFACTURER_ROLE : role;
}

function canonicalPilotFacets(seams, facets) {
  const base = facets || { roles: [], corporations: [], hullGroups: [] };
  const roles = [...new Set(
    (Array.isArray(base.roles) ? base.roles : [])
      .map((role) => canonicalPublicPilotRole(seams, role))
      .filter(Boolean),
  )].sort((left, right) => left.localeCompare(right));
  return { ...base, roles };
}

// The Role list, with one canonical Manufacturer value when the merged
// population has an industry projection.  A tree without the workforce keeps
// its ordinary actor facets and does not offer a dead synthetic option.
function withManufacturerRole(seams, facets) {
  const base = canonicalPilotFacets(seams, facets);
  if (!hasIndustrialWorkforce(seams) || base.roles.includes(MANUFACTURER_ROLE)) {
    return base;
  }
  return { ...base, roles: [...base.roles, MANUFACTURER_ROLE].sort(
    (left, right) => left.localeCompare(right)) };
}

// The dropdown contents on their own, for the Manufacturer page -- which has no
// pilot query of its own to take them off.
function pilotFacets(seams, nowMs) {
  if (!virtualFitsAreAvailable(seams)) {
    return withManufacturerRole(seams, { roles: [], corporations: [], hullGroups: [] });
  }
  try {
    // One row, because only the facets are wanted: they are computed over the
    // whole searched set regardless of the page, so a page of one costs a walk
    // and not a payload.
    const probe = queryPanelPilots(seams, { limit: 1, offset: 0 });
    return withManufacturerRole(seams, probe.facets);
  } catch (_error) {
    // A dropdown is not worth failing the page for.
    return withManufacturerRole(seams, { roles: [], corporations: [], hullGroups: [] });
  }
}

// ---- the Pilots tab: what each pilot is doing, and what a freight pilot is hauling ----
//
// `activityOf` is handed to `listPilots` so the sort, the filter and the
// dropdown are decided over the whole matched set before the page is cut. The
// index behind it is one pass over the economy's jobs (the #244 evidence index),
// cached for UNIVERSE_CACHE_MS like the status walk and cleared with it, and it
// memoises one classification per pilot -- so however many pages and re-sorts an
// operator makes inside the window, the world is read once. The payload carries
// the index's age, because an activity up to five seconds old beside a live
// phase is only honest if it says so.
const PILOT_ACTIVITY_SORTS = new Set(["activity"]);
const PILOT_ACTIVITY_CACHE = new WeakMap();
let pilotActivityModule;

function loadPilotActivity() {
  if (pilotActivityModule === undefined) {
    pilotActivityModule = engineOrNull("livingPilotActivity", "pilot activity");
  }
  return pilotActivityModule;
}

function readPilotActivityIndex(seams, nowMs) {
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  const module_ = loadPilotActivity();
  if (!module_ || !inspect || typeof inspect.getRoleWorkEvidence !== "function") return null;
  const cached = PILOT_ACTIVITY_CACHE.get(seams);
  if (cached && cached.epoch === pilotActivityEpoch && withinCacheWindow(nowMs, cached.builtAtMs)) {
    return cached;
  }
  let evidence = null;
  try {
    evidence = inspect.getRoleWorkEvidence() || null;
  } catch (_error) {
    // No evidence is a state the index already reports as `unknown`; it must
    // not turn into a failed page.
    evidence = null;
  }
  const entry = {
    epoch: pilotActivityEpoch,
    builtAtMs: nowMs,
    index: module_.createPilotActivityIndex({ evidence,
      getActorCargo: typeof seams.livingEconomy?.getActorCargo === "function"
        ? (actor, flight) => seams.livingEconomy.getActorCargo(actor, flight) : undefined }),
  };
  PILOT_ACTIVITY_CACHE.set(seams, entry);
  return entry;
}

function nameStation(seams, stationID, cache) {
  const id = toPositiveInt(stationID, 0);
  if (!id) return null;
  if (cache.has(id)) return cache.get(id);
  let row = null;
  try {
    row = seams.worldData && typeof seams.worldData.getStationByID === "function"
      ? seams.worldData.getStationByID(id) : null;
  } catch (_error) {
    row = null;
  }
  const systemID = toPositiveInt(row && row.solarSystemID, 0);
  const system = describeSystem(seams, systemID);
  const named = {
    stationID: id,
    stationName: row && row.stationName ? String(row.stationName) : null,
    systemID: system.systemID || 0,
    systemName: system.systemName,
    security: system.security,
  };
  cache.set(id, named);
  return named;
}

// One freight assignment with its ids turned into names. Only ever called for
// the rows of the page being returned, so the naming cost is the page's.
function describePilotWork(seams, work, caches) {
  if (!work) return null;
  const stations = caches.stations;
  const systems = caches.systems;
  const nameSystem = (systemID) => {
    const id = toPositiveInt(systemID, 0);
    if (!id) return null;
    if (!systems.has(id)) systems.set(id, describeSystem(seams, id));
    return systems.get(id);
  };
  const route = work.route ? {
    routeID: work.route.routeID,
    source: work.route.source,
    jumps: work.route.jumps,
    currentIndex: work.route.currentIndex,
    riskBand: work.route.riskBand,
    currentSystem: nameSystem(work.route.currentSystemID),
    nextSystem: nameSystem(work.route.nextSystemID),
    // The whole run, named, so the card can draw every stop. A route is at most
    // a dozen systems and the names are memoised across the page.
    systems: work.route.systemIDs.map(nameSystem),
  } : null;
  // One SDE read per distinct cargo type on the page, not one per row: a page
  // of a hundred haulers is a handful of ores.
  let typeName = null;
  if (work.cargo && work.cargo.typeID) {
    if (!caches.types.has(work.cargo.typeID)) {
      caches.types.set(work.cargo.typeID, describeType(seams, work.cargo.typeID).typeName);
    }
    typeName = caches.types.get(work.cargo.typeID);
  }
  return {
    ...work,
    cargo: work.cargo ? { ...work.cargo, typeName: work.cargo.typeName || typeName } : null,
    assignmentCargo: work.assignmentCargo ? { ...work.assignmentCargo, typeName: work.assignmentCargo.typeName || typeName } : null,
    from: nameStation(seams, work.from && work.from.stationID, stations),
    to: nameStation(seams, work.to && work.to.stationID, stations),
    legTo: nameStation(seams, work.legToStationID, stations),
    route,
  };
}

// LU JOB M4c (20 Nov 2026): the Population tab asks GET /pilots every 5 s and each answer walked and sorted the whole population
// in one piece (A-leg 10k: 214 ms per 10 s window, one answer up to 1,034 ms). Now:
//  - the walk runs in time slices (collectUniversePilotsSteps driven by runSliced, phase luMonitor.pilots:walkSlice), never one block;
//  - the same query is answered from its last answer for PILOTS_ANSWER_REUSE_MS (ageMs says how old it is; R8 MUST 2: by age, not by
//    a census revision, which moves every pass at 10k); after that the last answer is still served, up to
//    PILOTS_ANSWER_STALE_MAX_MS, while ONE sliced walk per query builds the next;
//  - a query with no answer to show waits for its sliced walk (callers that arrive meanwhile join it);
//  - an answer belongs to the seams, the settings epoch (resize, settings save) and the world (inspect.getWorldSerial) it was built
//    in: any of them changing drops it, and a walk that started before the change never stores its answer (R8 MUST 3).
// Owner: this module. Retained: at most PILOTS_ANSWER_MAX_ENTRIES answers (one page of rows each), least recently asked dropped first.
const PILOTS_ANSWER_REUSE_MS = 30_000;
const PILOTS_ANSWER_STALE_MAX_MS = 120_000;
const PILOTS_ANSWER_MAX_ENTRIES = 8;
// R9 SHOULD (20 Nov 2026): many distinct queries at once must not each start a whole-population walk. At most this many sliced
// walks run together; a query with a last answer keeps showing it until a walk is free, one without waits for a free walk.
const PILOTS_MAX_BUILDS = 2;
const pilotsAnswers = new Map();
const pilotsBuilds = new Map();
let pilotsLastBuild = null;

function pilotsWorldSerial(seams) {
  const inspect = seams && seams.livingUniverse && seams.livingUniverse.inspect;
  if (!inspect || typeof inspect.getWorldSerial !== "function") return 0;
  try { return inspect.getWorldSerial(); } catch (_error) { return -1; }
}

function pilotsSameWorld(entry, seams, world) {
  return Boolean(entry) && entry.seams === seams && entry.epoch === pilotActivityEpoch && entry.world === world;
}

// LU JOB M5e (21 Nov 2026, R14 FINAL 10k read): a sliced build whose slowest turn held the thread over SLOW_SLICED_TURN_MS says so in
// one log line with the pause points that turn ran through, as the economy's index rebuild does, so the next 10k run names the step
// to cut (territory:walkSlice ~150 ms 32x and one 609 ms turn had no step). At most one line per label per minute; the last slow
// build per label stays readable (__testing.slowSlicedBuilds). Owner: this module; retained: one small record per label (fixed set).
const SLOW_SLICED_TURN_MS = 100;
const SLOW_SLICED_LOG_EVERY_MS = 60_000;
const slowSlicedBuilds = new Map();
function noteSlowSlicedBuild(label, { turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases } = {}) {
  if (!(maxTurnMs > SLOW_SLICED_TURN_MS)) return;
  const atMs = Date.now();
  const last = slowSlicedBuilds.get(label);
  const phases = Array.isArray(maxTurnPhases) ? maxTurnPhases : [];
  slowSlicedBuilds.set(label, { turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases: phases, atMs,
    loggedAtMs: last && atMs - last.loggedAtMs < SLOW_SLICED_LOG_EVERY_MS ? last.loggedAtMs : atMs });
  if (last && atMs - last.loggedAtMs < SLOW_SLICED_LOG_EVERY_MS) return;
  log().warn(`[LUMonitor] ${label}: one of ${turns} turns held the thread ${Math.round(maxTurnMs)} ms (thread cpu ` +
    `${Math.round(Number(maxTurnCpuMs) || 0)} ms; ran through ${phases.join(",") || "no pause point"})`);
}

function startPilotsBuild(seams, options, key, nowMs, world, steps, sliced) {
  const build = { seams, epoch: pilotActivityEpoch, world, promise: null };
  pilotsBuilds.set(key, build);
  build.promise = sliced(steps(seams, options, nowMs), { phase: ["luMonitor.pilots", "walkSlice"] })
    .then(({ value: answer, turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases }) => {
      pilotsLastBuild = { turns, maxTurnMs, maxTurnPhases };
      noteSlowSlicedBuild("luMonitor.pilots:walkSlice", { turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases });
      // R9 SHOULD: a walk that ends in another world or settings epoch than it began in goes to nobody; the waiting caller's
      // catch makes one plain read of the world as it is now.
      if (!pilotsSameWorld(build, seams, pilotsWorldSerial(seams))) throw new Error("LU_MONITOR_WORLD_CHANGED");
      if (pilotsBuilds.get(key) === build &&
          answer && answer.ok !== false && answer.available !== false) {
        pilotsAnswers.delete(key);
        pilotsAnswers.set(key, { seams, epoch: build.epoch, world: build.world, atMs: nowMs, answer });
        while (pilotsAnswers.size > PILOTS_ANSWER_MAX_ENTRIES) pilotsAnswers.delete(pilotsAnswers.keys().next().value);
      }
      return answer;
    })
    .finally(() => { if (pilotsBuilds.get(key) === build) pilotsBuilds.delete(key); });
  return build;
}

async function cachedUniversePilots(seams, options = {}, nowMs = Date.now(),
  { steps = collectUniversePilotsSteps, sliced = runSliced } = {}) {
  const key = JSON.stringify(options);
  const world = pilotsWorldSerial(seams);
  let hit = pilotsAnswers.get(key);
  if (hit && !pilotsSameWorld(hit, seams, world)) {
    pilotsAnswers.delete(key);
    hit = null;
  }
  let running = pilotsBuilds.get(key);
  if (running && !pilotsSameWorld(running, seams, world)) {
    pilotsBuilds.delete(key);       // a walk of the previous world: its answer is neither stored nor joined
    running = null;
  }
  const ageMs = hit ? nowMs - hit.atMs : -1;
  if (hit && ageMs >= 0 && ageMs < PILOTS_ANSWER_STALE_MAX_MS) {
    pilotsAnswers.delete(key);
    pilotsAnswers.set(key, hit);
    if (ageMs >= PILOTS_ANSWER_REUSE_MS && !running && pilotsBuilds.size < PILOTS_MAX_BUILDS) {
      startPilotsBuild(seams, options, key, nowMs, world, steps, sliced).promise.catch(() => {});
    }
    return { ...hit.answer, ageMs, cacheMs: PILOTS_ANSWER_REUSE_MS };
  }
  let build = running;
  while (!build) {
    if (pilotsBuilds.size < PILOTS_MAX_BUILDS) {
      build = startPilotsBuild(seams, options, key, nowMs, pilotsWorldSerial(seams), steps, sliced);
      break;
    }
    // Every walk is taken: wait for one to end, then join a walk another caller started for this query meanwhile, or start one.
    await Promise.race([...pilotsBuilds.values()].map((other) => other.promise.catch(() => {})));
    const kept = pilotsAnswers.get(key);
    if (kept && pilotsSameWorld(kept, seams, pilotsWorldSerial(seams)) && nowMs - kept.atMs < PILOTS_ANSWER_REUSE_MS) {
      return { ...kept.answer, ageMs: Math.max(0, nowMs - kept.atMs), cacheMs: PILOTS_ANSWER_REUSE_MS };
    }
    build = pilotsBuilds.get(key) || null;
    if (build && !pilotsSameWorld(build, seams, pilotsWorldSerial(seams))) {
      pilotsBuilds.delete(key);
      build = null;
    }
  }
  let answer;
  try {
    answer = await build.promise;
  } catch (_error) {
    // The sliced walk could not finish (the world was replaced under it, or a reader threw): one plain read, as before M4c,
    // whose own error (if any) reaches the route's handler as it always did.
    answer = drainSteps(steps(seams, options, nowMs));
  }
  return answer && typeof answer === "object" ? { ...answer, ageMs: 0, cacheMs: PILOTS_ANSWER_REUSE_MS } : answer;
}

function collectUniversePilots(seams, options = {}, nowMs = Date.now()) {
  return drainSteps(collectUniversePilotsSteps(seams, options, nowMs));
}

// LU JOB M4d (20 Nov 2026): the keeping rule of cachedUniversePilots for the other whole-world reads a page polls (/territory, the
// sources behind /events). `read` resolves with `{ value, atMs }` (`atMs`: when the walk behind `value` started):
//  - younger than `reuseMs`: the kept value; older, up to `staleMaxMs`: still the kept value, while ONE sliced walk per key builds
//    the next (runSliced, phase `phase`); nothing to show: the caller waits for that walk (callers arriving meanwhile join it);
//  - a value belongs to the seams, the settings epoch and the world (inspect.getWorldSerial) it was built in: any of them changing
//    drops it, and a walk that started before the change never stores its value;
//  - a walk that cannot finish (the world was replaced under it, a reader threw) falls back to one plain read, not stored.
// Owner: the caller's module-level instance. Retained: at most `maxEntries` values, least recently asked dropped first.
function createSlicedAnswers({ staleMaxMs, maxEntries, phase }) {
  const answers = new Map(), builds = new Map();
  let lastBuild = null;
  const same = (entry, seams, world) => pilotsSameWorld(entry, seams, world);
  function start(seams, key, nowMs, world, makeSteps, sliced, keep) {
    const build = { seams, epoch: pilotActivityEpoch, world, promise: null };
    builds.set(key, build);
    build.promise = sliced(makeSteps(), { phase })
      .then(({ value, turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases }) => {
        lastBuild = { turns, maxTurnMs, maxTurnPhases };
        noteSlowSlicedBuild(phase.join(":"), { turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases });
        // R9 SHOULD: the steps after the paused walk (audits, later sources) may have read another world than the walk did. Such a
        // value goes to nobody: the waiting caller's catch below makes one plain read of the world as it is now.
        if (!same(build, seams, pilotsWorldSerial(seams))) throw new Error("LU_MONITOR_WORLD_CHANGED");
        if (builds.get(key) === build && keep(value)) {
          answers.delete(key);
          answers.set(key, { seams, epoch: build.epoch, world: build.world, atMs: nowMs, value });
          while (answers.size > maxEntries) answers.delete(answers.keys().next().value);
        }
        return { value, atMs: nowMs };
      })
      .finally(() => { if (builds.get(key) === build) builds.delete(key); });
    return build;
  }
  async function read(seams, key, nowMs, reuseMs, makeSteps, { sliced = runSliced, keep = () => true } = {}) {
    const world = pilotsWorldSerial(seams);
    let hit = answers.get(key);
    if (hit && !same(hit, seams, world)) {
      answers.delete(key);
      hit = null;
    }
    let running = builds.get(key);
    if (running && !same(running, seams, world)) {
      builds.delete(key);           // a walk of the previous world: its value is neither stored nor joined
      running = null;
    }
    const ageMs = hit ? nowMs - hit.atMs : -1;
    if (hit && ageMs >= 0 && ageMs < staleMaxMs) {
      answers.delete(key);
      answers.set(key, hit);
      if (ageMs >= reuseMs && !running) start(seams, key, nowMs, world, makeSteps, sliced, keep).promise.catch(() => {});
      return { value: hit.value, atMs: hit.atMs };
    }
    const build = running || start(seams, key, nowMs, world, makeSteps, sliced, keep);
    try {
      return await build.promise;
    } catch (_error) {
      return { value: drainSteps(makeSteps()), atMs: nowMs };
    }
  }
  return { read, clear() { answers.clear(); builds.clear(); }, size: () => answers.size, lastBuild: () => lastBuild };
}

function* collectUniversePilotsSteps(seams, {
  text = "",
  systemID = 0,
  limit = 100,
  page = 0,
  role = "",
  corporation = "",
  hullGroup = "",
  presence = "",
  hasCargo = false,
  regionID = 0,
  uncovered = false,
  sort = "",
  dir = "",
  activity = "",
  module = "",
} = {}, nowMs = Date.now()) {
  const pageSize = Math.max(1, Math.min(500, toPositiveInt(limit, 100)));
  const pageIndex = Math.max(0, Math.min(100_000, toPositiveInt(page, 0)));

  // Manufacturer is a public role backed by one authoritative actor plus its
  // industry projection. Accept the old lower-case query as an alias while
  // the workforce seam exists, but never expose it as a second facet value.
  const requestedRole = String(role || "").trim();
  if (requestedRole === MANUFACTURER_ROLE ||
      (hasIndustrialWorkforce(seams) &&
        ["manufacturer", "researcher", "research"].includes(requestedRole.toLowerCase()))) {
    // The Presence dropdown carries the activity filter on this source. Real
    // and virtual are meaningless for somebody who has no ship, and the
    // question that slot answers -- "narrow to a state of being" -- is the same
    // question "building / copying / researching / idle" answers. The page
    // relabels it rather than growing an eighth filter used by one role.
    const workforce = collectIndustrialists(seams, {
      text, corporation, systemID, activity: presence,
      limit: pageSize, page: pageIndex,
    }, nowMs);
    return {
      ...workforce,
      // The dropdown has to keep offering everything it offered, or choosing
      // Manufacturer would leave Manufacturer as the only role on the list and
      // there would be no way back to the ships.
      facets: {
        ...(workforce.populationFacets || pilotFacets(seams, nowMs)),
        activities: workforce.facets ? workforce.facets.activities : [],
      },
      pilots: workforce.workers,
    };
  }

  if (!virtualFitsAreAvailable(seams)) {
    return {
      ok: true, available: false, serverTime: nowMs, pilots: [],
      // Still offers Manufacturer when there is a workforce: a tree can run the
      // economy without the ambient population, and in that one the whole
      // population the page can list is the industrial half.
      facets: withManufacturerRole(seams, { roles: [], corporations: [], hullGroups: [] }),
      page: pageIndex, pageSize, matched: 0, scanned: 0,
      reason: "This tree has no Living Universe population, so there are no " +
        "ambient pilots to list.",
    };
  }
  const inspect = seams.livingUniverse.inspect;
  const activityEntry = readPilotActivityIndex(seams, nowMs);
  const activityIndex = activityEntry ? activityEntry.index : null;
  const wantedSort = PILOT_ACTIVITY_SORTS.has(String(sort || "").trim())
    ? String(sort).trim() : "";
  const result = yield* queryPanelPilotsSteps(seams, {
    text, systemID, role, corporation, hullGroup, presence, hasCargo, module,
    regionID: toPositiveInt(regionID, 0), uncovered: uncovered === true,
    limit: pageSize, offset: pageIndex * pageSize,
    ...(activityIndex ? {
      activityOf: activityIndex.activityOf,
      activity: String(activity || "").trim(),
      sort: wantedSort,
      sortDir: String(dir || "").trim().toLowerCase() === "desc" ? "desc" : "asc",
    } : {}),
  });
  const matched = toPositiveInt(result.matched, 0);
  const wanted = result.pilots;
  const workCaches = { stations: new Map(), systems: new Map(), types: new Map() };

  yield "pilots-rows";
  const pilots = wanted.map(({ actor, flight, systemID: actorSystemID, activity: rowActivity }) => {
    const actorPresence = inspect.resolveActorPresence(actor);
    const pilotActivity = activityIndex
      ? (rowActivity || activityIndex.activityOf(actor, flight)) : null;
    return {
      // What the pilot is doing, from the job and work-contract records, and
      // the freight assignment behind it. Null (never an empty object) where
      // the tree cannot classify, or the pilot has no freight assignment.
      activity: pilotActivity,
      work: activityIndex
        ? describePilotWork(seams, activityIndex.workFor(actor, flight), workCaches) : null,
      actorID: String(actor.actorID || ""),
      name: (actor.pilot && actor.pilot.characterName) || null,
      characterID: toPositiveInt(actor.pilot && actor.pilot.characterID, 0),
      role: actor.role || null,
      shipTypeID: toPositiveInt(actor.shipTypeID, 0),
      shipLabel: inspect.getActorShipDisplayName(actor),
      shipGroupName: describeType(seams, toPositiveInt(actor.shipTypeID, 0)).groupName,
      corporationName: (flight && flight.homeCorporationName) || null,
      // The ID beside the name, because a map that rings a corporation's
      // headquarters has to look it up in the corporation table and a name is
      // not a key there.
      corporationID: toPositiveInt(
        (flight && flight.homeCorporationID) || (actor && actor.corporationID), 0),
      factionName: (flight && flight.homeFactionName) || null,
      // Where the flight is based, which is a third place and not either of the
      // other two: a hauler in Perimeter bound for Amarr is still homed in
      // Jita, and that is the system its replacement hull comes out of.
      homeSystemID: toPositiveInt(
        (flight && flight.homeSystemID) || (actor && actor.homeSystemID), 0),
      homeSystemName: (flight && flight.homeSystemName) || null,
      doctrineID: actor.doctrineID || null,
      // The flight the pilot flies in, so the panel's job cell opens that fleet.
      flightID: (flight && flight.flightID && String(flight.flightID)) || null,
      family: (flight && flight.family) || null,
      phase: (flight && flight.phase) || null,
      materialized: Boolean(flight && flight.materialized === true),
      state: actorPresence ? actorPresence.state : null,
      // What the pilot is out doing, in the same word the presence projection
      // uses -- "freight", "roaming", "gate_camp". The picker groups on it.
      assignment: actorPresence ? actorPresence.assignment : null,
      onAnomaly: flightWorksAnomaly(flight),
      // The fitted ship, not the catalogue hull. Absent rather than zeroed when
      // the profile could not be built, so the table can say "unknown" instead
      // of claiming a freighter aligns instantly.
      physics: describePilotPhysics(seams, actor),
      // Whether there is a manifest behind this row, so a list filtered on it
      // visibly agrees with the filter -- and so an *unfiltered* list can still
      // say which of its ships are loaded.
      carryingCargo: pilotCarriesCargo(seams, actor, flight),
      ...describeDestination(seams, inspect, flight),
      ...describeSystem(seams, actorSystemID),
    };
  });
  const servedOffset = Number.isFinite(Number(result.offset))
    ? Math.max(0, Math.trunc(Number(result.offset))) : 0;
  return {
    ok: true,
    available: true,
    serverTime: nowMs,
    // `matched` against `pilots.length` is how the page knows to say "showing
    // 100 of 812" rather than implying the search found exactly what it drew.
    scanned: result.scanned,
    matched,
    page: Math.trunc(servedOffset / pageSize),
    pageSize,
    pages: Math.max(1, Math.ceil(matched / pageSize)),
    // What the picker's dropdowns offer, off the searched set rather than the
    // filtered one. Absent from an older runtime, so it is defaulted here and
    // the page draws the filters it was given.
    facets: withManufacturerRole(
      seams, result.facets || { roles: [], corporations: [], hullGroups: [] }),
    // Whether this answer could be classified at all, how old the classification
    // is, and whether the runtime honoured the sort. `applied` is what the
    // runtime says it did, never what was asked for: a runtime too old to sort
    // reports null and the header does not claim an order the rows are not in.
    activityView: {
      available: Boolean(activityIndex),
      evidence: Boolean(activityIndex && activityIndex.hasEvidence),
      ageMs: activityEntry ? Math.max(0, nowMs - activityEntry.builtAtMs) : null,
      cacheMs: UNIVERSE_CACHE_MS,
      requested: wantedSort ? { by: wantedSort, dir: String(dir || "").trim().toLowerCase() === "desc" ? "desc" : "asc" } : null,
      applied: result.activitySort || null,
    },
    pilots,
    // An empty page after the first, with matches behind it, is a pager overrun
    // rather than an empty search -- the difference between "go back" and "try
    // another word". On page one there is nothing to have overrun.
    reason: pilots.length > 0
      ? null
      : pageIndex > 0 && matched > 0
        ? "That page is past the last one."
        : hasCargo
          // Naming the filter that emptied the list, because "no pilot matches
          // that" over a search that matched hundreds reads as a broken search.
          ? "No pilot matching that is carrying anything. Only haulers on a " +
            "freight job and miners mid-cycle have a manifest."
          : uncovered === true
            ? "No pilot matching that is waiting for cover. Uncovered means the " +
              "protection layer is tracking the flight and no escort is on station."
            : "No pilot matches that.",
  };
}

/**
 * Which systems hold ships matching a corporation, a hull group or a role.
 *
 * The picker's own list is capped at eighty rows, so it cannot answer this: a
 * corporation with four hundred pilots would light up whichever eighty came
 * back and the map would be quietly wrong about the other three hundred and
 * twenty. This walks the whole matched set instead and returns the *systems*,
 * which is a few hundred numbers rather than a few thousand rows.
 *
 * One walk of the population per call, on demand from an operator's dropdown --
 * the same footing `summarizeRoutes` is called on, and emphatically not tick
 * work. With no filter at all it returns nothing rather than every system in
 * the cluster: "highlight everywhere" is not a highlight.
 */
function collectPilotSystems(seams, {
  all = false,
  role = "",
  corporation = "",
  hullGroup = "",
  hasCargo = false,
  module = "",
} = {}, nowMs = Date.now()) {
  const empty = {
    ok: true, available: true, serverTime: nowMs,
    systems: [], homeSystems: [], matched: 0,
    matchedInSpace: 0, matchedDocked: 0, matchedMaterialized: 0, corporation: null,
  };
  if (!all && !role && !corporation && !hullGroup && !hasCargo && !module) return empty;
  if (!virtualFitsAreAvailable(seams)) {
    return {
      ...empty,
      available: false,
      reason: "This tree has no Living Universe population, so there is nothing " +
        "to place on the map.",
    };
  }

  const result = queryPanelPilots(seams, {
    role, corporation, hullGroup, hasCargo, module, includeSystems: true, limit: 1,
  });
  return {
    ok: true, available: true, serverTime: nowMs,
    matched: result.matched,
    matchedInSpace: result.matchedInSpace,
    matchedDocked: result.matchedDocked,
    // The undocked half split again. The Territory map draws a filled pip for a
    // materialized hull and a hollow one for a virtual position, and that is not
    // decoration: a hollow pip is a manifest and a coordinate, on no grid and
    // shootable by nobody.
    matchedMaterialized: result.matchedMaterialized,
    systems: result.systems,
    homeSystems: result.homeSystems,
    corporation: corporation ? describeCorporationHome(seams, result.corporationID) : null,
  };
}

/**
 * Where the fighting is, for the map's `fights` overlay.
 *
 * Read live rather than off the traffic snapshot, because encounters are not in
 * the snapshot at all: `/api/map/traffic` tallies the persisted population and
 * its `hostiles` band is *pirates present*, which is a different claim. A
 * system full of pirates and no fight lights up there and a fight between two
 * empire flights does not.
 *
 * The systems are named here because the panel's hover has the star's name
 * already but the fights list is keyed by ID, and an operator reading "an
 * ambush in 30002659" has to go and look it up.
 *
 * `observed` is passed through and is the caveat the map has to print rather
 * than swallow: teleporting into a virtual fight is what materializes it, so a
 * watched encounter is not the same encounter that was scheduled.
 */
function collectConflicts(seams, nowMs = Date.now()) {
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  if (!inspect || typeof inspect.listConflicts !== "function") {
    return {
      ok: true, available: false, serverTime: nowMs, encounters: [],
      reason: "This tree has no Living Universe conflict runtime, so there are " +
        "no fights to place on the map.",
    };
  }
  let encounters;
  try {
    encounters = inspect.listConflicts(nowMs) || [];
  } catch (error) {
    // A conflict pass mid-write costs the overlay, not the map.
    return {
      ok: true, available: false, serverTime: nowMs, encounters: [],
      reason: `Living conflict failed to report: ${error.message}`,
    };
  }
  return {
    ok: true,
    available: true,
    serverTime: nowMs,
    encounters: encounters
      .filter((encounter) => toPositiveInt(encounter.systemID, 0) > 0)
      .map((encounter) => ({
        encounterID: encounter.encounterID,
        phase: encounter.phase,
        kind: encounter.kind,
        battleClass: encounter.battleClass,
        shipCount: toPositiveInt(encounter.shipCount, 0),
        observed: encounter.observed === true,
        endsAtMs: encounter.endsAtMs,
        endsInSeconds: encounter.endsInSeconds,
        ...describeSystem(seams, toPositiveInt(encounter.systemID, 0)),
      })),
  };
}

/**
 * The Territory tab's whole payload.
 *
 * Three joins the runtime deliberately cannot do for itself, because each of
 * them is an SDE or a service read and `livingUniverseInspector` has no
 * dependency on either -- the same division `listPilots` draws for hull groups:
 *
 *   - system IDs become names and security bands, so an operator reads
 *     "Otosela (0.3)" rather than 30002659;
 *   - corporation IDs become names off the corporation table;
 *   - a guard's arrival time is joined onto the operation it is covering, which
 *     needs a second flight lookup per escort and so is not something the
 *     protection row could carry on its own.
 *
 * The territories half is `getCorporateTerritories` unchanged. It already
 * distinguishes registered HQ from operational HQ and carries its own
 * `headquartersReason`, so this reprints those rather than re-deciding them --
 * two answers to "why is that their base" is exactly the drift the read model
 * exists to prevent.
 */
const HELP_CALL_END_TEXT = Object.freeze({
  escaped: "the attacker escaped", "docked-30min": "the attacker stayed docked for 30 minutes",
  destroyed: "the attacker was destroyed", "logged-off": "the attacker logged off",
  "attacker-gone": "the attacker is gone",
});
const HELP_WING_FAIL_TEXT = Object.freeze({
  left: "left the call", dead: "wing destroyed", escaped: "the attacker escaped this wing",
  lost: "lost on the way", down25: "lost a quarter of its strength", "sent-home": "sent home",
});

function collectHelpCalls(seams, options = {}, nowMs) {
  const inspect = seams.livingUniverse?.inspect;
  const unavailable = reason => ({ ok: true, available: false, serverTime: nowMs ?? Date.now(), reason, calls: [], sightings: [], hunts: [] });
  if (typeof inspect?.listHelpCalls !== "function") return unavailable("Help calls is not available in this build.");
  let source;
  try { source = inspect.listHelpCalls(options, nowMs); }
  catch (error) { return unavailable("Cannot read help calls: " + error.message); }
  if (nowMs === undefined) nowMs = toFiniteNumber(source?.serverTime, Date.now());
  if (!source?.available) return unavailable("The help-call manager is not available in this build.");

  const flights = new Map();
  const flightOf = id => {
    if (!id) return null;
    if (!flights.has(id)) {
      let flight = null;
      try { flight = inspect.getFlightByID?.(id) || null; } catch (_) { /* missing flight stays unknown */ }
      flights.set(id, flight);
    }
    return flights.get(id);
  };
  const nameOf = id => describeFleetName(seams, flightOf(id)) || String(id || "unknown caller");
  const systems = new Map();
  const systemOf = id => {
    const key = toPositiveInt(id, 0);
    if (!systems.has(key)) systems.set(key, describeSystem(seams, key));
    return systems.get(key);
  };
  const factions = engine.livingUniverseInspector.listHelpCallFactions();
  const factionName = id => factions.find(row => row.factionID === id)?.factionName || `Faction ${id}`;
  const describeWing = wing => {
    const flight = flightOf(wing.flightID);
    const journey = flight?.missionJourney;
    const route = journey?.systemIDs;
    const currentID = toPositiveInt(flight?.currentSystemID, 0);
    const cursor = Array.isArray(route) && currentID > 0
      ? (route[journey.cursor] === currentID ? journey.cursor : route.indexOf(currentID)) : -1;
    const etaAtMs = Number(wing.etaAtMs) > 0 ? Number(wing.etaAtMs)
      : Number(journey?.dueAtMs) > 0 ? Number(journey.dueAtMs) : null;
    const status = wing.state === "failed" || wing.state === "cancelled" ? wing.state
      : !flight ? "unknown" : wing.role === "returning" ? "going home"
        : wing.state === "fighting" || wing.engagedSystem ? "fighting"
          : wing.arrived || wing.state === "landed"
            ? wing.role === "gate-camp" ? "guarding gate" : wing.role === "undock-camp" ? "guarding station" : "landed"
            : "travelling";
    return {
      ...wing, reason: "attacked", label: nameOf(wing.flightID), status,
      corporationID: toPositiveInt(flight?.homeCorporationID, 0),
      corporationName: flight?.homeCorporationName || describeCorporationName(seams, flight?.homeCorporationID),
      current: systemOf(currentID),
      destination: { ...systemOf(wing.dest?.systemID || journey?.destination?.systemID), anchorID: toPositiveInt(wing.dest?.anchorID || journey?.destination?.anchorID, 0) },
      jumpsRemaining: cursor >= 0 ? route.length - cursor - 1 : null,
      etaMs: flight && etaAtMs !== null ? Math.max(0, etaAtMs - nowMs) : null,
      failReasonText: HELP_WING_FAIL_TEXT[wing.failReason] || String(wing.failReason || ""),
    };
  };
  let activity = { available: false, sightings: [], hunts: [], huntCount: 0, omittedHunts: 0 };
  let sightingsReason = "Sightings are not available in this build.";
  try {
    if (typeof seams.hunterReports?.readFactionHelpActivity === "function") {
      activity = seams.hunterReports.readFactionHelpActivity(nowMs);
      sightingsReason = activity.available === false ? "The sighting reader is not running." : "";
    }
  } catch (error) { sightingsReason = "Cannot read sightings: " + error.message; }
  const responseTargets = new Set();
  for (const hunt of activity.hunts || []) for (const member of hunt.members) {
    if (member.target.kind === "player") responseTargets.add(hunt.factionID + ":" +
      member.target.characterID + ":" + member.target.systemID);
  }
  const sightings = (activity.sightings || []).map(row => ({
    ...row, characterName: describeCharacterName(seams, row.characterID),
    responseActive: Boolean(row.huntStarted) || responseTargets.has(row.factionID + ":" + row.characterID + ":" + row.systemID),
    factionName: factionName(row.factionID), system: systemOf(row.systemID),
    reporterName: nameOf(row.reporterFlightID),
  }));
  const hunts = (activity.hunts || []).map(hunt => {
    const wings = hunt.members.filter(member => options.all === true || member.target.kind === "player").map(member => {
      const flight = flightOf(member.flightID);
      const journey = flight?.missionJourney;
      let targetName = member.target.kind === "player" ? describeCharacterName(seams, member.target.characterID) : null;
      if (!targetName && member.target.actorID) {
        try {
          const actor = inspect.getActorByID?.(member.target.actorID);
          targetName = actor?.pilot?.characterName || null;
        } catch (_) { /* an absent target's ID remains visible */ }
      }
      targetName ||= member.target.flightID ? nameOf(member.target.flightID) : "NPC " + member.target.targetID;
      const row = describeWing({ flightID: member.flightID,
        role: journey?.status === "returning" ? "returning" : "hunt",
        state: journey?.status === "arrived" ? "landed" : "",
        dest: { systemID: journey?.destination?.systemID || member.target.systemID, anchorID: journey?.destination?.anchorID || 0 } });
      if (flight && !journey) row.status = hunt.phase || "unknown";
      return { ...row, reason: "sighted (hunt)", phase: hunt.phase, targetName,
        targetCharacterID: member.target.characterID, targetKind: member.target.kind };
    });
    return { ...hunt, members: hunt.members.filter(member => options.all === true || member.target.kind === "player"),
      factionName: factionName(hunt.factionID), wings };
  }).filter(hunt => hunt.wings.length > 0);
  return {
    ok: true, available: true, serverTime: nowMs, all: options.all === true,
    callCount: source.callCount ?? source.calls.length, omittedCalls: source.omittedCalls || 0,
    calls: source.calls.map(call => {
      const attackerName = call.kind === "player"
        ? call.members.map(id => describeCharacterName(seams, id)).join(", ") : nameOf(call.attackerFlightID);
      return {
      ...call, status: call.state === "live" ? "live" : "ended",
      endReasonText: HELP_CALL_END_TEXT[call.endReason] || call.endReason,
      callerName: nameOf(call.firstVictim), factionName: factionName(call.factionID),
      attackerName,
      attackSystem: systemOf(call.attackSystemID),
      wings: call.wings.map(wing => ({ ...describeWing(wing), targetName: attackerName })),
    }; }),
    sightings, hunts, sightingsAvailable: activity.available !== false, sightingsReason,
    huntCount: activity.huntCount || 0, omittedHunts: activity.omittedHunts || 0,
  };
}

function collectTerritory(seams, options = {}, nowMs = Date.now()) {
  return drainSteps(collectTerritorySteps(seams, options, nowMs));
}

// LU JOB M4d (20 Nov 2026): a generator, so cachedTerritory can run the read in time slices: the walk of every flight pauses inside
// inspect.listTerritorialActivitySteps, and the territory audit, the coverage audit and the naming of the rows are each their own step.
function* collectTerritorySteps(seams, options = {}, nowMs = Date.now()) {
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  if (!inspect || typeof inspect.listTerritorialActivity !== "function") {
    return {
      ok: true, available: false, serverTime: nowMs,
      reason: "This tree has no Living Universe territorial runtime, so there is " +
        "no recorded activity to report.",
      areas: [], hunts: [], protection: [], sightings: [], diagnostics: [],
      territories: [], forces: null,
    };
  }

  let activity;
  try {
    activity = typeof inspect.listTerritorialActivitySteps === "function"
      ? yield* inspect.listTerritorialActivitySteps(options, nowMs) : inspect.listTerritorialActivity(options, nowMs);
  } catch (error) {
    // A population resize mid-walk costs the tab, not the bridge.
    return {
      ok: true, available: false, serverTime: nowMs,
      reason: `Living Universe failed to report territorial activity: ${error.message}`,
      areas: [], hunts: [], protection: [], sightings: [], diagnostics: [],
      territories: [], forces: null,
    };
  }

  const systemCache = new Map();
  const nameSystem = (systemID) => {
    const id = toPositiveInt(systemID, 0);
    if (!id) return { systemID: 0, systemName: null, security: null };
    if (!systemCache.has(id)) systemCache.set(id, describeSystem(seams, id));
    return systemCache.get(id);
  };
  const corporationCache = new Map();
  const nameCorporation = (corporationID) => {
    const id = toPositiveInt(corporationID, 0);
    if (!id) return null;
    if (!corporationCache.has(id)) corporationCache.set(id, describeCorporationName(seams, id));
    return corporationCache.get(id);
  };
  const factionCache = new Map();
  const factionOfCorporation = (corporationID) => {
    const id = toPositiveInt(corporationID, 0);
    if (!id) return null;
    if (!factionCache.has(id)) factionCache.set(id, describeCorporationFaction(seams, id));
    return factionCache.get(id);
  };

  // When each escort is due on grid. `null` is "we cannot say", which is a
  // different answer from "it is not coming" -- a guard whose flight row has
  // gone is a population resize, not a refusal.
  const guardArrival = (flightID) => {
    if (typeof inspect.getFlightByID !== "function") return null;
    let guard = null;
    try {
      guard = inspect.getFlightByID(flightID);
    } catch (_error) {
      return null;
    }
    const journey = guard && guard.missionJourney;
    if (!journey) return null;
    return {
      flightID: String(flightID),
      status: String(journey.status || ""),
      arrived: journey.status === "arrived",
      dueAtMs: Number(journey.dueAtMs) || 0,
      etaMs: Math.max(0, (Number(journey.dueAtMs) || nowMs) - nowMs),
      ...nameSystem(guard.currentSystemID),
    };
  };

  let territories = [];
  yield "territory-activity";
  try {
    const audit = typeof inspect.getCorporateTerritories === "function"
      ? inspect.getCorporateTerritories() : null;
    yield "territory-audit";
    territories = (audit && Array.isArray(audit.corporations) ? audit.corporations : []).map((row) => ({
      ...row,
      corporationName: row.corporationName || nameCorporation(row.corporationID)
        || `Corporation ${row.corporationID}`,
      // The disagreement is the interesting case and the panel has to be able
      // to draw it, so it is answered here rather than left to the reader to
      // compare two IDs.
      headquartersDisagree: toPositiveInt(row.registeredHQStationID, 0) > 0
        && toPositiveInt(row.operationalHQStationID, 0) > 0
        && toPositiveInt(row.registeredHQStationID, 0) !== toPositiveInt(row.operationalHQStationID, 0),
      // Where the registered headquarters actually is. The audit carries the
      // station ID and nothing else, and a map cannot draw a station ID -- so
      // the SDE join happens here, beside the two joins above it, rather than
      // becoming a second station lookup in the panel.
      ...describeRegisteredHQ(seams, row.registeredHQStationID),
      bases: (Array.isArray(row.bases) ? row.bases : []).map((base) => {
        // A base standing in somebody else's station is the fact an operator
        // most often misreads as a bug, so hosting is named on the row.
        const hosted = base.permission === "explicit-allied-hosting"
          || base.permission === "explicit-hosting";
        // ...but inside an empire, *most* stations belong to a sister NPC
        // corporation, so "hosted" on its own marks nearly every base and marks
        // nothing. The exception worth a flag is hosting that crosses a faction
        // line, and only the corporation record can tell the two apart.
        const hostFactionID = hosted ? factionOfCorporation(base.ownerCorporationID) : null;
        const homeFactionID = toPositiveInt(row.factionID, 0);
        return {
          ...base,
          ...nameSystem(base.systemID),
          hosted,
          hostCorporationName: hosted ? nameCorporation(base.ownerCorporationID) : null,
          hostFactionID,
          // Unknown host faction reads as outside, which is the cautious way
          // round: it flags a base an operator can then check, where the other
          // way round would quietly call a foreign station home.
          hostedOutsideFaction: hosted && (!hostFactionID || !homeFactionID
            || hostFactionID !== homeFactionID),
        };
      }),
    }));
  } catch (_error) {
    // Territories are optional context for the activity, not the activity.
    territories = [];
  }

  const coverage = new Map();
  yield "territory-bases";
  try {
    if (typeof inspect.getReplacementCoverageByCorporation === "function") {
      // LU JOB M5a: the coverage audit in parts, like the flight walk above (R14 10k read: ~150 ms one step, 32x).
      const audit = typeof inspect.getReplacementCoverageByCorporationSteps === "function"
        ? yield* inspect.getReplacementCoverageByCorporationSteps(nowMs)
        : inspect.getReplacementCoverageByCorporation(nowMs);
      for (const row of (audit && audit.corporations) || []) {
        coverage.set(toPositiveInt(row.corporationID, 0), row);
      }
    }
  } catch (_error) { /* the shortage column is absent rather than wrong */ }
  yield "territory-coverage";

  return {
    ok: true,
    available: true,
    serverTime: activity.serverTime,
    windowMs: activity.windowMs,
    halfLifeMs: activity.halfLifeMs,
    eventWeights: activity.eventWeights,
    areas: activity.areas.map((area) => ({ ...area, ...nameSystem(area.systemID) })),
    areaCount: activity.areaCount,
    hunts: activity.hunts.map((hunt) => ({
      ...hunt,
      corporationName: nameCorporation(hunt.corporationID),
      home: nameSystem(hunt.homeSystemID),
      contactSystem: nameSystem(hunt.contactSystemID),
      journey: hunt.journey ? {
        ...hunt.journey,
        origin: nameSystem(hunt.journey.originSystemID),
        destination: nameSystem(hunt.journey.destinationSystemID),
      } : null,
    })),
    huntCount: activity.huntCount,
    activeHuntCount: activity.activeHuntCount,
    protection: activity.protection.map((row) => ({
      ...row,
      corporationName: nameCorporation(row.corporationID),
      ...nameSystem(row.systemID),
      guards: row.guardFlightIDs.map(guardArrival).filter(Boolean),
      reports: row.reports.map((report) => ({ ...report, ...nameSystem(report.systemID) })),
    })),
    protectionCount: activity.protectionCount,
    uncoveredCount: activity.uncoveredCount,
    unknownThreatCount: activity.unknownThreatCount,
    sightings: activity.sightings.map((sighting) => ({
      ...sighting,
      ...nameSystem(sighting.systemID),
      exitSystem: sighting.exitSystemID ? nameSystem(sighting.exitSystemID) : null,
    })),
    sightingCount: activity.sightingCount,
    liveSightingCount: activity.liveSightingCount,
    diagnostics: activity.diagnostics.map((row) => ({
      ...row,
      corporationName: nameCorporation(row.corporationID),
      ...nameSystem(row.systemID),
    })),
    diagnosticCount: activity.diagnosticCount,
    forces: activity.forces,
    factions: (activity.factions || []).map(faction => ({ ...faction,
      specialties: faction.specialties.map(row => ({ ...row,
        bases: row.bases.map(base => ({ ...base, ...nameSystem(base.systemID),
          stationName: describeStationName(seams, base.stationID) })),
      })),
    })),
    forcesByCorporation: activity.forcesByCorporation.map((row) => ({
      ...row,
      corporationName: nameCorporation(row.corporationID) || `Corporation ${row.corporationID}`,
      // What this corporation cannot re-ship, which is the other half of "why
      // did nobody come": a wing that exists on paper and has no hull.
      shortfall: coverage.has(row.corporationID) ? {
        pilots: toPositiveInt(coverage.get(row.corporationID).actors, 0),
        withHullGaps: toPositiveInt(coverage.get(row.corporationID).actorsWithHullGaps, 0),
        hullCoveragePercent: Number(coverage.get(row.corporationID).hullCoveragePercent) || 0,
      } : null,
    })),
    territories,
    territoryCount: territories.length,
  };
}

// Owner: this process. Retained: the described /territory answer of at most
// TERRITORY_ANSWER_MAX_ENTRIES distinct queries (createSlicedAnswers). The Atlas,
// Conflict and inspector views each poll /territory, and one answer walks every
// flight and deep-copies the territory audit on the tick's thread; five pages
// open must not mean five walks per poll.
// LU JOB M4d (20 Nov 2026): the walk no longer runs on the request in one piece (A-leg 10k: up to 373 ms). Inside UNIVERSE_CACHE_MS
// the last answer is reused as before; past it the last answer is still served (ageMs says how old, up to
// TERRITORY_ANSWER_STALE_MAX_MS) while one sliced walk (phase luMonitor.territory:walkSlice) builds the next; a query with no answer
// to show waits for its sliced walk. Answers are bound to their seams, settings epoch and world, like /pilots.
const TERRITORY_ANSWER_STALE_MAX_MS = 60_000;
const TERRITORY_ANSWER_MAX_ENTRIES = 8;
const territoryAnswers = createSlicedAnswers({ staleMaxMs: TERRITORY_ANSWER_STALE_MAX_MS,
  maxEntries: TERRITORY_ANSWER_MAX_ENTRIES, phase: ["luMonitor.territory", "walkSlice"] });

function invalidateTerritoryCache() {
  territoryAnswers.clear();
}

async function cachedTerritory(seams, options = {}, nowMs = Date.now(),
  { steps = collectTerritorySteps, sliced = runSliced } = {}) {
  const key = `${options.windowMs ?? ""}|${options.corporationID ?? ""}|${options.limit ?? ""}`;
  const { value: answer, atMs } = await territoryAnswers.read(seams, key, nowMs, UNIVERSE_CACHE_MS,
    () => steps(seams, options, nowMs), { sliced, keep: value => Boolean(value) && value.available !== false });
  return { ...answer, ageMs: Math.max(0, nowMs - atMs), cacheMs: UNIVERSE_CACHE_MS };
}

// The one public role name for an authoritative Manufacturer actor and its
// industry/research projection. Researcher is a capability of this person, not
// another public population.
const MANUFACTURER_ROLE = "Manufacturer";

const INDUSTRIALIST_ACTIVITY_LABELS = {
  manufacturing: "building",
  copying: "copying",
  research_material: "researching material",
  research_time: "researching time",
  idle: "idle",
};

/**
 * The Manufacturer row is a read model join, not a second population. The
 * ambient actor owns the person/role identity; the industry row contributes
 * station, skills, jobs, projects and research specialization. A projection
 * without an exact actor link stays out of this public list and remains
 * migration-pending in the economy/census state.
 */
function describeIndustrialistActivity(worker) {
  const activity = String(worker.activity || "idle");
  const label = INDUSTRIALIST_ACTIVITY_LABELS[activity] || activity;
  const job = (worker.jobs || [])[0];
  if (!job || !job.productTypeName) return label;
  const runs = toPositiveInt(job.runs, 0);
  return `${label} ${job.productTypeName}${runs ? ` ×${runs}` : ""}`;
}

function manufacturerAuthorityFromEntry(entry) {
  const actor = entry && entry.actor && typeof entry.actor === "object"
    ? entry.actor : entry;
  if (!actor || typeof actor !== "object") return null;
  const actorID = String(actor.actorID || "").trim();
  const role = String(actor.role || "").trim().toLowerCase();
  if (!actorID || role !== "manufacturer") return null;
  const pilot = actor.pilot && typeof actor.pilot === "object" ? actor.pilot : {};
  const characterID = toPositiveInt(
    pilot.characterID || actor.characterID,
    0,
  );
  const flight = entry && entry.flight && typeof entry.flight === "object"
    ? entry.flight : null;
  return {
    actor,
    flight,
    actorID,
    characterID,
    manufacturerIdentityID: String(
      actor.manufacturerIdentityID || `manufacturer:${actorID}`,
    ),
    systemID: toPositiveInt(
      entry && entry.systemID,
      toPositiveInt(flight && flight.currentSystemID, toPositiveInt(actor.currentSystemID, 0)),
    ),
  };
}

// The actor query and the workforce query are each whole-world reads. They are
// deliberately made once per Pilots request, then joined with Maps below;
// never re-query the workforce once per actor.
function readManufacturerAuthorities(seams) {
  if (!seams.livingUniverse || !seams.livingUniverse.inspect ||
      typeof seams.livingUniverse.inspect.listPilots !== "function") {
    return {
      available: false,
      authorities: [],
      facets: { roles: [], corporations: [], hullGroups: [] },
      reason: "This tree has no authoritative Living Universe Manufacturer population.",
    };
  }
  try {
    const result = queryPanelPilots(seams, {
      // The supported allocation has 90 Manufacturers; leave room for a
      // future larger supported target without paging and re-scanning actors.
      role: "manufacturer", limit: 1_000, offset: 0,
    });
    const byIdentity = new Map();
    for (const entry of (result && result.pilots) || []) {
      const authority = manufacturerAuthorityFromEntry(entry);
      if (!authority || byIdentity.has(authority.manufacturerIdentityID)) continue;
      byIdentity.set(authority.manufacturerIdentityID, authority);
    }
    return {
      available: true,
      authorities: [...byIdentity.values()],
      facets: withManufacturerRole(
        seams,
        result && result.facets || { roles: [], corporations: [], hullGroups: [] },
      ),
      scanned: toPositiveInt(result && result.scanned, byIdentity.size),
    };
  } catch (error) {
    return {
      available: false,
      authorities: [],
      facets: { roles: [], corporations: [], hullGroups: [] },
      reason: `The authoritative Manufacturer population failed to report: ${error.message}`,
    };
  }
}

function projectionScore(worker, authority) {
  if (!worker) return -1;
  const identity = authority.manufacturerIdentityID;
  let score = 0;
  if (worker.manufacturerIdentityID === identity ||
      worker.authoritativeManufacturerID === identity) score += 16;
  if (worker.authoritativeActorID === authority.actorID) score += 12;
  if (toPositiveInt(worker.characterID, 0) === authority.characterID &&
      authority.characterID > 0) score += 8;
  if (worker.identityStatus === "authoritative") score += 4;
  if (worker.countsAsPopulation !== false) score += 2;
  if (worker.identityStatus === "migration-pending") score -= 4;
  return score;
}

function preferredProjection(current, candidate, authority) {
  if (!current) return candidate || null;
  return projectionScore(candidate, authority) > projectionScore(current, authority)
    ? candidate : current;
}

function addProjectionCandidate(map, key, worker) {
  if (!key) return;
  const candidates = map.get(key) || [];
  candidates.push(worker);
  map.set(key, candidates);
}

function projectionKey(value) {
  return String(value === null || value === undefined ? "" : value).trim();
}

function selectProjection(candidates, authority) {
  return (candidates || []).reduce(
    (current, candidate) => preferredProjection(current, candidate, authority),
    null,
  );
}

function manufacturerFallbackProjection(authority) {
  const actor = authority.actor;
  const flight = authority.flight;
  const pilot = actor.pilot && typeof actor.pilot === "object" ? actor.pilot : {};
  const corporationID = toPositiveInt(
    actor.corporationID || flight && flight.homeCorporationID,
    0,
  );
  const stationID = toPositiveInt(
    actor.homeStationID || flight && flight.homeStationID,
    0,
  );
  return {
    pilotID: authority.characterID || authority.actorID,
    characterID: authority.characterID,
    name: pilot.characterName || actor.name || null,
    career: "manufacturer",
    corporationID,
    stationID,
    systemID: authority.systemID,
    securityBand: actor.securityBand || null,
    manufacturingSlots: toPositiveInt(actor.manufacturingSlots, 0),
    scienceSlots: toPositiveInt(actor.scienceSlots, 0),
    researchProjectSlots: toPositiveInt(actor.researchProjectSlots, 0),
    researchSpecialization: actor.researchSpecialization === true,
    activity: "idle",
    busy: false,
    jobs: [],
    identityStatus: "projection-missing",
    countsAsPopulation: true,
  };
}

function manufacturerTextMatches(row, text) {
  const needle = String(text || "").trim().toLowerCase();
  if (!needle) return true;
  return [
    row.name, row.actorID, row.pilotID, row.characterID, row.stationID,
    row.systemID, row.corporationName, row.corporationID, row.career,
  ].filter(Boolean).join(" ").toLowerCase().includes(needle);
}

function manufacturerCorporationMatches(row, corporation) {
  const wanted = String(corporation || "").trim();
  if (!wanted) return true;
  return String(row.corporationID || "") === wanted ||
    String(row.corporationName || "") === wanted;
}

function mergeManufacturerRow(seams, authority, projection) {
  const worker = projection || manufacturerFallbackProjection(authority);
  const actor = authority.actor;
  const flight = authority.flight;
  const pilot = actor.pilot && typeof actor.pilot === "object" ? actor.pilot : {};
  const characterID = authority.characterID || toPositiveInt(worker.characterID, 0);
  const corporationID = toPositiveInt(
    worker.corporationID || actor.corporationID || flight && flight.homeCorporationID,
    0,
  );
  const stationID = toPositiveInt(
    worker.stationID || actor.homeStationID || flight && flight.homeStationID,
    0,
  );
  const systemID = toPositiveInt(worker.systemID, authority.systemID);
  const row = {
    actorID: authority.actorID,
    pilotID: worker.pilotID || characterID || authority.actorID,
    characterID,
    name: pilot.characterName || worker.name || actor.name || null,
    role: MANUFACTURER_ROLE,
    career: "manufacturer",
    corporationID,
    corporationName: describeCorporationName(seams, corporationID),
    factionID: toPositiveInt(
      actor.factionID || flight && flight.homeFactionID || worker.factionID,
      0,
    ),
    factionName: actor.factionName || flight && flight.homeFactionName || null,
    stationID,
    stationName: describeStationName(seams, stationID),
    assignment: describeIndustrialistActivity(worker),
    activity: worker.activity || "idle",
    busy: worker.busy === true,
    jobs: worker.jobs || [],
    manufacturingSlots: worker.manufacturingSlots,
    scienceSlots: worker.scienceSlots,
    researchProjectSlots: worker.researchProjectSlots,
    skillTier: worker.skillTier,
    researchProfile: worker.researchProfile || null,
    researchSpecialization: worker.researchSpecialization === true ||
      actor.researchSpecialization === true,
    skills: worker.skills,
    securityBand: worker.securityBand,
    manufacturerIdentityID: authority.manufacturerIdentityID,
    authoritativeManufacturerID: authority.manufacturerIdentityID,
    authoritativeActorID: authority.actorID,
    identityStatus: "authoritative",
    countsAsPopulation: true,
    intrinsicCapability: worker.intrinsicCapability || actor.intrinsicCapability || null,
    productionCapability: worker.productionCapability || actor.productionCapability || null,
    productionCapabilityBlocker: worker.productionCapabilityBlocker || null,
    projectionPresent: Boolean(projection),
    // Null, not zero: a Manufacturer has no ship row merely because this
    // read joins an industry projection to the person who owns it.
    shipTypeID: 0,
    shipLabel: null,
    shipGroupName: null,
    physics: null,
    materialized: false,
    state: null,
    carryingCargo: false,
    ...describeSystem(seams, systemID),
  };
  return row;
}

function collectIndustrialists(seams, {
  text = "", corporation = "", corporationID = 0, stationID = 0, systemID = 0,
  activity = "",
  limit = 100, page = 0,
} = {}, nowMs = Date.now()) {
  const pageSize = Math.max(1, Math.min(500, toPositiveInt(limit, 100)));
  const pageIndex = Math.max(0, Math.min(100_000, toPositiveInt(page, 0)));
  const empty = {
    ok: true, available: false, serverTime: nowMs, workers: [],
    page: pageIndex, pageSize, pages: 1, matched: 0, scanned: 0,
    facets: { corporations: [], activities: [] },
  };
  if (!seams.livingEconomy || typeof seams.livingEconomy.listIndustrialists !== "function") {
    return {
      ...empty,
      reason: "This tree has no living economy, so there is no industrial " +
      "workforce to list.",
    };
  }
  const authorityResult = readManufacturerAuthorities(seams);
  if (!authorityResult.available) {
    return { ...empty, reason: authorityResult.reason };
  }
  let result;
  try {
    // Read the projection set once. Filtering and paging happen after the
    // identity join, so an unmatched legacy row cannot become a person merely
    // because it occupies a page returned by the economy inspector.
    result = seams.livingEconomy.listIndustrialists({
      nowMs, limit: 1_000, offset: 0,
    });
  } catch (error) {
    return { ...empty, reason: `The living economy failed to report its workforce: ${error.message}` };
  }
  const projections = ((result && result.workers) || []).filter(Boolean);
  const byIdentity = new Map();
  const byCharacterID = new Map();
  const byActorID = new Map();
  for (const worker of projections) {
    const identity = projectionKey(
      worker.manufacturerIdentityID || worker.authoritativeManufacturerID,
    );
    const characterID = toPositiveInt(worker.characterID, 0);
    const actorID = projectionKey(worker.authoritativeActorID);
    // Authority is not known until the actor map is available. Store each
    // candidate and let the exact identity/character join choose below.
    if (identity) addProjectionCandidate(byIdentity, identity, worker);
    if (characterID) addProjectionCandidate(byCharacterID, characterID, worker);
    if (actorID) addProjectionCandidate(byActorID, actorID, worker);
  }
  const selectedProjections = new Set();
  const rows = authorityResult.authorities.map((authority) => {
    let worker = selectProjection(
      byIdentity.get(authority.manufacturerIdentityID), authority);
    if (!worker && authority.characterID) {
      worker = selectProjection(byCharacterID.get(authority.characterID), authority);
    }
    if (!worker) worker = selectProjection(byActorID.get(authority.actorID), authority);
    if (worker) selectedProjections.add(worker);
    return mergeManufacturerRow(seams, authority, worker);
  });
  rows.sort((left, right) => {
    const characterDelta = toPositiveInt(left.characterID, 0) -
      toPositiveInt(right.characterID, 0);
    return characterDelta || String(left.actorID).localeCompare(String(right.actorID));
  });
  const textRows = rows.filter((row) => manufacturerTextMatches(row, text));
  const corporationRows = textRows.filter((row) =>
    manufacturerCorporationMatches(row, corporation) &&
    (!corporationID || toPositiveInt(row.corporationID, 0) === toPositiveInt(corporationID, 0)) &&
    (!stationID || toPositiveInt(row.stationID, 0) === toPositiveInt(stationID, 0)) &&
    (!systemID || toPositiveInt(row.systemID, 0) === toPositiveInt(systemID, 0)) &&
    (!activity || String(row.activity || "") === String(activity)));
  const corporationFacet = [...new Set(textRows.map((row) =>
    row.corporationID || row.corporationName).filter(Boolean))]
    .sort((left, right) => String(left).localeCompare(String(right), undefined, { numeric: true }));
  const activityFacet = [...new Set(textRows.map((row) => row.activity || "idle"))]
    .sort((left, right) => String(left).localeCompare(String(right)));
  const matched = corporationRows.length;
  const start = pageIndex * pageSize;
  const workers = corporationRows.slice(start, start + pageSize);
  const pendingMigration = projections.filter((worker) => !selectedProjections.has(worker)).length;
  return {
    ok: true,
    available: true,
    serverTime: nowMs,
    // `scanned` is the public population being paged. Legacy projection rows
    // are reported separately and never inflate the people count.
    scanned: rows.length,
    matched,
    page: pageIndex,
    pageSize,
    pages: Math.max(1, Math.ceil(matched / pageSize)),
    facets: { corporations: corporationFacet, activities: activityFacet },
    populationFacets: authorityResult.facets,
    authoritativeCount: rows.length,
    projectionScanned: toPositiveInt(result && result.scanned, projections.length),
    pendingMigration,
    workers,
    reason: workers.length > 0
      ? null
      : pageIndex > 0 && matched > 0
        ? "That page is past the last one."
        : rows.length === 0
          ? "No authoritative Manufacturer matches that."
          : pendingMigration > 0 && projections.length === 0
            ? "Manufacturer industry projections are pending migration."
            : "No Manufacturer matches that.",
  };
}

// A station's name, for a row whose location is a station rather than a system.
// Absent rather than wrong when the world has no such station: an ID the page
// can print is better than a name it invented.
function describeStationName(seams, stationID) {
  if (!stationID || !seams.worldData ||
    typeof seams.worldData.getStationByID !== "function") return null;
  try {
    const row = seams.worldData.getStationByID(stationID);
    return row && row.stationName ? String(row.stationName) : null;
  } catch (_error) {
    return null;
  }
}

// The registered headquarters as a place rather than an ID: its name, and the
// system it stands in. Absent rather than guessed when the world has no such
// station -- a corporation registered to a station this world never built is a
// data problem the map should draw nothing for, not a marker on system zero.
function describeRegisteredHQ(seams, stationID) {
  const id = toPositiveInt(stationID, 0);
  if (!id || !seams.worldData || typeof seams.worldData.getStationByID !== "function") {
    return { registeredHQStationName: null, registeredHQSystemID: 0 };
  }
  try {
    const row = seams.worldData.getStationByID(id);
    return {
      registeredHQStationName: row && row.stationName ? String(row.stationName) : null,
      registeredHQSystemID: toPositiveInt(row && row.solarSystemID, 0),
    };
  } catch (_error) {
    return { registeredHQStationName: null, registeredHQSystemID: 0 };
  }
}

// Which faction a corporation flies for, or null when the record cannot say.
// Only the territory bases ask, and only to tell the two kinds of hosting
// apart: docking in a sister corporation's station is the ordinary arrangement
// inside an empire, and docking in somebody else's empire is not.
function describeCorporationFaction(seams, corporationID) {
  if (!corporationID || !seams.corporations ||
    typeof seams.corporations.getCorporationPublicInfo !== "function") return null;
  try {
    const row = seams.corporations.getCorporationPublicInfo(corporationID);
    return row && row.factionID ? Number(row.factionID) : null;
  } catch (_error) {
    return null;
  }
}

function describeCorporationName(seams, corporationID) {
  if (!corporationID || !seams.corporations ||
    typeof seams.corporations.getCorporationPublicInfo !== "function") return null;
  try {
    const row = seams.corporations.getCorporationPublicInfo(corporationID);
    return row && row.corporationName ? String(row.corporationName) : null;
  } catch (_error) {
    return null;
  }
}

// ---------- HTTP ----------

function tokensMatch(supplied) {
  if (!bridgeToken || typeof supplied !== "string") return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(bridgeToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isAuthorized(request) {
  const header = String(request.headers.authorization || "");
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? tokensMatch(match[1].trim()) : false;
}

function sendJSON(response, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    request.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // MON-F5: keep the socket (drain the rest) so the 413 reaches the caller.
        tooLarge = true;
        chunks.length = 0;
        const error = new Error(`request body too large (limit ${MAX_BODY_BYTES} bytes)`);
        error.statusCode = 413;
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (tooLarge) return;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) { resolve({}); return; }
      try {
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch (error) {
        reject(new Error(`body is not JSON: ${error.message}`));
      }
    });
    request.on("error", reject);
  });
}

/**
 * Everything the two AI alliances are doing right now.
 *
 * The alliance module already summarizes itself; this adds the things only
 * the server can resolve -- system and belt names, and the enemy each
 * alliance is at war with -- so the panel never has to look an ID up.
 *
 * Returns `{ running: false }` rather than an error when the module is absent
 * or switched off, because "no alliance AI in this tree" is a state the tab
 * should explain, not a failure.
 */
function collectAlliances(seams, nowMs = Date.now()) {
  if (!seams.allianceAi || typeof seams.allianceAi.summarize !== "function") {
    return { running: false, reason: "alliance AI is not present in this tree" };
  }

  let summary;
  try {
    summary = seams.allianceAi.summarize();
  } catch (error) {
    return { running: false, reason: `alliance AI failed to report: ${error.message}` };
  }
  if (!summary || summary.enabled !== true) {
    return {
      running: false,
      reason: "the alliance war is off -- set xeve.allianceWarEnabled to run it. " +
        "The Fleet tab's staged fights do not need it.",
    };
  }

  const beltName = (beltID) => {
    if (!beltID || !seams.worldData) return null;
    try {
      const belt = seams.worldData.getAsteroidBeltByID(beltID);
      return (belt && (belt.itemName || belt.name)) || null;
    } catch (_error) {
      return null;
    }
  };

  const alliances = (summary.alliances || []).map((alliance) => {
    const home = describeSystem(seams, alliance.homeSystemID);
    const fleets = {};
    for (const [role, entries] of Object.entries(alliance.fleets || {})) {
      fleets[role] = entries.map((fleet) => ({
        ...fleet,
        ...describeSystem(seams, fleet.systemID),
        beltName: beltName(fleet.beltID),
        // A fleet away from its own home is either raiding or on its way
        // back, which is the single most useful thing to see at a glance.
        awayFromHome: fleet.systemID !== alliance.homeSystemID,
      }));
    }
    return {
      ...alliance,
      homeSystemName: home.systemName || alliance.homeSystemName,
      homeSecurity: home.security,
      fleets,
    };
  });

  // Two alliances at war, so each one's enemy is the other. Resolved here so
  // the panel can label a raid's destination without knowing the topology.
  for (const alliance of alliances) {
    const enemy = alliances.find((entry) => entry.key !== alliance.key);
    alliance.enemyKey = enemy ? enemy.key : null;
    alliance.enemyTicker = enemy ? enemy.allianceTicker : null;
  }

  return {
    running: true,
    serverTime: nowMs,
    bootstrapped: summary.bootstrapped === true,
    startedAtMs: summary.startedAtMs || 0,
    alliances,
  };
}

// ---------- the universe readout ----------
// One cluster-wide picture of Living Universe: how many pilots exist, how many
// of them are real ships right now, what the economy and the conflict layer are
// doing, and what this process is costing in memory.
//
// The panel can already read most of the population out of the game store, and
// the Local space tab does. This route exists for the three things disk cannot
// answer: the live count rather than one up to 25 s old, the scheduler's own
// metrics, and RSS. A stopped server costs the tab its freshness, not the tab
// -- panel.js falls back to the snapshot and says how old it is.
//
// getStatus() is not free. It walks every actor and every flight, then calls
// into economy, conflict and replacement status, all on the thread that owns
// the 100 ms tick -- at the shipped population that is 5,000 actors and 2,789
// flights per call. docs/BOT-PANEL.md says plainly not to poll it. So the
// answer is cached here for statusCacheMs() (30 s default, 30-60 s, issue #393) and the panel is told how old the
// copy it got is; a page refreshing every two seconds cannot turn into a status
// walk every two seconds.
const UNIVERSE_CACHE_MS = 5_000;
// The panel polls every five seconds (POLL_MS in app/core.js). A window of exactly one
// poll is closed by the time the next poll lands, so every poll would rebuild. The
// slack lets one operator polling at that cadence reuse the answer; a rebuild still
// happens within UNIVERSE_CACHE_MS + CACHE_POLL_SLACK_MS of the last one.
const CACHE_POLL_SLACK_MS = 1_500;
function withinCacheWindow(nowMs, builtAtMs, windowMs = UNIVERSE_CACHE_MS) {
  return nowMs - builtAtMs < windowMs + CACHE_POLL_SLACK_MS;
}

// #393: the status walk (getStatus / summarizeRoutes) runs on the game thread and
// costs ~1 s at 5,000 actors, so its window is long: 30 s by default, set with
// xeve.luMonitorUniverseCacheSeconds and clamped to 30-60 s. The answer carries
// its age (statusAgeMs) and the panel prints "data N s old". Everything else on
// UNIVERSE_CACHE_MS (territory, pilot activity, industry) keeps the short window.
const STATUS_CACHE_DEFAULT_MS = 30_000;
const STATUS_CACHE_MIN_MS = 30_000;
const STATUS_CACHE_MAX_MS = 60_000;
function statusCacheMs(seams) {
  const seconds = Number(seams && seams.config && seams.config.luMonitorUniverseCacheSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return STATUS_CACHE_DEFAULT_MS;
  return Math.min(STATUS_CACHE_MAX_MS, Math.max(STATUS_CACHE_MIN_MS, Math.round(seconds * 1000)));
}

let universeCache = null;
let universeCachedAtMs = 0;
// The encounter feeds and the settings form read conflicts and the population
// target, never pilot work status, so they take the status without role-work
// evidence (most of a full walk's cost) on its own window, or the full copy
// when one is already fresh.
let universeLightCache = null;
let universeLightCachedAtMs = 0;
// The route walk is its own answer on the same window: it reads the flights the
// status walk does not, and a settings write invalidates both together.
let routesCache = null;
let routesCachedAtMs = 0;

// The Pilots tab's activity index is a third answer on the same window, cached
// per seam set (so a test's stub world never reads another's) and cleared by the
// same invalidation: a population resize rebuilds every flight and the jobs
// behind them, so an index built before it describes pilots that no longer exist.
// `pilotActivityEpoch` is what the invalidation bumps; an entry built under an
// older epoch is rebuilt rather than served.
let pilotActivityEpoch = 0;

function invalidateUniverseCache() {
  universeCache = null;
  universeCachedAtMs = 0;
  universeStatusRefresh = null;
  universeVerifyResult = null;
  universeVerifyAtMs = -Infinity;
  universeLightCache = null;
  universeLightCachedAtMs = 0;
  routesCache = null;
  routesCachedAtMs = 0;
  invalidateTerritoryCache();
  pilotActivityEpoch += 1;
}

/**
 * The settings the panel can write, and how each one lands.
 *
 * Two ordinary config keys validate and rewrite config/xeve.json
 * through the config manager, which reloads and re-applies it to the live
 * `config` object, and Living Universe re-reads both keys on every call -- so
 * they take effect without a restart. The third is not a config key at all.
 * Skill speed delegates to the queue owner to re-anchor before its config write.
 * Population is `/population load <n>`'s own entry point, because the config
 * key behind it is only read when the population is first built; resizing a
 * running world means rebuilding the plan, which is what resizePopulation does.
 *
 * That is also why it is the expensive one, and why the panel says so before
 * you press it: it re-plans the whole population at the new size and forces a
 * full write. Busy and materialized flights are kept and raising adds pilots now.
 * A lower count is refused here (resizePopulation): it is chosen on the pilot
 * count card, and the next server start shrinks the world, removing pilots
 * evenly across factions and roles (busy pilots finish first and leave at a later start).
 */
const UNIVERSE_SETTINGS = [
  {
    id: "skillTrainingSpeed",
    label: "Skill training speed",
    kind: "multiplier",
    configKey: "skillTrainingSpeed",
    minimum: 0.01,
    maximum: 1000,
    choices: [1, 2, 5, 10, 25, 50, 100],
    note: "Changes training live for every character and keeps earned SP. " +
      "Custom values are clamped to 0.01–1000x. Saved across restarts and UPDATE installs. " +
      "Learning attributes shown in the client scale too; relog to refresh display if it stays stale.",
    read(seams) {
      const value = Number(seams.config.skillTrainingSpeed);
      return Number.isFinite(value) && value > 0 ? value : 1;
    },
    apply(seams, value) {
      if (describeSettingSource(seams, "skillTrainingSpeed").shadowed) {
        throw new Error("EVEJS_SKILL_TRAINING_SPEED or the active profile overrides this setting; remove that override before applying a live speed.");
      }
      if (!seams.skillTrainingControl || typeof seams.skillTrainingControl.setSkillTrainingSpeed !== "function") {
        throw new Error("This server has no live skill training control.");
      }
      const result = seams.skillTrainingControl.setSkillTrainingSpeed(value);
      const describe = (active) => `Active skill training speed: ${active.multiplier}x.` +
        (active.warnings && active.warnings.length ? " Some client updates failed; relog to refresh display. " + active.warnings.join(" ") : "");
      return result && typeof result.then === "function" ? result.then(describe) : describe(result);
    },
  },
  {
    id: "populationTarget",
    label: "Ambient population",
    kind: "number",
    // The same sizes the config schema allows for livingUniversePopulationSize
    // and the runtime's POPULATION_SIZES: whole thousands up to 5,000, then
    // steps of 5,000 to 20,000 (owner, 15 Nov 2026). 1,000 is the smallest
    // population that gives every faction a worthwhile share and every NPC
    // corporation one flight of each role.
    minimum: 1_000,
    maximum: 20_000,
    step: 1_000,
    choices: [1_000, 2_000, 3_000, 4_000, 5_000, 10_000, 15_000, 20_000],
    allowedValues: [1_000, 2_000, 3_000, 4_000, 5_000, 10_000, 15_000, 20_000],
    note: "Re-plans the population, the same as /population load: 1,000 to 5,000 " +
      "pilots in steps of 1,000, or 10,000, 15,000 or 20,000. Raising adds pilots now; " +
      "a lower count is refused here: choose it on the pilot count card, and the next " +
      "server start removes pilots evenly across factions and roles. The living economy " +
      "is preserved. Seconds, not instant; above 5,000 it takes longer and the server " +
      "needs much more memory.",
    read(seams) {
      const status = readUniverseLightStatus(seams);
      return status ? toPositiveInt(status.populationTarget, 0) : null;
    },
    apply(seams, value) {
      if (!seams.livingUniverse || typeof seams.livingUniverse.resizePopulation !== "function") {
        throw new Error("This tree has no Living Universe runtime, so the population cannot be resized.");
      }
      const status = seams.livingUniverse.resizePopulation(value);
      if (status && status.refused) throw new Error(status.refusal);
      invalidateUniverseCache();
      return `Population rebuilt: ${toPositiveInt(status && status.actorCount, 0)} actors in ` +
        `${toPositiveInt(status && status.flightCount, 0)} flights. The economy was preserved.`;
    },
  },
  {
    id: "maxMaterializedGlobal",
    label: "Real ships at once",
    kind: "number",
    configKey: "livingUniverseMaxMaterializedGlobal",
    minimum: 1,
    maximum: 2_000,
    choices: [30, 60, 120, 240, 500],
    note: "The cap on how many ambient pilots exist as physical hulls across " +
      "the cluster at one time. Everyone over it is still flying, just " +
      "virtually. Raising it costs tick time in busy systems.",
  },
  {
    id: "recruitmentRate",
    label: "Recruitment rate",
    kind: "multiplier",
    control: "slider",
    section: "Corporation recruitment",
    summary: "Controls how fast NPC pilots apply to join player corporations (0.5x to 10x; 1x is normal). Applies at once.",
    configKey: "playerCorpRecruitmentRate",
    minimum: 0.5,
    maximum: 10,
    step: 0.5,
    choices: [0.5, 1, 2, 5, 10],
    note: "How many people apply to join player corporations. 1x is the normal rate, " +
      "10x is ten times as many applications a day, 0.5x is half as many. The limits stay " +
      "the same: 40 open applications, 24 hours until one lapses, and the corporation's " +
      "member cap. Custom values are clamped to 0.5\u201310x. Applies at once.",
    read(seams) {
      return require(path.join(__dirname, "../playerCorporations/config")).recruitmentRateOf(seams.config);
    },
    apply(seams, value) {
      const source = describeSettingSource(seams, "playerCorpRecruitmentRate");
      if (source.shadowed) {
        throw new Error(`Recruitment rate is overridden by ${source.source}; remove that override before applying this setting.`);
      }
      const definition = findConfigDefinition(seams, "playerCorpRecruitmentRate");
      try {
        seams.config.saveConfig({ playerCorpRecruitmentRate: value }, definition ? { domains: [definition.configFile] } : {});
      } catch (error) {
        const detail = Array.isArray(error && error.errors) ? error.errors.join(" ") : error.message;
        throw new Error(`Config write refused: ${detail}`);
      }
      invalidateUniverseCache();
      return `Recruitment rate set to ${value}.`;
    },
  },
  {
    id: "gateCampsEnabled",
    label: "Hostile gate camps",
    kind: "boolean",
    configKey: "livingConflictRoamingEnabled",
    note: "Whether pirate groups roam and camp gates. Off leaves the " +
      "population flying its routes unmolested. livingConflictEnabled gates " +
      "this in turn -- with the conflict layer off, on here still means no camps.",
  },
];

/**
 * A setting's definition in the config schema, or null.
 *
 * The domain is read off the definition rather than hardcoded as "xeve", so a
 * key that moves between config files does not silently start writing to the
 * wrong one.
 */
function findConfigDefinition(seams, configKey) {
  if (!configKey || typeof seams.config.getConfigDefinitions !== "function") return null;
  try {
    return seams.config.getConfigDefinitions().find((entry) => entry.key === configKey) || null;
  } catch (_error) {
    return null;
  }
}

/**
 * Where a config key's current value came from: an env var, a config file, an
 * x-eve profile, or the schema default.
 *
 * This is the difference between a save that works and one that appears to.
 * EVEJS_* env vars beat everything the manager writes, and so do the x-eve
 * profiles, so a key sourced from either will be written to xeve.json and then
 * ignored. The panel says so on the control rather than letting you find out by
 * pressing it twice.
 */
function describeSettingSource(seams, configKey) {
  if (!configKey) return { source: "runtime", shadowed: false };
  try {
    const source = String(seams.config.getConfigStateSnapshot().sources[configKey] || "default");
    return {
      source,
      shadowed: ["env", "evejs.config.x-eve.json", "evejs.config.x-eve.local.json"].includes(source),
    };
  } catch (_error) {
    return { source: "unknown", shadowed: false };
  }
}

function readSettingValue(seams, setting) {
  if (typeof setting.read === "function") return setting.read(seams);
  const raw = seams.config[setting.configKey];
  return setting.kind === "boolean" ? raw === true : toPositiveInt(raw, 0);
}

function coerceSettingValue(setting, raw) {
  if (setting.kind === "boolean") {
    if (raw === true || raw === false) return raw;
    throw new Error(`${setting.label} takes true or false.`);
  }
  if (setting.kind === "multiplier") {
    if (typeof raw !== "number") throw new Error(`${setting.label} takes a positive JSON number.`);
    const numeric = raw;
    if (!Number.isFinite(numeric) || numeric <= 0) throw new Error(`${setting.label} takes a positive finite number.`);
    return Math.max(setting.minimum, Math.min(setting.maximum, numeric));
  }
  const numeric = Math.trunc(Number(raw));
  if (!Number.isFinite(numeric)) throw new Error(`${setting.label} takes a number.`);
  if (numeric < setting.minimum || numeric > setting.maximum) {
    throw new Error(
      `${setting.label} must be between ${setting.minimum} and ${setting.maximum}.`,
    );
  }
  if (setting.step && numeric % setting.step !== 0) {
    throw new Error(`${setting.label} moves in steps of ${setting.step}.`);
  }
  if (Array.isArray(setting.allowedValues) && !setting.allowedValues.includes(numeric)) {
    throw new Error(`${setting.label} must be one of ${setting.allowedValues.join(", ")}.`);
  }
  return numeric;
}

/**
 * A fingerprint of every writable setting's current value.
 *
 * Dhaginator's companion guards its settings writes with an incrementing
 * revision number. A counter in this process would reset on every restart and
 * would not notice a value changed by a slash command or by an editor on
 * xeve.json, both of which happen here. Hashing the values themselves catches
 * all three, and needs nothing kept between calls.
 */
function universeSettingsRevision(values) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(values))
    .digest("hex")
    .slice(0, 16);
}

function readUniverseSettings(seams) {
  const values = {};
  const settings = UNIVERSE_SETTINGS.map((setting) => {
    let value = null;
    let unreadable = null;
    try {
      value = readSettingValue(seams, setting);
    } catch (error) {
      unreadable = error.message;
    }
    values[setting.id] = value;
    const definition = findConfigDefinition(seams, setting.configKey);
    return {
      id: setting.id,
      label: setting.label,
      kind: setting.kind,
      ...(setting.control ? { control: setting.control } : {}),
      ...(setting.section ? { section: setting.section } : {}),
      ...(setting.summary ? { summary: setting.summary } : {}),
      value,
      unreadable,
      note: setting.note,
      choices: setting.choices || null,
      minimum: setting.minimum ?? null,
      maximum: setting.maximum ?? null,
      step: setting.step ?? null,
      configKey: setting.configKey || null,
      configFile: definition ? `config/${definition.configFile}.json` : null,
      ...describeSettingSource(seams, setting.configKey),
    };
  });
  return {
    ok: true,
    serverTime: Date.now(),
    revision: universeSettingsRevision(values),
    settings,
  };
}

/**
 * Apply whichever settings actually changed.
 *
 * `expectedRevision` is required and checked first: two panels open on one
 * server, or a panel open while somebody runs /population load, would otherwise
 * each write over the other with a value read before the other's change. A
 * mismatch is refused with the current state attached so the page can redraw
 * rather than ask again.
 *
 * Settings are applied one at a time and reported one at a time. A config write
 * that fails validation leaves the ones before it applied, which is why the
 * reply lists what landed instead of claiming the batch did.
 */
function applyUniverseSettings(seams, body = {}) {
  const current = readUniverseSettings(seams);
  const expected = String(body.expectedRevision || "");
  if (!expected) {
    return {
      statusCode: 400,
      body: { ...current, ok: false, error: "expectedRevision is required." },
    };
  }
  if (expected !== current.revision) {
    return {
      statusCode: 409,
      body: {
        ...current,
        ok: false,
        error: "REVISION_CONFLICT",
        message: "These settings changed since the page read them. " +
          "The current values are below; try again.",
      },
    };
  }

  const changes = body.changes && typeof body.changes === "object" ? body.changes : {};
  const applied = [];
  const refused = [];
  const configWrites = {};
  const pending = [];

  for (const setting of UNIVERSE_SETTINGS) {
    if (!Object.prototype.hasOwnProperty.call(changes, setting.id)) continue;
    const before = current.settings.find((entry) => entry.id === setting.id);
    let value;
    try {
      value = coerceSettingValue(setting, changes[setting.id]);
    } catch (error) {
      refused.push({ id: setting.id, error: error.message });
      continue;
    }
    if (before && before.value === value) continue;

    if (setting.configKey && typeof setting.apply !== "function") {
      if (before && before.shadowed) {
        refused.push({
          id: setting.id,
          error: `${setting.label} is overridden by ${before.source}; remove that override before applying this setting.`,
        });
        continue;
      }
      configWrites[setting.configKey] = value;
      applied.push({
        id: setting.id,
        value,
        message: `${setting.label} set to ${value}.`,
      });
      continue;
    }

    try {
      const message = setting.apply(seams, value);
      if (message && typeof message.then === "function") {
        pending.push(message.then(
          (resolved) => applied.push({ id: setting.id, value, message: resolved }),
          (error) => refused.push({ id: setting.id, error: error.message }),
        ));
      } else {
        applied.push({ id: setting.id, value, message });
      }
    } catch (error) {
      refused.push({ id: setting.id, error: error.message });
    }
  }

  // One save for every config key that moved: saveConfig rewrites a whole
  // domain file from the current resolved values, so doing it per key would
  // write the file once per setting for no gain.
  if (Object.keys(configWrites).length > 0) {
    const domains = [...new Set(
      Object.keys(configWrites)
        .map((key) => findConfigDefinition(seams, key))
        .filter(Boolean)
        .map((definition) => definition.configFile),
    )];
    try {
      seams.config.saveConfig(configWrites, domains.length > 0 ? { domains } : {});
      invalidateUniverseCache();
    } catch (error) {
      const detail = Array.isArray(error && error.errors)
        ? error.errors.join(" ")
        : error.message;
      for (const key of Object.keys(configWrites)) {
        const setting = UNIVERSE_SETTINGS.find((entry) => entry.configKey === key);
        const index = applied.findIndex((entry) => setting && entry.id === setting.id);
        if (index >= 0) applied.splice(index, 1);
        refused.push({ id: setting ? setting.id : key, error: `Config write refused: ${detail}` });
      }
    }
  }

  // The fresh settings go in first and `ok` after it. readUniverseSettings
  // reports its own read as ok, which is not the same question as whether this
  // write landed -- spread last, it silently claimed every refusal succeeded.
  const reply = () => ({
    statusCode: 200,
    body: {
      ...readUniverseSettings(seams),
      ok: refused.length === 0,
      applied,
      refused,
    },
  });
  return pending.length ? Promise.all(pending).then(reply) : reply();
}

// ---- the player Monitor's market answer (b23 O6) ----
// Built from explicit field lists, not "the operator answer minus some fields", so a field added
// to the operator row later cannot reach the player page (O6 ruling condition 3).
const PLAYER_MARKET_ROW_FIELDS = Object.freeze(["side", "regionID", "systemID", "systemName", "security",
  "stationID", "stationName", "typeID", "typeName", "price", "volumeLeft", "volumeEntered"]);
const PLAYER_MARKET_ORDERS_FIELDS = Object.freeze(["running", "page", "pages", "next", "notes", "ageMs", "cacheMs"]);

function pickFields(source, fields) {
  const picked = {};
  for (const field of fields) picked[field] = source && source[field] !== undefined ? source[field] : null;
  return picked;
}

function playerMarketAnswer(answer = {}) {
  const orders = answer.orders || { running: false, notes: ["the order book could not be read"] };
  return {
    ok: answer.ok === true,
    serverTime: answer.serverTime || Date.now(),
    debug: false,
    orders: {
      ...pickFields(orders, PLAYER_MARKET_ORDERS_FIELDS),
      next: orders.next ? pickFields(orders.next, ["afterStationID", "afterTypeID"]) : null,
      notes: Array.isArray(orders.notes) ? orders.notes.map(String) : [],
      rows: (orders.rows || []).map((row) => pickFields(row, PLAYER_MARKET_ROW_FIELDS)),
    },
  };
}

// ---- the player Monitor's sandbox options (b23 O6) ----
//
// Exactly four settings, owner Q4 (14 Nov): training time, industry/science time, rat loot chance
// and new-player starting ISK, read and changed. Nothing about factions or AI pilots. Unlike
// /universe/settings this never reads the population (no status walk): every value is a config
// read. A value outside the allowed range is REFUSED, never clamped, so what the player typed is
// either what is saved or an error. The range is the config schema's own (minValue, maxValue,
// exclusiveMinValue, integer), read off the definition, with two exceptions: skill training's live
// control (skillQueueRuntime.setSkillTrainingSpeed) clamps to 0.01-1000, so the range offered
// here is that one -- a wider one would save a value other than the one typed; and industry and
// science time is 0.1-100 on the player page only (coordinator, 14 Nov). The schema is unchanged,
// so Debug and the config file can still set any value above 0.
// MON-F3: running jobs a failed re-time left on an older speed, per server: [{ speed, from, before }], one row per
// install-time window (filetime; from inclusive, before exclusive, null = open). Memory only, so it ends at a restart.
const staleJobSpeeds = new WeakMap();

// Re-times running industry jobs after a speed save and answers what happened in plain words. Each window is
// scaled from the speed its own jobs are on, so a retry never scales a job twice.
async function retimeRunningJobs(seams, old, value) {
  const control = seams.industryJobs;
  if (!control || typeof control.retimeInstalledIndustryJobs !== "function" || !(old > 0)) {
    return "Running jobs were not re-timed (this server cannot) and keep their end time.";
  }
  const pending = staleJobSpeeds.get(seams) || [];
  const now = BigInt(Date.now()) * 10_000n + 116_444_736_000_000_000n;
  const windows = [...pending, { speed: old, from: pending.length ? pending[pending.length - 1].before : null, before: null }];
  let count = 0;
  let failure = "";
  const after = [];
  for (const window of windows) {
    let result;
    try {
      const options = {};
      if (window.from !== null) options.startedFrom = window.from;
      if (window.before !== null) options.startedBefore = window.before;
      result = await control.retimeInstalledIndustryJobs(window.speed / value, options);
    } catch (error) {
      result = { success: false, errorMsg: error.message };
    }
    const done = Boolean(result && result.success === true);
    if (done) count += (result.data && result.data.changedJobIDs || []).length;
    else failure = String(result && result.errorMsg || "no answer");
    after.push({ speed: done ? value : window.speed, from: window.from, before: window.before === null ? now : window.before });
  }
  if (failure) staleJobSpeeds.set(seams, after);
  else staleJobSpeeds.delete(seams);
  const counted = count ? `${count} running jobs re-timed.` : "";
  return failure ? [counted, `Running jobs could not be re-timed (${failure}) and keep their end time. ` +
    "Save the speed again to retry; a server restart forgets the retry."].filter(Boolean).join(" ") : counted;
}

const PLAYER_SETTINGS = [
  {
    id: "skillTrainingSpeed",
    label: "Skill training speed",
    configKey: "skillTrainingSpeed",
    range: { minimum: 0.01, maximum: 1000, exclusiveMinimum: false, integer: false },
    fallback: 1,
    choices: [1, 2, 5, 10, 25, 50, 100],
    unit: "x",
    note: "How fast every character trains skills. Earned SP is kept. Relog if the client display stays stale.",
    // The live re-anchor path the operator Sandbox uses; a plain config write would leave running
    // queues on the old speed.
    apply: (seams, value) => UNIVERSE_SETTINGS.find((entry) => entry.id === "skillTrainingSpeed").apply(seams, value),
  },
  {
    id: "recruitmentRate",
    label: "Corporation recruitment rate",
    control: "slider",
    step: 0.5,
    configKey: "playerCorpRecruitmentRate",
    range: { minimum: 0.5, maximum: 10, exclusiveMinimum: false, integer: false },
    fallback: 1,
    choices: [0.5, 1, 2, 5, 10],
    unit: "x",
    note: "How fast NPC pilots apply to join player corporations. 1x is normal; 10x is ten times as many applications a day. Applies at once.",
    // Delegates read + apply to the UNIVERSE_SETTINGS recruitmentRate entry (no second implementation).
    read: (seams) => UNIVERSE_SETTINGS.find((entry) => entry.id === "recruitmentRate").read(seams),
    apply: (seams, value) => UNIVERSE_SETTINGS.find((entry) => entry.id === "recruitmentRate").apply(seams, value),
  },
  {
    id: "industryJobSpeedMultiplier",
    label: "Industry and science job speed",
    configKey: "industryJobSpeedMultiplier",
    range: { minimum: 0.1, maximum: 100, exclusiveMinimum: false, integer: false },
    fallback: 1,
    choices: [0.5, 1, 2, 5, 10],
    unit: "x",
    note: "Manufacturing, research, copying, invention and reactions. 2 = half the time. Jobs already running are re-timed: the time they have left changes by the same factor.",
    // #529 (owner, 16 Nov): save the speed, then scale the time running jobs have left by old/new.
    // A refused save re-times nothing. A server without the industry seam only saves.
    apply: async (seams, value) => {
      const old = readPlayerSettingValue(seams, PLAYER_SETTINGS.find((entry) => entry.id === "industryJobSpeedMultiplier"));
      const definition = findConfigDefinition(seams, "industryJobSpeedMultiplier");
      seams.config.saveConfig({ industryJobSpeedMultiplier: value }, definition ? { domains: [definition.configFile] } : {});
      const saved = `Industry and science job speed set to ${value.toLocaleString("en-US")}.`;
      return [saved, await retimeRunningJobs(seams, old, value)].filter(Boolean).join(" ");
    },
    // The same speed saved again is work while a re-time is still owed.
    owesWork: (seams) => staleJobSpeeds.has(seams),
  },
  {
    id: "sandboxRatLootChanceMultiplier",
    label: "Rat loot chance",
    configKey: "sandboxRatLootChanceMultiplier",
    fallback: 1,
    choices: [0.5, 1, 2, 3, 5],
    unit: "x",
    note: "Chance that a rat wreck (belt, site, mission) drops loot, capped at 100%. Wrecks made after the change.",
  },
  {
    id: "newCharacterStartingIsk",
    label: "New-player starting ISK",
    configKey: "newCharacterStartingIsk",
    fallback: 2_000_000,
    choices: [100_000, 2_000_000, 10_000_000, 100_000_000],
    unit: "ISK",
    note: "ISK a character created after the change starts with. Existing characters keep their wallet.",
  },
];

// The range a player may enter: the setting's own (training) or the schema definition's.
// `maximum: null` means the schema sets no upper limit.
function playerSettingRange(seams, setting) {
  if (setting.range) return setting.range;
  const definition = findConfigDefinition(seams, setting.configKey) || {};
  const number = (value) => (Number.isFinite(Number(value)) && value !== null && value !== "" ? Number(value) : null);
  return {
    minimum: number(definition.minValue),
    maximum: number(definition.maxValue),
    exclusiveMinimum: definition.exclusiveMinValue === true,
    integer: definition.integer === true,
  };
}

function readPlayerSettingValue(seams, setting) {
  if (typeof setting.read === "function") return setting.read(seams);
  const value = Number(seams.config[setting.configKey]);
  return Number.isFinite(value) ? value : setting.fallback;
}

function readPlayerSettings(seams) {
  const values = {};
  const settings = PLAYER_SETTINGS.map((setting) => {
    const value = readPlayerSettingValue(seams, setting);
    values[setting.id] = value;
    const source = describeSettingSource(seams, setting.configKey);
    const range = playerSettingRange(seams, setting);
    return {
      id: setting.id, label: setting.label, value, note: setting.note, unit: setting.unit,
      control: setting.control || null, step: setting.step ?? null,
      choices: setting.choices, minimum: range.minimum, maximum: range.maximum,
      exclusiveMinimum: range.exclusiveMinimum, integer: range.integer, allowed: describePlayerRange(range),
      // Whether the value can be changed here, and why not; which file or variable is not said.
      locked: source.shadowed === true,
    };
  });
  return { ok: true, serverTime: Date.now(), revision: universeSettingsRevision(values), settings };
}

function describePlayerRange(range) {
  const low = range.minimum === null ? null
    : (range.exclusiveMinimum ? "above " : "from ") + range.minimum.toLocaleString("en-US");
  const high = range.maximum === null ? null : "to " + range.maximum.toLocaleString("en-US");
  return [low, high].filter(Boolean).join(" ") || "any number";
}

function checkPlayerSettingValue(setting, range, raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw)) throw new Error(`${setting.label} takes a number.`);
  if (range.integer && !Number.isInteger(raw)) throw new Error(`${setting.label} takes a whole number.`);
  const tooLow = range.minimum !== null && (range.exclusiveMinimum ? raw <= range.minimum : raw < range.minimum);
  const tooHigh = range.maximum !== null && raw > range.maximum;
  if (tooLow || tooHigh) throw new Error(`${setting.label} must be ${describePlayerRange(range)}.`);
  return raw;
}

async function applyPlayerSettings(seams, body = {}) {
  const current = readPlayerSettings(seams);
  const expected = String(body.expectedRevision || "");
  if (!expected) return { statusCode: 400, body: { ...current, ok: false, error: "expectedRevision is required." } };
  if (expected !== current.revision) {
    return { statusCode: 409, body: { ...current, ok: false, error: "REVISION_CONFLICT",
      message: "These options changed since the page read them. The current values are below; try again." } };
  }
  const changes = body.changes && typeof body.changes === "object" ? body.changes : {};
  const applied = [];
  const refused = [];
  for (const key of Object.keys(changes)) {
    if (!PLAYER_SETTINGS.some((setting) => setting.id === key)) refused.push({ id: key, error: "Not a sandbox option." });
  }
  const configWrites = {};
  const writeIDs = [];
  for (const setting of PLAYER_SETTINGS) {
    if (!Object.prototype.hasOwnProperty.call(changes, setting.id)) continue;
    let value;
    try {
      value = checkPlayerSettingValue(setting, playerSettingRange(seams, setting), changes[setting.id]);
    } catch (error) {
      refused.push({ id: setting.id, error: error.message });
      continue;
    }
    const before = current.settings.find((entry) => entry.id === setting.id);
    if (before.value === value && !(setting.owesWork && setting.owesWork(seams))) continue;
    if (before.locked) {
      refused.push({ id: setting.id, error: `${setting.label} is fixed by the server's start-up settings and cannot be changed here.` });
      continue;
    }
    if (typeof setting.apply === "function") {
      try {
        applied.push({ id: setting.id, value, message: await setting.apply(seams, value) });
      } catch (error) {
        refused.push({ id: setting.id, error: error.message });
      }
      continue;
    }
    configWrites[setting.configKey] = value;
    writeIDs.push({ id: setting.id, value, message: `${setting.label} set to ${value.toLocaleString("en-US")}.` });
  }
  if (writeIDs.length) {
    const domains = [...new Set(Object.keys(configWrites)
      .map((key) => findConfigDefinition(seams, key)).filter(Boolean).map((definition) => definition.configFile))];
    try {
      seams.config.saveConfig(configWrites, domains.length ? { domains } : {});
      applied.push(...writeIDs);
    } catch (error) {
      const detail = Array.isArray(error && error.errors) ? error.errors.join(" ") : error.message;
      for (const entry of writeIDs) refused.push({ id: entry.id, error: `Not saved: ${detail}` });
    }
  }
  return { statusCode: 200, body: { ...readPlayerSettings(seams), ok: refused.length === 0, applied, refused } };
}

// LU JOB M5c (21 Nov 2026, R14 FINAL 10k read: luMonitor.route:/universe 105-125 ms 12x, of which universeRead:status ~90 ms): the
// panel's GET /universe (options.offRequest) no longer reads the status inside its request once the window has passed. While the
// kept status is of this seam set and world and younger than UNIVERSE_STATUS_STALE_MAX_MS it is served (the answer's statusAgeMs says
// how old) and ONE fresh read runs as its own task right after (options.schedule, default setImmediate), stored as if read at the
// request's time; so the status walk and the answer's build + send are two holds of the thread, not one. No kept status, another
// world or one older than the cap: read at once, as before. Every other reader keeps the plain window rule.
const UNIVERSE_STATUS_STALE_MAX_MS = 120_000;
let universeCacheSeams = null;
let universeCacheWorld = null;
let universeStatusRefresh = null;

function readUniverseStatus(seams, nowMs = Date.now(), options = {}) {

  if (!seams.livingUniverse || typeof seams.livingUniverse.getStatus !== "function") return null;
  if (universeCache && withinCacheWindow(nowMs, universeCachedAtMs, statusCacheMs(seams))) return universeCache;
  const world = pilotsWorldSerial(seams);
  if (options.offRequest === true && universeCache && universeCacheSeams === seams && universeCacheWorld === world &&
      nowMs >= universeCachedAtMs && nowMs - universeCachedAtMs < UNIVERSE_STATUS_STALE_MAX_MS) {
    if (!universeStatusRefresh) refreshUniverseStatus(seams, nowMs, world, options.schedule || setImmediate);
    return universeCache;
  }
  universeCache = seams.livingUniverse.getStatus(nowMs);
  universeCachedAtMs = nowMs;
  universeCacheSeams = seams;
  universeCacheWorld = world;
  return universeCache;
}

// One at a time. Stored only if the settings epoch and the world are still the ones it was asked in; a failed read keeps the kept
// status (the next read past the window asks again; past the cap the request reads at once).
function refreshUniverseStatus(seams, nowMs, world, schedule) {
  const refresh = { epoch: pilotActivityEpoch, world };
  universeStatusRefresh = refresh;
  schedule(() => {
    try {
      if (universeStatusRefresh !== refresh || refresh.epoch !== pilotActivityEpoch || pilotsWorldSerial(seams) !== world) return;
      const status = seams.livingUniverse.getStatus(nowMs);
      universeCache = status;
      universeCachedAtMs = nowMs;
      universeCacheSeams = seams;
      universeCacheWorld = world;
    } catch (_error) {
      // Kept status stays; see above.
    } finally {
      if (universeStatusRefresh === refresh) universeStatusRefresh = null;
    }
  });
}

// The drift check (b22 A1b): the status walk done two ways, the incremental one
// the panel is served and the full one, with the figures that differ. At most
// once per UNIVERSE_VERIFY_MIN_MS; inside the window the last result is returned
// with `rateLimited: true` instead of walking again.
const UNIVERSE_VERIFY_MIN_MS = 10 * 60 * 1000;
let universeVerifyResult = null;
let universeVerifyAtMs = -Infinity;

function runUniverseVerify(seams, nowMs = Date.now()) {
  if (!seams.livingUniverse || typeof seams.livingUniverse.verifyStatus !== "function") {
    return { ok: false, reason: "This runtime has no verifyStatus." };
  }
  if (universeVerifyResult && nowMs - universeVerifyAtMs < UNIVERSE_VERIFY_MIN_MS) {
    return {
      ...universeVerifyResult,
      rateLimited: true,
      nextAllowedInMs: Math.max(0, UNIVERSE_VERIFY_MIN_MS - (nowMs - universeVerifyAtMs)),
    };
  }
  try {
    universeVerifyResult = { ok: true, ...seams.livingUniverse.verifyStatus(nowMs) };
  } catch (error) {
    return { ok: false, reason: String(error && error.message || error) };
  }
  universeVerifyAtMs = nowMs;
  return { ...universeVerifyResult, rateLimited: false };
}

// The last population resize (a shrink or grow at a server start) from the universe status, for the Sandbox pilot-count card. The status
// is the cached light one (no new walk); a runtime without a resize record, or without a status, gives null.
function lastResizeOf(seams, nowMs = Date.now()) {
  try {
    const status = readUniverseLightStatus(seams, nowMs);
    const resize = status && status.populationAllocation && status.populationAllocation.migration && status.populationAllocation.migration.resize;
    return resize && typeof resize === "object" ? resize : null;
  } catch (_error) {
    return null;
  }
}

function readUniverseLightStatus(seams, nowMs = Date.now()) {
  if (!seams.livingUniverse || typeof seams.livingUniverse.getStatus !== "function") return null;
  const windowMs = statusCacheMs(seams);
  if (universeCache && withinCacheWindow(nowMs, universeCachedAtMs, windowMs)) return universeCache;
  if (universeLightCache && withinCacheWindow(nowMs, universeLightCachedAtMs, windowMs)) return universeLightCache;
  // LU T3b: a light copy the runtime built for another reader (the 10 s performance capture) in
  // this window serves too, so the Monitor and the capture share one census walk.
  universeLightCache = seams.livingUniverse.getStatus(nowMs, { roleWork: false, maxAgeMs: windowMs });
  // A shared copy is as old as its statusAgeMs, not new: its window runs from when it was built.
  universeLightCachedAtMs = nowMs - (Number(universeLightCache && universeLightCache.statusAgeMs) || 0);
  return universeLightCache;
}

// How many routes and destinations the payload carries. The network is around
// fifty routes and the busy ones are the answer; shipping the whole tail would
// be a longer page nobody scrolls and a bigger poll every two seconds.
const ROUTE_ROWS = 20;
const DESTINATION_ROWS = 12;

/**
 * The route network, named.
 *
 * The runtime counts; this names. Routes and destinations come back as system
 * IDs because the runtime has no SDE dependency, and a page showing 30000142
 * instead of Jita is a page nobody can read, so the resolution happens on this
 * side where `describeSystem` already lives.
 *
 * Cached on the same five-second window as the status walk and invalidated by
 * the same settings writes, because a population resize rebuilds every flight
 * and the traffic behind these numbers with it.
 */
function collectRoutes(seams, nowMs = Date.now()) {
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  if (!inspect || typeof inspect.summarizeRoutes !== "function") return null;
  if (routesCache && withinCacheWindow(nowMs, routesCachedAtMs, statusCacheMs(seams))) return routesCache;

  let summary;
  try {
    summary = inspect.summarizeRoutes(nowMs);
  } catch (error) {
    // A route table that cannot be read costs the tab one strip, not the tab.
    return { available: false, reason: `The route network failed to report: ${error.message}` };
  }
  if (!summary) return null;

  const nameOf = (systemID) => describeSystem(seams, toPositiveInt(systemID, 0));
  const traffic = (summary.traffic || []).slice(0, ROUTE_ROWS).map((route) => {
    const systemIDs = route.systemIDs || [];
    const from = nameOf(systemIDs[0]);
    const to = nameOf(systemIDs[systemIDs.length - 1]);
    return {
      routeID: route.routeID,
      kind: route.kind,
      routeClass: route.routeClass,
      riskBand: route.riskBand,
      jumps: route.jumps,
      flights: route.flights,
      pilots: route.pilots,
      materialized: route.materialized,
      docked: route.docked,
      fromSystemID: toPositiveInt(systemIDs[0], 0),
      fromSystemName: from.systemName,
      toSystemID: toPositiveInt(systemIDs[systemIDs.length - 1], 0),
      toSystemName: to.systemName,
      // A mining route is one system, so naming both ends would print it twice.
      endpointsDiffer: toPositiveInt(systemIDs[0], 0) !==
        toPositiveInt(systemIDs[systemIDs.length - 1], 0),
    };
  });

  routesCache = {
    available: true,
    generatedAtMs: summary.generatedAtMs,
    topology: summary.topology,
    traffic,
    routesShown: traffic.length,
    routesTotal: (summary.traffic || []).length,
    destinations: (summary.destinations || []).slice(0, DESTINATION_ROWS).map((entry) => ({
      ...entry,
      ...nameOf(entry.systemID),
    })),
    destinationsTotal: (summary.destinations || []).length,
    flightsOnRoutes: summary.flightsOnRoutes,
    pilotsOnRoutes: summary.pilotsOnRoutes,
    unrouted: summary.unrouted,
  };
  routesCachedAtMs = nowMs;
  return routesCache;
}

// The three counts a player would ask for, out of resolveActorPresence's four
// states. "Between systems" is deliberately not among them: dhaginator's
// companion had it because a pilot in his sidecar carries no system while it
// crosses, and ours does -- a flight in virtual_crossing is still in the system
// it left. The split that has no equivalent anywhere in the game client is
// physical against virtual, so that is the one this reports instead.
function summarizePresence(status) {
  const censusPresence = status && status.populationCensus && status.populationCensus.actual &&
    status.populationCensus.actual.presence;
  if (censusPresence && typeof censusPresence === "object") {
    return {
      inSpace: toPositiveInt(censusPresence.inSpace, 0),
      physical: toPositiveInt(censusPresence.physical, 0),
      virtual: toPositiveInt(censusPresence.virtual, 0),
      docked: toPositiveInt(censusPresence.docked, 0),
      unassigned: toPositiveInt(censusPresence.unassigned, 0),
    };
  }
  const presence = (status && status.pilotPresence) || {};
  const physical = toPositiveInt(presence.in_space_materialized, 0);
  const virtual = toPositiveInt(presence.in_space_virtual, 0);
  return {
    inSpace: physical + virtual,
    physical,
    virtual,
    docked: toPositiveInt(presence.docked_offline, 0),
    // An actor whose flight has gone: replacement pending, or a plan rebuilt
    // under it. Normally a handful; a large number is worth noticing.
    unassigned: toPositiveInt(presence.offline, 0),
  };
}

function summarizeEconomyStatus(status) {
  if (!status || status.enabled !== true) {
    return { running: false, reason: "the living economy is off -- set xeve.livingEconomyEnabled" };
  }
  const industry = status.industry || {};
  const manufacturerCoverage = industry.workforce && industry.workforce.careerCoverage;
  const refinery = status.oreReprocessing || {};
  // Sent only when there is something to show.
  const heldWork = Object.fromEntries(Object.entries({
    refineryRunsSetAside: refinery.byStatus && refinery.byStatus.adjustment_conflict,
    refineryRunsWaiting: refinery.oreTakenWaiting,
    factoryJobsSetAside: industry.statuses && industry.statuses.adjustment_conflict,
  }).filter(([, count]) => toPositiveInt(count, 0) > 0));
  return {
    running: true,
    stations: toPositiveInt(status.stations, 0),
    goods: toPositiveInt(status.goods, 0),
    routes: toPositiveInt(status.routes, 0),
    activeJobs: toPositiveInt(status.activeJobs, 0),
    pendingMiningDeposits: toPositiveInt(status.pendingMiningDeposits, 0),
    heldMiningDeposits: toPositiveInt(status.heldMiningDeposits, 0),
    ...heldWork,
    stockRows: toPositiveInt(status.stockRows, 0),
    lastPulseAtMs: toPositiveInt(status.lastPulseAtMs, 0),
    lastPulseError: status.lastPulseError || null,
    stageFailures: status.stageFailures || {},
    industryJobs: toPositiveInt(industry.activeJobs, 0),
    manufacturerCapacity: manufacturerCoverage && typeof manufacturerCoverage === "object"
      ? {
          required: toPositiveInt(manufacturerCoverage.required, 0),
          filled: toPositiveInt(manufacturerCoverage.filled, 0),
          complete: manufacturerCoverage.complete === true,
          allocatedManufacturerIdentities: toPositiveInt(
            manufacturerCoverage.allocatedManufacturerIdentities,
            0,
          ),
          intrinsicallyCapableManufacturers: toPositiveInt(
            manufacturerCoverage.intrinsicallyCapableManufacturers,
            0,
          ),
          intrinsicManufacturingCapableManufacturers: toPositiveInt(
            manufacturerCoverage.intrinsicManufacturingCapableManufacturers,
            0,
          ),
          intrinsicResearchCapableManufacturers: toPositiveInt(
            manufacturerCoverage.intrinsicResearchCapableManufacturers,
            0,
          ),
          manufacturersWithUsableIndustryWork: toPositiveInt(
            manufacturerCoverage.manufacturersWithUsableIndustryWork,
            0,
          ),
          workOperationalManufacturers: toPositiveInt(
            manufacturerCoverage.workOperationalManufacturers,
            0,
          ),
          workStatus: manufacturerCoverage.workStatus || "unknown",
          workAvailabilityBlockers: Array.isArray(manufacturerCoverage.workAvailabilityBlockers)
            ? [...manufacturerCoverage.workAvailabilityBlockers]
            : [],
          countingRule: "unique authoritative Manufacturer identity; intrinsic manufacturing and research capacity are separate from facility-backed work availability",
          cells: (manufacturerCoverage.cells || []).map(cell => ({
            factionID: toPositiveInt(cell.factionID, 0),
            targetPilots: toPositiveInt(cell.targetPilots, 0),
            allocatedManufacturerIdentities: toPositiveInt(
              cell.allocatedManufacturerIdentities || cell.allocatedPilots,
              0,
            ),
            intrinsicallyCapable: toPositiveInt(
              cell.intrinsicallyCapable || cell.intrinsicallyCapablePilots ||
                cell.intrinsicallyCapableManufacturerIdentities,
              0,
            ),
            intrinsicManufacturingCapable: toPositiveInt(
              cell.intrinsicManufacturingPilots || cell.intrinsicManufacturingCapable,
              0,
            ),
            researchCapable: toPositiveInt(cell.intrinsicResearchPilots || cell.researchCapable, 0),
            usableIndustryWork: toPositiveInt(
              cell.manufacturersWithUsableIndustryWork || cell.usableIndustryWorkPilots ||
                cell.usableIndustryWork,
              0,
            ),
            workOperational: toPositiveInt(
              cell.workOperationalPilots || cell.workOperational,
              0,
            ),
            // `pilots` and `productionSlots` remain compatibility aliases for
            // existing Monitor consumers; `pilots` now means intrinsic
            // manufacturing capability.
            pilots: toPositiveInt(cell.pilots, 0),
            productionSlots: toPositiveInt(cell.productionSlots, 0),
            researchSlots: toPositiveInt(cell.researchSlots, 0),
            workStatus: cell.workStatus || "unknown",
            workAvailabilityBlockers: cell.workAvailabilityBlockers || {},
          })),
        }
      : null,
    // The market is a separate Rust daemon, so "is it seeded" is the closest
    // this side can honestly get to "is the market up".
    marketBatches: status.marketBatches || null,
    factionMarkets: status.factionMarkets || null,
  };
}

function summarizeEconomy(seams) {
  if (!seams.livingEconomy || typeof seams.livingEconomy.getStatus !== "function") {
    return { running: false, reason: "no living economy module in this tree" };
  }
  let status;
  try {
    status = seams.livingEconomy.getStatus();
  } catch (error) {
    return { running: false, reason: `the living economy failed to report: ${error.message}` };
  }
  return summarizeEconomyStatus(status);
}

// Market lane C: a trade-war campaign's top movers arrive as type IDs plus units -- the economy
// projection has no item registry, and the Monitor is where names live. Named here the same way the
// market rows are, only for the handful of rows the card draws.
function nameTradeWarMovers(economy, seams) {
  const wars = economy && economy.factionMarkets && economy.factionMarkets.tradeWars;
  if (!Array.isArray(wars)) return economy;
  for (const war of wars) {
    if (!war || !Array.isArray(war.topMovers)) continue;
    war.topMovers = war.topMovers.map(row => ({
      ...row,
      typeName: describeType(seams, row.typeID).typeName,
    }));
  }
  return economy;
}

function summarizePopulationAllocation(status) {
  const allocation = status && status.populationAllocation;
  if (!allocation || typeof allocation !== "object") return null;
  const coverage = allocation.coverage && typeof allocation.coverage === "object"
    ? allocation.coverage : {};
  const migration = allocation.migration && typeof allocation.migration === "object"
    ? allocation.migration : {};
  const census = status && status.populationCensus && typeof status.populationCensus === "object"
    ? status.populationCensus : null;
  const censusMigration = census && census.migration && typeof census.migration === "object"
    ? census.migration : null;
  const migrationView = censusMigration || migration;
  const censusCells = census && Array.isArray(census.roleCells) ? census.roleCells : null;
  const actualRoleCellsFilled = censusCells
    ? censusCells.filter(cell => toPositiveInt(cell.actualPeople || cell.actualActors, 0) >=
      toPositiveInt(cell.targetActors, 0)).length
    : null;
  const legallyBasedCells = censusCells
    ? censusCells.filter(cell => cell.legallyBased === true).length
    : null;
  const censusFindings = censusCells
    ? censusCells.filter(cell => cell.shortfall > 0 || cell.operational !== true)
    : [];
  return {
    allocationPolicyRevision: toPositiveInt(allocation.allocationPolicyRevision, 0),
    coveragePolicyApplied: allocation.coveragePolicyApplied === true,
    target: toPositiveInt(coverage.target || status.populationTarget, 0),
    complete: censusCells
      ? actualRoleCellsFilled === censusCells.length && migrationView.pending !== true
      : coverage.complete === true,
    roleCoverage: censusCells
      ? {
          required: censusCells.length,
          filled: actualRoleCellsFilled,
          legal: legallyBasedCells,
        }
      : coverage.roleCoverage || { required: 0, filled: 0 },
    legalRoleCoverage: censusCells
      ? { required: censusCells.length, filled: legallyBasedCells }
      : coverage.roleCoverage || { required: 0, filled: 0 },
    roleCells: (censusCells || coverage.roleCells || []).map(cell => ({
      factionID: toPositiveInt(cell.factionID, 0),
      factionName: String(cell.factionName || cell.factionID || "unknown"),
      role: String(cell.role || "unknown"),
      corporationID: toPositiveInt(cell.corporationID, 0),
      corporationName: String(cell.corporationName || cell.corporationID || "unknown"),
      operatingFamily: String(cell.operatingFamily || ""),
      targetActors: toPositiveInt(cell.targetActors, 0),
      actualActors: toPositiveInt(cell.actualPeople || cell.actualActors, 0),
      actualPeople: toPositiveInt(cell.actualPeople || cell.actualActors, 0),
      shortfall: toPositiveInt(cell.shortfall, 0),
      fallbackActors: toPositiveInt(cell.fallbackActors, 0),
      fallbackReasons: cell.fallbackReasons && typeof cell.fallbackReasons === "object"
        ? cell.fallbackReasons : {},
      policyReason: String(cell.policyReason || ""),
      allocated: cell.allocated === true,
      allocatedActors: toPositiveInt(cell.allocatedActors || cell.actualPeople || cell.actualActors, 0),
      legallyBased: cell.legallyBased === true,
      legallyBasedActors: toPositiveInt(cell.legallyBasedActors, 0),
      capable: cell.capable === true,
      capableActors: toPositiveInt(cell.capableActors, 0),
      usable: cell.usable === true,
      usableActors: toPositiveInt(cell.usableActors, 0),
      operational: cell.operational === true,
      operationalActors: toPositiveInt(cell.operationalActors, 0),
      idleReadyActors: toPositiveInt(cell.idleReadyActors, 0),
      activeActors: toPositiveInt(cell.activeActors, 0),
      workBlockedActors: toPositiveInt(cell.workBlockedActors, 0),
      unknownActors: toPositiveInt(cell.unknownActors, 0),
      workBlockers: cell.workBlockers && typeof cell.workBlockers === "object"
        ? cell.workBlockers : {},
      operationalStatus: String(cell.operationalStatus || "unknown"),
      operationalReason: String(cell.operationalReason || ""),
      blocked: cell.blocked === true,
      migrationPending: cell.migrationPending === true,
      filled: cell.filled === true || (
        toPositiveInt(cell.actualPeople || cell.actualActors, 0) >=
        toPositiveInt(cell.targetActors, 0)
      ),
    })),
    findings: (censusCells ? censusFindings : (coverage.missing || [])).slice(0, 100).map(item => ({
      flightID: String(item.flightID || ""),
      factionName: String(item.factionName || item.factionID || ""),
      role: String(item.role || ""),
      reason: String(item.reason || item.operationalReason ||
        (item.shortfall > 0 ? "Faction/role target is not met by authoritative people" :
          "coverage finding")),
    })),
    findingsTotal: censusCells ? censusFindings.length
      : (Array.isArray(coverage.missing) ? coverage.missing.length : 0),
    migration: {
      status: String(migrationView.status || "complete"),
      pending: migrationView.pending === true,
      allocationPolicyRevision: toPositiveInt(migrationView.allocationPolicyRevision, 0),
      pendingFlights: Array.isArray(migrationView.pendingFlightKeys)
        ? migrationView.pendingFlightKeys.length : 0,
      pendingFlightKeys: (migrationView.pendingFlightKeys || []).slice(0, 50),
      // #599: planned flights held for ceiling room while drifted flights keep their pilots (not pending work).
      ceilingHeldFlights: Array.isArray(migrationView.ceilingHeldFlightKeys)
        ? migrationView.ceilingHeldFlightKeys.length : 0,
      ceilingHeldFlightKeys: (migrationView.ceilingHeldFlightKeys || []).slice(0, 50),
      grandfatheredBusyFlights: Array.isArray(migrationView.grandfatheredBusyFlightIDs)
        ? migrationView.grandfatheredBusyFlightIDs.length : 0,
      grandfatheredBusyFlightIDs: (migrationView.grandfatheredBusyFlightIDs || []).slice(0, 50),
      pendingRetirementCount: toPositiveInt(migrationView.pendingRetirementCount, 0),
      pendingRetirementFlights: (migrationView.pendingRetirementFlights || []).slice(0, 50).map(row => ({
        flightID: String(row.flightID || ""),
        blockers: Array.isArray(row.blockers) ? row.blockers.map(String) : [],
        stage: String(row.stage || "retirement_pending"),
      })),
      // Retirements that hold the batch (and so replacement and growth), oldest first.
      stuckRetirements: (migrationView.stuckRetirements || []).slice(0, 20).map(row => ({
        operationID: String(row.operationID || ""),
        flightID: String(row.flightID || ""),
        state: String(row.state || ""),
        blockers: Array.isArray(row.blockers) ? row.blockers.map(String) : [],
        ageMs: toPositiveInt(row.ageMs, 0),
      })),
      oldestStuckRetirementAgeMs: toPositiveInt(migrationView.oldestStuckRetirementAgeMs, 0),
      pendingStockReturns: toPositiveInt(
        migrationView.pendingStockReturns,
        toPositiveInt(allocation.pendingStockReturns, 0),
      ),
      pendingManufacturerRows: (migrationView.pendingManufacturerRows || []).slice(0, 50),
      blockerReasons: (migrationView.blockerReasons || []).slice(0, 100),
      malformedFormationCount: toPositiveInt(migrationView.malformedFormationCount, 0),
      lastReconciledAtMs: toPositiveInt(migrationView.lastReconciledAtMs, 0),
    },
    census,
    targetBlocks: census && census.target ? census.target.blocks : coverage.blocks || null,
    targetRoles: census && census.target ? census.target.roles : coverage.roleTargets || null,
    factionTargets: census && census.target ? census.target.factions : coverage.factionTargets || null,
    actual: census ? census.actual : null,
    manufacturer: census ? census.manufacturer : null,
    formations: census ? census.formations : null,
    status: census ? census.status : null,
    censusMigration,
    corporations: census ? {
      target: census.target && census.target.corporations || {},
      actual: census.actual && census.actual.corporations || {},
    } : null,
  };
}

function summarizeModules(seams, nowMs) {
  if (!seams.moduleHost || typeof seams.moduleHost.getDefaultLivingModuleHost !== "function") {
    return { available: false, moduleCount: 0, enabledCount: 0 };
  }
  try {
    // details:false (LU JOB M): this list reads only the host's own fields, never a module's
    // `detail`; asking for the details ran four uncached census walks per /universe read.
    const status = seams.moduleHost.getDefaultLivingModuleHost().getStatus(nowMs, { details: false });
    return {
      available: true,
      moduleCount: toPositiveInt(status.moduleCount, 0),
      enabledCount: toPositiveInt(status.enabledCount, 0),
      modules: (status.modules || []).map((module) => ({
        id: module.id,
        enabled: module.enabled === true,
        gateKey: module.gateKey,
        sinceLastTickMs: module.sinceLastTickMs,
        // The host's own counters, read as they stand (the perf gate reads them from here).
        passes: toFiniteNumber(module.metrics && module.metrics.passes, 0),
        totalDurationMs: toFiniteNumber(module.metrics && module.metrics.totalDurationMs, 0),
        lastDurationMs: toFiniteNumber(module.metrics && module.metrics.lastDurationMs, 0),
        awaitingProducerPasses: toFiniteNumber(module.metrics && module.metrics.awaitingProducerPasses, 0),
        deferredPasses: toFiniteNumber(module.metrics && module.metrics.deferredPasses, 0),
        maxDeferralMs: toFiniteNumber(module.metrics && module.metrics.maxDeferralMs, 0),
      })),
    };
  } catch (error) {
    return { available: false, moduleCount: 0, enabledCount: 0, reason: error.message };
  }
}

/**
 * What this process is costing. The only card on the tab that is about the
 * server rather than the world, and the only one with no game store fallback
 * at all.
 */
function summarizeProcess() {
  const memory = process.memoryUsage();
  return {
    pid: process.pid,
    uptimeMs: Math.trunc(process.uptime() * 1000),
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    heapTotalBytes: memory.heapTotal,
    externalBytes: memory.external,
    nodeVersion: process.version,
  };
}

// The full retirement list, on demand. The universe status carries only counts
// and the 20 oldest stuck retirements (b22 A1b); this is where the rest is read.
function collectRetirements(seams, nowMs = Date.now()) {
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  if (!inspect || typeof inspect.listRetirements !== "function") {
    return { ok: true, running: false, serverTime: nowMs, retirements: [], count: 0 };
  }
  const retirements = inspect.listRetirements() || [];
  return { ok: true, running: true, serverTime: nowMs, count: retirements.length, retirements };
}

// b26: "Incursion systems avoided: n, flights rerouted: n, flights waiting: n". Counts are answers
// since the server started (a detour, a refused trip or mining pick, a hold at a gate), not flights
// waiting right now. null when the service is absent or not started.
function summarizeIncursionAvoid(seams) {
  const avoid = seams.incursionAvoid && typeof seams.incursionAvoid.shared === "function"
    ? seams.incursionAvoid.shared() : null;
  if (!avoid) return null;
  const stats = avoid.stats();
  const map = seams.dangerMap && typeof seams.dangerMap.shared === "function" ? seams.dangerMap.shared().stats() : {};
  return {
    systems: stats.systems,
    incursions: stats.incursions,
    rerouted: Number(map.blockedDetours) || 0,
    waiting: (Number(map.blockedRefusals) || 0) + (Number(map.blockedMineWaits) || 0) + (Number(map.blockedHolds) || 0),
  };
}

// The three fields the Server tab's 'LU is NOT SAVING' line shows, copied by name (b29, DS7's
// status.persistence.notSaving); anything else that object grows stays on the server.
function notSavingOf(notSaving) {
  if (!notSaving || typeof notSaving !== "object") return null;
  return { sinceMs: Number(notSaving.sinceMs) || 0, failedSaves: Number(notSaving.failedSaves) || 0,
    lastError: notSaving.lastError == null ? null : String(notSaving.lastError).slice(0, 200) };
}

function collectUniverse(seams, nowMs = Date.now(), options = {}) {
  if (!seams.livingUniverse || typeof seams.livingUniverse.getStatus !== "function") {
    return {
      ok: true,
      running: false,
      serverTime: nowMs,
      reason: "This tree has no Living Universe runtime, so there is no ambient population to report.",
      process: summarizeProcess(),
    };
  }

  let status;
  try {
    status = readUniverseStatus(seams, nowMs, options);
  } catch (error) {
    return {
      ok: true,
      running: false,
      serverTime: nowMs,
      reason: `Living Universe failed to report: ${error.message}`,
      process: summarizeProcess(),
    };
  }

  if (!status || status.enabled !== true) {
    return {
      ok: true,
      running: false,
      serverTime: nowMs,
      reason: "Living Universe is off in this tree -- set xeve.livingUniverseEnabled to run it. " +
        "The Local space tab still reads whatever population was last written to the game store.",
      process: summarizeProcess(),
    };
  }

  const conflict = status.conflict || {};
  const roaming = conflict.roaming || {};
  return {
    ok: true,
    running: true,
    serverTime: nowMs,
    // How old the copy of getStatus() this answer was built from is. Zero on a
    // cache miss; up to the status window (30-60 s) otherwise.
    statusAgeMs: Math.max(0, nowMs - universeCachedAtMs),
    statusCacheMs: statusCacheMs(seams),
    // Present only while some pilots' work status is still being evaluated (the
    // first reads after a restart): the panel labels it so "unknown" never reads as idle.
    ...(() => {
      const memo = status.populationCensus && status.populationCensus.work && status.populationCensus.work.statusMemo;
      const pending = memo ? toPositiveInt(memo.pending, 0) : 0;
      return pending > 0 ? { workEvaluation: { pending, total: toPositiveInt(status.actorCount, 0) } } : {};
    })(),
    population: {
      target: toPositiveInt(status.populationTarget, 0),
      actors: toPositiveInt(status.actorCount, 0),
      ...(status.populationCensus && typeof status.populationCensus === "object"
        ? {
            actualUniquePeople: toPositiveInt(
              status.populationCensus.actualUniquePeople,
              status.actorCount,
            ),
            actorRows: toPositiveInt(status.actorRowCount, status.actorCount),
          }
        : {}),
      flights: toPositiveInt(status.flightCount, 0),
      // b28 solo split: solo share now against the target, per role and faction (counters only).
      soloSplit: status.soloSplit || null,
      materializedShips: toPositiveInt(status.materializedShips, 0),
      physicalBudget: status.physicalBudget || null,
      presence: summarizePresence(status),
      roles: status.roles || {},
      phases: status.phases || {},
      factions: status.factions || {},
      allocation: summarizePopulationAllocation(status),
      systemsWithPilots: Object.keys(status.systems || {}).length,
      localPilotCount: toPositiveInt(status.localPilotCount, 0),
    },
    conflict: {
      roamingEnabled: roaming.enabled === true,
      roamingGroups: toPositiveInt(roaming.groups, 0),
      activeCamps: toPositiveInt(roaming.activeCamps, 0),
      groupLimit: toPositiveInt(roaming.groupLimit, 0),
      campLimit: toPositiveInt(roaming.campLimit, 0),
      enabled: conflict.enabled === true,
      // `active` is the count; `activeEncounters` beside it is the array of
      // records themselves, which does not belong on a card and would coerce
      // to a silent zero if it were mistaken for the count.
      encounters: toPositiveInt(conflict.active, 0),
      pendingEvidence: toPositiveInt(conflict.pendingEvidence, 0),
      nextEncounterInSeconds: toPositiveInt(conflict.nextEncounterInSeconds, 0),
      hostility: status.hostility || null,
      campaigns: status.campaigns || [],
    },
    replacement: {
      holds: toPositiveInt(status.replacementHolds && status.replacementHolds.activeFlights, 0),
      coverage: status.replacementCoverage || null,
    },
    // getStatusRuntimeInputs already collected economy as part of the cached
    // operation. Reuse that object so a poll does not walk the whole industry
    // state a second time. The fallback keeps old test seams and trees without
    // the enriched runtime status readable.
    economy: nameTradeWarMovers(status && status.economy && typeof status.economy === "object"
      ? summarizeEconomyStatus(status.economy)
      : summarizeEconomy(seams), seams),
    modules: summarizeModules(seams, nowMs),
    // Where the cluster is going, which `getStatus` has no opinion about: it
    // counts pilots by role and phase, and the route a flight is flying lives
    // on the flight.
    routes: collectRoutes(seams, nowMs),
    metrics: status.metrics || {},
    incursionAvoid: summarizeIncursionAvoid(seams),
    luMissions: (typeof seams.luMissions?.shared === "function" && seams.luMissions.shared()?.stats()) || null,
    offGridAcceleration: status.offGridAcceleration || null,
    // b29 save health (DS7). Only the not-saving flag goes to the page, never the rest of status.persistence
    // (batch and write stats, store status) on every poll: null while saves land, or { sinceMs, failedSaves,
    // lastError }. An older server without it: persistence null.
    // Plus the two since-boot save counters (coord NOTSAVING RULING v1), when the server has them.
    persistence: status.persistence && typeof status.persistence === "object" ? {
      notSaving: notSavingOf(status.persistence.notSaving),
      ...(Number.isFinite(status.persistence.failedSaves) ? { failedSaves: status.persistence.failedSaves } : {}),
      ...(Number.isFinite(status.persistence.rolledBackSaves) ? { rolledBackSaves: status.persistence.rolledBackSaves } : {}),
    } : null,
    process: summarizeProcess(),
  };
}

// ---------- Industry ----------
// The gather-to-build chain, corporation by corporation: what its miners
// brought in, what it holds at its HQ, what it has finished, what it is
// building right now, and what it is still short of for its own pilots.
//
// Three seams, joined here because no one of them can answer on its own. The
// living economy owns the stock, the jobs and the ore deposits, and knows the
// corporation that owns each station. The living universe owns the pilots, so
// it is the only place that can say which pilot flew a deposit in and which
// corporation is short of hulls. The corporation table owns the registered
// headquarters, which is a fact about the corporation rather than an inference
// from where its stations are.

const INDUSTRY_TAB_SEAM_REASON =
  "This tree has no Living Universe economy runtime, so there is no industry to report.";

function unavailableIndustryFactions(state = "unavailable") {
  try {
    return engine.livingEconomyInspector.canonicalIndustryFactions().map(row => ({ ...row, state }));
  } catch (_error) {
    // The bridge remains loadable without the optional LU graph. These IDs are
    // the same authored order as ACTIVE_FACTION_IDS; ORE is deliberately absent.
    return [
      [500001, "Caldari State"], [500002, "Minmatar Republic"],
      [500003, "Amarr Empire"], [500004, "Gallente Federation"],
      [500010, "Guristas Pirates"], [500011, "Angel Cartel"],
      [500012, "Blood Raider Covenant"], [500019, "Sansha's Nation"],
      [500020, "Serpentis"],
    ].map(([factionID, factionName]) => ({ factionID, factionName, state }));
  }
}

// The economy owns the expensive one-entry world index. This bridge owns only
// serialized selections and their cross-runtime joins. It keeps enough entries
// for all nine faction pages plus drill-downs, and validates the producer
// revisions before using the five-second age window; time alone never masks a
// stock/job/identity mutation.
const INDUSTRY_CACHE_MS = UNIVERSE_CACHE_MS;
const INDUSTRY_CACHE_MAX_ENTRIES = 32;
const INDUSTRY_JOIN_BATCH_ROWS = 32;
// #578 (cold measure, 19 Nov): while the economy rebuilds its index, every poll used to recompute the Monitor's join (~120 ms) just to
// hand back what the last built answer already said. Now the LAST BUILT payload of that key is served again, labelled indexRefreshing with its
// age, for this long after a refreshing answer, and never when it is older than INDUSTRY_REFRESH_MAX_AGE_MS (the runtime's own cap).
// #578 F1 (cold run 3, 19 Nov): 10 s ran out every second 5 s poll (the economy is refreshing most of the time), so half the polls redid
// the ~170 ms join. 30 s = about one join in six polls, still under the 60 s cap.
const INDUSTRY_REFRESH_REUSE_MS = 30_000;
const INDUSTRY_REFRESH_MAX_AGE_MS = 60_000;
// LU JOB M4a (20 Nov 2026): at 10k the industry sources move every few seconds, so the revision key changed
// at every 30 s poll and each poll paid a whole index rebuild + build (~200 + ~140 ms per 10 s window, one
// build up to 900 ms). A built answer now serves for this long whatever its revision says; the page shows
// its age (ageMs). Rebuilds: at most one per key per 120 s. Opt-in (options.minRebuildMs): the panel's GET
// /industry passes it; the readiness receipt and direct callers keep the revision-keyed 30 s window.
const INDUSTRY_MIN_REBUILD_MS = 120_000;
// R8 MUST 1: once that floor has passed the caller still gets the last built answer (labelled indexRefreshing, as #578 does while
// the index rebuilds) and the next one is built off the request, part by part (collectIndustrySteps in turns, phase
// luMonitor.industry:buildSlice), one build per key at a time. An answer older than this is not shown: the caller builds at once.
const INDUSTRY_REFRESH_STALE_MAX_MS = 300_000;
const industryRefreshes = new Map();
// R14 SHOULD 3 (coordinator 4b69400c's form): failed off-request builds of a key in a row (key -> { count, error, atMs, logs });
// cleared by a stored build of that key or the settings epoch. From INDUSTRY_REFRESH_FAILURES_MAX in a row the panel's read with
// nothing to show answers an error state with the last error instead of 'warming', and the server log gets one error line per run.
const INDUSTRY_REFRESH_FAILURES_MAX = 3;
const industryRefreshFailures = new Map();
let industryLastRefresh = null;
// #578 L4: the detail sections the default answer leaves out; one of them can be asked for, a page at a time.
const INDUSTRY_SECTIONS = Object.freeze(["custody", "receipts", "stockBalances"]);

const industryCache = new Map();

function invalidateIndustryCache() {
  industryCache.clear();
  industryRefreshes.clear();
  industryRefreshFailures.clear();
  industryUniverseRevisions = null;
  lossLogCache = null;
  lossLogCachedAtMs = 0;
  lossesAnswerCache = null;
  lossesAnswerKey = "";
  replacementCostsCache = undefined;
  replacementCostsCachedAtMs = 0;
}

// Three of the Industry join revisions come from the living-universe runtime and are
// hashes over every actor, every flight or the loss ring (replacement coverage sorts
// and hashes all actors; territory stringifies the territory records and two fields per
// flight). Their inputs are plain fields written in place at dozens of sites, so there
// is no single place to bump a counter. They are read here at most once per
// INDUSTRY_UNIVERSE_REVISION_RECHECK_MS instead of on every request, cache hits
// included; the economy's own revision (a counter) is still read on every request.
// A change in those inputs reaches the panel within that interval, and a settings
// write clears the memo through invalidateIndustryCache.
const INDUSTRY_UNIVERSE_REVISION_RECHECK_MS = 1_000;
const INDUSTRY_UNIVERSE_REVISION_READERS = Object.freeze([
  ["replacementCoverage", "getReplacementCoverageRevision"],
  ["replacementNeeds", "getReplacementNeedsSource"],
  ["losses", "getIndustryLossRevision"],
  ["territory", "getIndustryTerritoryRevision"],
]);
let industryUniverseRevisions = null;

function readIndustryUniverseRevisions(seams, nowMs) {
  const memo = industryUniverseRevisions;
  if (memo && memo.seams === seams && nowMs >= memo.atMs &&
      nowMs - memo.atMs < INDUSTRY_UNIVERSE_REVISION_RECHECK_MS) {
    return memo.value;
  }
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  const value = {};
  for (const [field, reader] of INDUSTRY_UNIVERSE_REVISION_READERS) {
    if (!inspect || typeof inspect[reader] !== "function") continue;
    try {
      const answer = inspect[reader]();
      value[field] = field === "replacementNeeds" ? answer?.revision || null : answer;
    } catch (_error) {
      // The section reports its own source failure when it is rebuilt.
    }
  }
  industryUniverseRevisions = { seams, atMs: nowMs, value };
  return value;
}

/**
 * Who flew a mining deposit in.
 *
 * A deposit records the flight, not the pilot: a miner flight is one to a dozen
 * hulls and the ore is the flight's. So this names the flight's actors, their
 * corporation and how many of them there were, and reports null rather than a
 * guess for a flight the population has already reconciled away -- which is
 * normal after a resize and is not an error.
 */
function describeDepositCrew(seams, flightID, deposit = null) {
  // No flight at all means a custody delivery: a player's hired mining crew, a
  // managed NPC fleet in a real scene. Answered as a crew of its own kind
  // rather than as a flight that has gone missing, which is what "no flight"
  // would otherwise read as.
  if (!String(flightID || "") && deposit) {
    return {
      flightID: "",
      kind: "hired_crew",
      family: null,
      fleetID: toPositiveInt(deposit.sourceFleetID, 0),
      crewSize: 0,
      pilots: [],
      corporationID: 0,
      corporationName: null,
    };
  }
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  if (!inspect || typeof inspect.getFlightByID !== "function") return null;
  let flight = null;
  try {
    flight = inspect.getFlightByID(flightID);
  } catch (_error) {
    return null;
  }
  if (!flight) return null;
  const actorIDs = Array.isArray(flight.actorIDs) ? flight.actorIDs : [];
  const pilots = [];
  let corporationID = 0;
  let corporationName = null;
  for (const actorID of actorIDs) {
    let actor = null;
    try {
      actor = inspect.getActorByID(actorID);
    } catch (_error) {
      actor = null;
    }
    if (!actor) continue;
    if (!corporationID) {
      corporationID = toPositiveInt(actor.corporationID, 0);
      corporationName = actor.corporationName ? String(actor.corporationName) : null;
    }
    pilots.push({
      actorID: String(actorID),
      // The pilot's name lives on the identity, not the actor -- `actor.name` is
      // not a field a living actor has, so reading it printed the ID every time.
      // Same expression the Pilots page uses, and the same ID fallback the panel
      // already falls back to for an identity that has not been minted yet.
      name: actor.pilot && actor.pilot.characterName
        ? String(actor.pilot.characterName)
        : String(actorID),
      role: actor.role ? String(actor.role) : null,
      // `actor.shipName` was the same mistake as the name above: nothing in the
      // runtime ever writes it, so this column was null for every pilot who has
      // ever appeared in it. The display name is derived, not stored, and the
      // seam that derives it is the one the Pilots and Local tabs already call.
      shipName: typeof inspect.getActorShipDisplayName === "function"
        ? (inspect.getActorShipDisplayName(actor) || null)
        : null,
    });
  }
  return {
    flightID: String(flightID || ""),
    kind: "flight",
    family: flight.family ? String(flight.family) : null,
    fleetID: 0,
    crewSize: actorIDs.length,
    // Bounded: a Rorqual division is twelve hulls and a build log row is one
    // line. The count above is the honest total.
    pilots: pilots.slice(0, 6),
    corporationID,
    corporationName,
  };
}

/**
 * A mining mission's record, straight off the mining mission store's table.
 *
 * The store is owned by the mission service and this only reads it, by ID, for
 * the open mining demands the projection is indexing. `read` answers the table's
 * own object rather than a copy, so this costs one lookup per mission and the
 * missions of a long-running world (thousands of closed ones) are never walked.
 */
function readMiningMission(missionID) {
  try {
    const result = engine.gameStore.read("miningMissionState", "/missionsByID");
    const group = result && result.success ? result.data : null;
    const mission = group && group[String(missionID)];
    return mission && typeof mission === "object" ? mission : null;
  } catch (_error) {
    return null;
  }
}

/**
 * The Requests view's block for one faction, joined to what only this process
 * can name: the crew of every flight a request is assigned to, and the station,
 * system, corporation and item names. The rows were capped per kind by the
 * projection, so every join here is bounded by that cap (crews additionally by
 * the view's own distinct-flight limit).
 */
function decorateIndustryRequests(seams, block, corporationByID) {
  if (!block || !Array.isArray(block.rows)) return null;
  const view = engineOrNull("livingFactionIndustryRequests", "industry requests view");
  try {
    if (view) {
      view.attachCrews(block, flightID => describeDepositCrew(seams, flightID));
      view.attachNames(block, {
        stationName: id => describeStationName(seams, id),
        stationSystemID: id => {
          const row = seams.worldData && seams.worldData.getStationByID(id);
          return row && row.solarSystemID;
        },
        systemName: id => describeSystem(seams, id).systemName,
        typeName: id => describeType(seams, id).typeName,
      });
    }
    for (const row of block.rows) {
      const corporation = corporationByID.get(toPositiveInt(row.corporationID, 0));
      if (corporation && corporation.corporationName) row.corporationName = corporation.corporationName;
    }
  } catch (error) {
    block.joinError = error.message;
  }
  return block;
}

/**
 * The Industry tab's payload.
 *
 * `options.factionID` asks for one faction's detail alongside the canonical
 * nine summary rows. `options.corporationID` is an optional legal-owner drill
 * down inside that faction.
 */
// LU JOB M3 (20 Nov 2026): a named phase per part of the Industry build, so a 10k run says which
// part of the ~850 ms read dominates. Phases never hide the blockers measured inside them.
function industryPhase(part, fn) {
  return blockLedger.measurePhase("luMonitor.industry", part, fn);
}

// LU JOB M4a (20 Nov 2026): a generator. Each `yield` is a point between two parts of the build where it may pause; `collectIndustry`
// drives it to the end (the answer it always gave), the panel's refresh drives it in turns (refreshIndustryEntry) so the parts are
// separate holds of the game thread instead of one. Nothing is computed differently because of a pause.
function collectIndustry(seams, options = {}) {
  return drainSteps(collectIndustrySteps(seams, options));
}

function* collectIndustrySteps(seams, options = {}) {
  const nowMs = toPositiveInt(options.nowMs, Date.now());
  if (!seams.livingEconomy || typeof seams.livingEconomy.getIndustryProjection !== "function") {
    return {
      ok: true,
      running: false,
      serverTime: nowMs,
      reason: INDUSTRY_TAB_SEAM_REASON,
      factions: unavailableIndustryFactions(),
      corporations: [],
      detail: null,
    };
  }
  const corporationID = toPositiveInt(options.corporationID, 0);
  const factionID = toPositiveInt(options.factionID, 0);
  let projection;
  try {
    // LU JOB M3: each part of the Industry build is a named phase (luMonitor.industry:<part>).
    projection = industryPhase("projection", () => seams.livingEconomy.getIndustryProjection({
      ...(factionID > 0 ? { factionID } : {}),
      corporationID,
      nowMs,
      // #578: the per-station rows behind each item total are left out unless the caller asks (?stationRows=1).
      stationRows: options.stationRows === true,
      // #578 L4: custody / receipts / stockBalances are left out unless asked for, one section a page at a time (?detail=custody&offset=&limit=).
      heavySections: INDUSTRY_SECTIONS.includes(options.detail) ? [options.detail] : [],
      ...(INDUSTRY_SECTIONS.includes(options.detail) && options.sectionOffset ? { sectionOffset: options.sectionOffset } : {}),
      ...(INDUSTRY_SECTIONS.includes(options.detail) && options.sectionLimit ? { sectionLimit: options.sectionLimit } : {}),
      // #578: while the economy rebuilds its index in time slices, answer from the last one (labelled), never block the game thread.
      allowStale: true,
      // The Requests view asks the mission store what claimed each mining demand.
      requestSources: industryPhase("projectionSources", () => ({ getMission: readMiningMission,
        replacementSource: seams.livingUniverse?.inspect?.getReplacementNeedsSource?.(),
        pirateSupply: seams.livingUniverse?.inspect?.getPirateMiningSupplyStatus?.() })),
    }));
  } catch (error) {
    return {
      ok: true,
      running: false,
      serverTime: nowMs,
      reason: `the living economy failed to report its industry: ${error.message}`,
      factions: unavailableIndustryFactions("error"),
      corporations: [],
      detail: null,
    };
  }
  if (!projection || projection.running !== true) {
    return {
      ok: true,
      running: false,
      serverTime: nowMs,
      reason: (projection && projection.reason) || INDUSTRY_TAB_SEAM_REASON,
      ...(projection && projection.warming === true ? { warming: true } : {}),
      factions: projection && Array.isArray(projection.factions)
        ? projection.factions
        : unavailableIndustryFactions(),
      corporations: [],
      detail: null,
    };
  }

  yield "industry-projection";
  // Replacement coverage, keyed by corporation so a station-owning corporation
  // with no pilots reads as "nothing to cover" rather than "fully covered".
  const coverageByCorporationID = new Map();
  let coverage = null;
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  if (inspect && typeof inspect.getReplacementCoverageByCorporation === "function") {
    try {
      // LU JOB M5a: in parts when the runtime has the pausable audit (R14 10k read: 144-155 ms in one piece). Drained by collectIndustry,
      // in turns by the panel's refresh. A world replaced during a pause throws here; the refresh never stores that answer (world check).
      coverage = typeof inspect.getReplacementCoverageByCorporationSteps === "function"
        ? yield* inspect.getReplacementCoverageByCorporationSteps(nowMs)
        : industryPhase("coverage", () => inspect.getReplacementCoverageByCorporation(nowMs));
      for (const row of (coverage && coverage.corporations) || []) {
        coverageByCorporationID.set(toPositiveInt(row.corporationID, 0), row);
      }
    } catch (error) {
      coverage = { corporations: [], error: error.message };
    }
  }

  yield "industry-coverage";
  // The loss log, once, for every corporation's badge. It is a 500-entry ring
  // and this is one pass over it, which is cheaper than asking per row. The
  // route hands in the read it shares with /losses; a direct call reads it here.
  const lossesByCorporationID = new Map();
  let lossLog = options.lossLog !== undefined ? options.lossLog
    : industryPhase("lossLog", () => readClusterLossLog(inspect, nowMs));
  let lossRevision = null;
  if (inspect && typeof inspect.getIndustryLossRevision === "function") {
    try {
      lossRevision = inspect.getIndustryLossRevision();
    } catch (_error) {
      lossRevision = null;
    }
  }
  if (lossLog && !lossLog.error) {
    const dayAgoMs = nowMs - (24 * 60 * 60 * 1_000);
    for (const loss of lossLog.losses || []) {
      const key = toPositiveInt(loss.corporationID, 0);
      const tally = lossesByCorporationID.get(key) || { total: 0, lastDay: 0 };
      tally.total += 1;
      if (toPositiveInt(loss.lostAtMs, 0) >= dayAgoMs) tally.lastDay += 1;
      lossesByCorporationID.set(key, tally);
    }
  }

  // A station with its system's security beside it, which is what the client's
  // own facility list shows and the one fact about a station the economy's
  // rows do not carry.
  const describeStation = (station) => {
    const system = describeSystem(seams, toPositiveInt(station && station.systemID, 0));
    return {
      ...station,
      systemName: system.systemName,
      security: system.security,
    };
  };

  let territories = null;
  let territoryError = null;
  try {
    territories = industryPhase("territories", () => seams.livingUniverse?.inspect?.getCorporateTerritories?.()) || null;
  } catch (error) {
    territoryError = error.message;
  }
  let territoryRevision = null;
  if (inspect && typeof inspect.getIndustryTerritoryRevision === "function") {
    try {
      territoryRevision = inspect.getIndustryTerritoryRevision();
    } catch (_error) {
      territoryRevision = null;
    }
  }
  yield "industry-territories";
  const territoryRows = territories && Array.isArray(territories.corporations)
    ? territories.corporations
    : [];
  const territoriesByCorporation = new Map(territoryRows.map(row => [row.corporationID, row]));
  // One release of bridge compatibility for a rolling upgrade: an older
  // economy runtime may still answer corporation rows. They stay corporation
  // drill-downs under one explicitly legacy group; a current runtime always
  // supplies the canonical nine faction rows.
  const modernFactionProjection = Array.isArray(projection.factions);
  const projectedFactions = modernFactionProjection
    ? projection.factions.map(faction => ({
        ...faction,
        corporations: [...(faction.corporations || [])],
      }))
    : [{
        factionID: 0,
        factionName: "Legacy corporation projection",
        state: "partial-offline",
        stationCount: toPositiveInt(projection.totals && projection.totals.stations, 0),
        corporations: projection.corporations || [],
        materials: { available: false, types: 0, targetUnits: 0 },
        products: { available: false, types: 0, targetUnits: 0 },
        activeJobs: toPositiveInt(projection.totals && projection.totals.activeJobs, 0),
        gathering: { deposits: 0, pendingDeposits: 0, oreUnits: 0, oreVolumeM3: 0 },
        workforce: {},
        blockers: ["LEGACY_CORPORATION_PROJECTION"],
      }];
  const projectedFactionByID = new Map(projectedFactions.map(row => [row.factionID, row]));
  const corporationFactionByID = new Map();
  const monitorMappingDiagnostics = { conflicts: [], unknownCorporations: [] };
  for (const faction of projectedFactions) {
    for (const corporation of faction.corporations || []) {
      const corporationID = toPositiveInt(corporation && corporation.corporationID, 0);
      if (corporationID > 0) corporationFactionByID.set(corporationID, faction.factionID);
    }
  }
  const addJoinedCorporation = (candidate, source) => {
    if (!modernFactionProjection) return;
    const corporationID = toPositiveInt(candidate && candidate.corporationID, 0);
    const factionID = toPositiveInt(candidate && candidate.factionID, 0);
    if (candidate && candidate.mappingStatus === "conflict") {
      monitorMappingDiagnostics.conflicts.push({
        corporationID,
        projectionFactionID: toPositiveInt(corporationFactionByID.get(corporationID), 0),
        joinedFactionID: factionID,
        actorFactionIDs: candidate.actorFactionIDs || [],
        source,
      });
      return;
    }
    const faction = projectedFactionByID.get(factionID);
    if (!corporationID || !faction) {
      if (corporationID) monitorMappingDiagnostics.unknownCorporations.push({ corporationID, source });
      return;
    }
    const existingFactionID = corporationFactionByID.get(corporationID);
    if (existingFactionID && existingFactionID !== factionID) {
      monitorMappingDiagnostics.conflicts.push({
        corporationID,
        projectionFactionID: existingFactionID,
        joinedFactionID: factionID,
        source,
      });
      return;
    }
    if (existingFactionID) return;
    faction.corporations.push({
      corporationID,
      corporationName: candidate.corporationName || `Corporation ${corporationID}`,
      mappingSource: candidate.mappingSource || source,
      mappingStatus: candidate.mappingStatus || "known",
      stations: 0,
      manufacturers: 0,
      migrationRows: 0,
      blueprints: 0,
      activeJobs: 0,
      completedJobs: 0,
      deposits: 0,
      employedDeposits: 0,
      demands: 0,
      responsibleDemands: 0,
      custodyRecords: 0,
      hullRecords: 0,
      receipts: 0,
      marketIntakes: 0,
      deploymentRows: 0,
    });
    corporationFactionByID.set(corporationID, factionID);
  };
  for (const row of (coverage && coverage.corporations) || []) {
    addJoinedCorporation(row, "replacement-coverage");
  }
  for (const row of (lossLog && lossLog.losses) || []) {
    const corporationID = toPositiveInt(row && row.corporationID, 0);
    addJoinedCorporation({
      ...row,
      factionID: toPositiveInt(row && row.factionID,
        toPositiveInt(corporationFactionByID.get(corporationID), 0)),
    }, "loss-log");
  }
  if (lossLog && !lossLog.error) {
    lossLog = {
      ...lossLog,
      losses: (lossLog.losses || []).map(row => ({
        ...row,
        factionID: toPositiveInt(row.factionID,
          toPositiveInt(corporationFactionByID.get(toPositiveInt(row.corporationID, 0)), 0)),
        stationID: toPositiveInt(row.stationID, toPositiveInt(row.homeStationID, 0)),
      })),
    };
  }
  const routeCountsByFactionID = new Map();
  for (const territory of territoryRows) {
    const routeIDs = new Set((territory.bases || []).flatMap(base => base.routeIDs || []));
    const territoryFactionID = toPositiveInt(
      territory.factionID,
      toPositiveInt(corporationFactionByID.get(toPositiveInt(territory.corporationID, 0)), 0),
    );
    if (territoryFactionID > 0) {
      routeCountsByFactionID.set(
        territoryFactionID,
        toPositiveInt(routeCountsByFactionID.get(territoryFactionID), 0) + routeIDs.size,
      );
    }
  }
  const projectionCorporations = projectedFactions.flatMap(faction =>
    (faction.corporations || []).map(corporation => ({
      ...corporation,
      factionID: faction.factionID,
      factionName: faction.factionName,
    })),
  );
  const replacementHeadline = needs => needs?.state === "available" ? {
    pilots: needs.pilots, covered: Math.max(0, needs.pilots - needs.waitingDestroyed - needs.survivorRearm - needs.firstIssue),
    // A waiting pilot may have its hull on the shelf and be short only a module.
    withGaps: needs.waitingDestroyed, withHullGaps: toPositiveInt(needs.destroyedMissingHull, 0),
    missingTypeCount: needs.missingTypeCount, survivorRearm: needs.survivorRearm, firstIssue: needs.firstIssue,
  } : null;
  yield "industry-join";
  const corporations = [];
  const corporationByID = new Map();
  let joinRows = 0;
  for (const row of projectionCorporations) {
    const home = describeCorporationHome(seams, row.corporationID);
    const gaps = coverageByCorporationID.get(toPositiveInt(row.corporationID, 0)) || null;
    const lost = lossesByCorporationID.get(toPositiveInt(row.corporationID, 0)) || null;
    const stations = [];
    if (++joinRows % INDUSTRY_JOIN_BATCH_ROWS === 0) yield "industry-join";
    for (const station of Array.isArray(row.stations) ? row.stations : []) {
      stations.push(describeStation(station));
      if (++joinRows % INDUSTRY_JOIN_BATCH_ROWS === 0) yield "industry-join";
    }
    const corporation = {
      corporationID: row.corporationID,
      // Three sources for one name, in falling order of authority: the
      // corporation table, the name its own pilots carry, and the ID. The panel
      // must never print a bare ID where a name exists, because the operator
      // picks a corporation off this list.
      corporationName: (home && home.corporationName) ||
        (gaps && gaps.corporationName) || `Corporation ${row.corporationID}`,
      hqSystemID: (home && home.hqSystemID) || 0,
      hqSystemName: (home && home.hqSystemName) || null,
      // The registered station if the corporation table has one, otherwise the
      // top-tier station it owns in the economy. Labelled so the panel can say
      // which it got.
      hqStationID: (home && home.hqStationID) || row.hqStationID || 0,
      hqIsRegistered: Boolean(home && home.hqStationID),
      operationalTerritory: territoriesByCorporation.get(row.corporationID) || null,
      factionID: row.factionID,
      factionName: row.factionName,
      mappingSource: row.mappingSource || null,
      mappingStatus: row.mappingStatus || null,
      stationCount: toPositiveInt(
        row.stationCount,
        Array.isArray(row.stations) ? row.stations.length : toPositiveInt(row.stations, 0),
      ),
      stations,
      materials: row.materials || null,
      products: row.products || null,
      activeJobs: row.activeJobs,
      stalledJobs: row.stalledJobs,
      jobsCompleted: row.jobsCompleted,
      jobsBuiltLastDay: row.jobsBuiltLastDay,
      unitsBuiltLastDay: row.unitsBuiltLastDay,
      gathering: row.gathering || null,
      manufacturers: row.manufacturers,
      migrationRows: row.migrationRows,
      blueprints: row.blueprints,
      deposits: row.deposits,
      demands: row.demands,
      // Hulls this corporation's pilots have lost, off the living universe's
      // loss log. Null when the log is not there to read, which is a different
      // answer from zero losses.
      losses: lossLog && !lossLog.error
        ? { total: lost ? lost.total : 0, lastDay: lost ? lost.lastDay : 0 }
        : null,
      replacementNeeds: row.replacementNeeds || { state: "unavailable", reason: "current pilot replacement needs are unavailable" },
      replacement: replacementHeadline(row.replacementNeeds),
      catalogueCoverage: gaps
        ? {
          pilots: toPositiveInt(gaps.actors, 0),
          covered: toPositiveInt(gaps.actorsFullyCovered, 0),
          withGaps: toPositiveInt(gaps.actorsWithGaps, 0),
          withHullGaps: toPositiveInt(gaps.actorsWithHullGaps, 0),
          coveragePercent: Number(gaps.coveragePercent) || 0,
          hullCoveragePercent: Number(gaps.hullCoveragePercent) || 0,
          missingTypeCount: toPositiveInt(gaps.missingTypeCount, 0),
        }
        : null,
    };
    corporations.push(corporation);
    corporationByID.set(corporation.corporationID, corporation);
  }

  const sumReplacement = corporationRows => {
    const rows = corporationRows.map(row => row.replacement).filter(Boolean);
    if (rows.length <= 0) return null;
    const totals = rows.reduce((result, row) => ({
      pilots: result.pilots + row.pilots,
      covered: result.covered + row.covered,
      withGaps: result.withGaps + row.withGaps,
      withHullGaps: result.withHullGaps + row.withHullGaps,
      missingTypeCount: result.missingTypeCount + row.missingTypeCount,
    }), { pilots: 0, covered: 0, withGaps: 0, withHullGaps: 0, missingTypeCount: 0 });
    return {
      ...totals,
      coveragePercent: totals.pilots > 0 ? Math.round(totals.covered * 10000 / totals.pilots) / 100 : 100,
      hullCoveragePercent: totals.pilots > 0
        ? Math.round((totals.pilots - totals.withHullGaps) * 10000 / totals.pilots) / 100
        : 100,
    };
  };
  const factions = projectedFactions.map(row => {
    const corporationRows = (row.corporations || [])
      .map(corporation => corporationByID.get(corporation.corporationID))
      .filter(Boolean);
    const losses = lossLog && !lossLog.error
      ? corporationRows.reduce((result, corporation) => ({
          total: result.total + toPositiveInt(corporation.losses && corporation.losses.total, 0),
          lastDay: result.lastDay + toPositiveInt(corporation.losses && corporation.losses.lastDay, 0),
        }), { total: 0, lastDay: 0 })
      : null;
    const blockers = new Set(row.blockers || []);
    if (row.factionID >= 500010 && row.factionID !== 500014) {
      if (territories) {
        blockers.delete("PIRATE_LOGISTICS_ROUTE_SOURCE_UNAVAILABLE");
        if (toPositiveInt(routeCountsByFactionID.get(row.factionID), 0) <= 0) {
          blockers.add("PIRATE_LOGISTICS_ROUTE_MISSING");
        } else {
          blockers.delete("PIRATE_LOGISTICS_ROUTE_MISSING");
        }
      }
    }
    return {
      ...row,
      corporationCount: corporationRows.length,
      corporations: corporationRows,
      losses,
      replacement: replacementHeadline(row.replacementNeeds),
      catalogueCoverage: sumReplacement(corporationRows.map(corporation => ({ replacement: corporation.catalogueCoverage }))),
      blockers: [...blockers].sort(),
    };
  });

  yield "industry-corporations";
  let detail = null;
  if (factionID > 0 || corporationID > 0) {
    const source = projection.detail || { known: false };
    const selectedCorporations = corporationID > 0
      ? [corporationByID.get(corporationID)].filter(Boolean)
      : ((factions.find(row => row.factionID === factionID) || {}).corporations || []);
    const selectedCorporationIDs = new Set(selectedCorporations.map(row => row.corporationID));
    const gaps = corporationID > 0
      ? coverageByCorporationID.get(corporationID) || null
      : null;
    // What this corporation lost, where and to what. The log's rows name the
    // system by ID and the killer by character ID; both are resolved here,
    // where the SDE and the session registry are, rather than in the runtime.
    // Live only: the ring lives in the runtime's memory and the meta row it
    // persists in is not one the offline reader mirrors.
    let lost = null;
    if (lossLog && !lossLog.error) {
      try {
        const selectedLosses = (lossLog.losses || []).filter(loss =>
          corporationID > 0 || selectedCorporationIDs.has(toPositiveInt(loss.corporationID, 0)));
        const corporationLosses = corporationID > 0
          ? selectedLosses.filter(loss => toPositiveInt(loss.corporationID, 0) === corporationID)
          : selectedLosses;
        const dayAgoMs = nowMs - (24 * 60 * 60 * 1_000);
        lost = {
          available: true,
          total: corporationLosses.length,
          lastDay: corporationLosses.filter(loss =>
            toPositiveInt(loss.lostAtMs, 0) >= dayAgoMs).length,
          playerCredited: corporationLosses.filter(loss =>
            toPositiveInt(loss.killerCharacterID, 0) > 0).length,
          limit: toPositiveInt(lossLog.limit, 500),
          retentionMs: toPositiveInt(lossLog.retentionMs, 0),
          rows: corporationLosses.slice(0, 200).map((loss) => ({
            ...describeLoss(seams, inspect, loss),
            factionID: toPositiveInt(loss.factionID,
              toPositiveInt(source.factionID, factionID)),
            stationID: toPositiveInt(loss.stationID,
              toPositiveInt(loss.homeStationID, 0)),
          })),
        };
      } catch (error) {
        lost = { available: false, error: error.message, rows: [], total: 0, lastDay: 0 };
      }
    } else {
      lost = {
        available: false,
        error: lossLog && lossLog.error || null,
        rows: [],
        total: 0,
        lastDay: 0,
      };
    }
    const missingEntries = corporationID > 0
      ? (gaps && gaps.missing) || []
      : selectedCorporations.flatMap(corporation => {
          const row = coverageByCorporationID.get(corporation.corporationID);
          return (row && row.missing || []).map(entry => ({
            ...entry,
            responsibleCorporationID: corporation.corporationID,
          }));
        });
    const factionMissing = new Map();
    if (corporationID <= 0) {
      for (const entry of missingEntries) {
        const typeID = toPositiveInt(entry.typeID, 0);
        const kind = entry.kind ? String(entry.kind) : null;
        const key = `${typeID}:${kind || ""}`;
        const row = factionMissing.get(key) || {
          typeID,
          kind,
          actors: 0,
          quantity: 0,
          responsibleCorporationIDs: new Set(),
        };
        row.actors += toPositiveInt(entry.actors, 0);
        row.quantity += toPositiveInt(entry.quantity, 0);
        row.responsibleCorporationIDs.add(
          toPositiveInt(entry.responsibleCorporationID, 0),
        );
        factionMissing.set(key, row);
      }
    }
    const normalizedMissing = (corporationID > 0
      ? missingEntries
      : [...factionMissing.values()].map(row => ({
          ...row,
          responsibleCorporationIDs: [...row.responsibleCorporationIDs]
            .filter(Boolean).sort((left, right) => left - right),
        })))
      .map((entry) => ({
        typeID: toPositiveInt(entry.typeID, 0),
        typeName: describeType(seams, entry.typeID).typeName ||
          `Type ${toPositiveInt(entry.typeID, 0)}`,
        kind: entry.kind ? String(entry.kind) : null,
        pilots: toPositiveInt(entry.actors, 0),
        quantity: toPositiveInt(entry.quantity, 0),
        ...(Array.isArray(entry.responsibleCorporationIDs)
          ? { responsibleCorporationIDs: entry.responsibleCorporationIDs }
          : {}),
      }));
    detail = {
      ...source,
      factionID: toPositiveInt(source.factionID, factionID),
      corporationID: corporationID || null,
      corporationName: corporationID > 0
        ? ((corporationByID.get(corporationID) || {}).corporationName ||
          (gaps && gaps.corporationName) || `Corporation ${corporationID}`)
        : null,
      corporations: selectedCorporations,
      stations: (source.stations || []).map(describeStation),
      factionStations: (source.factionStations || source.stations || []).map(describeStation),
      lost,
      // The ore rows get a crew each: the deposit says which flight, the
      // living universe says who was in it.
      gathered: (source.gathered || []).map((deposit) => ({
        ...deposit,
        crew: describeDepositCrew(seams, deposit.assignedFlightID, deposit),
      })),
      catalogueMissing: normalizedMissing,
      missing: source.replacementNeeds?.state === "available" ? source.replacementNeeds.missing || [] : [],
      // #260: the faction's PI operators, planets and lanes ride on the Requests view.
      requests: require("../planetaryOperators/monitor").attach(decorateIndustryRequests(seams, source.requests, corporationByID), {
        factionID: toPositiveInt(source.factionID, factionID), nowMs,
        names: { stationName: id => describeStationName(seams, id), systemName: id => describeSystem(seams, id).systemName,
          planetName: id => seams.worldData?.getCelestialByID?.(id)?.itemName } }),
    };
  }

  yield "industry-detail";
  const joinedSources = {
    ...(projection.sources || {}),
    routes: territories
      ? {
          state: "available",
          reason: null,
          revision: territoryRevision,
          corporationRows: territoryRows.length,
          routeIDs: [...routeCountsByFactionID.values()]
            .reduce((sum, count) => sum + count, 0),
        }
      : territoryError
        ? { state: "error", reason: territoryError, revision: territoryRevision, routeIDs: 0 }
        : { state: "unavailable", reason: "territory route source is unavailable",
          revision: territoryRevision, routeIDs: 0 },
    losses: lossLog
      ? lossLog.error
        ? { state: "error", reason: lossLog.error, rows: 0 }
        : { state: "available", reason: null, rows: (lossLog.losses || []).length,
          retainedTotal: toPositiveInt(lossLog.total, 0) }
      : { state: "unavailable", reason: "living-universe loss log is unavailable", rows: 0 },
    replacementCoverage: coverage
      ? coverage.error
        ? { state: "error", reason: coverage.error, rows: 0 }
        : { state: "available", reason: null,
          rows: (coverage.corporations || []).length,
          actors: toPositiveInt(coverage.actorCount, (coverage.corporations || []).reduce(
            (sum, row) => sum + toPositiveInt(row && row.actors, 0), 0)),
          revision: coverage.sourceRevision || null }
      : { state: "unavailable", reason: "replacement coverage is unavailable", rows: 0 },
  };
  const joinedReconciliation = {
    ...(projection.reconciliation || {}),
    monitorJoins: {
      uniqueLossRows: lossLog && !lossLog.error ? (lossLog.losses || []).length : null,
      duplicateLossRowsExcluded: lossLog && !lossLog.error
        ? toPositiveInt(lossLog.duplicateLossesExcluded, 0)
        : null,
      replacementCorporationRows: coverage && !coverage.error
        ? (coverage.corporations || []).length
        : null,
      replacementActors: coverage && !coverage.error
        ? toPositiveInt(coverage.actorCount, (coverage.corporations || []).reduce(
          (sum, row) => sum + toPositiveInt(row && row.actors, 0), 0))
        : null,
    },
  };
  const joinedDiagnostics = {
    ...(projection.diagnostics || {}),
    monitorMappings: {
      conflicts: monitorMappingDiagnostics.conflicts,
      unknownCorporations: monitorMappingDiagnostics.unknownCorporations,
    },
  };
  const joinedWork = {
    ...(projection.work || {}),
    monitorJoinCounts: {
      corporationRows: projectionCorporations.length,
      lossRows: lossLog && !lossLog.error ? (lossLog.losses || []).length : 0,
      replacementCorporationRows: coverage && !coverage.error
        ? (coverage.corporations || []).length
        : 0,
      replacementActors: coverage && !coverage.error
        ? toPositiveInt(coverage.actorCount, (coverage.corporations || []).reduce(
          (sum, row) => sum + toPositiveInt(row && row.actors, 0), 0))
        : 0,
      selectedDepositCrewJoins: detail ? (detail.gathered || []).length : 0,
    },
  };
  if (detail) {
    detail.sources = joinedSources;
    const selectedFaction = factions.find(row => row.factionID === detail.factionID);
    if (selectedFaction) detail.blockers = selectedFaction.blockers;
  }

  return {
    ok: true,
    running: true,
    serverTime: nowMs,
    stockCache: projection.stockCache || null,
    totals: projection.totals
      ? { ...projection.totals, corporations: corporations.length }
      : null,
    // Daily factory totals (#302/#307); the Economy tab reads them as they come.
    industryHistory: projection.industryHistory || null,
    // How old the coverage audit is. It is cached for a minute, and a panel that
    // did not say so would look like it was disagreeing with itself.
    coverage: coverage
      ? {
        available: !coverage.error,
        ageMs: toPositiveInt(coverage.ageMs, 0),
        auditDurationMs: Number(coverage.auditDurationMs) || 0,
        sourceRevision: coverage.sourceRevision || null,
        error: coverage.error || null,
      }
      : { available: false, ageMs: 0, auditDurationMs: 0, error: null },
    sourceRevision: {
      ...(projection.sourceRevision || {}),
      replacementCoverage: coverage && coverage.sourceRevision || null,
      losses: lossRevision,
      territory: territoryRevision,
    },
    sources: joinedSources,
    diagnostics: joinedDiagnostics,
    reconciliation: joinedReconciliation,
    work: joinedWork,
    permissions: projection.permissions || null,
    // Set only while the answer comes from the previous index because the next one is still being built (#578).
    ...(projection.indexRefreshing === true ? { indexRefreshing: true, indexAgeMs: toPositiveInt(projection.indexAgeMs, 0) } : {}),
    factions,
    corporations,
    detail,
  };
}

/**
 * The whole loss ring, unfiltered: the read the Industry badges count from and
 * the Conflict workspace lists. Null when the runtime has no loss log, which is
 * a different answer from an empty one.
 */
function readClusterLossLog(inspect, nowMs) {
  if (!inspect || typeof inspect.listShipLosses !== "function") return null;
  let lossLog;
  try {
    lossLog = inspect.listShipLosses({ limit: 500 }, nowMs);
  } catch (error) {
    return { losses: [], total: 0, error: error.message };
  }
  const seenLossIDs = new Set();
  let duplicateLosses = 0;
  const uniqueLosses = [];
  for (const loss of (lossLog && lossLog.losses) || []) {
    const sourceID = String(loss.lossID || [
      loss.encounterID || "loss",
      loss.actorID || "actor",
      toPositiveInt(loss.lostAtMs, 0),
    ].join(":"));
    if (seenLossIDs.has(sourceID)) {
      duplicateLosses += 1;
      continue;
    }
    seenLossIDs.add(sourceID);
    uniqueLosses.push({ ...loss, sourceID });
  }
  return { ...lossLog, losses: uniqueLosses, duplicateLossesExcluded: duplicateLosses };
}

/**
 * One loss row as the panel prints it. The log names the system by ID and the
 * killer by character ID; both are resolved here, where the SDE and the session
 * registry are, rather than in the runtime. `flightID` is the pilot's flight if
 * the actor is still in the population: a targeted lookup, one per row shown.
 */
function describeLoss(seams, inspect, loss) {
  const system = describeSystem(seams, loss.systemID);
  let flightID = null;
  if (loss.actorID && inspect && typeof inspect.getActorByID === "function") {
    try {
      const actor = inspect.getActorByID(loss.actorID);
      flightID = actor && actor.flightID ? String(actor.flightID) : null;
    } catch (_error) {
      flightID = null;
    }
  }
  return {
    ...loss,
    profileLabel: loss.profileLabel || loss.shipName || null,
    corporationName: loss.corporationName || describeCorporationHome(seams, loss.corporationID)?.corporationName ||
      `Corporation ${toPositiveInt(loss.corporationID, 0)}`,
    shipName: describeType(seams, loss.shipTypeID).typeName || loss.shipName ||
      `Type ${toPositiveInt(loss.shipTypeID, 0)}`,
    systemName: system.systemName,
    security: system.security,
    killerName: loss.killerCharacterID > 0
      ? describeCharacterName(seams, loss.killerCharacterID)
      : null,
    flightID,
  };
}

// The unfiltered ring is read once per window and shared by /industry (for its
// badges) and /losses (for the list), so the two routes together cost what
// /industry cost alone. Owner: this process. Retained: one ring copy of at most
// 500 rows. Lifetime: INDUSTRY_CACHE_MS, replaced whole on the next read after
// it; invalidateIndustryCache drops it with the rest.
let lossLogCache = null;
let lossLogCachedAtMs = 0;
// The described list, per `limit`, on the same window.
let lossesAnswerCache = null;
let lossesAnswerKey = "";

function cachedLossLog(seams, nowMs) {
  if (lossLogCache !== null && nowMs - lossLogCachedAtMs < INDUSTRY_CACHE_MS) return lossLogCache;
  lossLogCache = readClusterLossLog(seams.livingUniverse && seams.livingUniverse.inspect, nowMs);
  lossLogCachedAtMs = nowMs;
  lossesAnswerCache = null;
  return lossLogCache;
}

// ---------- battle reports ----------
// One instance per process, built on the first request: it holds the killmail
// digests it has scanned (see battleReports.js for the bound) and reads the
// loss ring through the window /losses and /industry already share.
let battleReportsInstance = null;

function describeTypeValue(seams, typeID) {
  const numericTypeID = toPositiveInt(typeID, 0);
  if (!numericTypeID || !seams.itemTypes) return { typeName: null, basePrice: 0 };
  try {
    const record = seams.itemTypes.resolveItemByTypeID(numericTypeID);
    return {
      typeName: record && record.name ? String(record.name) : null,
      basePrice: Math.max(0, toFiniteNumber(record && record.basePrice, 0)),
      // basePrice is for one portion (ore, ammunition: 100 or more); a unit is basePrice / portionSize.
      portionSize: Math.max(1, Math.trunc(toFiniteNumber(record && record.portionSize, 1)) || 1),
    };
  } catch (_error) {
    return { typeName: null, basePrice: 0 };
  }
}

function battleReportsFor(seams) {
  if (battleReportsInstance) return battleReportsInstance;
  const inspect = () => seams.livingUniverse && seams.livingUniverse.inspect;
  const killmails = seams.killmails;
  battleReportsInstance = createBattleReports({
    listKillmailsSince: killmails && typeof killmails.listKillmailsSince === "function"
      ? (since, options) => killmails.listKillmailsSince(since, options)
      : null,
    readLossLog: () => (inspect() ? cachedLossLog(seams, Date.now()) : null),
    readResolvedEncounters() {
      const runtime = inspect();
      return runtime && typeof runtime.listResolvedEncounters === "function"
        ? runtime.listResolvedEncounters({})
        : null;
    },
    ownerName(ownerID) {
      const corporations = seams.corporations;
      if (!corporations || typeof corporations.getOwnerLookupRecord !== "function") return null;
      const row = corporations.getOwnerLookupRecord(ownerID);
      return row && row.ownerName ? String(row.ownerName) : null;
    },
    pilotName(characterID) {
      const directory = seams.pilotDirectory;
      const pilot = directory && typeof directory.getPilotRecord === "function"
        ? directory.getPilotRecord(characterID)
        : null;
      if (pilot && pilot.characterName) {
        return { name: String(pilot.characterName), actorID: pilot.actorID ? String(pilot.actorID) : null };
      }
      // b26 #532 K1: an offline player is named from the character table. A pilot nobody can
      // name keeps its ID, marked `unnamed` so the reader asks again next time.
      const named = require(path.join(__dirname, "killmailViewRoutes")).characterNameFrom(seams, characterID);
      return named ? { name: named, actorID: null }
        : { name: describeCharacterName(seams, characterID), actorID: null, unnamed: true };
    },
    describeType: (typeID) => describeTypeValue(seams, typeID),
    describeSystem: (systemID) => describeSystem(seams, systemID),
    describeCelestial(celestialID) {
      const row = seams.worldData && typeof seams.worldData.getCelestialByID === "function"
        ? seams.worldData.getCelestialByID(celestialID) : null;
      return row && row.itemName ? String(row.itemName) : null;
    },
    // Monitor UI v1: the recorded off-grid kills, listed beside the grid ones (offgridKillView.js).
    offgridKills: require(path.join(__dirname, "killmailViewRoutes")).offgridFor(seams),
  }, { scanMs: INDUSTRY_CACHE_MS });
  return battleReportsInstance;
}

function invalidateBattleReports() {
  battleReportsInstance = null;
}

function collectBattles(seams, options = {}) {
  return { ok: true, running: true, ...battleReportsFor(seams).listBattles(options) };
}

function collectBattle(seams, battleID, options = {}) {
  return { ok: true, running: true, ...battleReportsFor(seams).getBattle(battleID, options) };
}

/**
 * Replacement cost per loss, every corporation's, from the economy's one pass
 * over its demands. `{ available: false, reason }` when there is no economy or
 * it predates the read -- the loss list then says the cost is unread rather
 * than printing no cost against every hull.
 */
function readReplacementCosts(seams, nowMs) {
  const economy = seams.livingEconomy;
  if (!economy || typeof economy.listReplacementCostsByLoss !== "function") {
    return { available: false, reason: "This economy cannot price losses cluster-wide. Restart the server on a current build." };
  }
  try {
    const byLoss = economy.listReplacementCostsByLoss({ nowMs, allowStale: true,
      requestSources: { getMission: readMiningMission,
        replacementSource: seams.livingUniverse?.inspect?.getReplacementNeedsSource?.(),
        pirateSupply: seams.livingUniverse?.inspect?.getPirateMiningSupplyStatus?.() } });
    if (byLoss && byLoss.warming === true) return { available: false, warming: true, reason: "Replacement costs are being computed (the industry index is being rebuilt); they appear on the next read." };
    return byLoss
      ? { available: true, byLoss }
      : { available: false, reason: "The living economy is off, so no loss raised a replacement demand." };
  } catch (error) {
    return { available: false, reason: `The living economy could not price the losses: ${error.message}` };
  }
}

// Owner: this process. Retained: one Map, one entry per replacement demand the
// economy still keeps (its own pruning bounds it). Lifetime: INDUSTRY_CACHE_MS,
// the window the loss ring shares, replaced whole after it;
// invalidateIndustryCache drops it. `undefined` is "not read", distinct from an
// unavailable answer.
let replacementCostsCache;
let replacementCostsCachedAtMs = 0;

function cachedReplacementCosts(seams, nowMs) {
  if (replacementCostsCache !== undefined && nowMs - replacementCostsCachedAtMs < INDUSTRY_CACHE_MS) {
    return replacementCostsCache;
  }
  const read = readReplacementCosts(seams, nowMs);
  // A 'being computed' answer is not kept: the next read asks again.
  if (read && read.warming === true) return read;
  replacementCostsCache = read;
  replacementCostsCachedAtMs = nowMs;
  lossesAnswerCache = null;
  return replacementCostsCache;
}

// The loss's own demand, by the pair the economy de-duplicates on, falling back
// to a demand recorded without an actor -- the same rule as the per-corporation
// join the Conflict workspace used to be limited to.
function lossReplacement(costs, loss) {
  if (!costs || !costs.available || !loss.encounterID) return null;
  return costs.byLoss.get(`${loss.encounterID}:${loss.actorID || ""}`)
    || costs.byLoss.get(`${loss.encounterID}:`) || null;
}

/**
 * The Conflict workspace's loss list: every corporation's losses, newest
 * first, named and placed, each with what replacing it costs. The cost comes
 * from one pass over every corporation's replacement demands, so the list no
 * longer has to be narrowed to one corporation to show it.
 */
function collectLosses(seams, { limit = 200, nowMs = Date.now(), lossLog, replacementCosts } = {}) {
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  const log = lossLog !== undefined ? lossLog : readClusterLossLog(inspect, nowMs);
  const costs = replacementCosts !== undefined ? replacementCosts : readReplacementCosts(seams, nowMs);
  if (!log) {
    return {
      ok: true, available: false, serverTime: nowMs, rows: [], total: 0,
      reason: "This runtime keeps no loss log. Restart the server on a build that has one.",
    };
  }
  if (log.error) {
    return {
      ok: true, available: false, serverTime: nowMs, rows: [], total: 0,
      reason: `The living universe could not report its losses: ${log.error}`,
    };
  }
  const shown = Math.max(1, Math.min(500, toPositiveInt(limit, 200)));
  return {
    ok: true,
    available: true,
    serverTime: nowMs,
    total: toPositiveInt(log.total, 0),
    lastDay: toPositiveInt(log.lastDay, 0),
    playerCredited: toPositiveInt(log.playerCredited, 0),
    limit: toPositiveInt(log.limit, 0),
    retentionMs: toPositiveInt(log.retentionMs, 0),
    replacementCosts: costs.available
      ? { available: true, reason: null }
      : { available: false, reason: costs.reason, ...(costs.warming === true ? { warming: true } : {}) },
    rows: (log.losses || []).slice(0, shown).map((loss) => ({
      ...describeLoss(seams, inspect, loss),
      // Null is "no demand raised" when the costs were read, and unread when
      // they were not; `replacementCosts.available` says which.
      replacement: lossReplacement(costs, loss),
    })),
  };
}

function cachedLosses(seams, options = {}) {
  const nowMs = toPositiveInt(options.nowMs, Date.now());
  const lossLog = cachedLossLog(seams, nowMs);
  const replacementCosts = cachedReplacementCosts(seams, nowMs);
  const key = String(toPositiveInt(options.limit, 200));
  if (lossesAnswerCache && lossesAnswerKey === key) {
    return { ...lossesAnswerCache, ageMs: Math.max(0, nowMs - lossLogCachedAtMs) };
  }
  lossesAnswerCache = collectLosses(seams, {
    limit: options.limit, nowMs: lossLogCachedAtMs, lossLog, replacementCosts,
  });
  lossesAnswerKey = key;
  return { ...lossesAnswerCache, ageMs: Math.max(0, nowMs - lossLogCachedAtMs), cacheMs: INDUSTRY_CACHE_MS };
}

// ---- the activity feed: GET /events ----
//
// A read-time merge of records the runtime has already stamped with a time: the
// loss ring, each hunt's ledger steps, the engagements under way and the ones
// the conflict runtime has resolved, your crews' contract times, and the
// alliance war's defence operations. Nothing here is
// recorded by the bridge -- there is no ring of its own, no tick work and no
// hook -- so what the feed can say is exactly what those five sources still hold.
//
// Each source is read at most once per INDUSTRY_CACHE_MS however many pages
// poll. Two of those reads are shared: the loss ring is /industry's and
// /losses's cached read, and the engagements under way come off the universe
// status /universe already caches. The hunt ledger is the one walk of its own,
// over the flights, and it is the same walk /territory makes; the ended
// engagements are a pass over at most 250 retained encounter records.
//
// Names are joined only onto the events a request returns, never onto the whole
// merge, and each event is described once per window: a feed polled every five
// seconds with nothing new asks for no name at all.

const EVENT_KINDS = Object.freeze(["loss", "hunt", "engagement", "crew", "war"]);
const EVENT_LIMIT_MAX = 500;

let eventSourcesCache = null;
let eventSourcesCachedAtMs = 0;
let eventSourcesSeams = null;

// LU JOB M4d (20 Nov 2026): GET /events reads its sources through this (collectEventsSliced): past INDUSTRY_CACHE_MS the last
// sources are still served, up to EVENT_SOURCES_STALE_MAX_MS, while one sliced read (phase luMonitor.events:readSlice) builds the
// next, so the hunt source's walk of every flight is never one block on a request (A-leg 10k: up to 370 ms). One value is kept.
const EVENT_SOURCES_STALE_MAX_MS = 60_000;
const eventSourceAnswers = createSlicedAnswers({ staleMaxMs: EVENT_SOURCES_STALE_MAX_MS, maxEntries: 1,
  phase: ["luMonitor.events", "readSlice"] });

function invalidateEventsCache() {
  eventSourcesCache = null;
  eventSourcesCachedAtMs = 0;
  eventSourcesSeams = null;
  eventSourceAnswers.clear();
}

const unavailableSource = (reason) => ({ available: false, reason, events: [] });

function lossEventSource(seams, inspect, nowMs) {
  const log = cachedLossLog(seams, nowMs);
  if (!log) return unavailableSource("This runtime keeps no loss log.");
  if (log.error) return unavailableSource(`The loss log could not be read: ${log.error}`);
  return {
    available: true,
    reason: "",
    events: (log.losses || []).map((loss) => ({
      atMs: Number(loss.lostAtMs) || 0,
      kind: "loss",
      key: `loss:${loss.actorID || loss.pilotName || ""}:${loss.lostAtMs}`,
      describe() {
        const described = describeLoss(seams, inspect, loss);
        const refs = [
          { type: "pilot", id: String(loss.actorID || ""), name: loss.pilotName || null },
          { type: "system", id: toPositiveInt(loss.systemID, 0), name: described.systemName },
          { type: "corp", id: toPositiveInt(loss.corporationID, 0), name: loss.corporationName || null },
        ];
        if (described.flightID) {
          refs.push({ type: "fleet", id: described.flightID,
            name: describeFleetRefName(seams, inspect, described.flightID) });
        }
        const by = described.killerName || loss.opponentName || "";
        return {
          text: `{0} of {2} lost a ${described.shipName} in {1}` + (by ? ` to ${by}` : ""),
          refs,
        };
      },
    })),
  };
}

function huntEventSource(seams, inspect, nowMs) {
  return drainSteps(huntEventSourceSteps(seams, inspect, nowMs));
}

function* huntEventSourceSteps(seams, inspect, nowMs) {
  if (!inspect || typeof inspect.listTerritorialActivity !== "function") {
    return unavailableSource("This tree has no Living Universe territorial runtime, so there are no hunts.");
  }
  let activity;
  try {
    activity = typeof inspect.listTerritorialActivitySteps === "function"
      ? yield* inspect.listTerritorialActivitySteps({}, nowMs) : inspect.listTerritorialActivity({}, nowMs);
  } catch (error) {
    return unavailableSource(`The hunts could not be read: ${error.message}`);
  }
  const events = [];
  for (const hunt of (activity && activity.hunts) || []) {
    for (const step of hunt.trace || []) {
      events.push({
        atMs: Number(step.atMs) || 0,
        kind: "hunt",
        key: `hunt:${hunt.huntID}:${step.atMs}:${step.phase}`,
        describe() {
          const corporationName = describeCorporationName(seams, hunt.corporationID);
          const contact = toPositiveInt(hunt.contactSystemID, 0);
          const refs = [
            { type: "hunt", id: String(hunt.huntID || ""),
              name: `Hunt by ${corporationName || `corporation ${hunt.corporationID}`}` },
            { type: "fleet", id: String(hunt.leaderFlightID || ""),
              name: describeFleetRefName(seams, inspect, hunt.leaderFlightID) },
            { type: "corp", id: toPositiveInt(hunt.corporationID, 0), name: corporationName },
          ];
          if (contact) refs.push({ type: "system", id: contact, name: describeSystem(seams, contact).systemName });
          return {
            text: `{0}: ${String(step.phase || "step").replace(/_/g, " ")}` +
              (step.reason ? ` (${step.reason})` : "") + (contact ? " near {3}" : ""),
            refs,
          };
        },
      });
    }
  }
  return { available: true, reason: "", events };
}

function engagementEventSource(seams, nowMs) {
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  const status = readUniverseLightStatus(seams, nowMs);
  if (!status) return unavailableSource("This tree has no Living Universe runtime, so there are no engagements.");
  const encounters = (status.conflict && status.conflict.activeEncounters) || [];
  return {
    available: true,
    // Said with the answer, because a feed with no "ended" rows reads as fights
    // that never stop.
    reason: "Only engagements under way are exposed. An ended one reaches the feed through its losses.",
    events: encounters.map((encounter) => {
      const started = Number(encounter.startedAtMs) || 0;
      return {
        atMs: started || Number(encounter.scheduledAtMs) || Number(encounter.startsAtMs) || 0,
        kind: "engagement",
        key: `engagement:${encounter.encounterID}:${started ? "started" : "staging"}`,
        describe() {
          const systemID = toPositiveInt(encounter.targetSystemID, 0);
          const refs = [{ type: "system", id: systemID, name: describeSystem(seams, systemID).systemName }];
          const sides = [encounter.attackerFlightID, encounter.defenderFlightID].filter(Boolean).map(String);
          for (const flightID of sides) {
          refs.push({ type: "fleet", id: flightID, name: describeFleetRefName(seams, inspect, flightID) });
        }
          const ships = toPositiveInt(encounter.plannedShipCount, 0);
          const what = [encounter.battleClass, String(encounter.kind || "").replace(/_/g, " ")]
            .filter(Boolean).join(", ");
          return {
            text: `${started ? "Engagement began" : "Engagement staging"} in {0}` +
              (what ? `: ${what}` : "") + (ships ? `, ${ships} ships` : "") +
              (sides.length === 2 ? ", {1} against {2}" : "") +
              (encounter.campaignName ? ` (${encounter.campaignName})` : ""),
            refs,
          };
        },
      };
    }),
  };
}

// Why the conflict runtime called a fight off, as the feed says it.
const CALLED_OFF_TEXT = Object.freeze({
  "defender-left": "the defender had moved on",
  "attacker-lost": "the attackers were lost on the way",
  "attacker-spawn-failed": "attacker couldn't launch",
  "defender-spawn-failed": "defender couldn't launch",
  "spawn-failed": "the fleets couldn't launch",
  // #286: the reasons livingConflictRuntime.js records that had no words.
  "attacker-late": "the attackers did not arrive in time",
  "attacker-diverted": "the attackers were sent elsewhere",
  "same-faction": "both sides now work for the same faction",
  // b19 pirate friendship (def441c7): the two factions are friends, so no fight.
  "friendly-faction": "the two sides are friendly factions",
  "called-off": "it was called off with no reason given",
});

// A reason with no words still names itself, so a new one is never hidden.
function calledOffText(reason) {
  const code = String(reason || "");
  return CALLED_OFF_TEXT[code] || (code ? `it could not go ahead (${code})` : "it could not go ahead");
}

// The engagements that have ended, off the conflict runtime's own resolved
// records (kept 30 days, at most 250). Null when the runtime predates the read,
// so the feed can keep saying that ended fights reach it only through losses.
function resolvedEngagementEventSource(seams, inspect) {
  if (!inspect || typeof inspect.listResolvedEncounters !== "function") return null;
  let listed;
  try {
    listed = inspect.listResolvedEncounters({});
  } catch (error) {
    return unavailableSource(`The ended engagements could not be read: ${error.message}`);
  }
  if (!listed) return null;
  return {
    available: true,
    reason: "",
    events: (listed.encounters || []).map((encounter) => ({
      atMs: Number(encounter.resolvedAtMs) || 0,
      kind: "engagement",
      key: `engagement:${encounter.encounterID}:ended`,
      describe() {
        const systemID = toPositiveInt(encounter.targetSystemID, 0);
        const refs = [{ type: "system", id: systemID, name: describeSystem(seams, systemID).systemName }];
        const sides = [encounter.attackerFlightID, encounter.defenderFlightID].filter(Boolean).map(String);
        for (const flightID of sides) {
          refs.push({ type: "fleet", id: flightID, name: describeFleetRefName(seams, inspect, flightID) });
        }
        const lost = toPositiveInt(encounter.victimCount, 0);
        if (encounter.resolutionReason === "called-off") {
          return {
            text: `Engagement called off in {0}: ` +
              calledOffText(encounter.calledOffReason),
            refs,
          };
        }
        return {
          text: `Engagement ended in {0}` +
            (encounter.battleClass ? `: ${encounter.battleClass}` : "") +
            `, ${lost} ship${lost === 1 ? "" : "s"} lost` +
            (sides.length === 2 ? ", {1} against {2}" : "") +
            (encounter.campaignName ? ` (${encounter.campaignName})` : ""),
          refs,
        };
      },
    })),
  };
}

// Under way and ended, as one "engagement" kind: a filter on the kind should
// not have to know there are two records behind it.
function mergedEngagementEventSource(seams, inspect, nowMs) {
  const active = engagementEventSource(seams, nowMs);
  const ended = resolvedEngagementEventSource(seams, inspect);
  if (!ended) return active;
  if (!active.available) return ended;
  return {
    available: true,
    reason: ended.available ? "" : ended.reason,
    events: [...active.events, ...ended.events],
  };
}

function crewEventSource(seams) {
  let listed;
  try {
    const service = seams.contracts && seams.contracts.getDefaultContractService();
    listed = service && typeof service.listActiveContracts === "function" ? service.listActiveContracts() : null;
  } catch (error) {
    return unavailableSource(`The crew contracts could not be read: ${error.message}`);
  }
  if (!listed) return unavailableSource("This tree has no crew contract service.");
  if (listed.success !== true) {
    return unavailableSource("Crew hiring is off, so there are no crew contracts to report.");
  }
  const events = [];
  for (const contract of (listed.data && listed.data.contracts) || []) {
    const contractID = String(contract.contractID || "");
    if (!contractID) continue;
    const label = contract.crewName || contract.packageName || `Contract #${contract.serial || contractID}`;
    const crewRef = { type: "crew", id: contractID, name: label };
    const systemID = toPositiveInt(contract.currentSystemID, 0);
    const where = () => (systemID ? [{ type: "system", id: systemID, name: describeSystem(seams, systemID).systemName }] : []);
    const created = Number(contract.createdAtMs) || 0;
    const delivered = Number(contract.lastDeliveryAtMs) || 0;
    const updated = Number(contract.updatedAtMs) || 0;
    if (created) {
      events.push({
        atMs: created, kind: "crew", key: `crew:${contractID}:hired`,
        describe: () => ({ text: `{0} hired${contract.packageName ? `: ${contract.packageName}` : ""}`, refs: [crewRef] }),
      });
    }
    if (delivered) {
      events.push({
        atMs: delivered, kind: "crew", key: `crew:${contractID}:delivered:${delivered}`,
        describe() {
          const station = describeStationName(seams, contract.lastDeliveryStationID);
          return { text: `{0} delivered${station ? ` to ${station}` : ""}`, refs: [crewRef, ...where()] };
        },
      });
    }
    // The contract keeps one "last changed" time, not one per order, so this is
    // "updated" rather than a claim about which order was given.
    if (updated && updated > created + 1_000 && updated > delivered + 1_000) {
      events.push({
        atMs: updated, kind: "crew", key: `crew:${contractID}:updated:${updated}`,
        describe: () => ({
          text: `{0} updated: ${String(contract.state || "active")}, order ` +
            `${String(contract.order || "standby").replace(/_/g, " ")}` + (systemID ? " in {1}" : ""),
          refs: [crewRef, ...where()],
        }),
      });
    }
  }
  return { available: true, reason: "", events };
}

function warEventSource(seams) {
  if (!seams.allianceAi || typeof seams.allianceAi.summarize !== "function") {
    return unavailableSource("The alliance AI is not present in this tree.");
  }
  let summary;
  try {
    summary = seams.allianceAi.summarize();
  } catch (error) {
    return unavailableSource(`The alliance AI could not report: ${error.message}`);
  }
  if (!summary || summary.enabled !== true) {
    return unavailableSource("The alliance war is off.");
  }
  const labelOf = (key) => {
    const alliance = (summary.alliances || []).find((entry) => entry.key === key) || {};
    return alliance.allianceName || alliance.name || alliance.allianceTicker || key || "An alliance";
  };
  const events = [];
  const operations = (summary.strategy && summary.strategy.operations) || {};
  for (const operation of Object.values(operations)) {
    if (!operation || !operation.ownerID) continue;
    const systemID = toPositiveInt(operation.destination && operation.destination.systemID, 0);
    const refs = () => [
      { type: "system", id: systemID, name: describeSystem(seams, systemID).systemName },
      ...(operation.flightIDs || []).map((flightID) => ({
        type: "fleet", id: String(flightID),
        name: describeFleetRefName(seams, seams.livingUniverse && seams.livingUniverse.inspect, flightID),
      })),
    ];
    const who = labelOf(operation.allianceKey);
    if (Number(operation.startedAtMs) > 0) {
      events.push({
        atMs: Number(operation.startedAtMs), kind: "war", key: `war:${operation.ownerID}:started`,
        describe: () => ({
          text: `${who} sent ${(operation.flightIDs || []).length} fleets to defend {0}`, refs: refs(),
        }),
      });
    }
    if (Number(operation.endedAtMs) > 0) {
      events.push({
        atMs: Number(operation.endedAtMs), kind: "war", key: `war:${operation.ownerID}:ended`,
        describe: () => ({ text: `${who}'s defence of {0} ended: ${operation.status}`, refs: refs() }),
      });
    }
  }
  return { available: true, reason: "", events };
}

function readEventSources(seams, nowMs) {
  if (eventSourcesCache && eventSourcesSeams === seams && nowMs - eventSourcesCachedAtMs < INDUSTRY_CACHE_MS) {
    return eventSourcesCache;
  }
  eventSourcesCache = drainSteps(readEventSourcesSteps(seams, nowMs));
  eventSourcesCachedAtMs = nowMs;
  eventSourcesSeams = seams;
  return eventSourcesCache;
}

// One step per source; the hunt source's walk of every flight pauses inside (inspect.listTerritorialActivitySteps).
function* readEventSourcesSteps(seams, nowMs) {
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  const sources = {};
  sources.loss = lossEventSource(seams, inspect, nowMs);
  yield "events-loss";
  sources.hunt = yield* huntEventSourceSteps(seams, inspect, nowMs);
  yield "events-hunt";
  sources.engagement = mergedEngagementEventSource(seams, inspect, nowMs);
  yield "events-engagement";
  sources.crew = crewEventSource(seams);
  yield "events-crew";
  sources.war = warEventSource(seams);
  return { sources, described: new Map() };
}

function collectEvents(seams, options = {}) {
  const nowMs = toPositiveInt(options.nowMs, Date.now());
  const cache = readEventSources(seams, nowMs);
  return collectEventsFrom(cache, eventSourcesCachedAtMs, { ...options, nowMs }, nowMs);
}

// GET /events. The sources come from eventSourceAnswers (read in time slices, off the request once there is an answer to show).
// Sources are read one after another across pauses, so only events up to the moment that read STARTED are shown: an event that
// happened during the read may be in a later source and missing from an earlier one, and showing it would move the page's cursor
// past the missing one. It is shown from the next read on, where every source has it.
async function collectEventsSliced(seams, options = {}, { steps = readEventSourcesSteps, sliced = runSliced } = {}) {
  const nowMs = toPositiveInt(options.nowMs, Date.now());
  const { value: cache, atMs } = await eventSourceAnswers.read(seams, "sources", nowMs, INDUSTRY_CACHE_MS,
    () => steps(seams, nowMs), { sliced });
  return collectEventsFrom(cache, atMs, { ...options, nowMs }, Math.min(nowMs, atMs));
}

function collectEventsFrom(cache, cachedAtMs, options, untilMs) {
  const nowMs = options.nowMs;
  const since = Math.max(0, Number(options.since) || 0);
  const limit = Math.max(1, Math.min(EVENT_LIMIT_MAX, toPositiveInt(options.limit, 100)));
  const asked = String(options.kinds || "").split(",").map((kind) => kind.trim()).filter(Boolean);
  const kinds = asked.length ? EVENT_KINDS.filter((kind) => asked.includes(kind)) : [...EVENT_KINDS];

  const sources = {};
  const merged = [];
  for (const kind of kinds) {
    const source = cache.sources[kind];
    sources[kind] = { available: source.available, reason: source.reason || null };
    for (const event of source.events) {
      if (event.atMs > since && event.atMs <= untilMs) merged.push(event);
    }
  }
  // Newest first, and the key breaks a tie so two pages see one order.
  merged.sort((a, b) => b.atMs - a.atMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const shown = merged.slice(0, limit);
  const events = shown.map((event) => {
    if (!cache.described.has(event.key)) {
      const { text, refs } = event.describe();
      cache.described.set(event.key, {
        atMs: event.atMs,
        kind: event.kind,
        key: event.key,
        text,
        refs: refs.map((ref) => ({ type: ref.type, id: ref.id === 0 ? null : ref.id || null, name: ref.name || null })),
      });
    }
    return cache.described.get(event.key);
  });
  const available = kinds.some((kind) => sources[kind].available);
  return {
    ok: true,
    available,
    ...(available ? {} : { reason: "None of the feed's sources is running in this tree." }),
    serverTime: nowMs,
    since,
    kinds,
    limit,
    truncated: merged.length > shown.length,
    // The next request's `since`. Unchanged when nothing new came, so a quiet
    // cluster asks for the same thing again rather than skipping ahead.
    cursor: events.length ? events[0].atMs : since,
    sources,
    events,
    ageMs: Math.max(0, nowMs - cachedAtMs),
    cacheMs: INDUSTRY_CACHE_MS,
  };
}

// ---- the doctrine catalog: GET /doctrines ----
//
// Every doctrine the tree authors, walked once and kept until the process
// restarts: the catalogs are frozen module data, so a second walk could only
// return the same answer. The walk yields every few doctrines, because the
// hull-number check builds a fit through the dogma engine and 656 of those in one
// turn would stall the server's tick.
//
// Two lint rules, neither a replacement for validateDoctrine
// (docs/SHIP-DOCTRINES.md): a weapon whose size is not the hull's, and a fit that
// resolves only to the hull's own numbers. The first is the "cruiser carrying
// frigate guns" that has shipped twice; validateDoctrine proves the fit is legal,
// and a legal fit can still be the wrong one.

// Hull group -> the charge size its weapons are expected to take. A twin of
// EXPECTED_CHARGE_SIZE_BY_HULL_GROUP in tools/doctrine-fit/reviewPackageFits.js,
// which reviews the packages offline with the same rule; a hull not listed has
// no weapon expectation (an industrial, a barge) and is not flagged.
const EXPECTED_WEAPON_SIZE_BY_HULL_GROUP = Object.freeze({
  Frigate: 1, "Assault Frigate": 1, Interceptor: 1, "Covert Ops": 1,
  "Electronic Attack Ship": 1, "Stealth Bomber": 1, Destroyer: 1, Interdictor: 1,
  "Tactical Destroyer": 1, "Command Destroyer": 1,
  Cruiser: 2, "Heavy Assault Cruiser": 2, "Heavy Interdiction Cruiser": 2, Logistics: 2,
  "Force Recon Ship": 2, "Combat Recon Ship": 2, "Strategic Cruiser": 2, Battlecruiser: 2,
  "Combat Battlecruiser": 2, "Attack Battlecruiser": 2, "Command Ship": 2,
  Battleship: 3, "Black Ops": 3, Marauder: 3,
});
const WEAPON_SIZE_NAME = Object.freeze({ 1: "small", 2: "medium", 3: "large", 4: "extra large" });
const TURRET_GROUPS = new Set(["Energy Weapon", "Hybrid Weapon", "Projectile Weapon"]);
const WEAPON_GROUPS = new Set([
  ...TURRET_GROUPS,
  "Missile Launcher Rocket", "Missile Launcher Light", "Missile Launcher Heavy",
  "Missile Launcher Heavy Assault", "Missile Launcher Cruise", "Missile Launcher Torpedo",
  "Missile Launcher Rapid Light", "Missile Launcher Rapid Heavy", "Missile Launcher Bomb",
  "Missile Launcher Defender",
]);
// Ten fits per turn is about 12 ms on a warm dogma engine (measured over the
// tree's 675: a median of 19 ms and a worst of 31 ms per 25).
const DOCTRINE_WALK_CHUNK = 10;

let doctrinesAnswer = null;
let doctrinesBuilding = null;
let doctrinesSeams = null;

function invalidateDoctrinesCache() {
  doctrinesAnswer = null;
  doctrinesBuilding = null;
  doctrinesSeams = null;
  doctrineTallyCache = undefined;
  doctrineTallyCachedAtMs = 0;
}

function weaponSizeLint(doctrine, hullGroup, typeOf, chargeSizeOf) {
  const expected = EXPECTED_WEAPON_SIZE_BY_HULL_GROUP[hullGroup];
  if (!expected) return [];
  const lint = [];
  for (const module of doctrine.modules || []) {
    const group = typeOf(module.typeID).groupName;
    if (!WEAPON_GROUPS.has(group)) continue;
    const size = chargeSizeOf(module.typeID);
    if (!size || size === expected) continue;
    const count = Math.max(1, toPositiveInt(module.quantity, 1));
    const name = module.name || typeOf(module.typeID).typeName || `type ${toPositiveInt(module.typeID, 0)}`;
    lint.push({
      rule: "weapon-size",
      message: `Hull is a ${hullGroup}, which mounts ${WEAPON_SIZE_NAME[expected]} weapons; ` +
        `${count}x ${name} ${count === 1 ? "is a" : "are"} ${WEAPON_SIZE_NAME[size] || `size ${size}`} ` +
        `${TURRET_GROUPS.has(group) ? "turret" : "launcher"}${count === 1 ? "" : "s"}`,
    });
  }
  return lint;
}

async function buildDoctrines(seams, nowMs) {
  const registry = seams.npcCatalogs;
  if (!registry || typeof registry.listDoctrineCatalogs !== "function") {
    return {
      ok: true, available: false, serverTime: nowMs, doctrines: [],
      reason: "This tree cannot reach its doctrine catalogs.",
    };
  }
  const typeCache = new Map();
  const typeOf = (typeID) => {
    const id = toPositiveInt(typeID, 0);
    if (!typeCache.has(id)) typeCache.set(id, describeType(seams, id));
    return typeCache.get(id);
  };
  const canSize = Boolean(seams.itemTypes && seams.fitting &&
    typeof seams.fitting.getTypeAttributeValue === "function");
  const sizeCache = new Map();
  const chargeSizeOf = (typeID) => {
    const id = toPositiveInt(typeID, 0);
    if (!sizeCache.has(id)) {
      let size = 0;
      try { size = Math.trunc(Number(seams.fitting.getTypeAttributeValue(id, "chargeSize")) || 0); }
      catch (_error) { size = 0; }
      sizeCache.set(id, size);
    }
    return sizeCache.get(id);
  };
  const profiles = seams.fittedShipProfile;
  const canProfile = Boolean(profiles && typeof profiles.resolveFittedProfile === "function");

  const doctrines = [];
  const catalogs = [];
  let walked = 0;
  for (const catalog of registry.listDoctrineCatalogs()) {
    let list;
    try {
      list = catalog.getDoctrines() || [];
    } catch (error) {
      catalogs.push({ key: catalog.key, count: 0, error: error.message });
      continue;
    }
    catalogs.push({ key: catalog.key, count: list.length });
    for (const doctrine of list) {
      walked += 1;
      if (walked % DOCTRINE_WALK_CHUNK === 0) await new Promise((resolve) => setImmediate(resolve));
      const hull = typeOf(doctrine.shipTypeID);
      const lint = canSize
        ? weaponSizeLint(doctrine, hull.groupName, typeOf, chargeSizeOf)
        : [];
      if (canProfile) {
        let profile = null;
        let failure = "";
        try {
          profile = profiles.resolveFittedProfile({
            shipTypeID: doctrine.shipTypeID,
            modules: doctrine.modules || [],
            pilotSkills: doctrine.pilotSkills || [],
          });
        } catch (error) {
          failure = error.message;
        }
        if (failure || (profile && profile.source === "hull")) {
          lint.push({
            rule: "hull-numbers",
            message: "Falls back to hull numbers: " +
              (failure || (profile && profile.fallbackReason) || "the fit could not be built"),
          });
        }
      }
      doctrines.push({
        doctrineID: String(doctrine.doctrineID || ""),
        catalog: catalog.key,
        name: String(doctrine.name || doctrine.displayName || doctrine.doctrineID || ""),
        role: doctrine.role || doctrine.packageRole || null,
        hullTypeID: toPositiveInt(doctrine.shipTypeID, 0),
        hullName: doctrine.hullName || hull.typeName || null,
        hullClass: hull.groupName,
        // Filled on each answer by withDoctrinePilotCounts, which walks the
        // population on its own shorter window. Null until then.
        pilotCount: null,
        lint,
      });
    }
  }
  return {
    ok: true,
    available: true,
    serverTime: nowMs,
    builtAtMs: nowMs,
    total: doctrines.length,
    flagged: doctrines.filter((row) => row.lint.length).length,
    catalogs,
    checks: {
      weaponSize: canSize
        ? { available: true, reason: null }
        : { available: false, reason: "The item types or their attributes are not loaded, so weapon sizes are unread." },
      hullNumbers: canProfile
        ? { available: true, reason: null }
        : { available: false, reason: "The fitted-profile builder is not loaded, so hull-number fallbacks are unread." },
    },
    doctrines,
  };
}

async function cachedDoctrines(seams, nowMs = Date.now()) {
  if (doctrinesSeams !== seams) invalidateDoctrinesCache();
  if (doctrinesAnswer) return withDoctrinePilotCounts(seams, doctrinesAnswer, nowMs);
  if (!doctrinesBuilding) {
    doctrinesSeams = seams;
    // Two pages asking during the walk share it rather than starting a second.
    doctrinesBuilding = buildDoctrines(seams, nowMs).then((answer) => {
      // An answer that could not reach the catalogs is not kept: the seams may
      // simply not have loaded yet.
      if (doctrinesSeams === seams && answer.available) doctrinesAnswer = answer;
      return answer;
    }).finally(() => { if (doctrinesSeams === seams) doctrinesBuilding = null; });
  }
  const answer = await doctrinesBuilding;
  return answer.available
    ? withDoctrinePilotCounts(seams, answer, nowMs)
    : { ...answer, serverTime: nowMs, ageMs: Math.max(0, nowMs - (answer.builtAtMs || nowMs)) };
}

// Who flies what. The doctrine list above is frozen module data and kept for
// the process's life; who flies each doctrine changes with every loss and
// respawn, so it is tallied separately and kept only for INDUSTRY_CACHE_MS.
//
// One walk: every flight's members, each a keyed lookup of its actor. That is a
// whole-population pass (about 5,000 actors on the shipped world), made at most
// once per window and only while something asks for /doctrines -- the Doctrines
// view, which re-reads it on its own slow clock. Owner: this process. Retained:
// one Map of doctrine ID -> count, bounded by the doctrine catalog (~700).
let doctrineTallyCache;
let doctrineTallyCachedAtMs = 0;

function readDoctrineTally(seams) {
  const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
  if (!inspect || typeof inspect.listFlights !== "function" || typeof inspect.getActorByID !== "function") {
    return { available: false, reason: "This tree has no Living Universe population to count." };
  }
  if (typeof inspect.isReady === "function" && !inspect.isReady()) {
    return { available: false, reason: "The population has not loaded yet." };
  }
  try {
    const counts = new Map();
    let pilots = 0;
    for (const flight of inspect.listFlights()) {
      for (const actorID of (flight && flight.actorIDs) || []) {
        const actor = inspect.getActorByID(actorID);
        if (!actor) continue;
        pilots += 1;
        if (actor.doctrineID) {
          const key = String(actor.doctrineID);
          counts.set(key, (counts.get(key) || 0) + 1);
        }
      }
    }
    return { available: true, counts, pilots };
  } catch (error) {
    return { available: false, reason: `The population could not be counted: ${error.message}` };
  }
}

function cachedDoctrineTally(seams, nowMs) {
  if (doctrineTallyCache !== undefined && nowMs - doctrineTallyCachedAtMs < INDUSTRY_CACHE_MS) {
    return doctrineTallyCache;
  }
  doctrineTallyCache = readDoctrineTally(seams);
  doctrineTallyCachedAtMs = nowMs;
  return doctrineTallyCache;
}

function withDoctrinePilotCounts(seams, answer, nowMs) {
  const tally = cachedDoctrineTally(seams, nowMs);
  return {
    ...answer,
    serverTime: nowMs,
    ageMs: Math.max(0, nowMs - (answer.builtAtMs || nowMs)),
    pilotCounts: tally.available
      ? { available: true, reason: null, pilots: tally.pilots, countedAtMs: doctrineTallyCachedAtMs,
        ageMs: Math.max(0, nowMs - doctrineTallyCachedAtMs), cacheMs: INDUSTRY_CACHE_MS }
      : { available: false, reason: tally.reason },
    // Null, never zero, when the walk could not run: zero would say nobody flies it.
    doctrines: answer.doctrines.map((row) => ({
      ...row,
      pilotCount: tally.available ? tally.counts.get(row.doctrineID) || 0 : null,
    })),
  };
}

/**
 * The route's answer: `collectIndustry` behind the tick-thread guard.
 *
 * Kept separate from `collectIndustry` itself, which stays a pure read so its
 * cases can drive it with a fresh set of stubs each time. The cache belongs to
 * the process serving a browser that polls, not to the projection.
 */
function cachedIndustry(seams, options = {}) {
  return cachedIndustryAnswer(seams, options).answer;
}

// The answer plus the cache entry it came from (null for a warming / previous-index answer, which is never cached): the route sends
// an entry's answer with sendIndustryAnswer, which serializes the entry's payload once and reuses that body (#578 F1).
function cachedIndustryAnswer(seams, options = {}) {
  const nowMs = toPositiveInt(options.nowMs, Date.now());
  const factionID = toPositiveInt(options.factionID, 0);
  const corporationID = toPositiveInt(options.corporationID, 0);
  const withStationRows = options.stationRows === true;
  const section = INDUSTRY_SECTIONS.includes(options.detail) ? options.detail : "";
  const key = `${factionID}:${corporationID}${withStationRows ? ":rows" : ""}${section ? `:${section}:${toPositiveInt(options.sectionOffset, 0)}:${toPositiveInt(options.sectionLimit, 0)}` : ""}`;
  let producerRevision = null;
  if (typeof seams.livingEconomy?.getIndustrySourceRevision === "function") {
    try {
      producerRevision = industryPhase("revisions", () => seams.livingEconomy.getIndustrySourceRevision(nowMs));
    } catch (_error) {
      producerRevision = null;
    }
  }
  const universeRevisions = industryPhase("revisions", () => readIndustryUniverseRevisions(seams, nowMs));
  if (Object.keys(universeRevisions).length > 0) {
    producerRevision = { ...(producerRevision || {}), ...universeRevisions };
  }
  if (typeof seams.livingUniverse?.inspect?.getPirateMiningSupplyRevision === "function") {
    try {
      producerRevision = {
        ...(producerRevision || {}),
        pirateSupply: seams.livingUniverse.inspect.getPirateMiningSupplyRevision(),
      };
    } catch (_error) {
      // The bounded capture reports unavailable when the selection is rebuilt.
    }
  }
  const revisionKey = producerRevision ? JSON.stringify(producerRevision) : null;
  // R8 MUST 3: an entry belongs to the seams, the world (inspect.getWorldSerial) and the settings epoch (resize, settings save) it was built in.
  // In another one it is dropped before any rule below can serve it: the floor never shows the old world's industry.
  const world = pilotsWorldSerial(seams);
  let cached = industryCache.get(key);
  if (cached && (cached.seams !== seams || cached.world !== world || cached.epoch !== pilotActivityEpoch)) {
    industryCache.delete(key);
    cached = undefined;
  }
  const minRebuildMs = toPositiveInt(options.minRebuildMs, 0);
  // LU JOB M5a: an entry built from the economy's previous index (refreshingIndex, below) is the panel's only: every other caller
  // reads past it as if nothing were kept (it never serves as a fresh answer), and a real answer it builds replaces it.
  if (cached && cached.refreshingIndex === true && minRebuildMs <= 0) cached = undefined;
  // Such an entry is always served labelled as the #578 answer it is: indexRefreshing, its index's age grown by the time it was kept.
  const indexLabel = (entry) => (entry.refreshingIndex === true
    ? { indexRefreshing: true, indexAgeMs: entry.indexAgeMs + Math.max(0, nowMs - entry.cachedAtMs) } : {});
  if (cached && (((cached.refreshingIndex !== true && cached.revisionKey === revisionKey) && withinCacheWindow(nowMs, cached.cachedAtMs)) ||
      (nowMs >= cached.cachedAtMs && nowMs - cached.cachedAtMs < minRebuildMs))) {
    industryCache.delete(key);
    industryCache.set(key, cached);
    return { entry: cached, answer: {
      ...cached.payload,
      ...indexLabel(cached),
      ageMs: Math.max(0, nowMs - cached.cachedAtMs),
      cacheMs: INDUSTRY_CACHE_MS,
      cacheEntries: industryCache.size,
      cacheMaximumEntries: INDUSTRY_CACHE_MAX_ENTRIES,
    } };
  }
  // A refresh is under way for this key and the last built answer is recent: hand it back, labelled, without touching the economy again.
  if (cached && cached.refreshingSinceMs && nowMs - cached.refreshingSinceMs < INDUSTRY_REFRESH_REUSE_MS &&
      nowMs >= cached.cachedAtMs && nowMs - cached.cachedAtMs < INDUSTRY_REFRESH_MAX_AGE_MS) {
    return { entry: cached, answer: {
      ...cached.payload,
      indexRefreshing: true,
      indexAgeMs: Math.max(0, nowMs - cached.cachedAtMs),
      ...indexLabel(cached),
      ageMs: Math.max(0, nowMs - cached.cachedAtMs),
      cacheMs: INDUSTRY_CACHE_MS,
      cacheEntries: industryCache.size,
      cacheMaximumEntries: INDUSTRY_CACHE_MAX_ENTRIES,
    } };
  }
  // The panel's read (minRebuildMs) past its floor, with an answer of this world still worth showing: that answer, labelled, while
  // the next is built in turns off this request.
  if (minRebuildMs > 0 && cached && nowMs >= cached.cachedAtMs && nowMs - cached.cachedAtMs < INDUSTRY_REFRESH_STALE_MAX_MS) {
    if (!industryRefreshes.has(key)) {
      refreshIndustryEntry(seams, { ...options, factionID, corporationID, nowMs }, key, revisionKey, world,
        options.sliced || runSliced);
    }
    return { entry: cached, answer: {
      ...cached.payload,
      indexRefreshing: true,
      indexAgeMs: Math.max(0, nowMs - cached.cachedAtMs),
      ...indexLabel(cached),
      ageMs: Math.max(0, nowMs - cached.cachedAtMs),
      cacheMs: INDUSTRY_CACHE_MS,
      cacheEntries: industryCache.size,
      cacheMaximumEntries: INDUSTRY_CACHE_MAX_ENTRIES,
    } };
  }
  // LU JOB M5 (R14 MUST 1, 21 Nov 2026): the panel's read (options.warmOffRequest, set by the route with the floor) with nothing to
  // show -- the first read of a key, another world, or a kept answer past the 300 s stale cap -- no longer builds on the request
  // (coverage audit + selection + loss log in one piece, the first read of every Economy visit with pages rotated). It answers
  // warming at once, as the economy does for its own first index, and the build runs in turns (refreshIndustryEntry); the panel
  // shows its game-store snapshot meanwhile and polls again (a running:false answer is never held back), the next read gets the
  // built answer. Not kept. Every other caller builds at once, as before.
  if (minRebuildMs > 0 && options.warmOffRequest === true) {
    if (!industryRefreshes.has(key)) {
      refreshIndustryEntry(seams, { ...options, factionID, corporationID, nowMs }, key, revisionKey, world,
        options.sliced || runSliced);
    }
    // R14 SHOULD 3: a build that keeps failing is not 'warming': the page says so, with the last error (it keeps being retried in turns).
    const failed = industryRefreshFailures.get(key);
    if (failed && failed.count >= INDUSTRY_REFRESH_FAILURES_MAX) {
      return { entry: null, answer: {
        ok: true,
        running: false,
        serverTime: nowMs,
        reason: `LU Monitor could not build this industry view (${failed.count} tries in a row failed; it keeps trying): ${failed.error}`,
        factions: unavailableIndustryFactions("error"),
        corporations: [],
        detail: null,
        ageMs: 0,
        cacheMs: INDUSTRY_CACHE_MS,
        cacheEntries: industryCache.size,
        cacheMaximumEntries: INDUSTRY_CACHE_MAX_ENTRIES,
      } };
    }
    return { entry: null, answer: {
      ok: true,
      running: false,
      warming: true,
      serverTime: nowMs,
      reason: "LU Monitor is building this industry view in parts (the first read of this page, or the last one is too old " +
        "to show); it is ready in a few seconds",
      factions: unavailableIndustryFactions("warming"),
      corporations: [],
      detail: null,
      ageMs: 0,
      cacheMs: INDUSTRY_CACHE_MS,
      cacheEntries: industryCache.size,
      cacheMaximumEntries: INDUSTRY_CACHE_MAX_ENTRIES,
    } };
  }
  const lossLog = industryPhase("lossLog", () => cachedLossLog(seams, nowMs));
  const payload = industryPhase("build", () => collectIndustry(seams, {
    ...options, factionID, corporationID, nowMs, lossLog,
  }));
  // An answer from the previous index (the next is still being built) is never cached under the new revision: the next
  // poll asks again and, once the build lands, gets the real one. The last built answer of this key stays in the cache, marked, so the
  // polls in the next few seconds can be served from it.
  // The first read after a start (the index is being built for the first time) is not kept either: the next poll gets the real answer.
  if (payload.warming === true) {
    return { entry: null, answer: { ...payload, ageMs: 0, cacheMs: INDUSTRY_CACHE_MS, cacheEntries: industryCache.size, cacheMaximumEntries: INDUSTRY_CACHE_MAX_ENTRIES } };
  }
  // LU JOB M5a (21 Nov 2026, R14 FINAL 10k read): at 10k the economy's index is stale at EVERY poll, so this answer was all the panel
  // ever got and, never kept, it left no entry: the 120 s floor and the off-request refresh (both need one) never ran, and each 30 s poll
  // paid the whole build on the request (280-458 ms, 12 of 12 polls). For the panel (minRebuildMs) it is now kept as what it is: an
  // entry marked refreshingIndex, served under the floor labelled indexRefreshing with its index's age, refreshed off the request past it.
  if (payload.indexRefreshing === true && minRebuildMs > 0) {
    const entry = storeRefreshingIndexEntry({ key, payload, revisionKey, cachedAtMs: nowMs, seams, world, epoch: pilotActivityEpoch });
    return { entry, answer: { ...payload, ageMs: 0, cacheMs: INDUSTRY_CACHE_MS, cacheEntries: industryCache.size, cacheMaximumEntries: INDUSTRY_CACHE_MAX_ENTRIES } };
  }
  if (payload.indexRefreshing === true) {
    if (cached) cached.refreshingSinceMs = nowMs;
    return { entry: null, answer: { ...payload, ageMs: 0, cacheMs: INDUSTRY_CACHE_MS, cacheEntries: industryCache.size, cacheMaximumEntries: INDUSTRY_CACHE_MAX_ENTRIES } };
  }
  const entry = storeIndustryEntry({ key, payload, revisionKey, cachedAtMs: nowMs, seams, world, epoch: pilotActivityEpoch });
  return { entry, answer: {
    ...payload,
    ageMs: 0,
    cacheMs: INDUSTRY_CACHE_MS,
    cacheEntries: industryCache.size,
    cacheMaximumEntries: INDUSTRY_CACHE_MAX_ENTRIES,
  } };
}

function storeIndustryEntry(entry) {
  industryCache.delete(entry.key);
  industryCache.set(entry.key, entry);
  while (industryCache.size > INDUSTRY_CACHE_MAX_ENTRIES) {
    industryCache.delete(industryCache.keys().next().value);
  }
  return entry;
}

// LU JOB M5a: an answer from the economy's previous index, kept for the panel only. indexAgeMs = that index's age when it was kept.
function storeRefreshingIndexEntry(entry) {
  return storeIndustryEntry({ ...entry, refreshingIndex: true, indexAgeMs: toPositiveInt(entry.payload.indexAgeMs, 0) });
}

// One refresh per key: the same build the request path runs (loss log, collectIndustry), as turns. Its answer is stored only if the
// world and the settings epoch are still the ones it started in and it is not a warming answer. A previous-index answer is stored
// marked refreshingIndex (LU JOB M5a: at 10k every answer is one; it restarts the floor, so the next refresh is one floor later instead of
// at every read past it, and the 300 s stale cap never sends the panel back to a build on the request). A failed refresh keeps the last answer.
function refreshIndustryEntry(seams, options, key, revisionKey, world, sliced) {
  const refresh = { world, epoch: pilotActivityEpoch };
  industryRefreshes.set(key, refresh);
  const steps = (function* refreshSteps() {
    const lossLog = industryPhase("lossLog", () => cachedLossLog(seams, options.nowMs));
    yield "industry-lossLog";
    return yield* collectIndustrySteps(seams, { ...options, lossLog });
  })();
  refresh.promise = sliced(steps, { phase: ["luMonitor.industry", "buildSlice"] })
    .then(({ value: payload, turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases }) => {
      industryLastRefresh = { key, turns, maxTurnMs, maxTurnPhases, stored: false };
      noteSlowSlicedBuild("luMonitor.industry:buildSlice", { turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases });
      if (industryRefreshes.get(key) !== refresh || refresh.epoch !== pilotActivityEpoch || pilotsWorldSerial(seams) !== world) return;
      if (!payload || payload.warming === true) return;
      const entry = { key, payload, revisionKey, cachedAtMs: options.nowMs, seams, world, epoch: refresh.epoch };
      if (payload.indexRefreshing === true) storeRefreshingIndexEntry(entry);
      else storeIndustryEntry(entry);
      industryRefreshFailures.delete(key);
      industryLastRefresh.stored = true;
    })
    .catch((error) => {
      // R14 SHOULD 3: counted for this key (only by the refresh that is still this key's); one error line when the run reaches the max.
      if (industryRefreshes.get(key) !== refresh) return;
      const last = industryRefreshFailures.get(key) || { count: 0, logs: 0 };
      const failed = { count: last.count + 1, error: String(error && error.message || error), atMs: options.nowMs, logs: last.logs };
      if (failed.count === INDUSTRY_REFRESH_FAILURES_MAX) {
        failed.logs += 1;
        log().err(`[LUMonitor] industry view ${key}: ${failed.count} builds in a row failed, the page shows the error: ${failed.error}`);
      }
      industryRefreshFailures.set(key, failed);
    })
    .finally(() => { if (industryRefreshes.get(key) === refresh) industryRefreshes.delete(key); });
  return refresh;
}

// #578 F1 (Reviewer 5, cold run 2, 19 Nov): a cache hit used to JSON.stringify + Buffer.from the whole ~2.8 MB answer on the game thread at
// every 5 s poll (hit answers 56-61 ms while the selection took 1.4 ms) and threw ~6-9 MB away each time. Now an entry's payload is
// serialized ONCE (on its first send) without the per-call fields below; every send writes that body and a small tail holding them.
// JSON.parse of the result equals the old body (the per-call keys come last, so a payload's own copy of one is left out of the body).
// Owner: this module. Retained: one Buffer per cache entry, dropped with the entry (eviction, new revision, invalidateIndustryCache);
// all bodies together stay under INDUSTRY_BODY_CACHE_MAX_BYTES (oldest entries lose theirs first; a body over it is sent, not kept).
const INDUSTRY_ANSWER_CALL_KEYS = Object.freeze(["ageMs", "cacheMs", "cacheEntries", "cacheMaximumEntries", "indexRefreshing", "indexAgeMs"]);
const INDUSTRY_BODY_CACHE_MAX_BYTES = 32 * 1024 * 1024;

function industryBodyBytes() {
  let bytes = 0;
  for (const entry of industryCache.values()) if (entry.bodyHead) bytes += entry.bodyHead.length;
  return bytes;
}

function industryBodyHead(entry) {
  if (entry.bodyHead) return { head: entry.bodyHead, empty: entry.bodyEmpty === true, reused: true };
  const base = {};
  for (const key of Object.keys(entry.payload)) {
    if (!INDUSTRY_ANSWER_CALL_KEYS.includes(key)) base[key] = entry.payload[key];
  }
  const json = JSON.stringify(base);
  const head = Buffer.from(json.slice(0, -1), "utf8");     // the object without its closing brace
  const empty = json === "{}";
  if (head.length <= INDUSTRY_BODY_CACHE_MAX_BYTES && industryCache.get(entry.key) === entry) {
    entry.bodyHead = head;
    entry.bodyEmpty = empty;
    let bytes = industryBodyBytes();
    for (const older of industryCache.values()) {                // Map order = least recently used first
      if (bytes <= INDUSTRY_BODY_CACHE_MAX_BYTES) break;
      if (older === entry || !older.bodyHead) continue;
      bytes -= older.bodyHead.length;
      older.bodyHead = null;
    }
  }
  return { head, empty, reused: false };
}

// Sends `answer` (built from `entry` by cachedIndustryAnswer). X-LU-Body-Ms: the serialize time of this send; X-LU-Body-Reused: 1 when the
// entry's body was reused (only the tail was serialized).
function sendIndustryAnswer(response, entry, answer) {
  const startedAt = process.hrtime.bigint();
  const { head, empty, reused } = industryBodyHead(entry);
  const callFields = {};
  for (const key of INDUSTRY_ANSWER_CALL_KEYS) if (answer[key] !== undefined) callFields[key] = answer[key];
  const callJson = JSON.stringify(callFields);
  const tail = Buffer.from(callJson === "{}" ? "}" : (empty ? "" : ",") + callJson.slice(1), "utf8");
  const bodyMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  response.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(head.length + tail.length),
    "Cache-Control": "no-store",
    "X-LU-Body-Ms": bodyMs.toFixed(2),
    "X-LU-Body-Reused": reused ? "1" : "0",
  });
  response.write(head);
  response.end(tail);
}

const INDUSTRY_READINESS_CONTRACT = "lu-industry-readiness/1";

/**
 * A bounded startup receipt derived from the same live projection as the
 * Industry tab. The ordinary route remains byte-for-byte compatible; this
 * shape is only selected by `readiness=1`, so a watchdog can prove that the
 * station ledger and selected faction joined without serialising thousands of
 * private station rows across two loopback HTTP hops.
 */
function summarizeIndustryReadiness(payload, factionID = 0) {
  const detail = payload && payload.detail;
  const factionStock = payload && payload.sources && payload.sources.factionStock;
  const totals = payload && payload.totals;
  return {
    ok: Boolean(payload && payload.ok === true),
    running: Boolean(payload && payload.running === true),
    source: "live",
    serverTime: toPositiveInt(payload && payload.serverTime, Date.now()),
    reason: payload && payload.reason || null,
    readiness: {
      contract: INDUSTRY_READINESS_CONTRACT,
      factionRows: Array.isArray(payload && payload.factions)
        ? payload.factions.length
        : null,
      totalStations: totals && Number.isSafeInteger(totals.stations)
        ? totals.stations
        : null,
      totalCorporations: totals && Number.isSafeInteger(totals.corporations)
        ? totals.corporations
        : null,
      stationStockRows: factionStock && Number.isSafeInteger(factionStock.stationRows)
        ? factionStock.stationRows
        : null,
      aggregateStockRowsExcluded:
        factionStock && Number.isSafeInteger(factionStock.aggregateRowsExcluded)
          ? factionStock.aggregateRowsExcluded
          : null,
      selectedFactionID: detail && toPositiveInt(detail.factionID, 0) ===
        toPositiveInt(factionID, 0)
        ? toPositiveInt(detail.factionID, 0)
        : null,
      selectedKnown: detail ? detail.known === true : null,
      selectedStations: detail && Array.isArray(detail.stations)
        ? detail.stations.length
        : null,
      selectedCorporations: detail && Array.isArray(detail.corporations)
        ? detail.corporations.length
        : null,
    },
  };
}

function collectGasSites(seams, systemID) {
  const id = Number(systemID);
  if (!Number.isSafeInteger(id) || id <= 0)
    return { ok: false, available: false, error: "Choose a solar system.", sites: [] };
  if (!seams?.gasSites?.inspectGasSites)
    return { ok: false, available: false, error: "Gas site inspection is unavailable.", systemID: id, sites: [] };
  return { ok: true, available: true, systemID: id, sites: seams.gasSites.inspectGasSites(id),
    note: "All ordinary gas sites are anomalies visible without probes. Depleted sites return after at least 24 hours in another system in the same security band." };
}

// ---- the Economy tab's Market view: GET /market ----
//
// The faction-market Phase 0 snapshot (factionMarkets/snapshot.js), built by
// the economy runtime only when this route is asked. The world answer visits
// every economy station x good once (about 2 s on the first call, then a few
// hundred ms), so it is retained for MARKET_CACHE_MS and never refreshed by a
// tick or by /universe. The world build carries no per-item rows (1,684
// stations x ~450 targeted goods would be ~750,000); `stationID` asks for one
// station's item rows instead, a one-station build kept in a small ring.
// `factionID` only picks which station headers and concentration row to send.
// TickGap (b28 run, 18 Nov): the cold world build is ~1 s on the game thread, so it is kept 3 minutes, not one: a Market tab
// left open costs one such pause every 3 minutes, not every minute. The answer carries its age (ageMs).
const MARKET_CACHE_MS = 180_000;
const MARKET_STATION_CACHE_MAX = 8;
const MARKET_TOP_ITEMS = 30;
let marketWorldCache = null;
const marketStationCache = new Map();
// b29 perf M5: the Monitor's answer caches, by entry count, in runtime-performance.
require(path.join(__dirname, "../../utils/holderSizes")).register("luMonitor", () => ({
  territoryCache: territoryAnswers.size(), industryCache: industryCache.size,
  marketStationCache: marketStationCache.size, marketWorldCache: marketWorldCache ? 1 : 0,
}));

// #578: the world build is run in time slices by the economy (getMarketSnapshotSliced); callers that arrive while it runs join the one
// build. An invalidation bumps the epoch, so a build that was started before it never stores its (older) answer.
// An answer built while the public stock cache was not settled (loading, cleared, or cleared during the build) is kept only this long.
const MARKET_UNSETTLED_MS = 10_000;
const MARKET_WORLD_LIMITS = { maxStations: 5_000, maxRowsPerStation: 0, topItems: MARKET_TOP_ITEMS };
let marketWorldBuilding = null;
let marketCacheEpoch = 0;

function invalidateMarketCache() {
  marketWorldCache = null;
  marketStationCache.clear();
  marketCacheEpoch += 1;
  marketWorldBuilding = null;
}

function buildMarket(seams, options) {
  const economy = seams.livingEconomy;
  if (!economy || typeof economy.getMarketSnapshot !== "function") {
    return { running: false, reason: INDUSTRY_TAB_SEAM_REASON };
  }
  try {
    // LU JOB M3: the economy's market snapshot is a named phase (luMonitor.market:<world|station>).
    return blockLedger.measurePhase("luMonitor.market", options && options.stationID ? "station" : "world",
      () => economy.getMarketSnapshot(options)) || { running: false, reason: "the living economy gave no market answer" };
  } catch (error) {
    return { running: false, reason: `the living economy failed to report its market: ${error.message}` };
  }
}

function freshMarket(entry, nowMs) {
  return entry && nowMs >= entry.cachedAtMs && nowMs - entry.cachedAtMs < (entry.shortLived ? MARKET_UNSETTLED_MS : MARKET_CACHE_MS);
}

function storeMarketWorld(built, nowMs) {
  const snapshot = built.snapshot || null;
  const unsettled = built.stockUnsettled === true ||
    Boolean(built.sources && built.sources.publicStock && built.sources.publicStock.state !== "available");
  marketWorldCache = { cachedAtMs: nowMs, ...(unsettled ? { shortLived: true } : {}), built: {
    running: built.running === true, reason: built.reason || null, sources: built.sources || null,
    flags: built.flags || null,
    // b22 R2: the restock row (cursor, pass time, counts); absent while the switch is off.
    npcRestock: built.npcRestock || null,
    // b25 L1: import / markdown counters; absent while both L1 switches are off.
    marketL1: built.marketL1 || null,
    snapshot: snapshot && { ...snapshot, stations: snapshot.stations.map((station) => {
      const { rows, rowsTruncated, ...header } = station;
      return header;
    }) } } };
}

async function buildMarketSliced(seams, options) {
  const economy = seams.livingEconomy;
  if (!economy || typeof economy.getMarketSnapshotSliced !== "function") return buildMarket(seams, options);
  try {
    return (await economy.getMarketSnapshotSliced(options)) || { running: false, reason: "the living economy gave no market answer" };
  } catch (error) {
    return { running: false, reason: `the living economy failed to report its market: ${error.message}` };
  }
}

/**
 * The route's world answer without holding the game thread: when the cached build is stale the economy builds the next one in time
 * slices and every caller meanwhile awaits that one build (no second build, no stale answer). A station drill-down is one station's
 * goods (small) and stays synchronous. The answer is the one `cachedMarket` gives from the cache the build just filled.
 */
async function cachedMarketSliced(seams, options = {}) {
  const nowMs = toPositiveInt(options.nowMs, Date.now());
  if (toPositiveInt(options.stationID, 0) || freshMarket(marketWorldCache, nowMs)) return cachedMarket(seams, options);
  if (!marketWorldBuilding) {
    const epoch = marketCacheEpoch;
    const building = buildMarketSliced(seams, { nowMs, limits: MARKET_WORLD_LIMITS })
      .then((built) => {
        if (epoch === marketCacheEpoch) storeMarketWorld(built, nowMs);
        return built;
      })
      .finally(() => { if (marketWorldBuilding === building) marketWorldBuilding = null; });
    marketWorldBuilding = building;
  }
  await marketWorldBuilding;
  return cachedMarket(seams, { ...options, nowMs });
}

function cachedMarket(seams, options = {}) {
  const nowMs = toPositiveInt(options.nowMs, Date.now());
  const factionID = toPositiveInt(options.factionID, 0);
  const stationID = toPositiveInt(options.stationID, 0);
  if (stationID) {
    let entry = marketStationCache.get(stationID);
    if (!freshMarket(entry, nowMs)) {
      const built = buildMarket(seams, { nowMs, stationID,
        limits: { maxStations: 1, maxRowsPerStation: 500, topItems: 0 } });
      const station = built.snapshot && built.snapshot.stations && built.snapshot.stations[0];
      entry = { cachedAtMs: nowMs, answer: {
        ok: true, running: built.running === true, reason: built.reason || null,
        sources: built.sources || null, station: station || null } };
      marketStationCache.delete(stationID);
      marketStationCache.set(stationID, entry);
      while (marketStationCache.size > MARKET_STATION_CACHE_MAX) {
        marketStationCache.delete(marketStationCache.keys().next().value);
      }
    }
    return { ...entry.answer, serverTime: nowMs, ageMs: nowMs - entry.cachedAtMs, cacheMs: MARKET_CACHE_MS };
  }
  if (!freshMarket(marketWorldCache, nowMs)) {
    storeMarketWorld(buildMarket(seams, { nowMs, limits: MARKET_WORLD_LIMITS }), nowMs);
  }
  const { running, reason, sources, flags, npcRestock, marketL1, snapshot } = marketWorldCache.built;
  const concentration = snapshot && snapshot.concentration;
  return {
    ok: true, running, reason, sources, flags, ...(npcRestock ? { npcRestock } : {}), ...(marketL1 ? { marketL1 } : {}), serverTime: nowMs,
    ageMs: nowMs - marketWorldCache.cachedAtMs, cacheMs: MARKET_CACHE_MS,
    factionID,
    market: snapshot && {
      asOfMs: snapshot.asOfMs, summary: snapshot.summary, items: snapshot.items,
      // #355: buying and the trade history, so a quiet market is not a mystery.
      buyingGuards: snapshot.buyingGuards, stationTradeHistogram: snapshot.stationTradeHistogram,
      topAsksByBrokerFee: snapshot.topAsksByBrokerFee,
      // b22 C3: the shared daily broker budget per faction (budget, spent), read-only.
      brokerBudgets: snapshot.brokerBudgets,
      // b22 C3 3b: the datacore sale pile per faction {factionID, cap, held, byType}, read-only.
      datacoreSalePiles: snapshot.datacoreSalePiles,
      // Phantom (system-funded) buy orders: rows live, next rolls, ISK paid vs the world ceiling.
      phantomBids: snapshot.phantomBids,
      concentration: concentration && {
        windowStartMs: concentration.windowStartMs, windowEndMs: concentration.windowEndMs,
        coverage: concentration.coverage, overall: concentration.overall,
        faction: concentration.factions.find((row) => row.factionID === factionID) || null,
      },
      // The selected faction's stations only; the world list is 1,684 long.
      stations: factionID ? snapshot.stations.filter((station) => station.factionID === factionID) : [],
      completeFitDepth: snapshot.completeFitDepth, limits: snapshot.limits,
    },
  };
}

// ---- the Market workspace: GET /market/orders and GET /market/stock-check (b23 C1 + C3) ----
//
// Faction orders and phantom bids, filtered and paged, plus a one-shop stock spot check. The
// cost rules live in marketOrders.js; this half only joins station, system and item names onto
// the rows a request returns.
let marketOrdersReader = null;

// Whether this mount may send debug market data (who posted an order, order IDs). This bridge is
// the operator (debug) Monitor, so it may unless EVEJS_LU_MONITOR_MARKET_DEBUG says otherwise; a
// later player Monitor mounts the reader with it off, and then `debug=1` in a URL changes nothing.
function marketDebugAllowed() {
  const raw = String(process.env.EVEJS_LU_MONITOR_MARKET_DEBUG || "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}

function marketOrders(seams) {
  if (!marketOrdersReader) {
    const describeStation = (stationID) => {
      const row = seams.worldData && typeof seams.worldData.getStationByID === "function"
        ? seams.worldData.getStationByID(stationID) : null;
      if (!row) return null;
      const systemID = toPositiveInt(row.solarSystemID, 0);
      let regionID = toPositiveInt(row.regionID, 0);
      if (!regionID && systemID && typeof seams.worldData.getSolarSystemByID === "function") {
        regionID = toPositiveInt((seams.worldData.getSolarSystemByID(systemID) || {}).regionID, 0);
      }
      return { systemID, regionID };
    };
    const nameRow = (row) => {
      const station = nameStation(seams, row.stationID, new Map()) || {};
      const named = { ...row, stationName: station.stationName || null, systemName: station.systemName || null,
        security: station.security ?? null, typeName: row.typeID ? describeType(seams, row.typeID).typeName : null };
      // Who posted it is debug data, so its name is joined only onto a debug row.
      if (row.debug && row.debug.factionID) {
        let factionName = null;
        try {
          const owner = seams.corporations && typeof seams.corporations.getOwnerLookupRecord === "function"
            ? seams.corporations.getOwnerLookupRecord(row.debug.factionID) : null;
          factionName = owner && owner.ownerName ? String(owner.ownerName) : null;
        } catch (_error) { factionName = null; }
        named.debug = { ...row.debug, factionName };
      }
      return named;
    };
    marketOrdersReader = require(path.join(__dirname, "marketOrders")).createMarketOrdersReader({
      economy: seams.livingEconomy, describeStation, nameRow, allowDebug: marketDebugAllowed() });
  }
  return marketOrdersReader;
}

function marketOrdersQuery(url) {
  const query = new URL(String(url || "/"), "http://localhost").searchParams;
  const typeIDs = String(query.get("typeIDs") || "").split(",").map((value) => toPositiveInt(value, 0)).filter(Boolean);
  return {
    ownerKind: query.get("owner") || "", side: query.get("side") || "",
    factionID: query.get("factionID") || 0, regionID: query.get("regionID") || 0,
    systemID: query.get("systemID") || 0, stationID: query.get("stationID") || 0,
    typeIDs: typeIDs.slice(0, 50), sort: query.get("sort") || "", dir: query.get("dir") || "",
    page: query.get("page") || 0, pageSize: query.get("pageSize") || 0,
    afterStationID: query.get("afterStationID") || 0, afterTypeID: query.get("afterTypeID") || 0,
    debug: query.get("debug") === "1",
  };
}

// Every ice and gas site in the world for the Atlas list, read from indexes
// (never by visiting systems, never seeding one). Each half reports itself
// unavailable on its own, so a tree without gas still lists its ice.
function collectResourceSites(seams, nowMs = Date.now()) {
  const gasReady = Boolean(seams?.gasSites?.listGasSites && seams?.dungeonUniverse?.listGasPlacementGroups);
  const iceReady = Boolean(seams?.iceAuthority?.listIceSystemAuthorityRows && seams?.dungeonRuntime?.listInstancesByFamily);
  const curseRead = seams?.livingUniverse?.inspect?.listCurseMiningSlots;
  if (!gasReady && !iceReady) return { ok: false, available: false, error: "Ice and gas site reads are unavailable.", gas: [], ice: [] };
  const systemName = id => seams.worldData?.getSolarSystemByID?.(Number(id))?.solarSystemName || null;
  const built = require("../resourceSiteAtlas").buildResourceSites({ nowMs, systemName,
    gasSites: gasReady ? seams.gasSites.listGasSites() : [],
    gasGroups: gasReady ? seams.dungeonUniverse.listGasPlacementGroups() : [],
    iceRows: iceReady ? seams.iceAuthority.listIceSystemAuthorityRows() : [],
    iceInstances: iceReady ? seams.dungeonRuntime.listInstancesByFamily("ice")
      .filter(row => String(row.siteOrigin || "").toLowerCase() === "generatedmining") : [],
    curseSlots: typeof curseRead === "function" ? curseRead() || [] : [] });
  return { ok: true, available: true, serverTime: nowMs, gasAvailable: gasReady, iceAvailable: iceReady,
    curseAvailable: typeof curseRead === "function", ...built,
    note: "Gas: one site per group of four systems in a band; an unvisited group's site appears when a ship first " +
      "enters its listed system. Ice: the systems that host ice belts; a belt appears when a ship enters. " +
      "Curse ore: 3 to 12 sites per Curse system; a mined site is replaced 24 real hours after it was first mined." };
}

// b23 L3: the panel polls every 5 s and a read runs on the game thread. A read
// that holds it is named in the [TickGap] line (the part before its first await).
// LU JOB M2 (20 Nov 2026): the read is named by its route - the slow-timer line says
// `luMonitor.request:/industry`, and the synchronous part is a `luMonitor.route:<route>` phase in the
// performance capture (a phase, so the blockers measured inside it, e.g. universeRead, keep their own
// rows). Names come from this FIXED list of the router's paths (no query, no ids - every id is a query
// parameter here); anything else counts as "other", so the label set cannot grow (R7 MUST 2).
const blockLedger = require(path.join(__dirname, "../../utils/mainThreadBlockLedger"));
const MEASURED_ROUTES = new Set([
  "/", "/health", "/context", "/alliance", "/universe", "/universe/retirements", "/universe/settings", "/industry",
  "/losses", "/battles", "/battle", "/events", "/doctrines", "/fit", "/fitdetail", "/pilots", "/pilots/systems",
  "/market", "/market/orders", "/market/station", "/market/type", "/market/type/regions", "/market/history",
  "/market/pulse", "/market/stock-check", "/killmail", "/features", "/resource-sites", "/gas-sites", "/fleets",
  "/fleet", "/conflicts", "/territory", "/calls",
  "/player/market/orders", "/player/market/station", "/player/market/type", "/player/market/type/regions",
  "/player/market/history", "/player/market/pulse", "/player/killmail", "/player/killmails", "/player/features",
  "/player/settings", "/player/market/items", "/player/character", "/player/orders", "/players/inventory",
  "/hire", "/order", "/dismiss", "/rats", "/ratclear", "/wreckclear", "/teleport", "/allianceskirmish", "/fcduel",
  "/mixedduel",
]);
function measuredRouteName(request) {
  const route = String((request && request.url) || "").split("?", 1)[0].replace(/\/+$/, "") || "/";
  return MEASURED_ROUTES.has(route) ? route : "other";
}
function measuredHandleRequest(seams, request, response) {
  const route = measuredRouteName(request);
  const startedAtPerfMs = performance.now();
  try {
    return blockLedger.measurePhase("luMonitor.route", route, () => handleRequest(seams, request, response));
  } finally {
    blockLedger.noteTimerRun(`luMonitor.request:${route}`, startedAtPerfMs, performance.now() - startedAtPerfMs);
  }
}

async function handleRequest(seams, request, response) {
  const route = String(request.url || "").split("?", 1)[0].replace(/\/+$/, "") || "/";

  if (request.method === "GET" && (route === "/health" || route === "/")) {
    sendJSON(response, 200, { ok: true, service: "luMonitorBridge", serverTime: Date.now() });
    return;
  }

  if (!isAuthorized(request)) {
    sendJSON(response, 401, { ok: false, error: "bad or missing bridge token" });
    return;
  }

  if (request.method === "GET" && route === "/context") {
    sendJSON(response, 200, buildContext(seams));
    return;
  }

  if (request.method === "GET" && route === "/players/inventory") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, collectPlayerInventory(seams, {
      characterID: query.get("characterID") || 0,
      source: query.get("source") || "cargo",
    }));
    return;
  }

  if (request.method === "GET" && route === "/alliance") {
    sendJSON(response, 200, collectAlliances(seams));
    return;
  }

  if (request.method === "GET" && route === "/universe/retirements") {
    sendJSON(response, 200, collectRetirements(seams));
    return;
  }

  if (request.method === "GET" && route === "/universe") {
    // LU JOB M5c: the panel's read serves the kept status past its window and reads the next one as its own task.
    const payload = collectUniverse(seams, Date.now(), { offRequest: true });
    // ?verify=1 (b22 A1b): an operator asks for the drift check, which runs the
    // full walk. Rate limited, so a held-down refresh cannot become the load.
    const verify = new URL(String(request.url || "/"), "http://localhost").searchParams.get("verify");
    if (verify === "1" && payload.running === true) payload.verify = runUniverseVerify(seams);
    if (universeVerifyResult) payload.statusVerifiedAtMs = universeVerifyResult.verifiedAtMs;
    sendJSON(response, 200, payload);
    return;
  }

  if (request.method === "GET" && route === "/industry") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    const factionID = query.get("factionID");
    const { answer, entry } = cachedIndustryAnswer(seams, {
      factionID,
      corporationID: query.get("corporationID"),
      stationRows: query.get("stationRows") === "1",
      detail: query.get("detail"),
      sectionOffset: query.get("offset"),
      sectionLimit: query.get("limit"),
      minRebuildMs: query.get("readiness") === "1" ? 0 : INDUSTRY_MIN_REBUILD_MS,
      warmOffRequest: query.get("readiness") !== "1",       // LU JOB M5 (R14 MUST 1): nothing to show -> warming + build in turns
    });
    if (query.get("readiness") === "1") sendJSON(response, 200, summarizeIndustryReadiness(answer, factionID));
    else if (entry) sendIndustryAnswer(response, entry, answer);
    else sendJSON(response, 200, answer);
    return;
  }

  if (request.method === "GET" && route === "/losses") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, cachedLosses(seams, { limit: query.get("limit") || 200 }));
    return;
  }

  if (request.method === "GET" && route === "/battles") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, collectBattles(seams, {
      limit: query.get("limit") || 100,
      minLosses: query.get("minLosses") || 1,
      kind: query.get("kind") || "",
    }));
    return;
  }

  if (request.method === "GET" && route === "/battle") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, collectBattle(seams, query.get("id") || ""));
    return;
  }

  if (request.method === "GET" && route === "/events") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, await collectEventsSliced(seams, {
      since: query.get("since") || 0,
      kinds: query.get("kinds") || "",
      limit: query.get("limit") || 100,
    }));
    return;
  }

  if (request.method === "GET" && route === "/doctrines") {
    sendJSON(response, 200, await cachedDoctrines(seams));
    return;
  }

  if (request.method === "GET" && route === "/universe/settings") {
    sendJSON(response, 200, readUniverseSettings(seams));
    return;
  }

  if (request.method === "GET" && route === "/fit") {
    // The first route here that takes a parameter. The base is a throwaway;
    // request.url on a server is always a path, never absolute.
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, collectFits(seams, query.get("characterID")));
    return;
  }

  if (request.method === "GET" && route === "/fitdetail") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, collectFitDetail(seams, {
      actorID: query.get("actorID") || "",
      characterID: query.get("characterID") || 0,
      entityID: query.get("entityID") || 0,
    }));
    return;
  }

  if (request.method === "GET" && route === "/pilots") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, await cachedUniversePilots(seams, {
      text: query.get("q") || "",
      systemID: query.get("system") || 0,
      limit: query.get("limit") || 100,
      page: query.get("page") || 0,
      role: query.get("role") || "",
      corporation: query.get("corp") || "",
      hullGroup: query.get("hull") || "",
      presence: query.get("presence") || "",
      hasCargo: query.get("cargo") === "carrying",
      regionID: query.get("region") || 0,
      uncovered: query.get("uncovered") === "1",
      sort: query.get("sort") || "",
      dir: query.get("dir") || "",
      activity: query.get("activity") || "",
      module: query.get("module") || "",
    }));
    return;
  }

  if (request.method === "GET" && route === "/pilots/systems") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, collectPilotSystems(seams, {
      all: query.get("all") === "1",
      role: query.get("role") || "",
      corporation: query.get("corp") || "",
      hullGroup: query.get("hull") || "",
      hasCargo: query.get("cargo") === "carrying",
      module: query.get("module") || "",
    }));
    return;
  }

  if (request.method === "GET" && route === "/market") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, await cachedMarketSliced(seams, {
      factionID: query.get("factionID"), stationID: query.get("stationID"),
    }));
    return;
  }

  if (request.method === "GET" && route === "/market/orders") {
    sendJSON(response, 200, await marketOrders(seams).orders(marketOrdersQuery(request.url)));
    return;
  }

  // ---- the player Monitor (b23 O6) ----
  // These routes never send debug data, whatever the query says and whatever this mount allows:
  // the market reader is narrowed per call, the killmail list carries no sides or IDs beyond the
  // kill, and the settings are the four sandbox options only.
  if (request.method === "GET" && route === "/player/character") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, collectPlayerCharacter(seams, Date.now(), query.get("characterID") || 0));
    return;
  }

  if (request.method === "GET" && route === "/player/orders") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, await collectPlayerOrders(seams, Date.now(), query.get("characterID") || 0));
    return;
  }

  if (request.method === "GET" && route === "/player/market/orders") {
    const query = { ...marketOrdersQuery(request.url), debug: false, ownerKind: "", factionID: 0 };
    sendJSON(response, 200, playerMarketAnswer(await marketOrders(seams).orders(query, { allowDebug: false })));
    return;
  }

  // b26 L5: one station's market (marketBrowser.js); the player route whitelists its fields.
  if (request.method === "GET" && (route === "/market/station" || route === "/player/market/station" ||
    route === "/market/type" || route === "/player/market/type" ||
    route === "/market/type/regions" || route === "/player/market/type/regions" ||
    route === "/market/history" || route === "/player/market/history" ||
    route === "/market/pulse" || route === "/player/market/pulse" || route === "/player/market/items")) {
    sendJSON(response, 200, await require(path.join(__dirname, "marketBrowserRoutes")).answer(seams, route, request.url));
    return;
  }

  // b26 #532: one killmail (killmailViewRoutes.js); the player route lists only player/LU kills.
  if (request.method === "GET" && (route === "/killmail" || route === "/player/killmail")) {
    sendJSON(response, 200, require(path.join(__dirname, "killmailViewRoutes")).answer(seams, route, request.url));
    return;
  }

  if (request.method === "GET" && route === "/player/killmails") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    const routes = require(path.join(__dirname, "killmailViewRoutes"));
    sendJSON(response, 200, { ok: true, running: true, ...routes.playerKillmailsAnswer(
      battleReportsFor(seams).listKills({ page: query.get("page") || 0, kind: query.get("kind") || "all",
        sort: query.get("sort") || "time", dir: query.get("dir") || "desc", q: query.get("q") || "" })) });
    return;
  }

  // b26 #530: the outside-PR features' settings (featureSettings.js); the player list is a subset.
  if (request.method === "GET" && (route === "/features" || route === "/player/features")) {
    sendJSON(response, 200, require(path.join(__dirname, "featureSettings"))
      .readFeatureSettings({ config: seams.config, resize: lastResizeOf(seams) }, route === "/features" ? "debug" : "player"));
    return;
  }

  if (request.method === "GET" && route === "/player/settings") {
    sendJSON(response, 200, readPlayerSettings(seams));
    return;
  }

  if (request.method === "GET" && route === "/market/stock-check") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, await marketOrders(seams).stockCheck({ stationID: query.get("stationID") || 0 }));
    return;
  }

  if (request.method === "GET" && route === "/resource-sites") {
    sendJSON(response, 200, collectResourceSites(seams));
    return;
  }

  if (request.method === "GET" && route === "/gas-sites") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, collectGasSites(seams, query.get("system")));
    return;
  }

  if (request.method === "GET" && route === "/fleets") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, collectFleets(seams, {
      all: query.get("all") === "1",
      corporation: query.get("corp") || "",
    }));
    return;
  }

  if (request.method === "GET" && route === "/fleet") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, lookupFleet(seams, query.get("id") || ""));
    return;
  }

  if (request.method === "GET" && route === "/conflicts") {
    sendJSON(response, 200, collectConflicts(seams));
    return;
  }

  if (request.method === "GET" && route === "/territory") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, await cachedTerritory(seams, {
      windowMs: query.get("window") || undefined,
      corporationID: query.get("corp") || 0,
      limit: query.get("limit") || 100,
    }));
    return;
  }

  if (request.method === "GET" && route === "/calls") {
    const query = new URL(String(request.url || "/"), "http://localhost").searchParams;
    sendJSON(response, 200, collectHelpCalls(seams, { all: query.get("all") === "1" }));
    return;
  }

  const POST_ROUTES = {
    "/hire": performHire,
    "/order": performOrder,
    "/dismiss": performDismiss,
    "/rats": performSpawnRats,
    "/ratclear": performClearRats,
    "/wreckclear": performClearWrecks,
    "/teleport": performTeleport,
    "/allianceskirmish": performAllianceSkirmish,
    "/fcduel": performFcDuel,
    "/mixedduel": performMixedDuel,
    "/universe/settings": applyUniverseSettings,
    "/player/settings": applyPlayerSettings,
    // b26 #530 (featureSettings.js).
    "/features": (routeSeams, body) => require(path.join(__dirname, "featureSettings"))
      .applyFeatureSettings({ config: routeSeams.config }, body, "debug"),
    "/player/features": (routeSeams, body) => require(path.join(__dirname, "featureSettings"))
      .applyFeatureSettings({ config: routeSeams.config, resize: lastResizeOf(routeSeams) }, body, "player"),
  };

  if (request.method === "POST" && Object.prototype.hasOwnProperty.call(POST_ROUTES, route)) {
    let body;
    try {
      body = await readBody(request);
    } catch (error) {
      sendJSON(response, error.statusCode || 400, { success: false, message: error.message });
      return;
    }
    const result = await POST_ROUTES[route](seams, body);
    sendJSON(response, result.statusCode, result.body);
    return;
  }

  sendJSON(response, 404, { ok: false, error: `no such route: ${request.method} ${route}` });
}

function writeHandshake(host, port) {
  const target = handshakePath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const payload = {
    host,
    port,
    token: bridgeToken,
    pid: process.pid,
    startedAtMs: Date.now(),
  };
  // 0600 is honoured on POSIX and ignored on Windows, where the file inherits
  // the ACL of _local/ -- the same protection the game store itself has.
  fs.writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
}

/**
 * True when the handshake on disk names a live process that is not this one.
 *
 * The token in that file is the only copy -- the bridge keeps it in memory and
 * writes it once, at listen. So deleting another process's handshake does not
 * inconvenience it, it permanently locks the panel out until that server
 * restarts. Worth a syscall to check before unlinking.
 */
function handshakeBelongsToAnotherLiveProcess() {
  let pid = 0;
  try {
    pid = Math.trunc(Number(JSON.parse(fs.readFileSync(handshakePath(), "utf8")).pid) || 0);
  } catch (_error) {
    return false; // absent, or unreadable and therefore not worth protecting
  }
  if (!pid || pid === process.pid) return false;
  try {
    // Signal 0 tests for existence without delivering anything.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to another user, which still counts.
    return error && error.code === "EPERM";
  }
}

function removeHandshake(options = {}) {
  if (options.onlyIfOurs === true && handshakeBelongsToAnotherLiveProcess()) {
    log().debug("[LUMonitor] leaving the handshake alone; it belongs to a running server");
    return false;
  }
  try {
    fs.unlinkSync(handshakePath());
  } catch (_error) { /* already gone */ }
  return true;
}

function start() {
  if (httpServer) return httpServer;
  const seams = loadHirelingSeams();
  if (!seams) {
    log().debug("[LUMonitor] bridge not started: no industrial hirelings module in this tree");
    return null;
  }

  bridgeToken = crypto.randomBytes(32).toString("hex");
  const port = resolvePort();

  httpServer = http.createServer((request, response) => {
    Promise.resolve(measuredHandleRequest(seams, request, response)).catch((error) => {
      log().err(`[LUMonitor] request failed: ${error.message}`);
      if (!response.headersSent) {
        sendJSON(response, 500, { ok: false, error: error.message });
      }
    });
  });

  httpServer.on("error", (error) => {
    log().err(`[LUMonitor] bridge could not listen on ${DEFAULT_HOST}:${port}: ${error.message}`);
    httpServer = null;
    removeHandshake();
  });

  httpServer.listen(port, DEFAULT_HOST, () => {
    writeHandshake(DEFAULT_HOST, port);
    log().debug(`[LUMonitor] hire bridge on http://${DEFAULT_HOST}:${port} (token in ${handshakePath()})`);
  });

  if (!unregisterShutdownHook) {

    unregisterShutdownHook = engine.gameStore.registerShutdownHook("lu-monitor-bridge", () => {
      removeHandshake();
      if (httpServer) {
        httpServer.close();
        httpServer = null;
      }
    });
  }

  return httpServer;
}

module.exports = {
  enabled: true,
  serviceName: "luMonitorBridge",
  exec() {
    if (isDisabledByEnvironment()) {
      log().debug("[LUMonitor] bridge disabled by EVEJS_LU_MONITOR_BRIDGE");
      // Clear a handshake left by a previous run of this tree, so the panel
      // does not chase a dead port -- but never one a live server is relying on.
      removeHandshake({ onlyIfOurs: true });
      return null;
    }
    return start();
  },
  __testing: {
    UNIVERSE_STATUS_STALE_MAX_MS,
    universeStatusRefreshing: () => universeStatusRefresh !== null,
    slowSlicedBuilds: () => slowSlicedBuilds,
    industryRefreshFailure: (key) => industryRefreshFailures.get(key) || null,
    INDUSTRY_REFRESH_FAILURES_MAX,
    SLOW_SLICED_TURN_MS,
    pilotModuleNames,
    lastResizeOf,
    runUniverseVerify,
    cachedReplacementCosts,
    collectRetirements,
    handleRequest,
    measuredHandleRequest,
    measuredRouteName,
    INDUSTRY_MIN_REBUILD_MS,
    INDUSTRY_REFRESH_STALE_MAX_MS,
    collectIndustrySteps,
    industryLastRefresh: () => industryLastRefresh,
    industryRefreshing: (key) => (industryRefreshes.get(key) || {}).promise || null,
    cachedUniversePilots,
    collectUniversePilotsSteps,
    PILOTS_ANSWER_REUSE_MS,
    PILOTS_ANSWER_STALE_MAX_MS,
    PILOTS_ANSWER_MAX_ENTRIES,
    PILOTS_MAX_BUILDS,
    TERRITORY_ANSWER_STALE_MAX_MS,
    territoryLastBuild: () => territoryAnswers.lastBuild(),
    EVENT_SOURCES_STALE_MAX_MS,
    eventSourcesLastBuild: () => eventSourceAnswers.lastBuild(),
    pilotsLastBuild: () => pilotsLastBuild,
    pilotsAnswerCount: () => pilotsAnswers.size,
    MEASURED_ROUTES,
    collectPlayerCharacter,
    collectPlayerOrders,
    collectPlayerInventory,
    setBridgeTokenForTest(token) { bridgeToken = token; },
    DEFAULT_HANDSHAKE_PATH,
    DEFAULT_HOST,
    handshakePath,
    handshakeBelongsToAnotherLiveProcess,
    removeHandshake,
    buildContext,
    collectGasSites,
    collectResourceSites,
    cachedMarket,
    cachedMarketSliced,
    invalidateMarketCache,
    marketOrdersQuery,
    resetMarketOrdersForTest() { marketOrdersReader = null; },
    PLAYER_SETTINGS,
    PLAYER_MARKET_ROW_FIELDS,
    playerMarketAnswer,
    readPlayerSettings,
    applyPlayerSettings,
    MARKET_CACHE_MS,
    collectAlliances,
    collectCatalog,
    collectUniverse,
    statusCacheMs,
    collectIndustry,
    cachedIndustry,
    cachedIndustryAnswer,
    sendIndustryAnswer,
    industryBodyBytes,
    INDUSTRY_BODY_CACHE_MAX_BYTES,
    summarizeIndustryReadiness,
    INDUSTRY_READINESS_CONTRACT,
    collectLosses,
    cachedLosses,
    invalidateIndustryCache,
    INDUSTRY_CACHE_MS,
    INDUSTRY_CACHE_MAX_ENTRIES,
    collectBattles,
    collectBattle,
    invalidateBattleReports,
    collectEvents,
    collectEventsSliced,
    readEventSourcesSteps,
    invalidateEventsCache,
    EVENT_KINDS,
    cachedDoctrines,
    invalidateDoctrinesCache,
    describeDepositCrew,
    collectRoutes,
    applyUniverseSettings,
    readUniverseSettings,
    universeSettingsRevision,
    invalidateUniverseCache,
    UNIVERSE_SETTINGS,
    collectFits,
    collectFitDetail,
    collectConflicts,
    collectHelpCalls,
    collectTerritory,
    collectTerritorySteps,
    cachedTerritory,
    invalidateTerritoryCache,
    collectIndustrialists,
    MANUFACTURER_ROLE,
    collectPilots,
    collectPilotSystems,
    collectFleets,
    lookupFleet,
    describeFleetName,
    collectRatCatalog,
    collectUniversePilots,
    describeCorporationHome,
    pilotCarriesCargo,
    describeEntityFit,
    describeFlightCargo,
    describeLiveCargo,
    describeVirtualCargo,
    describeVirtualFit,
    holdLabel,
    listHoldDefinitions,
    isDisabledByEnvironment,
    loadHirelingSeams,
    performAllianceSkirmish,
    performClearRats,
    performClearWrecks,
    performFcDuel,
    performMixedDuel,
    performDismiss,
    performHire,
    performOrder,
    performSpawnRats,
    performTeleport,
    ratCommandSucceeded,
    teleportCommandSucceeded,
    resolvePort,
    RAT_CLEAR_RADIUS_METERS,
    RAT_DELIVERIES,
    // Tests run in the tree they are testing, where the real logger writes to
    // server/logs/server.log -- possibly while a server is writing to it too.
    useLogger(stub) { logModule = stub; },
  },
};
