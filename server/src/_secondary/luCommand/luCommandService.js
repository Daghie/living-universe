"use strict";

// LU Command: the server half of an RTS layer on the client's star map, for hiring
// crews and ordering them. Every hire and order goes through executeIndustrialHirelingCommand,
// the same path as /hireling and LU Monitor, so its rules and messages apply
// unchanged. Methods take and return JSON text, like the client module expects.
// docs/CLIENT-UI-DELIVERY.md

const path = require("node:path");
const { createCrewGrid, SNAPSHOT_RADIUS_METERS } = require("./crewGrid");

const SERVICE_NAME = "luCommand";
const MODULE_ID = "luCommand";
const VERSION = "0.20.0";
const MAX_REQUEST_BYTES = 4096;
const CLIENT_ERROR_LINES_PER_MINUTE = 20;
const CLIENT_ERROR_TEXT_LIMIT = 3000;
const OPEN_NOTIFY = "OnLuCommandOpen";
const OPEN_VIEW_NOTIFY = "OnLuCommandOpenView";
const OPEN_CORP_NOTIFY = "OnLuCommandOpenCorp";
const CORP_REFUSALS = Object.freeze({
  PLAYER_CORP_CEO_REQUIRED: "Only the CEO can change a member's career.",
  PLAYER_CORP_MEMBER_NOT_FOUND: "That pilot is not an NPC member of your corporation.",
  PLAYER_CORP_MEMBER_ROLE_INVALID: "Unknown career.",
  PLAYER_CORP_REQUIRED: "Found or join a player corporation first.",
  PLAYER_CORP_HOME_REQUIRED: "Your corporation has no HQ station.",
  PLAYER_CORP_OFFICE_REQUIRED: "Rent an office at your HQ first: the corp hangar is there.",
  PLAYER_CORP_MEMBER_NOT_HOME: "That member is not docked at home.",
  PLAYER_CORP_MEMBER_CANNOT_FLY: "That member cannot fly that hull yet.",
  PLAYER_CORP_HULL_NOT_IN_HANGAR: "That hull is no longer in the home office's hangar.",
  PLAYER_CORP_HULL_NOT_ISSUED: "That member holds no such corp hull.",
});
const SHIP_REFUSALS = Object.freeze({
  ...CORP_REFUSALS,
  PLAYER_CORP_CEO_REQUIRED: "Only the CEO can issue or take back corp hulls.",
});

const ORDER_VERBS_BY_ROLE = Object.freeze({
  miner: ["mine", "standby", "home", "withdraw"],
  hauler: ["haul", "standby", "home", "withdraw"],
  combat: ["escort", "standby", "home", "withdraw"],
});
const ORDER_VERBS = new Set(["mine", "haul", "escort", "standby", "home", "withdraw"]);
// Orders for single hulls of a crew on its grid (crewShipOrders); resume hands them back.
const SHIP_ORDER_TEXT = Object.freeze({
  mine: "mine that rock",
  move: "move there",
  approach: "approach",
  orbit: "orbit at 5 km",
  stop: "stop",
  unload: "jettison their holds for the hauler",
  resume: "back to the crew's own choices",
});
const TARGETED_SHIP_ORDERS = new Set(["mine", "approach", "orbit"]);
const MAX_SHIPS_PER_ORDER = 40;
const MAX_LISTED_SHIPS = 40;
const OPERATOR_KIND = "industrial_hireling";
// Player corp op squads ride in the crew list under serials no hired crew
// reaches: base + op serial * 10 + the squad's index.
const OP_SERIAL_BASE = 100000;
// The index must stay under 10: it is the serial's last digit.
const OP_SQUAD_ORDER = Object.freeze(["miner", "hauler", "escort", "dps", "logi", "tackle", "scout"]);
const OP_SQUAD_TAG = Object.freeze({ miner: "M", hauler: "H", escort: "E", dps: "D", logi: "L", tackle: "T", scout: "S" });
const OP_CALLED_STATUSES = new Set(["rallying", "running", "returning"]);
const OP_WORK_VERB = Object.freeze({ miner: "mine", hauler: "haul", combat: "escort" });
const OP_COMBAT_TYPES = new Set(["fleet", "roam"]);
// A combat op's hulls take the player's orders one by one (Phase 10); what
// each names is checked by the op (playerCorpCombatControl.js).
const COMBAT_SHIP_ORDER_TEXT = Object.freeze({
  move: "move there",
  approach: "approach",
  orbit: "orbit",
  keep_range: "keep at range",
  align: "align",
  warp: "warp",
  hold: "hold position",
  stop: "stop",
  attack: "attack",
  tackle: "tackle",
  assist: "assist",
  guard: "guard",
  repair: "repair",
  retreat: "warp out of the fight",
  resume: "back to the op's own choices",
});
// Orders whose target may be anywhere in the system: a celestial to warp or align to.
const SYSTEM_TARGET_ORDERS = new Set(["warp", "align"]);
const MAX_RANGE_KM = 150;
const FLEET_ORDERS = new Set(["primary", "secondary", "clear", "formation"]);
const MEMBER_ORDERS = new Set(["home", "join"]);
// Orders a pilot may send: a burst of ORDER_BURST, then ORDER_REFILL_PER_SECOND.
const ORDER_BURST = 8;
const ORDER_REFILL_PER_SECOND = 4;
const MAX_ORDER_BUCKETS = 512;
const COMBAT_SKIP_TEXT = Object.freeze({
  not_on_grid: "not on the grid",
  targets_itself: "a ship cannot fly at itself",
  target: "the target does not fit that order",
  too_close_to_warp: "too close to warp",
  queue_full: "8 orders already queued",
});
const SHIP_ORDER_REFUSALS = Object.freeze({
  FLEET_NOT_FOUND: "The crew is not on its grid any more.",
  HAULER_RUNS_ITSELF: "A hauler only flies (move, approach, orbit, stop), and only while it works on grid.",
  NOT_IN_CREW: "That ship is not part of the crew.",
  NO_MINING_LASERS: "That ship has no mining lasers.",
  SHIP_ORDER_TARGETS_ITSELF: "A ship cannot approach or orbit itself.",
});

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function textValue(value) {
  if (value && ["wstring", "token", "rawstr"].includes(value.type)) value = value.value;
  if (Buffer.isBuffer(value)) value = value.toString("utf8");
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_REQUEST_BYTES) {
    throw new Error("LU Command requests are bounded JSON text");
  }
  return value;
}

function decodeRequest(args, allowed) {
  const raw = args && args.length > 0 && args[0] != null ? textValue(args[0]) : "{}";
  const parsed = JSON.parse(raw);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new Error("LU Command request must be an object");
  }
  const unexpected = Object.keys(parsed).filter((key) => !allowed.has(key));
  if (unexpected.length > 0) throw new Error(`Unexpected field: ${unexpected[0]}`);
  return parsed;
}

function characterIDOf(session) {
  const id = toPositiveInt(session && (session.characterID || session.charid), 0);
  if (!id) throw new Error("Select a character first.");
  return id;
}

function sessionSystemID(session) {
  return toPositiveInt(
    session && session._space && session._space.systemID,
    toPositiveInt(session && (session.solarsystemid2 || session.solarsystemid), 0),
  );
}

const COMMAND_OFF_MESSAGE = "LU Command is turned off in this build. LU Corp works as usual (/lucommand corp).";
const COMMAND_ONLY_HANDLERS = Object.freeze(["Handle_GetState", "Handle_GetSystem", "Handle_GetGrid", "Handle_Hire", "Handle_Order", "Handle_ShipOrder"]);

function reply(action) {
  try {
    return JSON.stringify({ success: true, ...action() });
  } catch (error) {
    return JSON.stringify({
      success: false,
      message: String(error && error.message || error).slice(0, 500),
    });
  }
}

async function replyAsync(action) {
  try {
    return JSON.stringify({ success: true, ...(await action()) });
  } catch (error) {
    return JSON.stringify({
      success: false,
      message: String(error && error.message || error).slice(0, 500),
    });
  }
}

function formatIsk(value) {
  return `${Math.round(Number(value) || 0).toLocaleString("en-US")} ISK`;
}

const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII", "XIII", "XIV", "XV",
  "XVI", "XVII", "XVIII", "XIX", "XX"];

// "Amarr VIII - Asteroid Belt 1" is belt 1 of planet VIII. The name carries the
// planet's own numeral; the indexes order the belts.
function beltLabel(belt) {
  const planetIndex = toPositiveInt(belt && belt.celestialIndex, 0);
  const index = toPositiveInt(belt && belt.orbitIndex, 0);
  const name = String(belt && belt.itemName || "");
  const match = /\s([IVXL]+)\s+-\s/.exec(name);
  return {
    planet: match ? match[1] : (ROMAN[planetIndex - 1] || String(planetIndex || "?")),
    planetIndex,
    index,
  };
}

// The tables the Corp window's GetCorp reads (members, corp records, planner/ops/programs state, careers, stats).
const CORP_REPLY_TABLES = Object.freeze([
  "playerCorpMembers", "playerCorporations", "playerCorpPlanning", "playerCorpCareers", "playerCorpMemberStats",
  "corporations",
  // The hangar and Treasury sections (N1 r2): the corp's hangar items, the keyed hangar drops, the corp
  // wallet/spending-reserve state. (The *Hulls row sources feed npcProfiles/npcLoadouts, not a corp table.)
  "items", "playerCorpHangarDrops", "corporationRuntime",
]);

// The reply cache's stamp: one write generation per table above, in order.
const corpReplyStampOf = (generationOf) => CORP_REPLY_TABLES.map((table) => generationOf(table)).join(",");

function createLuCommandService(deps) {
  const {
    BaseService,
    worldData,
    command,
    contracts,
    crewCatalog,
    navigation,
    gates,
    getConfig,
    delivery,
    structureLocation,
    grid,
    // setManagedCrewShipOrders from miningNpcOperations.
    crewOrders,
    // { getService(), getRecruitment(), recruitErrors, describeAcceptance,
    // getSimulation(), describeTreasury(request), getPrograms(), programErrors,
    // describeClaim, getOps(), opErrors }: the player corporation member
    // service, its recruitment, background simulation, programs (buyback and
    // SRP) and operations, each null while not running, their refusals in
    // words, and the Treasury tab.
    corp,
    // (siteID, systemID) -> a hired crew's non-belt site (an ore anomaly or a
    // gas site), or null.
    crewSite = null,
    // (contract, nowMs) -> a gas crew's search as { scanning, scanUntilMs,
    // targetName, searched, total }, or null (industrialHirelingGasSearch).
    gasSearchView = null,
    // (page) -> { page, version, sha, text, source64 } from luCommand/server.js; the Corp window
    // chunk the client fetches on its first open. Null on a server that serves no pages.
    readClientPage = null,
    // () -> string: changes whenever a table the Corp window reads is written (gameStore write generations).
    // Without it GetCorp is never cached.
    corpReplyStamp = null,
    // (line) -> void: appends one line to the client error log (lu-client.log). Null drops them.
    clientLog = null,
    now = () => Date.now(),
  } = deps;
  // N1/F3: GetCorp rebuilt a ~350 KB reply on every ~10 s poll (139 ms median, 2 s worst). The roster part is
  // reused while no corp table was written, no other LU Command request ran (a player action shows at once) and
  // it is under 5 s old. The ops are never cached (coord 15 Dec: a stale 'Returning' op was seen). utils/replyCache.js.
  const corpReplies = require("../../utils/replyCache").createReplyCache({ now, maxAgeMs: 5_000 });
  const readySessions = new WeakSet();
  // CMD-3/CMD-25: what each session's client last told ClientReady, so /lucommand can name the real reason.
  const clientStages = new WeakMap();
  // Client error lines per character in the current minute: a draw loop that fails every tick
  // cannot flood the log (the client throttles too; this is the server's own bound).
  const clientErrorWindow = new Map();

  function stationSystemID(stationID) {
    const station = toPositiveInt(stationID, 0) ? worldData.getStationByID(stationID) : null;
    return toPositiveInt(station && station.solarSystemID, 0);
  }

  // Where the star map draws a crew inside its system: the belt it works, its home
  // station while it is home, otherwise the sun. These are anchors, not ship positions.
  function crewAnchor(crew, site) {
    if (crew.transit || !crew.systemID) return { anchorID: null, position: null };
    let anchorID = null;
    let at = null;
    if (site && toPositiveInt(site.solarSystemID, crew.assignedSystemID) === crew.systemID) {
      anchorID = crew.assignedSiteID;
      at = site.position;
    } else if (crew.homeSystemID === crew.systemID) {
      anchorID = crew.homeStationID;
      at = (worldData.getStationByID(crew.homeStationID) || {}).position;
    }
    if (!at) return { anchorID: null, position: [0, 0, 0] };
    return { anchorID, position: [at.x, at.y, at.z].map((value) => Math.round(Number(value) || 0)) };
  }

  function describeTransit(contract, nowMs) {
    const nav = contract.navigation || {};
    const route = Array.isArray(nav.routeSystemIDs) ? nav.routeSystemIDs.map((id) => toPositiveInt(id, 0)) : [];
    const progress = navigation.describeNavigationProgress(contract, nowMs);
    const legIndex = Math.max(0, Math.trunc(Number(nav.legIndex) || 0));
    if (!progress.inTransit || route.length <= legIndex + 1) return null;
    const departure = Number(nav.departureAtMs) || 0;
    const arrival = Number(nav.arrivalAtMs) || 0;
    return {
      fromSystemID: route[legIndex],
      toSystemID: route[legIndex + 1],
      destinationSystemID: route[route.length - 1],
      route: route.slice(legIndex),
      leg: arrival > departure ? Math.max(0, Math.min(1, (nowMs - departure) / (arrival - departure))) : 1,
      legSeconds: arrival > departure ? Math.round((arrival - departure) / 1000) : 0,
      remainingJumps: progress.remainingJumps,
      remainingSeconds: Math.round(progress.remainingMs / 1000),
    };
  }

  function oreToday(contract, nowMs) {
    const deliveries = contract.oreDeliveries;
    if (!deliveries || deliveries.day !== new Date(nowMs).toISOString().slice(0, 10)) return 0;
    return Math.round(Number(deliveries.dayM3) || 0);
  }

  // A crew's hulls for the map's hover card: type and pilot, at most MAX_LISTED_SHIPS.
  function shipList(entries) {
    return entries.filter(Boolean).slice(0, MAX_LISTED_SHIPS).map((entry) => ({
      typeID: toPositiveInt(entry.typeID, 0) || null,
      pilot: String(entry.pilot || ""),
    }));
  }

  // What a crew can mine (["gas"] for a gas crew), from its package; null for
  // a contract with no crew package (a legacy single hireling).
  function resourceFamiliesOf(contract) {
    const crewPackage = contract.crewTypeID && crewCatalog &&
      typeof crewCatalog.resolveIndustrialMiningCrewPackage === "function"
      ? crewCatalog.resolveIndustrialMiningCrewPackage(contract.crewTypeID)
      : null;
    return crewPackage && Array.isArray(crewPackage.resourceFamilies)
      ? crewPackage.resourceFamilies.map(String)
      : null;
  }

  // A gas crew's search for its card: scanning at a system (until scanUntilMs)
  // or flying to the next one to scan. Null for every other crew.
  function describeGasSearch(contract, families, nowMs) {
    if (!families || families.length !== 1 || families[0] !== "gas") return null;
    if (!contract.gasSearch || typeof gasSearchView !== "function") return null;
    const view = gasSearchView(contract, nowMs);
    if (!view || (!view.scanning && !view.targetName)) return null;
    return {
      // At the system it searches (arrived; scanning while the survey runs).
      atTarget: view.atTarget === true,
      scanning: view.scanning === true,
      scanUntilMs: view.scanning ? Number(view.scanUntilMs) || null : null,
      // By the server's clock, as every other timer the window shows.
      scanSecondsLeft: view.scanning ? Math.max(0, Math.trunc(Number(view.scanSecondsLeft) || 0)) : null,
      targetName: view.targetName ? String(view.targetName) : null,
      searched: Math.max(0, Math.trunc(Number(view.searched) || 0)),
      total: Number(view.total) > 0 ? Math.trunc(Number(view.total)) : null,
    };
  }

  function describeCrew(contract, nowMs, ownerID) {
    const nav = contract.navigation || {};
    const transit = describeTransit(contract, nowMs);
    const members = Array.isArray(contract.members) ? contract.members : [];
    const role = String(contract.role || "");
    const siteID = toPositiveInt(contract.assignedSiteID, 0);
    const beltSite = siteID ? worldData.getAsteroidBeltByID(siteID) : null;
    // A crew on an ore anomaly: its name and place, but no belt label.
    const site = beltSite || (siteID && typeof crewSite === "function"
      ? crewSite(siteID, toPositiveInt(contract.assignedSystemID, 0))
      : null);
    const lead = members.find((member) => member && toPositiveInt(member.shipTypeID, 0));
    const live = transit ? null : grid.summarize(contract, ownerID);
    const resourceFamilies = resourceFamiliesOf(contract);
    const crew = {
      contractID: String(contract.contractID),
      serial: toPositiveInt(contract.serial, 0),
      name: String(contract.crewName || contract.pilotName || role || "crew"),
      kind: String(contract.contractKind || role),
      role,
      tier: contract.tierLabel || null,
      crewTypeID: contract.crewTypeID ? String(contract.crewTypeID) : null,
      resourceFamilies,
      gasSearch: describeGasSearch(contract, resourceFamilies, nowMs),
      composition: contract.composition || null,
      state: String(contract.state || ""),
      order: String(contract.order || ""),
      hullCount: Math.max(toPositiveInt(contract.hullCount, 0), members.length, 1),
      present: live ? live.present : 0,
      systemID: toPositiveInt(nav.currentSystemID, toPositiveInt(contract.currentSystemID, 0)),
      homeStationID: toPositiveInt(contract.homeStationID, 0),
      homeSystemID: stationSystemID(contract.homeStationID),
      assignedSystemID: toPositiveInt(contract.assignedSystemID, 0),
      assignedSiteID: siteID,
      assignedSiteName: site ? String(site.itemName || siteID) : null,
      belt: beltSite ? beltLabel(beltSite) : null,
      expiresInSeconds: Math.max(0, Math.round((Number(contract.expiresAtMs) - nowMs) / 1000)) || null,
      payrollISKPerHour: Math.max(0, Number(contract.activePayrollISKPerHour) || 0),
      oreDeliveredTodayM3: oreToday(contract, nowMs),
      transit,
      grid: live,
      orders: ORDER_VERBS_BY_ROLE[role] || ["standby", "home", "withdraw"],
      leadTypeID: lead ? toPositiveInt(lead.shipTypeID, 0) : null,
      ships: shipList(members.map((member) => member && { typeID: member.shipTypeID, pilot: member.pilotName })),
    };
    return { ...crew, ...crewAnchor(crew, site), ...warpFields(live) };
  }

  // luCommandWindowEnabled (public build: off). Off refuses the Command-only requests; LU Corp is unaffected.
  function commandOn() {
    return getConfig().luCommandWindowEnabled !== false;
  }

  function features() {
    const config = getConfig();
    return {
      hirelings: gates.isEnabled("industrialHirelings", config),
      crews: gates.isEnabled("industrialMiningCrews", config),
      remoteSites: gates.isEnabled("industrialHirelings.remoteSites", config),
      corp: Boolean(corpService()),
      recruitment: Boolean(corpRecruitment()),
      treasury: Boolean(corp && typeof corp.getSimulation === "function" && corp.getSimulation()),
      programs: Boolean(corpPrograms()),
      ops: Boolean(corpOps()) && getConfig().luCorpOpsEnabled !== false,
      rts: Boolean(corpOps()) && commandOn(),
    };
  }

  // A token bucket per pilot over every order RPC, so a held key or a script
  // cannot flood the op with orders.
  const orderBuckets = new Map();
  function spendOrder(characterID) {
    const nowMs = now();
    let bucket = orderBuckets.get(characterID);
    if (!bucket) {
      if (orderBuckets.size >= MAX_ORDER_BUCKETS) orderBuckets.delete(orderBuckets.keys().next().value);
      bucket = { tokens: ORDER_BURST, atMs: nowMs };
      orderBuckets.set(characterID, bucket);
    }
    bucket.tokens = Math.min(ORDER_BURST, bucket.tokens + ((nowMs - bucket.atMs) / 1000) * ORDER_REFILL_PER_SECOND);
    bucket.atMs = nowMs;
    if (bucket.tokens < 1) throw new Error("Too many orders: wait a moment.");
    bucket.tokens -= 1;
  }

  function corpPrograms() {
    return corp && typeof corp.getPrograms === "function" ? corp.getPrograms() : null;
  }

  function requirePrograms() {
    const programs = corpPrograms();
    if (!programs) throw new Error("Corp programs are not running on this server.");
    return programs;
  }

  function programRefusal(result, fallback) {
    const errorMsg = result && result.errorMsg;
    const words = (corp && corp.programErrors) || {};
    return { ok: false, message: words[errorMsg] || `${fallback}: ${errorMsg || "unknown"}` };
  }

  function claimText(claim) {
    return corp && typeof corp.describeClaim === "function"
      ? corp.describeClaim(claim)
      : `${claim.claimID} ${claim.status}`;
  }

  function corpService() {
    return corp && typeof corp.getService === "function" ? corp.getService() : null;
  }

  function corpRecruitment() {
    return corp && typeof corp.getRecruitment === "function" ? corp.getRecruitment() : null;
  }

  function requireRecruitment() {
    const recruitment = corpRecruitment();
    if (!recruitment) throw new Error("Recruitment is not running on this server.");
    return recruitment;
  }

  // The refusal in words, with its code beside it: the Corp window keeps a
  // refused Accept until the reason it names no longer holds.
  function recruitRefusal(result, fallback) {
    return { ...recruitRefusalWords(result, fallback), code: (result && result.errorMsg) || null };
  }

  function recruitRefusalWords(result, fallback) {
    const errorMsg = result && result.errorMsg;
    const data = result && result.data || {};
    if (errorMsg === "PLAYER_CORP_RECRUIT_BONUS_TOO_LOW") {
      return { ok: false, message: `That applicant wants ${formatIsk(data.ask)}; the ${data.careerRole} join bonus is ${formatIsk(data.bonus)}.` };
    }
    if (errorMsg === "PLAYER_CORP_RECRUIT_CORP_FULL" && data.cap) {
      return { ok: false, message: `The corporation is full: ${data.cap.members} of ${data.cap.limit} members. Train the CEO's Corporation Management skills.` };
    }
    // Hires are paid from a corp wallet division, never the CEO's own wallet.
    if (errorMsg === "PLAYER_CORP_RECRUIT_WALLET_TOO_LOW" && data.needed) {
      return {
        ok: false,
        message: `Not hired: this hire costs ${formatIsk(data.needed)}, paid from the corp's ${data.divisionName || "recruitment division"} ` +
          `(corp wallet division ${data.divisionNumber || "?"}), which holds ${formatIsk(data.balance)}. ` +
          "Hires are paid from the corp wallet, not your own: put ISK in that division, then accept.",
      };
    }
    const words = (corp && corp.recruitErrors) || {};
    return { ok: false, message: words[errorMsg] || `${fallback}: ${errorMsg || "unknown"}` };
  }

  function corporationIDOf(session) {
    return toPositiveInt(session && (session.corporationID || session.corpid), 0);
  }

  // The player corporation's home station, for the map's marker; null for an
  // NPC corporation or without the member service.
  function corpHome(session) {
    const service = corpService();
    if (!service || typeof service.getHome !== "function") return null;
    const home = service.getHome(corporationIDOf(session));
    return home
      ? { stationID: home.stationID, systemID: home.solarSystemID, name: home.stationName, hasOffice: home.hasOffice }
      : null;
  }

  // ---- player corp ops: squads shown and ordered as crews ----

  function corpOps() {
    return corp && typeof corp.getOps === "function" ? corp.getOps() : null;
  }

  function requireOps() {
    const ops = corpOps();
    if (!ops) throw new Error("Corp operations are not running on this server.");
    return ops;
  }

  function opRefusal(result, fallback) {
    const errorMsg = result && result.errorMsg;
    // a refusal with its own reason (a call refused for a squad too weak for
    // its site, issue 516) shows it whole: it names both strengths.
    const reason = result && result.data && typeof result.data.message === "string" ? result.data.message : "";
    if (reason) return { ok: false, message: reason };
    const words = (corp && corp.opErrors) || {};
    // Playtest-1 B: a refused order says WHY. The career hold names its own reason; a code with no words yet
    // still shows the code after the fallback, never a bare "refused".
    const detail = errorMsg === "PLAYER_CORP_CAREER_HOLD_PENDING" && result && result.data && typeof result.data.reason === "string" && result.data.reason
      ? ` (${result.data.reason})` : "";
    return { ok: false, message: (words[errorMsg] || `${fallback}: ${errorMsg || "unknown"}`) + detail };
  }

  // The corp's open ops as the Operations tab reads them, or null.
  function describeOps(session, characterID) {
    const ops = corpOps();
    if (!ops) return null;
    const described = ops.describe({ corporationID: corporationIDOf(session), characterID, ceoSystemID: sessionSystemID(session) });
    return described && described.success ? described.data : null;
  }

  // An op squad is a pseudo-contract for the crew grid: its live hulls, the
  // fleet they fly in, and the staging belt.
  function opSquadContract(op, squad, attendees) {
    const live = op.live && op.live.live ? op.live : null;
    const ships = live ? live.ships.filter((ship) => ship.squadID === squad.squadID) : [];
    return {
      contractID: `op:${op.opID}:${squad.squadID}`,
      contractKind: squad.slot === "miner" || squad.slot === "hauler" ? "mining" : "combat_crew",
      // A roam's squads are wherever the route has got to.
      assignedSystemID: toPositiveInt(op.currentSystemID, 0) || op.staging.solarSystemID,
      // A called op waiting for its order is at its rally point, not at the
      // staging belt the go order would default to.
      assignedSiteID: toPositiveInt(live && live.beltID, 0) ||
        toPositiveInt(squad.order && squad.order.beltID, 0) ||
        toPositiveInt(op.waitingForOrder === true ? 0 : op.staging.beltID, 0),
      runtimeEntityIDs: ships.map((ship) => ship.entityID),
      runtimeFleetID: ships.length > 0 ? ships[0].fleetID : 0,
      hullCount: Math.max(1, attendees.length),
      // Named by character, so a virtual squad's members take Home and Join.
      members: attendees.map((attendee) => ({
        shipTypeID: attendee.shipTypeID,
        pilotName: attendee.name,
        characterID: attendee.characterID,
        squad: attendee.squadID,
        squadTag: OP_SQUAD_TAG[attendee.squadID] ? `${OP_SQUAD_TAG[attendee.squadID]}${op.serial}` : null,
      })),
    };
  }

  // A combat op's grid is the whole op's: every squad's hulls, so one
  // selection can hold hulls of every squad and one order can name a hull of
  // another squad (a logi repping a brawler). Each hull carries its squad and
  // the player's order on it; the op's calls and formation ride along.
  function opGridContract(op, squad, attendees) {
    const live = op.live && op.live.live ? op.live : null;
    const onOp = (op.attendees || []).filter((attendee) => !["left", "lost", "home", "returning"].includes(attendee.state));
    const tags = {};
    for (const entry of op.squads || []) {
      const index = OP_SQUAD_ORDER.indexOf(entry.squadID);
      if (index >= 0) tags[entry.squadID] = `${OP_SQUAD_TAG[entry.squadID]}${op.serial}`;
    }
    const shipInfo = new Map();
    for (const ship of live ? live.ships : []) {
      shipInfo.set(ship.entityID, {
        squad: ship.squadID,
        squadTag: tags[ship.squadID] || null,
        role: ship.role || null,
        characterID: ship.characterID,
        held: Boolean(ship.held),
        order: ship.order || null,
        shootingID: ship.shootingID || null,
        repairingID: ship.repairingID || null,
      });
    }
    return {
      ...opSquadContract(op, squad, attendees),
      runtimeEntityIDs: live ? live.ships.map((ship) => ship.entityID) : [],
      hullCount: Math.max(1, onOp.length),
      members: onOp.map((attendee) => ({
        shipTypeID: attendee.shipTypeID,
        pilotName: attendee.name,
        characterID: attendee.characterID,
        squad: attendee.squadID,
        squadTag: tags[attendee.squadID] || null,
      })),
      shipInfo,
      combat: {
        opID: op.opID,
        opName: op.name,
        type: op.type,
        phase: live ? live.phase || null : null,
        commanderID: live ? live.commanderID || 0 : 0,
        primaryID: live ? live.primaryID || 0 : 0,
        secondaryID: live ? live.secondaryID || 0 : 0,
        formation: live ? live.formation : op.formation || "doctrine",
        foes: live ? live.foes || 0 : 0,
        foeIDs: new Set(live ? live.foeIDs || [] : []),
      },
    };
  }

  // A mining op's grid is the whole op's as well: its rocks and every squad's
  // hulls, whichever squad is selected, so one selection can mix miners,
  // haulers and escorts. The op sends each hull's order to its own fleet.
  function opMiningGridContract(op, squad, attendees) {
    const { combat, ...whole } = opGridContract(op, squad, attendees);
    const live = op.live && op.live.live ? op.live : null;
    return {
      ...whole,
      contractKind: "mining",
      runtimeFleetID: live && live.ships.length > 0 ? live.ships[0].fleetID : 0,
    };
  }

  // The belt, station or gate a combat op's disc is drawn at on the map:
  // nearest the fight while it is on grid, else the system's first station,
  // belt or gate. The grid inside is the op's own, centred on its hulls.
  function combatNode(op, systemID) {
    const at = op.live && op.live.live && op.live.systemID === systemID ? op.live.anchorPosition : null;
    const best = nearestNode(systemID, at);
    if (!best) return null;
    return {
      anchorID: toPositiveInt(best.itemID, 0),
      position: [best.position.x, best.position.y, best.position.z].map((value) => Math.round(Number(value) || 0)),
    };
  }

  // The station, belt or gate of a system nearest a point (the first when there is
  // no point), or null: what the star map can draw a squad at.
  function nearestNode(systemID, at) {
    const nodes = [
      ...(worldData.getStationsForSystem ? worldData.getStationsForSystem(systemID) : []),
      ...(worldData.getAsteroidBeltsForSystem(systemID) || []),
      ...(worldData.getStargatesForSystem ? worldData.getStargatesForSystem(systemID) : []),
    ].filter((node) => node && node.position && toPositiveInt(node.itemID, 0));
    if (nodes.length === 0) return null;
    let best = nodes[0];
    if (at) {
      let bestMeters = Infinity;
      for (const node of nodes) {
        const meters = Math.hypot(node.position.x - at.x, node.position.y - at.y, node.position.z - at.z);
        if (meters < bestMeters) {
          best = node;
          bestMeters = meters;
        }
      }
    }
    return best;
  }

  // Where a mining squad on its order is drawn. A belt draws at itself; an ore
  // anomaly (not a map body) at the nearest body of its system, with the anomaly's
  // own position kept. An order whose site cannot be found is never drawn at the
  // home station: that is a different place.
  function opSiteAnchor(crew, belt, site) {
    if (belt || !crew.assignedSiteID) return crewAnchor(crew, site);
    const here = site && toPositiveInt(site.solarSystemID, crew.assignedSystemID) === crew.systemID;
    if (!crew.systemID || !here || !site.position) return { anchorID: null, position: [0, 0, 0] };
    const node = nearestNode(crew.systemID, site.position);
    return {
      anchorID: node ? toPositiveInt(node.itemID, 0) || null : null,
      position: [site.position.x, site.position.y, site.position.z].map((value) => Math.round(Number(value) || 0)),
    };
  }

  // The gate in a system that leads to another, or 0.
  function gateTo(systemID, toSystemID) {
    const gates = worldData.getStargatesForSystem ? worldData.getStargatesForSystem(systemID) || [] : [];
    const gate = gates.find((entry) => entry && toPositiveInt(entry.destinationSolarSystemID, 0) === toPositiveInt(toSystemID, 0));
    return gate ? toPositiveInt(gate.itemID, 0) : 0;
  }

  // One end of a trip's warp as an item ID, 0 for the system itself.
  function tripEnd(systemID, end) {
    if (!end) return 0;
    return end.gateTo ? gateTo(systemID, end.gateTo) : toPositiveInt(end.itemID, 0);
  }

  // Where a squad on a virtual trip (playerCorpOps' legs) is now, as crew
  // fields: at a station undocking or docking, between systems (transit, as a
  // hired crew's), or in warp inside a system (warp, between two item IDs).
  // Null once the trip is over.
  function tripPlace(trip, nowMs) {
    const legs = Array.isArray(trip && trip.legs) ? trip.legs : [];
    const departAtMs = Number(trip && trip.departAtMs) || 0;
    const endMs = legs.reduce((sum, leg) => sum + (Number(leg.ms) || 0), departAtMs);
    const remainingSeconds = Math.max(0, Math.round((endMs - nowMs) / 1000));
    let atMs = departAtMs;
    for (let index = 0; index < legs.length; index += 1) {
      const leg = legs[index];
      const ms = Math.max(1, Number(leg.ms) || 0);
      if (nowMs >= atMs + ms) {
        atMs += ms;
        continue;
      }
      const progress = Math.round(Math.max(0, Math.min(1, (nowMs - atMs) / ms)) * 1000) / 1000;
      if (leg.kind === "dock") {
        const stationID = toPositiveInt(leg.stationID, 0);
        return { systemID: stationSystemID(stationID), anchorID: stationID || null, tripPhase: index === 0 ? "undocking" : "docking", remainingSeconds };
      }
      if (leg.kind === "jump") {
        const jumps = legs.slice(index).filter((entry) => entry.kind === "jump");
        const route = [toPositiveInt(leg.fromSystemID, 0), ...jumps.map((entry) => toPositiveInt(entry.toSystemID, 0))];
        return {
          systemID: route[0],
          anchorID: null,
          transit: {
            fromSystemID: route[0],
            toSystemID: route[1],
            destinationSystemID: route[route.length - 1],
            route,
            leg: progress,
            legSeconds: Math.round(ms / 1000),
            remainingJumps: jumps.length,
            remainingSeconds,
          },
        };
      }
      const systemID = toPositiveInt(leg.systemID, 0);
      return {
        systemID,
        anchorID: null,
        warp: { fromID: tripEnd(systemID, leg.from), toID: tripEnd(systemID, leg.to), progress, seconds: Math.round(ms / 1000), remainingSeconds },
      };
    }
    return null;
  }

  // A squad's trip while every member of it is on the way, as its lead's.
  function squadTrip(attendees) {
    const away = attendees.filter((attendee) => attendee.state === "travelling" || attendee.state === "returning");
    if (away.length === 0 || away.length < attendees.length) return null;
    const lead = away.find((attendee) => attendee.trip);
    return lead ? lead.trip : null;
  }

  // A crew whose hulls are all in warp is drawn on the way, not on a grid.
  function warpFields(live) {
    return live && live.warp ? { anchorID: null, warp: live.warp } : {};
  }

  // Every squad of a called op with members on it, as a crew row.
  function opSquadCrews(session, ownerID, nowMs) {
    const described = describeOps(session, ownerID);
    if (!described) return [];
    const home = corpHome(session) || {};
    const crews = [];
    for (const op of described.ops) {
      if (!OP_CALLED_STATUSES.has(op.status)) continue;
      for (const squad of op.squads) {
        const index = OP_SQUAD_ORDER.indexOf(squad.squadID);
        const attendees = op.attendees.filter((attendee) => attendee.squadID === squad.squadID &&
          !["left", "lost", "home"].includes(attendee.state));
        if (index < 0 || attendees.length === 0) continue;
        const contract = opSquadContract(op, squad, attendees);
        const siteID = contract.assignedSiteID;
        const belt = siteID ? worldData.getAsteroidBeltByID(siteID) : null;
        // An ore anomaly the squad works: the hired crews' lookup (industrialHirelingSites).
        const site = belt || (siteID && typeof crewSite === "function"
          ? crewSite(siteID, toPositiveInt(contract.assignedSystemID, 0))
          : null);
        const role = squad.slot === "miner" ? "miner" : squad.slot === "hauler" ? "hauler" : "combat";
        const combatOp = OP_COMBAT_TYPES.has(op.type);
        const systemID = contract.assignedSystemID;
        const live = grid.summarize(contract, ownerID);
        const lead = attendees.find((attendee) => toPositiveInt(attendee.shipTypeID, 0));
        const crew = {
          contractID: contract.contractID,
          serial: OP_SERIAL_BASE + op.serial * 10 + index,
          tag: `${OP_SQUAD_TAG[squad.squadID]}${op.serial}`,
          name: `${op.name}: ${squad.label}`,
          kind: "op_squad",
          role,
          tier: null,
          composition: null,
          state: op.status,
          order: String(squad.order && squad.order.kind || ""),
          hullCount: attendees.length,
          present: live ? live.present : 0,
          systemID,
          homeStationID: toPositiveInt(home.stationID, 0),
          homeSystemID: toPositiveInt(home.systemID, 0),
          assignedSystemID: systemID,
          assignedSiteID: siteID || null,
          assignedSiteName: site ? String(site.itemName || siteID) : null,
          belt: belt ? beltLabel(belt) : null,
          expiresInSeconds: null,
          payrollISKPerHour: 0,
          oreDeliveredTodayM3: attendees.reduce((sum, attendee) => sum + (Number(attendee.minedM3) || 0), 0),
          transit: null,
          grid: live,
          orders: [combatOp ? "engage" : OP_WORK_VERB[role], "standby", "home"],
          leadTypeID: lead ? toPositiveInt(lead.shipTypeID, 0) : null,
          ships: shipList(attendees.map((attendee) => ({ typeID: attendee.shipTypeID, pilot: attendee.name }))),
          opID: op.opID,
          squadID: squad.squadID,
          opName: op.name,
          opStatus: op.status,
          recallPending: Boolean(op.recallPending),
          returnWait: op.returnWait || null,
          recallHeadingHome: Boolean(op.recallPending && op.recallPending.headingHome),
          opType: op.type,
          combat: combatOp,
          // A called mining op with no go order yet: it waits at its rally
          // point until the CEO sends a squad to a belt.
          waitingForOrder: !combatOp && op.waitingForOrder === true,
          members: attendees.map((attendee) => ({
            characterID: attendee.characterID,
            name: attendee.name,
            shipName: attendee.shipName,
            state: attendee.state,
          })),
        };
        const anchor = combatOp ? combatNode(op, systemID) || crewAnchor(crew, site) : opSiteAnchor(crew, belt, site);
        const trip = squadTrip(attendees);
        const placed = trip ? tripPlace(trip, nowMs) : null;
        crews.push({
          ...crew,
          ...anchor,
          ...(placed || warpFields(live)),
          contract,
          gridContract: combatOp ? opGridContract(op, squad, attendees) : opMiningGridContract(op, squad, attendees),
        });
      }
    }
    return crews;
  }

  // The op squad behind a serial, or null for a hired crew's serial.
  function findOpSquad(session, ownerID, serial) {
    if (serial < OP_SERIAL_BASE) return null;
    const found = opSquadCrews(session, ownerID, now()).find((crew) => crew.serial === serial);
    if (!found) throw new Error(`Op squad #${serial} is not out on an op.`);
    return found;
  }

  function withoutContract(crew) {
    const { contract, gridContract, ...rest } = crew;
    return rest;
  }

  // Map markers for staging systems of every open op.
  function opStaging(session, ownerID) {
    const described = describeOps(session, ownerID);
    if (!described) return [];
    return described.ops.map((op) => ({
      opID: op.opID,
      name: op.name,
      status: op.status,
      systemID: op.staging.solarSystemID,
      systemName: op.staging.systemName,
      beltID: op.staging.beltID || null,
    }));
  }

  // Map lines for every open roam: its systems and how far it has got.
  function opRoutes(session, ownerID) {
    const described = describeOps(session, ownerID);
    if (!described) return [];
    return described.ops.filter((op) => op.type === "roam" && op.route).map((op) => ({
      opID: op.opID,
      name: op.name,
      status: op.status,
      systemIDs: op.route.systems.map((system) => system.systemID),
      index: op.route.index,
      phase: op.route.phase,
    }));
  }

  // Item 19: a recall that waits for the ore to be banked says so (the op stays running for a minute or two).
  function recallText(name, result) {
    return result && result.data && result.data.pending === true
      ? `${name}: recall pending, banking ore (about a minute); no new orders until the crew is home.`
      : `${name}: recalled; everyone heads home.`;
  }

  // A squad order from the crew command card: work, standby, or home (the op's recall).
  function orderOpSquad(session, ownerID, squad, verb, siteID, systemID = 0) {
    const ops = requireOps();
    const base = { corporationID: corporationIDOf(session), requestedByCharacterID: ownerID, opID: squad.opID };
    if (verb === "home") {
      const result = ops.recall(base);
      if (!result || result.success !== true) return opRefusal(result, "Not recalled");
      return { ok: true, message: recallText(squad.opName, result) };
    }
    if (verb === "withdraw") return { ok: false, message: "An op squad is not hired: recall or close the op instead." };
    const result = ops.orderSquad({
      ...base,
      squadID: squad.squadID,
      order: verb,
      ...(siteID ? { beltID: siteID } : {}),
      ...(siteID && systemID ? { solarSystemID: systemID } : {}),
    });
    if (!result || result.success !== true) return opRefusal(result, "Order refused");
    const moved = siteID && siteID !== toPositiveInt(squad.assignedSiteID, 0);
    return {
      ok: true,
      message: `${squad.name}: ${verb}` + (!moved ? "."
        : squad.waitingForOrder ? "; the squad flies to the belt." : "; the op moves to the new belt."),
    };
  }

  // A combat op's hulls, ordered one by one from the grid view.
  function combatShipOrder(session, ownerID, squad, kind, request) {
    if (!Object.prototype.hasOwnProperty.call(COMBAT_SHIP_ORDER_TEXT, kind)) throw new Error("Unknown ship order.");
    const ships = [...new Set((Array.isArray(request.ships) ? request.ships : [])
      .map((id) => toPositiveInt(id, 0)).filter(Boolean))];
    if (ships.length === 0 || ships.length > MAX_SHIPS_PER_ORDER) {
      throw new Error(`Pick between 1 and ${MAX_SHIPS_PER_ORDER} ships.`);
    }
    const context = grid.orderContext(squad.gridContract);
    if (!context) throw new Error(`${squad.opName} has no ships in space: it is virtual until someone is in its system.`);
    if (ships.some((id) => !context.ids.has(id))) throw new Error(`That ship is not one of ${squad.opName}'s.`);
    const order = { order: kind, ships, queue: request.queue === true };
    if (kind === "move") {
      const x = Number(request.x);
      const y = Number(request.y);
      if (!Number.isFinite(x) || !Number.isFinite(y) || Math.hypot(x, y) * 1000 > SNAPSHOT_RADIUS_METERS) {
        throw new Error("Pick a point on the op's grid.");
      }
      order.point = context.pointAt(x, y);
    } else if (!["hold", "stop", "retreat", "resume"].includes(kind)) {
      const target = context.scene.getEntityByID(toPositiveInt(request.targetID, 0));
      if (!target) throw new Error("That target is not in the op's system.");
      if (!SYSTEM_TARGET_ORDERS.has(kind) && context.metersFromOrigin(target) > SNAPSHOT_RADIUS_METERS) {
        throw new Error("That target is not on the op's grid.");
      }
      order.targetID = target.itemID;
    }
    if (request.rangeKm !== undefined && request.rangeKm !== null) {
      const km = Number(request.rangeKm);
      if (!Number.isFinite(km) || km < 0 || km > MAX_RANGE_KM) throw new Error(`Give a range from 0 to ${MAX_RANGE_KM} km.`);
      order.rangeMeters = km * 1000;
    }
    const result = requireOps().shipOrder({
      corporationID: corporationIDOf(session),
      requestedByCharacterID: ownerID,
      opID: squad.opID,
      ...order,
    });
    if (!result || result.success !== true) {
      const words = (corp && corp.opErrors) || {};
      throw new Error(words[result && result.errorMsg] || "The op refused the order.");
    }
    const count = result.data.entityIDs.length;
    const skipped = result.data.skipped || [];
    const why = [...new Set(skipped.map((entry) => COMBAT_SKIP_TEXT[entry.why] || entry.why))];
    const verb = order.queue ? `queued: ${COMBAT_SHIP_ORDER_TEXT[kind]}` : COMBAT_SHIP_ORDER_TEXT[kind];
    return {
      ok: count > 0,
      message: `${squad.opName}: ${count} ${count === 1 ? "ship" : "ships"} ${verb}` +
        (skipped.length ? ` (${skipped.length} skipped: ${why.join("; ")}).` : "."),
      order: kind,
      ships: result.data.entityIDs,
      skipped: skipped.map((entry) => entry.entityID),
    };
  }

  function catalog() {
    // #577: gas crews are for hire only while industrialHirelingGasSitesEnabled is on.
    const gasOn = gates.isEnabled("industrialHirelings.gasSites", getConfig());
    const isGas = (entry) => Array.isArray(entry.resourceFamilies) &&
      entry.resourceFamilies.length === 1 && entry.resourceFamilies[0] === "gas";
    return crewCatalog.listIndustrialMiningCrewPackages().filter((entry) => gasOn || !isGas(entry)).map((entry) => ({
      crewTypeID: entry.crewTypeID,
      name: entry.name,
      tier: entry.tierLabel,
      kind: entry.contractKind === "combat_crew" ? "escort" : "mining",
      composition: entry.composition,
      hullCount: entry.hullCount,
      upfrontISK: entry.pricing && entry.pricing.upfrontISK,
      payrollISKPerHour: entry.pricing && entry.pricing.activePayrollISKPerHour,
      security: (entry.security && entry.security.allowedSecurityClasses) || [],
    }));
  }

  function crewLimit() {
    const config = getConfig() || {};
    return toPositiveInt(config.industrialHirelingsMaxActivePerCharacter, 0) || null;
  }

  function liveContracts(ownerID) {
    const listed = contracts.listForCharacter(ownerID);
    return listed && listed.success === true
      ? (listed.data.contracts || []).filter((contract) => ["active", "paused"].includes(String(contract.state || "")))
      : [];
  }

  function findContract(ownerID, serial) {
    const found = liveContracts(ownerID).find((contract) => toPositiveInt(contract.serial, 0) === serial);
    if (!found) throw new Error(`You have no crew #${serial}.`);
    return found;
  }

  function runCommand(session, argumentText) {
    const result = command.executeIndustrialHirelingCommand(session, argumentText);
    return {
      ok: Boolean(result && result.success === true),
      message: String(result && result.message || "").trim(),
      command: `/hireling ${argumentText}`,
    };
  }

  function contractSelector(request) {
    const serial = toPositiveInt(request.serial, 0);
    if (!serial) throw new Error("A crew serial number is required.");
    return String(serial);
  }

  // The three real causes, told apart by the last stage the client reported.
  function notLoadedMessage(session) {
    const stage = session && typeof session === "object" ? clientStages.get(session) : null;
    if (stage && stage.startsWith("refused:")) {
      return "Your client is running LU Command code from before a server restart or update. Log in again to get the new code.";
    }
    if (stage) {
      return "LU Command's code reached your client but did not finish installing. Log out and in again; if it repeats, "
        + "send the client log lines that start with LU_CLIENT:luCommand.";
    }
    return "Your client did not report in for LU Command on this login. If you just logged in, wait a few seconds and try again; "
      + "otherwise log out and in again.";
  }

  class LuCommandService extends BaseService {
    constructor() {
      super(SERVICE_NAME);
    }

    Handle_ClientReady(args, session) {
      return reply(() => {
        characterIDOf(session);
        const request = decodeRequest(args, new Set(["token", "version", "stage"]));
        const result = delivery.acknowledge(MODULE_ID, request);
        if (session && typeof session === "object") {
          clientStages.set(session, result.success ? String(request.stage || "") : `refused:${result.code}`);
        }
        if (!result.success) throw new Error(result.code);
        if (request.stage === "installed") readySessions.add(session);
        return result;
      });
    }

    // The Corp window's page chunk (luCommand/server.js readClientPageSource): the client asks
    // once per login, on the first Corp window open, and evaluates the reply in its module. The
    // page name picks a fixed server-side entry (never a path); the client's version must be
    // this server's, so a server update is refused instead of mixing old and new page code.
    Handle_GetClientPage(args, session) {
      return reply(() => {
        characterIDOf(session);
        const request = decodeRequest(args, new Set(["page", "version"]));
        if (!readClientPage) throw new Error("Client pages are not served on this server.");
        if (request.version !== VERSION) throw new Error("STALE_CLIENT_CODE");
        const chunk = readClientPage(String(request.page || ""));
        return { ok: true, page: chunk.page, version: chunk.version, sha: chunk.sha, source64: chunk.source64 };
      });
    }

    // The client has no Python log of its own: LU Command / LU Corp send each exception here
    // (traceback, window, step) and it lands in lu-client.log, hourly-rotated and
    // bounded by utils/rotatingLog. Bounded here too: 3000 characters a line, 20 lines a minute
    // per character. Writes nothing else and changes no game state.
    Handle_LogClientError(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["window", "where", "text"]));
        const nowMs = now();
        const bucket = clientErrorWindow.get(characterID);
        const entry = bucket && nowMs - bucket.startMs < 60000 ? bucket : { startMs: nowMs, count: 0 };
        // CMD-23: bounded like the order buckets; the oldest character's window goes first.
        if (!bucket && clientErrorWindow.size >= MAX_ORDER_BUCKETS) clientErrorWindow.delete(clientErrorWindow.keys().next().value);
        clientErrorWindow.set(characterID, entry);
        entry.count += 1;
        if (entry.count > CLIENT_ERROR_LINES_PER_MINUTE) return { ok: true, logged: false };
        const clean = (value, limit) => String(value == null ? "" : value)
          .replace(/\r/g, "").slice(0, limit);
        const text = clean(request.text, CLIENT_ERROR_TEXT_LIMIT).replace(/\n/g, "\n    ");
        if (clientLog) {
          clientLog(`[${new Date(nowMs).toISOString()}] char=${characterID} window=${JSON.stringify(clean(request.window, 40))}`
            + ` where=${JSON.stringify(clean(request.where, 60))}\n    ${text}\n`);
        }
        return { ok: true, logged: Boolean(clientLog) };
      });
    }

    Handle_GetState(args, session) {
      return reply(() => {
        const ownerID = characterIDOf(session);
        const nowMs = now();
        const crews = liveContracts(ownerID).map((contract) => describeCrew(contract, nowMs, ownerID));
        const squads = opSquadCrews(session, ownerID, nowMs).map(withoutContract);
        return {
          version: VERSION,
          features: features(),
          pilot: {
            characterID: ownerID,
            systemID: sessionSystemID(session),
            docked: structureLocation.isDockedSession(session),
            dockedAt: structureLocation.isDockedSession(session)
              ? structureLocation.getDockedLocationID(session)
              : 0,
          },
          totals: {
            crews: crews.length,
            crewLimit: crewLimit(),
            payrollISKPerHour: crews.reduce((sum, crew) => sum + crew.payrollISKPerHour, 0),
            oreDeliveredTodayM3: crews.reduce((sum, crew) => sum + crew.oreDeliveredTodayM3, 0),
          },
          // Hired crews, then the squads of the corp's called ops.
          crews: [...crews, ...squads],
          catalog: catalog(),
          corpHome: corpHome(session),
          opStaging: opStaging(session, ownerID),
          opRoutes: opRoutes(session, ownerID),
        };
      });
    }

    // One system's belts grouped by planet, with what is left of each.
    Handle_GetSystem(args, session) {
      return reply(() => {
        characterIDOf(session);
        const request = decodeRequest(args, new Set(["systemID"]));
        const systemID = toPositiveInt(request.systemID, sessionSystemID(session));
        const system = worldData.getSolarSystemByID(systemID);
        if (!system) throw new Error("Unknown system.");
        const belts = (worldData.getAsteroidBeltsForSystem(systemID) || [])
          .map((belt) => ({
            id: toPositiveInt(belt.itemID, 0),
            name: String(belt.itemName || belt.itemID),
            ...beltLabel(belt),
            ...grid.beltState(systemID, toPositiveInt(belt.itemID, 0)),
          }))
          .sort((a, b) => a.planetIndex - b.planetIndex || a.index - b.index);
        return {
          id: systemID,
          name: String(system.solarSystemName || systemID),
          security: Math.round(Number(system.security || 0) * 100) / 100,
          belts,
        };
      });
    }

    // What one crew's pilots see: the live grid while it has hulls, otherwise
    // a simulated grid built from LU's traffic in the system. Serial 0 is the
    // pilot's own grid, for a grid the map opens with no crew of theirs on it.
    Handle_GetGrid(args, session) {
      return reply(() => {
        const ownerID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["serial"]));
        if (toPositiveInt(request.serial, 0) === 0) {
          const space = session && session._space;
          const own = space ? grid.pilotSnapshot(sessionSystemID(session), space.shipID, ownerID) : null;
          if (!own) throw new Error("You are not in space.");
          return { serial: 0, ...own };
        }
        const squad = findOpSquad(session, ownerID, toPositiveInt(request.serial, 0));
        if (squad) return { serial: squad.serial, ...grid.snapshot(squad.gridContract, ownerID, squad.systemID) };
        const contract = findContract(ownerID, toPositiveInt(request.serial, 0));
        const crew = describeCrew(contract, now(), ownerID);
        if (crew.transit) throw new Error(`#${crew.serial} is between systems and has no grid.`);
        return { serial: crew.serial, ...grid.snapshot(contract, ownerID, crew.systemID) };
      });
    }

    Handle_Hire(args, session) {
      return reply(() => {
        characterIDOf(session);
        const request = decodeRequest(args, new Set(["crewTypeID"]));
        const crewTypeID = String(request.crewTypeID || "").trim().toLowerCase();
        if (!crewCatalog.resolveIndustrialMiningCrewPackage(crewTypeID)) {
          throw new Error("Unknown crew package.");
        }
        return runCommand(session, `hire crew ${crewTypeID}`);
      });
    }

    Handle_Order(args, session) {
      return reply(() => {
        characterIDOf(session);
        const request = decodeRequest(args, new Set(["serial", "order", "siteID", "systemID"]));
        const verb = String(request.order || "").toLowerCase();
        if (!ORDER_VERBS.has(verb)) throw new Error("Unknown order.");
        const siteID = toPositiveInt(request.siteID, 0);
        if (siteID && verb !== "mine") throw new Error("Only a mine order takes a belt.");
        spendOrder(characterIDOf(session));
        const squad = findOpSquad(session, characterIDOf(session), toPositiveInt(request.serial, 0));
        // An op squad takes a belt in any system: the op flies there.
        if (squad) return orderOpSquad(session, characterIDOf(session), squad, verb, siteID, toPositiveInt(request.systemID, 0));
        const selector = contractSelector(request);
        // A crew with hulls in space must stand down before it takes another belt;
        // the map's one right-click does both, through the same command path.
        if (siteID) {
          const contract = findContract(characterIDOf(session), toPositiveInt(selector, 0));
          if (toPositiveInt(contract.runtimeFleetID, 0) > 0 && toPositiveInt(contract.assignedSiteID, 0) !== siteID) {
            const stood = runCommand(session, `order ${selector} standby`);
            if (!stood.ok) return stood;
          }
        }
        return runCommand(session, `order ${selector} ${verb}${siteID ? ` ${siteID}` : ""}`);
      });
    }

    // Orders for single hulls of a crew on its grid, from the grid view's selection:
    // mine a rock, move to a point (grid km from GetGrid's origin), approach or orbit
    // something on the grid, stop, unload, or resume the crew's own choices.
    Handle_ShipOrder(args, session) {
      return reply(() => {
        const ownerID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["serial", "ships", "order", "targetID", "x", "y", "rangeKm", "queue"]));
        const kind = String(request.order || "").toLowerCase();
        spendOrder(ownerID);
        // An op squad's hulls take the same orders through the op.
        const squad = findOpSquad(session, ownerID, toPositiveInt(request.serial, 0));
        if (squad && squad.combat) return combatShipOrder(session, ownerID, squad, kind, request);
        if (!Object.prototype.hasOwnProperty.call(SHIP_ORDER_TEXT, kind)) throw new Error("Unknown ship order.");
        const contract = squad ? squad.gridContract : findContract(ownerID, toPositiveInt(request.serial, 0));
        const serial = squad ? squad.serial : toPositiveInt(contract.serial, 0);
        const ships = [...new Set((Array.isArray(request.ships) ? request.ships : [])
          .map((id) => toPositiveInt(id, 0)).filter(Boolean))];
        if (ships.length === 0 || ships.length > MAX_SHIPS_PER_ORDER) {
          throw new Error(`Pick between 1 and ${MAX_SHIPS_PER_ORDER} ships.`);
        }
        const context = grid.orderContext(contract);
        if (!context || !context.fleet) {
          throw new Error(`#${serial} has no ships in space: it is virtual until someone is in its system.`);
        }
        if (ships.some((id) => !context.ids.has(id))) throw new Error(`That ship is not one of #${serial}'s.`);
        const order = { kind };
        if (TARGETED_SHIP_ORDERS.has(kind)) {
          const target = context.scene.getEntityByID(toPositiveInt(request.targetID, 0));
          if (!target || context.metersFromOrigin(target) > SNAPSHOT_RADIUS_METERS) {
            throw new Error("That target is not on the crew's grid.");
          }
          if (kind === "mine" && target.kind !== "asteroid") throw new Error("Only an asteroid can be mined.");
          order.targetID = target.itemID;
        }
        if (kind === "move") {
          const x = Number(request.x);
          const y = Number(request.y);
          if (!Number.isFinite(x) || !Number.isFinite(y) || Math.hypot(x, y) * 1000 > SNAPSHOT_RADIUS_METERS) {
            throw new Error("Pick a point on the crew's grid.");
          }
          order.point = context.pointAt(x, y);
        }
        const result = squad
          ? requireOps().shipOrder({
            corporationID: corporationIDOf(session),
            requestedByCharacterID: ownerID,
            opID: squad.opID,
            ships,
            order: kind,
            ...(order.targetID ? { targetID: order.targetID } : {}),
            ...(order.point ? { point: order.point } : {}),
          })
          : crewOrders.setManagedCrewShipOrders(context.fleet.fleetID, ships, order, {
            operatorKind: OPERATOR_KIND,
            operatorID: String(contract.contractID),
            nowMs: now(),
          });
        if (!result || result.success !== true) {
          const words = { ...((corp && corp.opErrors) || {}), ...SHIP_ORDER_REFUSALS };
          throw new Error(words[result && result.errorMsg] || "The crew refused the order.");
        }
        const count = result.data.entityIDs.length;
        const skippedIDs = result.data.skippedIDs || [];
        const why = [];
        if (skippedIDs.some((id) => context.haulers.has(id))) {
          why.push(kind === "mine" || kind === "unload" ? "a hauler only flies" : "the hauler runs itself");
        }
        if (skippedIDs.includes(order.targetID)) why.push("a ship cannot fly at itself");
        if (kind === "mine" && skippedIDs.some((id) => !context.haulers.has(id) && id !== order.targetID)) {
          why.push("no mining lasers");
        }
        return {
          ok: true,
          message: `#${serial}: ${count} ${count === 1 ? "ship" : "ships"} ${SHIP_ORDER_TEXT[kind]}` +
            (skippedIDs.length ? ` (${skippedIDs.length} skipped: ${why.join("; ")}).` : "."),
          order: kind,
          ships: result.data.entityIDs,
          skipped: result.data.skippedIDs || [],
        };
      });
    }

    // The Corp window's Roster tab: the session's corporation and its NPC
    // members with their careers, training and wallets.
    Handle_GetCorp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        decodeRequest(args, new Set());
        const service = corpService();
        if (!service) return { corp: null, message: "Player corporations are not running on this server." };
        const corporationID = corporationIDOf(session);
        // Everything but the Operations tab is reused while no corp table was written and it is under 5 s
        // old; the ops (state, attendees, returning) are read live on every poll, never cached.
        const cacheKey = corpReplyStamp ? `${corporationID}:${characterID}` : null;
        const cacheStamp = cacheKey ? String(corpReplyStamp()) : null;
        let base = cacheKey ? corpReplies.get(cacheKey, cacheStamp) : null;
        if (!base) {
          const described = service.describeCorporation({ corporationID, characterID });
          if (!described || described.success !== true) {
            return { corp: null, message: CORP_REFUSALS[described && described.errorMsg] || "No corporation." };
          }
          // Reading the Recruitment tab also settles the corp's application pulse.
          const recruitment = corpRecruitment();
          const recruit = recruitment ? recruitment.describe({ corporationID, characterID }) : null;
          // The Treasury tab: tax income, wallet divisions and the window queue.
          const treasury = corp && typeof corp.describeTreasury === "function"
            ? corp.describeTreasury({
              corporationID,
              taxRate: described.data.taxRate,
              characterIDs: (described.data.members || []).map((member) => member.characterID),
            })
            : null;
          // The Programs tab: buyback and SRP. Reading it resumes any payout due.
          const programs = corpPrograms();
          const program = programs ? programs.describe({ corporationID, characterID }) : null;
          base = {
            ...described.data,
            recruitment: recruit && recruit.success ? recruit.data : null,
            treasury: treasury || null,
            programs: program && program.success ? program.data : null,
          };
          if (cacheKey) corpReplies.set(cacheKey, cacheStamp, base);
        }
        // The Operations tab: open ops and after-action reports.
        return { corp: { ...base, ops: describeOps(session, characterID) } };
      });
    }

    // The CEO accepts an applicant: the join bonus leaves the recruitment
    // division for the new member's wallet.
    Handle_AcceptApplication(args, session) {
      return replyAsync(async () => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["applicationID"]));
        const result = await requireRecruitment().accept({
          corporationID: corporationIDOf(session),
          applicationID: String(request.applicationID || ""),
          requestedByCharacterID: characterID,
        });
        if (!result || result.success !== true) return recruitRefusal(result, "Not accepted");
        const describe = corp && typeof corp.describeAcceptance === "function"
          ? corp.describeAcceptance
          : (data) => `${data.name} joined your corporation.`;
        return { ok: true, message: describe(result.data) };
      });
    }

    Handle_RejectApplication(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["applicationID"]));
        const result = requireRecruitment().reject({
          corporationID: corporationIDOf(session),
          applicationID: String(request.applicationID || ""),
          requestedByCharacterID: characterID,
        });
        if (!result || result.success !== true) return recruitRefusal(result, "Not rejected");
        return { ok: true, message: `Rejected ${result.data.name}.` };
      });
    }

    // A general or targeted campaign, paid up front.
    Handle_StartCampaign(args, session) {
      return replyAsync(async () => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["kind", "careerRole", "days"]));
        const result = await requireRecruitment().startCampaign({
          corporationID: corporationIDOf(session),
          kind: String(request.kind || ""),
          careerRole: request.careerRole ? String(request.careerRole) : null,
          days: toPositiveInt(request.days, 1),
          requestedByCharacterID: characterID,
        });
        if (!result || result.success !== true) return recruitRefusal(result, "No campaign");
        const campaign = result.data.campaign;
        return { ok: true, message: `${result.data.label} runs for ${campaign.days}d; paid ${formatIsk(campaign.cost)}.` };
      });
    }

    Handle_SetJoinBonus(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["careerRole", "amount"]));
        const result = requireRecruitment().setJoinBonus({
          corporationID: corporationIDOf(session),
          careerRole: String(request.careerRole || ""),
          amount: Number(request.amount),
          requestedByCharacterID: characterID,
        });
        if (!result || result.success !== true) return recruitRefusal(result, "Bonus unchanged");
        return { ok: true, message: `The ${result.data.careerRole} join bonus is ${formatIsk(result.data.amount)}.` };
      });
    }

    Handle_SetStarterProgram(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["enabled"]));
        const result = requireRecruitment().setStarterProgram({
          corporationID: corporationIDOf(session),
          enabled: request.enabled === true,
          requestedByCharacterID: characterID,
        });
        if (!result || result.success !== true) return recruitRefusal(result, "Starter program unchanged");
        return { ok: true, message: `The starter program is ${result.data.enabled ? "on" : "off"}.` };
      });
    }

    // The CEO sets the ore buyback: on or off, the percentage of regional
    // value, and optional or required.
    Handle_SetBuyback(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["enabled", "percent", "mode"]));
        const result = requirePrograms().setBuyback({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          enabled: request.enabled === undefined ? null : request.enabled === true,
          percent: request.percent === undefined ? null : Number(request.percent),
          mode: request.mode === undefined ? null : String(request.mode),
        });
        if (!result || result.success !== true) return programRefusal(result, "Buyback unchanged");
        const buyback = result.data.buyback;
        return {
          ok: true,
          message: buyback.enabled
            ? `Buyback ${buyback.percent}% ${buyback.mode}.` + (buyback.mode === "optional"
              ? ` Members sell to the corp when it pays over ${result.data.breakEvenPercent}%.`
              : " Members sell all idle ore to the corp.")
            : "Buyback off.",
        };
      });
    }

    // A generic corp call: the corp may offer `calls`, a map of method ->
    // ({ characterID, corporationID, payload }) => result (or a promise of one),
    // so a window action needs no handler of its own here.
    Handle_CorpCall(args, session) {
      return replyAsync(async () => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["method", "payload"]));
        const method = String(request.method || "");
        const calls = corp && corp.calls;
        const call = calls && Object.prototype.hasOwnProperty.call(calls, method) ? calls[method] : null;
        if (typeof call !== "function") return { ok: false, message: "LU Corp does not offer that action on this server." };
        const result = await call({
          characterID,
          corporationID: corporationIDOf(session),
          payload: request.payload === undefined ? null : request.payload,
        });
        return result && typeof result === "object" && !Array.isArray(result) ? result : { ok: true, result };
      });
    }

    // The CEO sets the SRP policy: any of on/off, idle cover, basis, percent,
    // a hull class's fixed amount and the auto-approve limit.
    Handle_SetSrp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["enabled", "coverIdle", "basis", "percent", "hullClass", "amount", "autoApproveLimit"]));
        const pick = (key, convert) => (request[key] === undefined ? null : convert(request[key]));
        const result = requirePrograms().setSrp({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          enabled: pick("enabled", (value) => value === true),
          coverIdle: pick("coverIdle", (value) => value === true),
          basis: pick("basis", String),
          percent: pick("percent", Number),
          hullClass: pick("hullClass", String),
          amount: pick("amount", Number),
          autoApproveLimit: pick("autoApproveLimit", Number),
        });
        if (!result || result.success !== true) return programRefusal(result, "SRP unchanged");
        const srp = result.data.srp;
        return {
          ok: true,
          message: srp.enabled
            ? `SRP on: ${srp.basis === "fixed" ? "fixed amounts by hull class" : `${srp.percent}% of hull value`}, ` +
              `idle losses ${srp.coverIdle ? "covered" : "not covered"}, auto-approve up to ${formatIsk(srp.autoApproveLimit)}.`
            : "SRP off.",
        };
      });
    }

    // The CEO approves a waiting SRP claim; the payout follows at once.
    Handle_ApproveClaim(args, session) {
      return replyAsync(async () => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["claimID"]));
        const result = await requirePrograms().approveClaim({
          corporationID: corporationIDOf(session),
          claimID: String(request.claimID || ""),
          requestedByCharacterID: characterID,
        });
        if (!result || result.success !== true) return programRefusal(result, "Claim unchanged");
        return { ok: true, message: claimText(result.data.claim) };
      });
    }

    Handle_DenyClaim(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["claimID"]));
        const result = requirePrograms().denyClaim({
          corporationID: corporationIDOf(session),
          claimID: String(request.claimID || ""),
          requestedByCharacterID: characterID,
        });
        if (!result || result.success !== true) return programRefusal(result, "Claim unchanged");
        return { ok: true, message: claimText(result.data.claim) };
      });
    }

    // ---- operations (the Operations tab) ----

    // Drafts an op in the pilot's system (or the one given). A mining op
    // stages at its first belt unless a belt is named; a fleet op goes to its
    // target (a site, "rat_site", "hostile_site" or "hold"; by default the
    // first combat site); a roam flies `route` (system IDs) or `roamLength`
    // systems from here.
    Handle_CreateOp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set([
          "name", "slots", "jumpRange", "stagingSystemID", "stagingBeltID",
          "type", "target", "route", "roamLength", "roe", "attendeeSharePercent", "here",
        ]));
        const type = String(request.type || "mining").toLowerCase();
        // A mining op with no belt named rallies at the corp's home and waits
        // there until its miners are sent to a belt from the map or the window.
        const waitAtHome = type === "mining" && !toPositiveInt(request.stagingBeltID, 0);
        // Item 18 "Mining op HERE": staged in the system the CEO is in now (belts and anomalies), same rules.
        const here = type === "mining" && request.here === true;
        const hereSystemID = here ? sessionSystemID(session) : 0;
        if (here && !hereSystemID) return { ok: false, message: "Your system is unknown (are you in space or docked?). Mining op HERE needs a system." };
        const home = waitAtHome && !here ? corpHome(session) : null;
        const target = request.target && typeof request.target === "object"
          ? request.target
          : (typeof request.target === "string" && request.target ? { kind: request.target } : undefined);
        const result = requireOps().create({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          type,
          name: request.name ? String(request.name) : "",
          stagingSystemID: hereSystemID || toPositiveInt(request.stagingSystemID,
            toPositiveInt(home && home.systemID, 0) || sessionSystemID(session)),
          stagingBeltID: toPositiveInt(request.stagingBeltID, 0),
          ...(waitAtHome ? { waitAtHome: true } : {}),
          ...(here ? { needSite: true } : {}),
          ...(request.slots && typeof request.slots === "object" ? { slots: request.slots } : {}),
          ...(request.jumpRange !== undefined ? { jumpRange: Number(request.jumpRange) } : {}),
          ...(target ? { target } : {}),
          ...(Array.isArray(request.route) ? { route: request.route.map((id) => toPositiveInt(id, 0)) } : {}),
          ...(request.roamLength !== undefined ? { roamLength: Number(request.roamLength) } : {}),
          ...(request.roe && typeof request.roe === "object" ? { roe: request.roe } : {}),
          ...(request.attendeeSharePercent !== undefined ? { attendeeSharePercent: request.attendeeSharePercent } : {}),
        });
        if (!result || result.success !== true) return opRefusal(result, "No op drafted");
        const op = result.data.op;
        const nameOf = (systemID) => {
          const system = worldData.getSolarSystemByID(systemID);
          return system ? system.solarSystemName : String(systemID);
        };
        if (waitAtHome) {
          return {
            ok: true,
            opID: op.opID,
            message: here ? `Drafted ${op.name} in ${nameOf(op.staging.solarSystemID)}. Call it; its members rally here and wait ` +
              "for your order; pick a site in the list or right-click a belt." : `Drafted ${op.name}. Called, its members rally at ${home && home.name || "home"} and wait ` +
              "for your order; select its miners in LU Command and right-click a belt to send them.",
          };
        }
        const where = op.route
          ? `: a roam through ${op.route.systemIDs.map(nameOf).join(", ")}`
          : op.target
            ? `: ${op.target.name} in ${nameOf(op.staging.solarSystemID)}`
            : `, staged in ${nameOf(op.staging.solarSystemID)}`;
        return { ok: true, opID: op.opID, message: `Drafted ${op.name}${where}. Call it when ready.` };
      });
    }

    // A fleet op's or roam's rules of engagement ({ mode, belowHullSize }) and
    // the attendees' agreed share.
    Handle_SetOpRules(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["opID", "roe", "attendeeSharePercent"]));
        const result = requireOps().setCombatRules({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          opID: String(request.opID || ""),
          ...(request.roe && typeof request.roe === "object" ? { roe: request.roe } : {}),
          ...(request.attendeeSharePercent !== undefined ? { attendeeSharePercent: request.attendeeSharePercent } : {}),
        });
        if (!result || result.success !== true) return opRefusal(result, "Rules unchanged");
        const op = result.data.op;
        if (op.type === "mining") return { ok: true, message: op.name + " pilot profit share set to " + op.attendeeSharePercent + "%." };
        const roe = op.roe || {};
        const rules = roe.mode === "avoid" ? "avoid every fight"
          : roe.mode === "below" ? `engage hostile NPCs smaller than a ${roe.belowHullSize}` : "engage hostile NPCs";
        const share = op.attendeeSharePercent == null ? "share unset" : "attendees share " + op.attendeeSharePercent + "%";
        return { ok: true, message: op.name + ": " + rules + "; " + share + "." };
      });
    }

    Handle_CallOp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["opID"]));
        const result = requireOps().callOp({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          opID: String(request.opID || ""),
        });
        const refused = result?.data?.refused || [];
        if (!result || result.success !== true) {
          const response = opRefusal(result, "Not called");
          if (result?.errorMsg !== "PLAYER_CORP_OP_NOBODY_ELIGIBLE") return response;
          const reasons = refused.map(entry => entry.reason || "");
          const hints = [];
          if (reasons.some(reason => reason.startsWith("no saved fit for "))) {
            hints.push("Check the fit name in Ladders. Save it under Corporation fittings in the Fitting window, then call again.");
          }
          if (reasons.includes("in its pod")) {
            hints.push("Wait for pilots in pods to be back in ships.");
          }
          if (hints.length) response.message += `. ${hints.join(" ")}`;
          return response;
        }
        return {
          ok: true,
          message: `${result.data.op.name} called: ${result.data.attending} member(s) answered` +
            (refused.length ? `, ${refused.length} could not.` : "."),
        };
      });
    }

    // minutes > 0 schedules the call; 0 or null unschedules.
    Handle_ScheduleOp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["opID", "minutes"]));
        const minutes = Number(request.minutes) || 0;
        const result = requireOps().scheduleOp({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          opID: String(request.opID || ""),
          atMs: minutes > 0 ? now() + Math.round(minutes * 60000) : null,
        });
        if (!result || result.success !== true) return opRefusal(result, "Not scheduled");
        return {
          ok: true,
          message: minutes > 0
            ? `${result.data.op.name} calls itself in ${Math.round(minutes)} min.`
            : `${result.data.op.name} is back to a draft.`,
        };
      });
    }

    Handle_RecallOp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["opID"]));
        const result = requireOps().recall({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          opID: String(request.opID || ""),
        });
        if (!result || result.success !== true) return opRefusal(result, "Not recalled");
        if (result.data.report) return { ok: true, message: `${result.data.report.name} is over; the report is in.` };
        return { ok: true, message: recallText(result.data.op.name, result) };
      });
    }

    Handle_CloseOp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["opID"]));
        const result = requireOps().closeOp({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          opID: String(request.opID || ""),
        });
        if (!result || result.success !== true) return opRefusal(result, "Not closed");
        if (result.data.report) return { ok: true, message: `${result.data.report.name} is over; the report is in.` };
        const op = result.data.op;
        return {
          ok: true,
          message: op.status === "cancelled"
            ? `${op.name} cancelled.`
            : `${op.name} closes once everyone is home.`,
        };
      });
    }

    Handle_SetOpSlots(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["opID", "slots", "jumpRange"]));
        const result = requireOps().setSlots({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          opID: String(request.opID || ""),
          slots: request.slots && typeof request.slots === "object" ? request.slots : {},
          ...(request.jumpRange !== undefined ? { jumpRange: Number(request.jumpRange) } : {}),
        });
        if (!result || result.success !== true) return opRefusal(result, "Slots unchanged");
        const op = result.data.op;
        const slots = Object.entries(op.slots).map(([slot, size]) => `${slot} ${size}`).join(", ");
        return { ok: true, message: `${op.name}: ${slots}; range ${op.jumpRange} jumps.` };
      });
    }

    Handle_SetOpFleetRole(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["opID", "characterID", "fleetRole"]));
        const result = requireOps().setFleetRole({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          opID: String(request.opID || ""),
          characterID: toPositiveInt(request.characterID, 0),
          fleetRole: String(request.fleetRole || ""),
        });
        if (!result || result.success !== true) return opRefusal(result, "Role unchanged");
        return { ok: true, message: `Fleet role set to ${String(request.fleetRole).toLowerCase()}.` };
      });
    }

    Handle_ReinforceOp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["opID"]));
        const result = requireOps().reinforce({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          opID: String(request.opID || ""),
        });
        if (!result || result.success !== true) return opRefusal(result, "No reinforcements");
        return { ok: true, message: `${result.data.op.name}: ${result.data.attending} more member(s) on the way.` };
      });
    }

    // A squad order from the Operations tab: mine (a rock, or another staging
    // belt), haul, escort or standby.
    Handle_OrderSquad(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["opID", "squadID", "order", "targetID", "beltID", "solarSystemID"]));
        spendOrder(characterID);
        const result = requireOps().orderSquad({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: characterID,
          opID: String(request.opID || ""),
          squadID: String(request.squadID || ""),
          order: String(request.order || ""),
          targetID: toPositiveInt(request.targetID, 0),
          beltID: toPositiveInt(request.beltID, 0),
          ...(toPositiveInt(request.beltID, 0) && toPositiveInt(request.solarSystemID, 0)
            ? { solarSystemID: toPositiveInt(request.solarSystemID, 0) } : {}),
        });
        if (!result || result.success !== true) return opRefusal(result, "Order refused");
        const squad = result.data.op.squads[String(request.squadID)];
        const moved = result.data.applied && result.data.applied.movedToBelt;
        return {
          ok: true,
          message: `${squad.label}: ${squad.order.kind}` +
            (squad.order.targetID ? ` rock ${squad.order.targetID}` : "") +
            (moved ? "; the op moves to the new belt." : "."),
        };
      });
    }

    // Fleet-wide orders for a combat op, from any of its squads' serials: the
    // primary and secondary calls, clearing them, and the formation.
    Handle_FleetOrder(args, session) {
      return reply(() => {
        const ownerID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["serial", "order", "targetID", "formation"]));
        const kind = String(request.order || "").toLowerCase();
        if (!FLEET_ORDERS.has(kind)) throw new Error("Unknown fleet order.");
        const squad = findOpSquad(session, ownerID, toPositiveInt(request.serial, 0));
        if (!squad || !squad.combat) throw new Error("Fleet orders are for a fleet op or a roam.");
        spendOrder(ownerID);
        const targetID = toPositiveInt(request.targetID, 0);
        if (kind === "primary" || kind === "secondary") {
          const context = grid.orderContext(squad.gridContract);
          if (!context) throw new Error(`${squad.opName} has no ships in space.`);
          const target = context.scene.getEntityByID(targetID);
          if (!target || context.metersFromOrigin(target) > SNAPSHOT_RADIUS_METERS) throw new Error("That target is not on the op's grid.");
        }
        const result = requireOps().fleetOrder({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: ownerID,
          opID: squad.opID,
          order: kind,
          targetID,
          formation: String(request.formation || "").toLowerCase(),
        });
        if (!result || result.success !== true) return opRefusal(result, "Order refused");
        const words = {
          primary: `primary called on ${targetID}`,
          secondary: `secondary called on ${targetID}`,
          clear: "calls cleared; the fleet commander picks its own targets",
          formation: `formation ${String(request.formation || "").toLowerCase()}`,
        };
        return { ok: true, message: `${squad.opName}: ${words[kind]}.` };
      });
    }

    // Members of an op by character: home (leave the op and fly home) or
    // join another squad. Works on and off grid.
    Handle_MemberOrder(args, session) {
      return reply(() => {
        const ownerID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["serial", "characterIDs", "order", "squadID"]));
        const kind = String(request.order || "").toLowerCase();
        if (!MEMBER_ORDERS.has(kind)) throw new Error("Unknown member order.");
        const characterIDs = [...new Set((Array.isArray(request.characterIDs) ? request.characterIDs : [])
          .map((id) => toPositiveInt(id, 0)).filter(Boolean))];
        if (characterIDs.length === 0 || characterIDs.length > MAX_SHIPS_PER_ORDER) {
          throw new Error(`Pick between 1 and ${MAX_SHIPS_PER_ORDER} members.`);
        }
        spendOrder(ownerID);
        const squad = findOpSquad(session, ownerID, toPositiveInt(request.serial, 0));
        if (!squad) throw new Error("Member orders are for members out on an op.");
        const base = { corporationID: corporationIDOf(session), requestedByCharacterID: ownerID, opID: squad.opID, characterIDs };
        const result = kind === "home"
          ? requireOps().sendHome(base)
          : requireOps().joinSquad({ ...base, squadID: String(request.squadID || "") });
        if (!result || result.success !== true) return opRefusal(result, "Order refused");
        const count = kind === "home" ? result.data.sent || characterIDs.length : result.data.moved;
        return {
          ok: true,
          message: kind === "home"
            ? `${squad.opName}: ${count} ${count === 1 ? "member heads" : "members head"} home` +
              (result.data.op && result.data.op.status === "returning" ? "; nobody is left, so the op is recalled." : ".")
            : `${squad.opName}: ${count} ${count === 1 ? "member joins" : "members join"} ${request.squadID}.`,
        };
      });
    }

    // A fleet op moves to hold another system.
    Handle_MoveOp(args, session) {
      return reply(() => {
        const ownerID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["serial", "systemID"]));
        spendOrder(ownerID);
        const squad = findOpSquad(session, ownerID, toPositiveInt(request.serial, 0));
        if (!squad) throw new Error("Pick a squad of a fleet op.");
        const systemID = toPositiveInt(request.systemID, 0);
        const system = systemID ? worldData.getSolarSystemByID(systemID) : null;
        if (!system) throw new Error("Unknown system.");
        const result = requireOps().moveOp({
          corporationID: corporationIDOf(session),
          requestedByCharacterID: ownerID,
          opID: squad.opID,
          solarSystemID: systemID,
        });
        if (!result || result.success !== true) return opRefusal(result, "Not moved");
        return {
          ok: true,
          message: `${squad.opName}: moving to hold ${system.solarSystemName || systemID}, ${result.data.jumps} ${result.data.jumps === 1 ? "jump" : "jumps"}.`,
        };
      });
    }

    Handle_SetMemberRole(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["characterID", "careerRole"]));
        const service = corpService();
        if (!service) throw new Error("Player corporations are not running on this server.");
        const result = service.setCareerRole({
          corporationID: corporationIDOf(session),
          characterID: toPositiveInt(request.characterID, 0),
          careerRole: String(request.careerRole || ""),
          requestedByCharacterID: characterID,
        });
        if (!result || result.success !== true) {
          const errorMsg = result && result.errorMsg;
          return { ok: false, message: CORP_REFUSALS[errorMsg] || `The change failed: ${errorMsg || "unknown"}` };
        }
        const { member, changed } = result.data;
        const name = (member.pilot && member.pilot.characterName) || String(member.characterID);
        const title = String((member.pilot && member.pilot.title) || member.careerRole).toLowerCase();
        const career = `${/^[aeiou]/.test(title) ? "an" : "a"} ${title}`;
        return {
          ok: true,
          message: changed
            ? `${name} is now ${career}; training follows the new ladder.`
            : `${name} is already ${career}.`,
        };
      });
    }

    // The CEO issues a hull from the home office's hangar to a member.
    Handle_IssueHull(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["characterID", "itemID"]));
        const service = corpService();
        if (!service) throw new Error("Player corporations are not running on this server.");
        const result = service.issueHull({
          corporationID: corporationIDOf(session),
          characterID: toPositiveInt(request.characterID, 0),
          itemID: toPositiveInt(request.itemID, 0),
          requestedByCharacterID: characterID,
        });
        if (!result || result.success !== true) {
          const errorMsg = result && result.errorMsg;
          return { ok: false, message: SHIP_REFUSALS[errorMsg] || `The hull was not issued: ${errorMsg || "unknown"}` };
        }
        return { ok: true, message: `Issued the ${result.data.hull.name}; it left the corp hangar.` };
      });
    }

    // The CEO takes an issued hull back into the corp hangar.
    Handle_ReturnHull(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        const request = decodeRequest(args, new Set(["characterID", "hullID"]));
        const service = corpService();
        if (!service) throw new Error("Player corporations are not running on this server.");
        const result = service.returnHull({
          corporationID: corporationIDOf(session),
          characterID: toPositiveInt(request.characterID, 0),
          hullID: String(request.hullID || ""),
          requestedByCharacterID: characterID,
        });
        if (!result || result.success !== true) {
          const errorMsg = result && result.errorMsg;
          return { ok: false, message: SHIP_REFUSALS[errorMsg] || `The hull did not come back: ${errorMsg || "unknown"}` };
        }
        return { ok: true, message: `The ${result.data.hull.name} is back in the corp hangar.` };
      });
    }

    Handle_Dismiss(args, session) {
      return reply(() => {
        characterIDOf(session);
        const request = decodeRequest(args, new Set(["serial"]));
        return runCommand(session, `dismiss ${contractSelector(request)}`);
      });
    }

    // Both open LU's zoom view over the star map; "view" is kept from when the bare
    // command opened a layer on the stock map.
    open(session, argumentText = "") {
      // Command off: only "corp" opens anything; the plain words come before any "not loaded" line.
      if (String(argumentText || "").trim().toLowerCase() !== "corp" && !commandOn()) {
        return { success: false, message: COMMAND_OFF_MESSAGE };
      }
      if (!session || !readySessions.has(session)) {
        return { success: false, message: notLoadedMessage(session) };
      }
      const wanted = String(argumentText || "").trim().toLowerCase();
      if (wanted === "corp") {
        if (!corpService()) return { success: false, message: "Player corporations are not running on this server." };
        session.sendNotification(OPEN_CORP_NOTIFY, "clientID", []);
        return { success: true, message: "Opening the LU Corp window." };
      }
      if (wanted && wanted !== "view") {
        return {
          success: false,
          message: "Usage: /lucommand opens the LU Command zoom view; /lucommand corp opens the Corp window.",
        };
      }
      if (wanted === "view") {
        session.sendNotification(OPEN_VIEW_NOTIFY, "clientID", []);
        return { success: true, message: "Opening the LU Command zoom view." };
      }
      session.sendNotification(OPEN_NOTIFY, "clientID", []);
      return { success: true, message: "Opening the LU Command zoom view." };
    }
  }

  const service = new LuCommandService();
  // Any request that can change corp state drops the cached GetCorp replies (polls and reads do not).
  const READS = new Set(["Handle_ClientReady", "Handle_GetClientPage", "Handle_GetState", "Handle_GetSystem", "Handle_GetGrid", "Handle_GetCorp",
    // CMD-15: only appends to lu-client.log. A draw-error loop must not turn every Corp poll into a full rebuild.
    "Handle_LogClientError"]);
  for (const name of Object.getOwnPropertyNames(LuCommandService.prototype)) {
    if (!name.startsWith("Handle_") || READS.has(name)) continue;
    const original = LuCommandService.prototype[name];
    service[name] = function invalidatingHandler(...args) {
      corpReplies.clear();
      const result = original.apply(this, args);
      // An async handler finishes later: clear again once it has.
      if (result && typeof result.then === "function") return result.finally(() => corpReplies.clear());
      return result;
    };
  }
  // The requests only LU Command makes (crew list, system and grid views, hiring, crew and ship orders). Off, they
  // are refused whole with a plain message; the LU Corp window never calls them.
  for (const name of COMMAND_ONLY_HANDLERS) {
    const original = service[name];
    service[name] = function commandOnlyHandler(...args) {
      if (!commandOn()) return JSON.stringify({ success: false, message: COMMAND_OFF_MESSAGE });
      return original.apply(this, args);
    };
  }
  return service;
}

let activeService = null;

function setActiveService(service) {
  activeService = service;
}

function openForSession(session, argumentText = "") {
  if (!activeService) {
    return { success: false, message: "LU Command is off on this server (luCommandWindowEnabled)." };
  }
  // open() refuses the Command view itself when the switch is off; "corp" still opens LU Corp.
  return activeService.open(session, argumentText);
}

function createDefaultLuCommandService(delivery, options = {}) {
  const src = path.join(__dirname, "..", "..");
  // Engine modules load on first use, after the server has booted them.
  const engine = (relative) => require(path.join(src, relative));
  const getConfig = () => engine("config");
  const grid = createCrewGrid({
    getScene: (systemID) => engine("space/runtime").scenes.get(systemID) || null,
    listMiningFleets: (systemID) => engine("services/mining/miningNpcOperations").getMiningFleetsForSystem(systemID),
    cargoState: (entity) => engine("services/mining/miningNpcOperations").getNpcMiningCargoFullState(entity),
    oreUnits: (entity) => engine("services/mining/miningNpcOperations").getNpcOreCargoSummary(entity).unitsByTypeID,
    typeName: (typeID) => {
      const record = engine("services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID);
      return record && record.name ? String(record.name) : null;
    },
    // Only a scene that has already built its mining cache is read, so a poll never
    // builds one: undefined without a cache, null for a rock that is not ore.
    mineableRemaining: (scene, entityID) => {
      const cache = scene && scene._miningRuntimeState;
      if (!cache || !cache.byEntityID) return undefined;
      const state = cache.byEntityID.get(entityID);
      return state ? Math.max(0, Number(state.remainingQuantity) || 0) : null;
    },
    listFlights: () => {
      const runtime = engine("space/npc/ambientTraffic/livingUniverseRuntime");
      return runtime.inspect && typeof runtime.inspect.listFlights === "function" ? runtime.inspect.listFlights() : [];
    },
    readBeltRows: (systemID) => engine("services/mining/miningRuntimeState").readPersistedSystemEntities(systemID),
    // Read like mineableRemaining: only from a cache the scene already built.
    mineableYieldTypeID: (scene, entityID) => {
      const cache = scene && scene._miningRuntimeState;
      const state = cache && cache.byEntityID ? cache.byEntityID.get(entityID) : null;
      return state ? Number(state.yieldTypeID) || 0 : 0;
    },
    typeVolume: (typeID) => {
      const record = engine("services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID);
      return record ? Number(record.volume) || 0 : 0;
    },
    shipOrderOf: (fleet, entityID) => engine("services/mining/crewShipOrders").describeShipOrder(fleet, entityID),
    // The length of the warp a hull is in, from the Destiny warp curve (EveJS 261028 keeps no duration on the Ball).
    warpDurationMs: (entity) => {
      const constants = engine("space/destiny/simulation/evolve").setupWarpConstants(entity.warpFactor, entity.warpDistance);
      return (constants.accelTime + constants.cruiseTime + constants.decelTime) * 1000;
    },
    getConfig,
  });
  return createLuCommandService({
    BaseService: engine("services/baseService"),
    worldData: engine("space/worldData"),
    command: engine("services/industrialHirelings/industrialHirelingCommand"),
    contracts: engine("services/industrialHirelings/industrialHirelingContracts").getDefaultContractService(),
    crewSite: (siteID, systemID) => engine("services/industrialHirelings/industrialHirelingSites")
      .getDefaultIndustrialMiningSiteCatalog().getSite(siteID, systemID),
    gasSearchView: (contract, nowMs) => engine("services/industrialHirelings/industrialHirelingGasSearch")
      .describeGasSearchState(contract, nowMs),
    crewCatalog: engine("services/industrialHirelings/industrialMiningCrewCatalog"),
    navigation: engine("services/industrialHirelings/industrialHirelingNavigation"),
    gates: engine("config/subsystemGates"),
    getConfig,
    structureLocation: engine("services/structure/structureLocation"),
    grid,
    crewOrders: {
      setManagedCrewShipOrders: (...args) =>
        engine("services/mining/miningNpcOperations").setManagedCrewShipOrders(...args),
    },
    // LU Corp's handlers, its planning, work queue, member detail and
    // settings reads, and the calls behind the window's newer actions.
    corp: require(path.join(__dirname, "..", "playerCorporations", "luCommandBridge")).buildCorpDependencies(),
    delivery,
    readClientPage: options.readClientPage || null,
    corpReplyStamp: () => corpReplyStampOf((table) => engine("gameStore").getTableWriteGeneration(table)),
    clientLog: options.clientLog || defaultClientLog(),
  });
}

// lu-client.log under the data root's logs folder (<repo>/_local/logs unless EVEJS_DATA_ROOT):
// the folder every server log lives in, written by the server process, so the client needs no
// writable path of its own.
function defaultClientLog() {
  const rotatingLog = require(path.join(__dirname, "..", "..", "utils", "rotatingLog"));
  const { resolveDataRootPath } = require(path.join(__dirname, "..", "..", "config", "dataRoot"));
  const logPath = resolveDataRootPath("logs", "lu-client.log");
  return (line) => {
    try {
      rotatingLog.append(logPath, line);
    } catch (error) {
      // A log write must never fail a client call.
    }
  };
}

module.exports = {
  CORP_REPLY_TABLES,
  corpReplyStampOf,
  MODULE_ID,
  OPEN_CORP_NOTIFY,
  OPEN_NOTIFY,
  OPEN_VIEW_NOTIFY,
  SERVICE_NAME,
  VERSION,
  beltLabel,
  createDefaultLuCommandService,
  createLuCommandService,
  openForSession,
  setActiveService,
};
