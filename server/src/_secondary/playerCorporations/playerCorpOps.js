"use strict";

// Corporation operations. An op is drafted by the CEO, optionally scheduled,
// then called: every eligible member attends (no roll), its idle window ends
// early and pro rata, and it flies to staging. The op rallies until everyone
// has arrived, runs, returns home and closes with an after-action report.
//
// Eligible means: docked at home, not on another op, flying a hull whose
// fleet role has an open slot, and within the op's jump range of staging.
// Members fly virtually: travel is a deadline, and while nobody watches the
// staging system, miners mine there through the same off-grid cycle maths
// as idle mining, in chunks. When a squads adapter is wired (the hireling
// runtime, see playerCorpOpSquads.js), it materializes the attendees on grid
// for an observer, takes squad and per-ship orders, and hands back the ore
// in their holds at recall. All op ore lands in the corp hangar of the office
// closest to staging on close, under one receipt key, and the report keeps
// what each member did.
//
// One row per corporation at /ops/<corporationID>: open ops and the last
// reports. One deadline queue entry per open op; nothing runs per tick.
//
// Combat ops (Phase 9) share the lifecycle. A fleet op goes to a target in
// its staging system (a combat site, an LU pirate camp, or the system to
// hold) and fights there; a roam flies a route of systems through the gates,
// stopping in each, and meets what is there under its rules of engagement.
// Off grid both are rolled from playerCorpCombatOps.js; on grid the combat
// squads fight for real and report their kills. Bounties and loot go to the
// corp wallet when the op closes, less the attendees' share the op sets.
//
// The member wallet cap (playerCorpWalletCap, 2026-12-07): a profit-terms
// share (payoutTermsVersion 2) is funded from the master wallet, so it is a
// corp payment. When such a payout is planned, each NPC member's share asks
// the pay gate (deps.payGate) once; a member at or over its cap has its share
// moved from memberShares to heldAtCap, in the plan that is saved and fenced
// before the first wallet side effect, so a restart replays the same plan.
// A held share is never funded: it stays in the master wallet. Real players and
// My Crew pilots have no member row and are never held; legacy shares (paid
// from the op's own bounties and loot) are not corp payments and pay as before.

const { createHash } = require("node:crypto");
const { flightRequirements } = require("./careers/rungSkills");
const { branchOfFleetRole, occupationOf } = require("./careers/occupations");
const combatRules = require("./playerCorpCombatOps");
const { escapeLine, damagedLine } = require("./ops/hullEscape");
// Item 87 lane D1: the emergency draft and the op cargo custody (BC2/BC3).
const { createOpCargo, installCargoParkGuard } = require("./playerCorpOpCargo");
const { createOpEmergency } = require("./playerCorpOpEmergency");
const OP_TYPES = Object.freeze(["mining", "fleet", "roam"]);
const COMBAT_TYPES = new Set(["fleet", "roam"]);
const TARGET_KINDS = Object.freeze(["rat_site", "hostile_site", "hold"]);
const OP_STATUSES = Object.freeze(["draft", "scheduled", "rallying", "running", "returning", "closed", "cancelled"]);
const OPEN_STATUSES = new Set(["draft", "scheduled", "rallying", "running", "returning"]);
const CALLED_STATUSES = new Set(["rallying", "running", "returning"]);

// Fleet roles, and the career whose ladder a hull comes from.
const FLEET_ROLES = Object.freeze(["miner", "hauler", "dps", "logi", "tackle", "scout"]);
// the hauler career is merged into the industrialist's, whose
// hulls haul on an op.
const FLEET_ROLE_BY_CAREER = Object.freeze({
  miner: "miner",
  hauler: "hauler",
  industrialist: "hauler",
  combat: "dps",
  logistics: "logi",
  explorer: "scout",
});
// Each op type's slots, and the fleet roles each slot takes. A combat op has
// one doctrine slot per fleet role.
const COMBAT_SLOTS = Object.freeze({
  dps: Object.freeze(["dps"]),
  logi: Object.freeze(["logi"]),
  tackle: Object.freeze(["tackle"]),
  scout: Object.freeze(["scout"]),
});
const SLOTS_BY_TYPE = Object.freeze({
  mining: Object.freeze({
    miner: Object.freeze(["miner"]),
    hauler: Object.freeze(["hauler"]),
    escort: Object.freeze(["dps", "logi", "tackle", "scout"]),
  }),
  fleet: COMBAT_SLOTS,
  roam: COMBAT_SLOTS,
});
const COMBAT_DEFAULT_SLOTS = Object.freeze({ dps: 10, logi: 3, tackle: 2, scout: 1 });
const DEFAULT_SLOTS = Object.freeze({
  mining: Object.freeze({ miner: 10, hauler: 3, escort: 3 }),
  fleet: COMBAT_DEFAULT_SLOTS,
  roam: COMBAT_DEFAULT_SLOTS,
});
const SLOT_LABELS = Object.freeze({
  miner: "Miners",
  hauler: "Haulers",
  escort: "Escort",
  dps: "DPS",
  logi: "Logistics",
  tackle: "Tackle",
  scout: "Scouts",
});
const TYPE_LABELS = Object.freeze({ mining: "Mining op", fleet: "Fleet op", roam: "Roam" });
// Of a combat op's bounties and loot, the attendees' share by default.
const DEFAULT_ATTENDEE_SHARE_PERCENT = 50;
// A roam stops this long in each system on its route.
const ROAM_DWELL_MS = 3 * 60 * 1000;
const DEFAULT_ROAM_LENGTH = 3;
// Bounties: CONCORD pays, and the journal reads it as a bounty prize.
const BOUNTY_ENTRY_TYPE_ID = 85;
const CONCORD_CORPORATION_ID = 1000125;
const MASTER_WALLET = 1000;
const MAX_ENGAGEMENTS_KEPT = 30;
const MAX_SLOT = 20;
const DEFAULT_JUMP_RANGE = 5;
const MAX_JUMP_RANGE = 10;
const MAX_OPEN_OPS = 5;
const MAX_REPORTS = 20;
// The player's fleet control: formations, and members per order.
const FORMATIONS = Object.freeze(["doctrine", "line", "brawl"]);
const MAX_MEMBERS_PER_ORDER = 40;

// Virtual travel: undock and warp, then a leg per jump (hired crews' 30 s).
const UNDOCK_MS = 60 * 1000;
const JUMP_MS = 30 * 1000;
const WARP_MS = 30 * 1000;
// Virtual mining at staging runs in chunks while nobody is on grid.
const CHUNK_MS = 10 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const MINING_RECEIPT_CAP = 2048;
const MINING_RECEIPT_MARGIN = 16;
// Ops 15-16 one-time release (owner order 18 Dec 2026): the ONLY ops releaseStuckOps may touch, and its log cadence.
const RELEASE_ALLOWLIST = Object.freeze(["98000001-15", "98000001-16"]);
// Owner order 18 Dec 2026 (option B): op 16's hulls were removed by the engine without a custody write-off, so the release credits the
// CUSTODY figure (everything mined) for this ONE op. Every other op (op 15 included) never gets it.
const RELEASE_CUSTODY_CREDIT_ALLOWLIST = Object.freeze(["98000001-16"]);
const RELEASE_WAIT_LOG_MS = 60 * 1000;
const RELEASE_WATCH_MS = 60 * 60 * 1000;
const WAIT_LOG_REPEAT_MS = 60 * 60 * 1000;
// 101 G3: an op whose row stays unchanged this long while it is advanced gets a watchdog WARN.
const IDLE_WARN_MS = 2 * 60 * 60 * 1000;
// Item 26c: how long an issued-hull home repair may be refused (custody/money) before it is skipped and the member booked home.
const HOME_REPAIR_GIVE_UP_MS = 30 * 60 * 1000;
const HOME_REPAIR_GIVE_UP_REASONS = new Set(["PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING"]);
// Refusals the ops/wiring layer itself makes before the repair runtime is asked. Any other answer came from the runtime
// (it may have prepared or debited): the repair is then never given up.
const HOME_REPAIR_OWN_REFUSALS = new Set(["PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING", "PLAYER_CORP_HOME_REPAIR_SAVE_PENDING",
  "PLAYER_CORP_MONEY_FLOW_STOPPED", "PLAYER_CORP_HOME_REPAIR_PENDING"]);
// Where an issued hull may be repaired: at the member's CURRENT base or at the base the op saved (a busy hull stays
// at the old base when the member's base moved). Returns the station id, or 0 when the hull is elsewhere.
function repairStationFor(route, memberBase, opBase) {
  const at = Number(route && route.locationID) || 0;
  return at && (at === Number(memberBase) || at === Number(opBase)) ? at : 0;
}
// member schedules (lib/members/memberSchedule). How long an
// attendee whose session has ended stays on an op, by pool; Infinity stays as
// long as needed. Exported so later settings can tune them.
const OVERTIME_CAPS_MS = Object.freeze({ hardcore: Infinity, normal: 2 * 60 * 60 * 1000, slacker: 60 * 60 * 1000 });
// Members who log on while an op runs are looked for in batches no closer than this.
const LATE_JOIN_BATCH_MS = 5 * 60 * 1000;
// At most this many members wait on one op for their logon.
const MAX_AWAITING_LOGON = 400;
// The attendee states that are on the op (not yet sent home).
const ON_OP_STATES = new Set(["travelling", "staged", "docked"]);
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const ORE_HANGAR_DIVISION = 1;
// a hold op ends on a clock, in minutes of running time. The default comes
// from the setting playerCorpHoldLimitMinutes (0 = no limit); this is its
// fallback.
const HOLD_LIMIT_DEFAULT_MINUTES = 60;
const HOLD_LIMIT_MIN_MINUTES = 10;
const HOLD_LIMIT_MAX_MINUTES = 480;
const HOLD_LIMIT_WHY = "Time limit reached";
// At most this many fleet chunks per settle: the longest hold, plus the
// chunk a deadline off the chunk grid falls in (a moved site op).
const MAX_FLEET_CHUNKS_PER_SETTLE = Math.max(48, Math.ceil((HOLD_LIMIT_MAX_MINUTES * 60_000) / CHUNK_MS) + 1);
// fighting burns one load of ammo per attendee with guns, every
// this many fighting chunks (20 minutes).
const AMMO_CHUNKS_PER_LOAD = 2;

const SQUAD_ORDERS = Object.freeze(["mine", "haul", "escort", "engage", "standby"]);
const SQUAD_ORDERS_BY_TYPE = Object.freeze({
  mining: Object.freeze(["mine", "haul", "escort", "standby"]),
  fleet: Object.freeze(["engage", "standby"]),
  roam: Object.freeze(["engage", "standby"]),
});

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function refusal(errorMsg, data) {
  return data ? { success: false, errorMsg, data } : { success: false, errorMsg };
}

function addOre(target, ore) {
  const next = { ...(target || {}) };
  for (const entry of Array.isArray(ore) ? ore : []) {
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    const quantity = toPositiveInt(entry && entry.quantity, 0);
    if (typeID && quantity) next[typeID] = (toPositiveInt(next[typeID], 0)) + quantity;
  }
  return next;
}

function oreList(map) {
  return Object.entries(map || {})
    .map(([typeID, quantity]) => ({ typeID: toPositiveInt(typeID, 0), quantity: toPositiveInt(quantity, 0) }))
    .filter((entry) => entry.typeID && entry.quantity)
    .sort((left, right) => left.typeID - right.typeID);
}

function createOps(deps = {}) {
  const { store, members, ladders, getCorporationRecord, DeadlineQueue } = deps;
  // Which corp wallet takes the corp share of an op (jobs/walletLayout); without it, the master wallet as before.
  const opWalletKey = (corpID) => (deps.walletLayout ? deps.walletLayout.keyFor(corpID, "opPayouts") : MASTER_WALLET);
  for (const [name, value] of Object.entries({ store, members, ladders, getCorporationRecord, DeadlineQueue })) {
    if (!value) throw new TypeError(`createOps requires ${name}`);
  }
  // The background simulation: ends idle windows on call, resumes on return.
  const simulation = deps.simulation || null;
  // luCorpOpsEnabled (public build: off). Off refuses new ops and new orders (create, schedule, call, reinforce, join,
  // move); a running op is not touched: start/resume/processDue/settle/recall/emergencyDraft ignore this switch, so a
  // pilot, hull or ore an op holds is always brought home and paid. A scheduled op that comes due goes back to draft.
  const opsEnabled = typeof deps.opsEnabled === "function" ? deps.opsEnabled : () => true;
  const home = deps.home || null;
  const idleMining = deps.idleMining || null;
  const quoteMiningOre = typeof deps.quoteAcceptedMiningOre === "function" ? deps.quoteAcceptedMiningOre : null;
  const miningQuotes = new Map();
  // Stargate neighbours of a system, for the jump range.
  const neighbours = typeof deps.neighbours === "function" ? deps.neighbours : () => [];
  const belts = typeof deps.belts === "function" ? deps.belts : () => [];
  // Ore anomalies beside the belts (playtest-2 item 8): { list(systemID) -> [{ siteID, site }],
  // seed(systemID, site) }. Null: the window offers belts only.
  const oreAnomalies = deps.oreAnomalies && typeof deps.oreAnomalies.list === "function" &&
    typeof deps.oreAnomalies.seed === "function" ? deps.oreAnomalies : null;
  const systemExists = typeof deps.systemExists === "function" ? deps.systemExists : () => true;
  const systemName = typeof deps.systemName === "function" ? deps.systemName : (id) => String(id);
  const typeName = typeof deps.typeName === "function" ? deps.typeName : () => null;
  // Item 23: a contributor's name in the op report (a real pilot, not a member).
  const characterName = typeof deps.characterName === "function" ? deps.characterName : () => null;
  const typeVolume = typeof deps.typeVolume === "function" ? deps.typeVolume : () => 0;
  const oreValue = typeof deps.oreValue === "function" ? deps.oreValue : () => 0;
  const srpAmount = typeof deps.srpAmount === "function" ? deps.srpAmount : () => 0;
  const createRandom = typeof deps.createRandom === "function" ? deps.createRandom : null;
  // Combat ops: the combat sites and LU pirate camps in a system
  // ([{ siteID, kind, name, difficulty }]), a system's security, a hull's
  // size class, and where the proceeds go.
  const combatSites = typeof deps.combatSites === "function" ? deps.combatSites : () => [];
  const virtualDungeonCombat = deps.virtualDungeonCombat || null;
  const issuedHullRoute = deps.issuedHullRoute;
  const repairIssuedShip = deps.repairIssuedShip;
  const acknowledgeIssuedRepair = deps.acknowledgeIssuedRepair;
  const repairing = new Set();
  // P5 B2: when each in-flight repair started (key -> ms) and the token of the run that owns the key, so a hung run
  // is dropped with a WARN and a late finish of the old run never clears a newer run's key.
  const repairingSince = new Map();
  // P5 B1/B3: logged-once guards (per process).
  const returningGateLogged = new Map();
  const returnStuckWarnedAt = new Map();
  const systemSecurity = typeof deps.systemSecurity === "function" ? deps.systemSecurity : () => 1;
  const hullClassOf = typeof deps.hullClassOf === "function" ? deps.hullClassOf : () => null;
  const riskMultiplier = typeof deps.riskMultiplier === "function" ? deps.riskMultiplier : () => 1;
  const moneyFlowEnabled = typeof deps.moneyFlowEnabled === "function" ? deps.moneyFlowEnabled : () => true;
  const holdLimitSetting = typeof deps.holdLimitDefaultMinutes === "function"
    ? deps.holdLimitDefaultMinutes
    : () => HOLD_LIMIT_DEFAULT_MINUTES;
  const corpWallet = deps.corpWallet || null;
  const wallets = deps.wallets || null;
  const treasury = deps.treasury || null;
  // hooks, all from lib/wiring.js:
  //   watchedBy(corporationID, systemID): a real player of the corp is in
  //     space there; read once, when the op stops working.
  //   ammo({ corporationID, opID, unit, attendees, atMs }): { loads, missing, pending? }
  //     draws a load for each attendee (lib/jobs/ammoUse).
  //   onClosing(report, op): called with the finished report just before the
  //     op's row is removed (the CEO's mail is saved as pending, so a crash
  //     before onReport cannot lose it).
  //   onReport(report, op): called once the after-action report is saved
  //     (the CEO's mail is sent, lib/ops/opMail).
  const watchedBy = typeof deps.watchedBy === "function" ? deps.watchedBy : () => false;
  const ammo = typeof deps.ammo === "function" ? deps.ammo : null;
  const onClosing = typeof deps.onClosing === "function" ? deps.onClosing : null;
  const onReport = typeof deps.onReport === "function" ? deps.onReport : null;
  // escapeStatus() -> { available, reason }: whether op hulls can
  // escape on this server (lib/ops/hullEscape status: reason "setting_off",
  // "core_too_old" or "pilot_brain_off" when not).
  const escapeStatus = typeof deps.escapeStatus === "function" ? deps.escapeStatus : () => ({ available: false, reason: "core_too_old" });
  // The squads adapter (playerCorpOpSquads.js); null leaves ops virtual.
  let squads = deps.squads || null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const setTimer = deps.setTimer || ((fn, ms) => {
    const handle = setTimeout(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpOps", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const clearTimer = deps.clearTimer || ((handle) => clearTimeout(handle));
  const log = deps.log || null;
  // Item 87 lane C (design §3 A1 + §3b, BC3): the NORMAL op draft flies the member's real corp flight to the rally
  // instead of the clock-made trip. `corpFlights` is the frozen createCorpFlights handle (object or a getter, so it
  // may be wired after ops); the switch gate is the caller's (`flightsEnabled`, lane A's playerCorpFlightsEnabled).
  // Without the handle (or with the switch off) the existing virtual trip runs byte for byte.
  const corpFlightsDep = deps.corpFlights || null;
  const flightsOf = () => (typeof corpFlightsDep === "function" ? corpFlightsDep() : corpFlightsDep) || null;
  const flightsEnabled = typeof deps.flightsEnabled === "function" ? deps.flightsEnabled : () => true;
  const flightDraftActive = () => Boolean(flightsOf()) && flightsEnabled() !== false;
  // BC3: ONE journey owner per member for all of its corp work (a window, a mission, an op rally); a divert only
  // works for the owner that holds the journey. The owner id is the one lane A's window work uses.
  const corpWorkOwner = typeof deps.corpWorkOwner === "function" ? deps.corpWorkOwner : (characterID) => `corp_work:${toPositiveInt(characterID, 0)}`;
  // The rally anchor: the staging STATION (design §3b; a station anchor, never a straight line). The caller may name
  // it (deps.stagingStationOf); else the corp office closest to the staging system is the rally station.
  const stagingStationOf = typeof deps.stagingStationOf === "function" ? deps.stagingStationOf : (op) => {
    if (!home || typeof home.officeFor !== "function") return 0;
    const office = home.officeFor(op.corporationID, { nearSystemID: op.staging.solarSystemID });
    return toPositiveInt(office && office.stationID, 0);
  };
  // G2: where a station is, and a station of a system (the wiring reads world data). Without them the office
  // answer is used as it is (the tests that inject stagingStationOf).
  const stationSystemOf = typeof deps.stationSystemOf === "function" ? deps.stationSystemOf : null;
  const stationInSystem = typeof deps.stationInSystem === "function" ? deps.stationInSystem : null;
  // F1 (pt1-rally round 2): a staging system with no station and no staging belt still has a rally anchor: its
  // lowest-id stargate, else its first asteroid belt (the wiring reads world data).
  const fallbackAnchorInSystem = typeof deps.fallbackAnchorInSystem === "function" ? deps.fallbackAnchorInSystem : null;
  const FLIGHT_RETRY_MS = 60 * 1000;
  // Batch 1 B2: a pilot whose rally flight keeps being refused leaves the op after this long; the op goes on without it.
  const RALLY_STUCK_MS = 10 * 60 * 1000;
  // Rally batch 2a r2: bounded retries (about 5 / 30 minutes) before a fallback, never a retry for ever.
  const HOME_LEG_MAX_REFUSALS = 5;
  const RELEASE_HOME_MAX_WAITS = 30;
  // Item 26: a refused op-end flight release is retried a few times only; a route fault never heals.
  const RELEASE_RETRY_MAX = 3;
  // P5 B2: an issued-hull repair promise that has not settled after this long is dropped from the in-flight set (WARN).
  const REPAIR_HUNG_MS = 10 * 60 * 1000;
  // P5 B1: a member 'returning' this long after its return time is logged with its gate and, when no repair/ammo/money
  // step ever started for it, booked home.
  const RETURN_STUCK_MS = 60 * 60 * 1000;
  const PERMANENT_RELEASE_ERRORS = new Set(["JOURNEY_HOME_NOT_ON_ROUTE", "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE", "CORP_ROUTE_UNAVAILABLE"]);
  const ROAM_FLIGHT_GRACE_MS = 30 * 60 * 1000;
  const SPIN_GUARD_MS = 1000;
  const spinLogged = new Set();
  // Item 87 wings (lane D2, coord 7 Dec): a drafted member leaves its wing first - the op needs ONE journey owner
  // per member and a wing mover would carry the lead's journey. Optional: without the adapter wings stay as they are.
  const wings = deps.wings && typeof deps.wings.breakForOp === "function" ? deps.wings : null;
  function breakWingsForOp(op, accepted, nowMs) {
    if (!wings || !Array.isArray(accepted) || accepted.length === 0) return { success: true };
    try {
      const result = wings.breakForOp(accepted.map((entry) => toPositiveInt(entry.characterID, 0)).filter(Boolean),
        { opID: op.opID, atMs: nowMs });
      if (result && result.success === false && log) log.warn(`[PlayerCorpOps] ${op.opID} wing break refused: ${result.errorMsg}`);
      return result || { success: true };
    } catch (error) {
      if (log) log.warn(`[PlayerCorpOps] ${op.opID} wing break failed: ${error.message}`);
      return { success: false, errorMsg: error.message };
    }
  }
  // ---- item 87 lane D1: emergency draft + op cargo custody --------------------
  // The v4 A-side hook (coord contract) lives in jobs/cargoParkGuard.js: the
  // courier and center-haul jobs ASK whether a member's trip is parked and, if
  // it is, pause it and write the park on the trip record in the same save. The
  // goods move and the delivery's fromOfficeID re-point are D1's. The A-side
  // move functions are built by the caller (wiring, lane A) as deps.opCargo;
  // without them the parking row is still recorded and a drop is HELD (logged),
  // never a silent or wrong move.
  const opCargoHooks = deps.opCargo && typeof deps.opCargo === "object" ? deps.opCargo : {};
  // (characterID, { corporationID, opID }) -> the member's live courier/haul trip
  // as { tripKey, kind, contractID|deliveryID, itemKeys[] }; the A-side record.
  const opHaulTripOf = typeof deps.opHaulTripOf === "function" ? deps.opHaulTripOf : null;
  // Every custody save goes through the op row itself (durably, before a move).
  const checkpointOp = (op) => saveOp(readRow(op.corporationID), op);
  // The rally corp office for a park: the office nearest the op's staging system
  // is the station the rally flight docks at. Caller may override (wiring).
  function officeForPark(park, context = {}) {
    if (typeof opCargoHooks.officeFor === "function") return opCargoHooks.officeFor(park, context);
    if (!home || typeof home.officeFor !== "function") return null;
    const corporationID = toPositiveInt(context.corporationID, 0);
    for (const candidate of Object.values(readRow(corporationID).ops || {})) {
      for (const row of Object.values(candidate.cargoParks || {})) {
        if (row && park && row.identity === park.identity) {
          // G2: a park at a usual station (not the rally) looks for the corp office near THAT station.
          const parkSystemID = stationSystemOf && toPositiveInt(park.stationID, 0) !== toPositiveInt(stagingStationOf(candidate), 0)
            ? toPositiveInt(stationSystemOf(park.stationID), 0) : 0;
          return home.officeFor(corporationID, { nearSystemID: parkSystemID || (candidate.staging && candidate.staging.solarSystemID) }) || null;
        }
      }
    }
    return null;
  }
  function crewParkElsewhere(opID, characterID, tripKey) {
    if (typeof opCargoHooks.parkedElsewhere === "function" && opCargoHooks.parkedElsewhere(opID, characterID, tripKey)) return true;
    for (const row of store.listOps()) {
      for (const other of Object.values(row.ops || {})) {
        if (!other || other.opID === opID) continue;
        for (const park of Object.values(other.cargoParks || {})) {
          if (park && park.tripKey === tripKey && ["held", "dropping", "parked", "resuming"].includes(String(park.state))) return true;
        }
      }
    }
    return false;
  }
  const cargo = createOpCargo({
    ...opCargoHooks,
    officeFor: officeForPark,
    checkpoint: checkpointOp,
    parkedElsewhere: crewParkElsewhere,
  });
  // The lane A frozen flight interface, read at call time (the runtime may be
  // wired after ops). No claimOp here: the issue path goes through lane C's
  // issueFlightRally, which claims and saves the pre-op intent in one place.
  const opFlights = {
    get: (characterID) => {
      const flights = flightsOf();
      return flights && typeof flights.get === "function" ? flights.get(toPositiveInt(characterID, 0)) : null;
    },
    assign: (characterID, request, atMs) => {
      const flights = flightsOf();
      return flights && typeof flights.assign === "function" ? flights.assign(characterID, request, atMs)
        : { success: false, errorMsg: "PLAYER_CORP_FLIGHTS_UNAVAILABLE" };
    },
    divert: (characterID, ownerID, destination, atMs) => {
      const flights = flightsOf();
      if (!flights || typeof flights.divert !== "function") return { success: false, errorMsg: "PLAYER_CORP_FLIGHTS_UNAVAILABLE" };
      const mover = typeof flights.get === "function" ? flights.get(toPositiveInt(characterID, 0)) : null;
      const systemID = toPositiveInt(destination && destination.systemID, 0);
      // A docked member (no journey of its own) is ASSIGNED back to its task, as
      // lane C's release does; a flying one is diverted on the same owner.
      if (mover && !mover.missionJourney && systemID && typeof flights.assign === "function") {
        return flights.assign(characterID, {
          ownerID, kind: "corp_work", delayMs: 0,
          destination: { systemID, anchorID: toPositiveInt(destination && destination.anchorID, 0) },
        }, atMs);
      }
      return flights.divert(characterID, ownerID, destination, atMs);
    },
    clearOp: (characterID) => {
      const flights = flightsOf();
      return flights && typeof flights.clearOp === "function" ? flights.clearOp(characterID) : { success: true };
    },
  };
  function resumeTargetOf(attendee, op) {
    const mover = opFlights.get(attendee && attendee.characterID);
    if (!mover) return null;
    // Only a flight that still holds THIS op's claim is sent back: lane C's
    // recall already releases the flights (and clears the claim), and a second
    // divert would fly a member that is home again.
    if (!mover.opID || (op && String(mover.opID) !== String(op.opID))) return null;
    const saved = (attendee && attendee.opIntentDestination) || mover.opIntent
      || (mover.intent && mover.intent.destination) || null;
    const systemID = toPositiveInt(saved && saved.systemID, 0);
    return systemID ? { systemID, anchorID: toPositiveInt(saved && saved.anchorID, 0) } : null;
  }
  function haulTripOf(attendee, op) {
    if (!opHaulTripOf) return null;
    try {
      const trip = opHaulTripOf(toPositiveInt(attendee && attendee.characterID, 0),
        { corporationID: op.corporationID, opID: op.opID });
      if (!trip) return null;
      // The park row names the corp, so a restart can resume the trip without
      // the A-side's in-memory delivery->corp map (A2 fallback).
      return { ...trip, corporationID: toPositiveInt(op.corporationID, 0) || trip.corporationID };
    } catch (error) {
      if (log) log.warn(`[PlayerCorpOps] ${op.opID} haul trip read failed: ${error.message}`);
      return null;
    }
  }
  const emergency = createOpEmergency({
    flights: opFlights,
    simulation,
    cargo,
    checkpoint: checkpointOp,
    rallyStationOf: (op) => stagingStationOf(op),
    tripOf: haulTripOf,
    ownerOf: (attendee) => corpWorkOwner(toPositiveInt(attendee && attendee.characterID, 0)),
    // The issue retarget is lane C's own rally sender: one op claim, one saved
    // pre-op target, the flight's own ETA (BC3), docked assign / flying divert.
    retarget: ({ op, attendee, atMs, via }) => {
      const issued = issueFlightRally(op, attendee, atMs, via ? { systemID: toPositiveInt(via.systemID, 0), anchorID: toPositiveInt(via.anchorID, 0) } : null);
      return issued.ok ? { success: true, etaAtMs: issued.etaAtMs } : { success: false, errorMsg: issued.errorMsg };
    },
    resumeTargetOf,
    // Rally batch 2a (G2): a drafted hauler's cargo is dropped at its usual station (leg 1), then it flies to the rally.
    usualStationOf: (attendee, op) => {
      const characterID = toPositiveInt(attendee && attendee.characterID, 0);
      const stationID = toPositiveInt(attendee && attendee.homeStationID, 0);
      const systemID = toPositiveInt(attendee && attendee.homeSystemID, 0);
      if (!characterID || !stationID || !systemID || stationID === toPositiveInt(stagingStationOf(op), 0)) return null;
      return cutWorkWindowOf(characterID) ? { systemID, anchorID: stationID } : null;
    },
    breakForOp: wings ? (ids, info) => wings.breakForOp(ids, info) : null,
    breakWing: wings && typeof wings.breakWing === "function" ? wings.breakWing : null,
    now,
    log,
  });
  // The A-side jobs find a parked trip by its member and contract/delivery id.
  function findParkByTrip(characterID, deliveryID) {
    const id = toPositiveInt(characterID, 0);
    const key = String(deliveryID === undefined || deliveryID === null ? "" : deliveryID);
    for (const row of store.listOps()) {
      for (const op of Object.values(row.ops || {})) {
        const park = op && op.cargoParks && op.cargoParks[String(id)];
        if (!park) continue;
        const matches = (park.deliveryID !== undefined && park.deliveryID !== null && String(park.deliveryID) === key)
          || (park.contractID !== undefined && String(park.contractID) === key);
        if (matches) {
          return {
            corporationID: toPositiveInt(row.corporationID, 0) || toPositiveInt(op.corporationID, 0),
            opID: String(op.opID || ""), stationID: toPositiveInt(park.stationID, 0),
            officeID: toPositiveInt(park.officeID, 0), op, park,
          };
        }
      }
    }
    return null;
  }
  // The A-side trip resumed from its own saved stage: the park is handed back
  // (custody resolved) so the op row may close once the op itself is done.
  function onResumePark(entry = {}, atMs = now()) {
    const found = findParkByTrip(entry.characterID, entry.deliveryID);
    if (!found) return false;
    const closed = cargo.closed(found.op, entry.characterID, { atMs, reason: "resumed" });
    return Boolean(closed && closed.success);
  }
  installCargoParkGuard({ lookupPark: findParkByTrip, onResumePark, now });
  // Optional: playerCorpWalletCap's pay gate (see the top). Without it every share pays.
  const payGate = deps.payGate && typeof deps.payGate.check === "function" ? deps.payGate : null;
  // the member ledger (lib/members/memberLedger). A member on an
  // op holds kind "op" there (ref op:<opID>:<characterID>) from the call until
  // it is home, lost, gone or the op closes, and a member holding other corp
  // work is not pulled in. Optional: without it ops work as stock.
  const ledger = deps.ledger && typeof deps.ledger.claim === "function" ? deps.ledger : null;
  // member schedules (lib/members/memberSchedule), optional:
  // { enabled(), stateAt(characterID, atMs) }. An offline member is not
  // eligible; one who logs on while an op runs joins it; one whose session
  // ends leaves after its pool's overtime cap. Without it, or with schedules
  // off, ops work as stock.
  const memberSchedule = deps.schedule && typeof deps.schedule.stateAt === "function" ? deps.schedule : null;
  const scheduled = () => Boolean(memberSchedule) && (typeof memberSchedule.enabled !== "function" || memberSchedule.enabled() !== false);
  const overtimeCaps = { ...OVERTIME_CAPS_MS, ...(deps.overtimeCaps || {}) };
  // opID -> when members who logged on were last looked for (batches late joins; memory only).
  const lateCheckedAtMs = new Map();

  const queue = new DeadlineQueue();
  // characterID -> { corporationID, opID } for every attendee of an open op.
  const attending = new Map();
  // Combat ops whose proceeds are being paid out (an await is in flight).
  const paying = new Set();
  const acceptedCareerDirty = new Set();
  const careerAdmissionRetries = new Map();
  const careerReleaseLogged = new Map();
  const careerWriteWakes = new Map();
  const careerAdmissionsConfirmed = new Map();
  const careerAcknowledgementsUnfenced = new Set();
  const careerIntentStamps = new Map();
  const careerAckStamps = new Map();
  const strictCareerAdmission = typeof simulation?.holdOf === "function";
  let timer = null;
  let timerDueAtMs = Infinity;
  let running = false;
  let stopped = false;

  // ---- rows ----

  function readRow(corporationID) {
    const id = toPositiveInt(corporationID, 0);
    const row = id ? store.getOps(id) : null;
    return row || { corporationID: id, nextSerial: 1, ops: {}, reports: [] };
  }

  function saveRow(row) {
    const saved = store.saveOps({ ...row, updatedAtMs: now() });
    return saved && saved.success === true ? { success: true } : saved || refusal("PLAYER_CORP_OPS_WRITE_FAILED");
  }

  function saveOp(row, op) {
    const intentKey = strictCareerAdmission && ["rallying", "running"].includes(op.status) ? careerIntentKey(op) : null;
    const priorOp = row.ops?.[op.opID];
    const intentChanged = intentKey && (!priorOp || !CALLED_STATUSES.has(priorOp.status) || careerIntentKey(priorOp) !== intentKey);
    const stamp = intentChanged && careerIntentStamps.get(op.opID)?.key !== intentKey ? store.captureCareerPersistence?.() : null;
    if (intentChanged && careerIntentStamps.get(op.opID)?.key !== intentKey && stamp?.success !== true) return refusal("CAREER_INTENT_STAMP_UNAVAILABLE");
    const next = { ...row, ops: { ...row.ops, [op.opID]: op } };
    const saved = saveRow(next);
    if (!saved.success) return saved;
    if (stamp) careerIntentStamps.set(op.opID, { key: intentKey, fence: stamp });
    if (CALLED_STATUSES.has(op.status)) acceptedCareerDirty.add(op.opID);
    index(op);
    schedule(op);
    return { success: true, data: { row: next, op } };
  }

  function corpIDOf(opID) {
    return toPositiveInt(String(opID || "").split("-")[0], 0);
  }

  function findOp(corporationID, opID) {
    const row = readRow(corporationID);
    const op = row.ops[String(opID || "")] || null;
    return { row, op };
  }

  // B3: a refused re-issue (belt order, staging move) is retried by the rally loop, not dropped: the issue mark is
  // cleared and the retry/refusal bookkeeping set, so the pilot is sent again to its rallyDestination.
  function refusedDivert(attendee, issued, nowMs) {
    if (log) log.info(`[PlayerCorpOps] rally re-order for ${attendee.characterID} refused: ${issued.errorMsg}; retrying`);
    return { ...attendee, state: "travelling", rallyIssuedAtMs: null, rallyRetryAtMs: nowMs + FLIGHT_RETRY_MS,
      rallyError: issued.errorMsg, rallyErrorHolder: issued.holder || null,
      rallyErrorSinceMs: Number(attendee.rallyErrorSinceMs) || nowMs, arrivesAtMs: nowMs + FLIGHT_RETRY_MS };
  }

  // Plain words for a refused rally flight (Squads ETA and the op's event line).
  function rallyErrorText(code, holder) {
    switch (String(code || "")) {
      case "PLAYER_CORP_FLIGHT_ON_ANOTHER_OP": return `its flight is held by another op${holder ? ` (${holder})` : ""}`;
      case "PLAYER_CORP_OP_STAGING_STATION_MISSING": return "there is no station at the rally point";
      case "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE": return "no route to the rally point";
      case "PLAYER_CORP_FLIGHT_UNAVAILABLE":
      case "PLAYER_CORP_FLIGHTS_UNAVAILABLE": return "its flight is not available";
      case "PLAYER_CORP_OP_MEMBER_GONE": return "the member is no longer in the corporation";
      case "PLAYER_CORP_FLIGHT_ETA_UNAVAILABLE": return "its flight has no travel time yet";
      case "PLAYER_CORP_RALLY_FLIGHT_LATE": return "its rally flight did not arrive in time";
      case "PLAYER_CORP_HOME_LEG_LATE": return "its trip home took too long";
      default: return `its flight order was refused (${code})`;
    }
  }

  // Who really holds a flight claim (mover.opID)? "open": an open op of this corp (never cleared); "stale": the op is
  // closed/cancelled in the row, or it is absent and its id is this corp's own below the corp's next serial (it
  // existed and was pruned after it closed); "unknown": anything else (never existed here: stays held).
  function claimState(corporationID, holdingOpID) {
    const { row, op } = findOp(corporationID, holdingOpID);
    if (op) return OPEN_STATUSES.has(op.status) ? "open" : "stale";
    const match = /^(\d+)-(\d+)$/.exec(String(holdingOpID));
    if (match && Number(match[1]) === Number(corporationID) && Number(match[2]) < Math.max(1, toPositiveInt(row && row.nextSerial, 1))) return "stale";
    return "unknown";
  }

  // the member's ledger hold for this op.
  const holdRef = (opID, characterID) => `op:${opID}:${characterID}`;

  // takes the member in the ledger; { success: false, holder } when
  // it holds other work. Never throws.
  function holdMember(corporationID, opID, characterID) {
    if (!ledger) return { success: true };
    try {
      return ledger.claim(corporationID, characterID, { kind: "op", ref: holdRef(opID, characterID), label: "Fleet op" });
    } catch (error) {
      return { success: false, errorMsg: error.message };
    }
  }

  // lets the member's op hold go (only this op's ref releases).
  function unholdMember(corporationID, opID, characterID) {
    if (!ledger) return { success: true };
    try {
      return ledger.release(corporationID, characterID, holdRef(opID, characterID));
    } catch (error) {
      if (log) log.warn(`[PlayerCorpOps] ${opID} ledger release of ${characterID} failed: ${error.message}`);
      return { success: false, errorMsg: error.message };
    }
  }

  // the member leaves the attendee index, and the ledger hold goes.
  function dropAttending(characterID, opID, corporationID) {
    const current = attending.get(characterID);
    if (current && current.opID === opID) attending.delete(characterID);
    unholdMember(toPositiveInt(corporationID, 0) || (current && current.corporationID) || corpIDOf(opID), opID, characterID);
  }

  // Keeps the attendee index in step with an op's attendees. sweep (start()
  // only): also lets go the hold of an attendee no longer on the op that the
  // index does not know (a restart); a save leaves those alone, since every
  // path that takes a member off the op drops its hold already.
  function index(op, sweep = false) {
    const open = OPEN_STATUSES.has(op.status);
    for (const attendee of Object.values(op.attendees || {})) {
      const characterID = toPositiveInt(attendee.characterID, 0);
      const current = attending.get(characterID);
      if (open && (attendee.pendingLiveLoss || (attendee.state === "home" && strictCareerRelease(op) && !careerReleaseReady(op, attendee)) || (attendee.state !== "home" && attendee.state !== "left" && attendee.state !== "lost"))) {
        attending.set(characterID, { corporationID: op.corporationID, opID: op.opID });
        // the hold (a no-op when the pull already took it; after
        // a restart, the first save or start() takes it again).
        if (!current || current.opID !== op.opID) {
          const held = holdMember(op.corporationID, op.opID, characterID);
          if (held.success === false && log) {
            log.warn(`[PlayerCorpOps] ${op.opID} member ${characterID} is on the op but the ledger says ${held.errorMsg}`);
          }
        }
      } else if (current && current.opID === op.opID) {
        dropAttending(characterID, op.opID, op.corporationID);
      } else if (sweep && ledger) {
        // Not indexed after a restart: the hold still goes.
        unholdMember(op.corporationID, op.opID, characterID);
      }
      if (sweep && simulation && !strictCareerRelease(op) && (COMBAT_TYPES.has(op.type) || op.payoutTermsVersion === 2) && attendee.state === "home") {
        simulation.endOp(characterID, op.opID, Number(attendee.careerResumeAtMs) || Number(attendee.homeAtMs) || now());
      }
    }
  }


  // The ledger/index identify a route; only an exact saved attendee authorizes a cut.
  function acceptedCareerHold(memberOrID) {
    const member = memberOrID && typeof memberOrID === "object" ? memberOrID : store.getMember(Number(memberOrID));
    if (!member || member.state !== "active" || !ledger) return null;
    const id = Number(member.characterID), corpID = Number(member.corporationID);
    const indexed = attending.get(id);
    let holder;
    try { holder = ledger.holder(corpID, id); }
    catch (error) { return { state: "accepted_pending", reason: "ledger unreadable: " + error.message }; }
    const match = holder?.kind === "op" && /^op:([^:]+):([0-9]+)$/.exec(holder.ref);
    const opID = indexed?.corporationID === corpID ? indexed.opID : match && Number(match[2]) === id ? match[1] : null;
    if (!opID) return null;
    const current = findOp(corpID, opID).op, attendee = current?.attendees?.[id];
    if (!current || !CALLED_STATUSES.has(current.status) || !attendee || Number(attendee.characterID) !== id) {
      return { state: "claim_only", opID }; // A speculative claim never cuts work.
    }
    const identity = { opID, characterID: id, joinedAtMs: attendee.joinedAtMs, hullID: attendee.hullID };
    if (!Number.isSafeInteger(identity.joinedAtMs) || identity.joinedAtMs <= 0 || typeof identity.hullID !== "string" || !identity.hullID) {
      return { ...identity, state: "accepted_pending", reason: "accepted attendee identity unreadable" };
    }
    if (!proveAdmissionOp(current, false, [id])) return { ...identity, state: "accepted_pending", reason: "accepted op intent persistence pending" };
    acceptedCareerDirty.delete(opID);
    if (["home", "left", "lost"].includes(attendee.state) && !attendee.pendingLiveLoss) {
      const releasedAtMs = attendee.careerResumeAtMs ?? attendee.homeAtMs ?? attendee.lostAtMs ?? attendee.leftAtMs;
      return Number.isSafeInteger(releasedAtMs) && releasedAtMs >= identity.joinedAtMs
        ? { ...identity, state: "released", releasedAtMs }
        : { ...identity, state: "accepted_pending", reason: "terminal attendee lacks accepted release evidence" };
    }
    if (holder?.kind !== "op" || holder.ref !== holdRef(opID, id)) return { ...identity, state: "accepted_pending", reason: "accepted op ledger claim not confirmed" };
    // New accepted rows cross the existing owning-table fence. Loaded records
    // follow native journal recovery. Invalidate on save; forget on removal/stop.
    return { ...identity, state: "accepted" };
  }



  const careerIntentKey = op => JSON.stringify([op.corporationID, op.opID, Object.values(op.attendees || {})
    .filter(a => ON_OP_STATES.has(a.state)).map(a => [a.characterID, a.joinedAtMs, a.hullID, a.shipTypeID])]);
  const careerAckKey = op => JSON.stringify([careerIntentKey(op), Object.values(op.attendees || {})
    .filter(a => ON_OP_STATES.has(a.state)).map(a => [a.characterID, a.careerHoldAck || null])]);
  function promptCareerWriter() { try { store.promptCareerPersistence?.(); } catch (_) {} }
  function wakeCareerAfterSave(op, phase) {
    const previous = careerWriteWakes.get(op.opID);
    if (previous?.pending || previous?.phase === phase) return;
    let pending;
    try { pending = store.waitForCareerPersistence?.(); } catch (_) { return; }
    if (!pending) return;
    const wake = { phase, pending: true };
    careerWriteWakes.set(op.opID, wake);
    function clearWake() {
      if (careerWriteWakes.get(op.opID) !== wake) return false;
      wake.pending = false;
      return true;
    }
    Promise.resolve(pending).then(() => {
      if (!clearWake() || stopped) return;
      let current;
      try { current = findOp(op.corporationID, op.opID).op; } catch (_) { return; }
      if (!OPEN_STATUSES.has(current?.status) || (!careerAdmissionRetries.has(op.opID) && !current.careerReleaseRetryAtMs)) return;
      // A completed table flush only wakes the normal deadline. The operation
      // still needs its exact selected-row and journal acknowledgement proofs.
      queue.schedule(op.opID, now(), null);
      armTimer();
    }, clearWake);
  }
  function readAdmissionSimulation(id, persisted = false) {
    try { return store.readCareerSimulationPoint?.(id, { persisted }) || { success: false, errorMsg: "CAREER_POINT_UNSUPPORTED" }; }
    catch (error) { return { success: false, errorMsg: error.message }; }
  }
  function admissionHold(row) {
    // Rows saved by the old emergency draft ("op:<opID>:<char>", op_emergency)
    // read as the op's own hold (same normalisation as the simulation's).
    const legacy = row?.hold?.kind === "op_emergency" && /^(op:[^:]+):\d+$/.exec(String(row.hold.ref));
    if (legacy) return { ...row.hold, ref: legacy[1], kind: "op" };
    if (row?.hold?.ref) return row.hold;
    return row?.op?.opID != null ? { ref: "op:" + row.op.opID, kind: "op", cutAtMs: row.op.cutAtMs,
      ...(row.op.endedAtMs ? { endedAtMs: row.op.endedAtMs } : {}) } : null;
  }
  function participationProof(op, ids, ack) {
    if (!op) return null;
    return { corporationID: op.corporationID, opID: op.opID, status: op.status,
      attendees: ids.map(id => {
        const a = op.attendees?.[id];
        return a ? { characterID: a.characterID, joinedAtMs: a.joinedAtMs, hullID: a.hullID,
          shipTypeID: a.shipTypeID, state: a.state, pendingLiveLoss: a.pendingLiveLoss || null,
          homeAtMs: a.homeAtMs ?? null, careerResumeAtMs: a.careerResumeAtMs ?? null,
          lostAtMs: a.lostAtMs ?? null, leftAtMs: a.leftAtMs ?? null,
          ...(ack ? { careerHoldAck: a.careerHoldAck || null } : {}) } : null;
      }) };
  }
  function proveAdmissionOp(op, ack = false, ids = Object.keys(op.attendees || {}).sort()) {
    if (typeof store.readCareerOpPoint !== "function") return false;
    try {
      const stamp = (ack ? careerAckStamps : careerIntentStamps).get(op.opID);
      // A smaller roster can reuse its already saved acknowledgements. Wait for
      // the old write fence, then prove the exact current roster from SQLite.
      if (stamp && (stamp.fence.isDurable() !== true || (!ack && stamp.key !== careerIntentKey(op)))) { promptCareerWriter(); return false; }
      const current = store.readCareerOpPoint(op.corporationID, op.opID), sql = store.readCareerOpPoint(op.corporationID, op.opID, { persisted: true });
      const expected = JSON.stringify(participationProof(op, ids, ack));
      const proven = current.success && current.found && sql.success && sql.found &&
        expected === JSON.stringify(participationProof(current.data, ids, ack)) &&
        expected === JSON.stringify(participationProof(sql.data, ids, ack)) &&
        current.isCurrent?.() === true && sql.isCurrent?.() === true;
      if (!proven) promptCareerWriter();
      if (proven && ack && stamp) careerAckStamps.delete(op.opID);
      return Boolean(proven);
    } catch (_) { return false; }
  }
  function proveAdmissionCut(attendee, opID) {
    const current = readAdmissionSimulation(attendee.characterID), sql = readAdmissionSimulation(attendee.characterID, true);
    const projection = row => ({ characterID: row?.characterID, corporationID: row?.corporationID,
      hold: admissionHold(row), settledThroughMs: row?.settledThroughMs, pending: row?.pending || null });
    const hold = admissionHold(current.data);
    const proven = current.success && current.found && sql.success && sql.found &&
      !current.data.pending && Number(current.data.settledThroughMs) >= attendee.joinedAtMs &&
      hold?.ref === "op:" + opID && hold.kind === "op" && hold.cutAtMs === attendee.joinedAtMs && !hold.endedAtMs &&
      JSON.stringify(projection(current.data)) === JSON.stringify(projection(sql.data)) &&
      current.isCurrent?.() === true && sql.isCurrent?.() === true;
    if (!proven) promptCareerWriter();
    if (!proven) return false;
    const ownerAck = simulation.readAdmissionCutAcknowledgement?.(attendee.characterID, opID, attendee.joinedAtMs);
    return ownerAck?.success === true && ownerAck.durable === true;
  }

  const careerIdentity = (op, attendee) => JSON.stringify([op.opID, attendee.characterID, attendee.joinedAtMs, attendee.hullID]);
  function careerAckMatches(op, attendee) {
    const ack = attendee.careerHoldAck;
    return ack?.opID === op.opID && ack.joinedAtMs === attendee.joinedAtMs &&
      ack.hullID === attendee.hullID && ack.cutAtMs === attendee.joinedAtMs;
  }
  function careerAdmissionConfirmed(op, attendee) {
    if (!strictCareerAdmission || !ON_OP_STATES.has(attendee.state)) return true;
    if (!careerAckMatches(op, attendee) || careerAcknowledgementsUnfenced.has(op.opID) ||
        careerAdmissionsConfirmed.get(op.opID)?.get(attendee.characterID) !== careerIdentity(op, attendee)) return false;
    // These are bounded owning-row point reads, never a report/world scan.
    const member = store.getMember(attendee.characterID), point = readAdmissionSimulation(attendee.characterID);
    const row = point.success && point.found && point.isCurrent?.() === true ? point.data : null;
    const hold = admissionHold(row);
    return member?.state === "active" && member.corporationID === op.corporationID &&
      member.activeHullID === attendee.hullID && activeHull(member)?.typeID === attendee.shipTypeID && row && !row.pending &&
      Number(row.settledThroughMs) >= attendee.joinedAtMs &&
      hold?.ref === "op:" + op.opID && hold.kind === "op" &&
      hold.cutAtMs === attendee.joinedAtMs && !hold.endedAtMs;
  }
  function careerAdmissionPending(op) {
    return strictCareerAdmission && ["rallying", "running"].includes(op.status) &&
      Object.values(op.attendees || {}).some(attendee => ON_OP_STATES.has(attendee.state) && !careerAdmissionConfirmed(op, attendee));
  }
  function projectCareerAdmission(op) {
    const projected = cloneValue(op);
    if (!projected || !strictCareerAdmission || !["rallying", "running"].includes(projected.status)) return projected;
    let pending = false;
    for (const attendee of Object.values(projected.attendees || {})) {
      if (!ON_OP_STATES.has(attendee.state) || careerAdmissionConfirmed(op, attendee)) continue;
      // Old staged records cannot materialize until this boot revalidates them.
      if (attendee.state === "staged") { attendee.state = "travelling"; attendee.projectedFromState = "staged"; }
      attendee.careerHoldPending = true;
      pending = true;
    }
    if (pending) projected.careerAdmission = {
      pending: true, reason: careerAdmissionRetries.get(op.opID)?.reason || "career cut acknowledgement pending",
      retryAtMs: careerAdmissionRetries.get(op.opID)?.atMs || null,
    };
    return projected;
  }

  function acknowledgeCareerAdmission(opArg, nowMs) {
    if (!strictCareerAdmission || !["rallying", "running"].includes(opArg.status)) return { ready: true };
    const defer = (reason, waitingForSave = false) => {
      // Once per op and reason (not every 60 s): the defer used to be silent.
      if (log && careerAdmissionRetries.get(opArg.opID)?.reason !== reason) log.info(`[PlayerCorpOps] ${opArg.opID} career admission waits: ${reason}`);
      careerAdmissionRetries.set(opArg.opID, { atMs: nowMs + RETRY_MS, reason });
      queue.schedule(opArg.opID, nowMs + RETRY_MS, null); armTimer();
      if (waitingForSave) wakeCareerAfterSave(opArg, reason);
      return { ready: false, reason };
    };
    let current = findOp(opArg.corporationID, opArg.opID).op;
    if (!current || !["rallying", "running"].includes(current.status)) return defer("accepted op changed before career acknowledgement");
    const candidates = Object.values(current.attendees || {}).filter(a => ON_OP_STATES.has(a.state));
    const captured = new Map(candidates.map(a => [a.characterID, careerIdentity(current, a)]));
    if (!proveAdmissionOp(current)) return defer("accepted op intent persistence pending", true);
    acceptedCareerDirty.delete(current.opID);
    for (const a of candidates) {
      const member = store.getMember(a.characterID), point = readAdmissionSimulation(a.characterID);
      if (!Number.isSafeInteger(a.joinedAtMs) || a.joinedAtMs <= 0 || typeof a.hullID !== "string" || !a.hullID) return defer("accepted attendee identity unreadable");
      if (member?.state !== "active" || member.corporationID !== current.corporationID ||
          member.activeHullID !== a.hullID || activeHull(member)?.typeID !== a.shipTypeID) return defer("accepted member or hull changed during career cut");
      const holder = ledger?.holder(current.corporationID, a.characterID);
      if (ledger && (holder?.kind !== "op" || holder.ref !== holdRef(current.opID, a.characterID))) return defer("accepted op ledger claim not confirmed");
      if (!point.success || !point.found || point.isCurrent?.() !== true) return defer(point.errorMsg || "existing career row not proven");
      const hold = admissionHold(point.data);
      if (hold && (hold.ref !== "op:" + current.opID || hold.kind !== "op" || hold.endedAtMs || hold.cutAtMs !== a.joinedAtMs)) return defer("another or ended simulation hold owns the member");
      if (!hold) {
        if (point.data.pending && Number(point.data.pending.windowEndMs) > a.joinedAtMs) return defer("pending career recipe crosses accepted cut");
        const begun = simulation.beginOp(a.characterID, current.opID, a.joinedAtMs);
        if (!begun?.success || begun.data?.deferred) return defer(begun?.errorMsg || "career cut waits for current settlement");
      }
    }
    ({ op: current } = findOp(opArg.corporationID, opArg.opID));
    if (!current || !["rallying", "running"].includes(current.status)) return defer("accepted op changed during career cut");
    for (const a of Object.values(current.attendees || {})) {
      if (!ON_OP_STATES.has(a.state)) continue;
      const member = store.getMember(a.characterID);
      if (captured.get(a.characterID) !== careerIdentity(current, a) || member?.state !== "active" ||
          member.corporationID !== current.corporationID || member.activeHullID !== a.hullID ||
          activeHull(member)?.typeID !== a.shipTypeID) return defer("accepted member, roster or hull changed during career cut");
      if (!proveAdmissionCut(a, current.opID)) return defer("career cut or prior settlement persistence pending", true);
    }
    let { row, op } = findOp(opArg.corporationID, opArg.opID);
    if (!op || !["rallying", "running"].includes(op.status)) return defer("accepted op changed before acknowledgement save");
    let changed = false; const attendees = { ...op.attendees };
    for (const [id, a] of Object.entries(attendees)) {
      if (!ON_OP_STATES.has(a.state)) continue;
      if (captured.get(a.characterID) !== careerIdentity(op, a)) return defer("accepted roster changed before acknowledgement save");
      if (!careerAckMatches(op, a)) {
        attendees[id] = { ...a, careerHoldAck: { opID: op.opID, joinedAtMs: a.joinedAtMs, hullID: a.hullID, cutAtMs: a.joinedAtMs } };
        changed = true;
      }
    }
    if (changed) {
      const fence = store.captureCareerPersistence?.();
      if (fence?.success !== true) return defer("career acknowledgement stamp unavailable");
      const saved = saveOp(row, { ...op, attendees });
      if (!saved.success) return defer(saved.errorMsg || "career acknowledgement save refused");
      careerAckStamps.set(op.opID, { key: careerAckKey({ ...op, attendees }), fence });
      careerAcknowledgementsUnfenced.add(op.opID);
    }
    // No repeated ack/timestamp save while the normal writer is behind.
    op = findOp(opArg.corporationID, opArg.opID).op;
    if (!op || !proveAdmissionOp(op, true)) return defer("career acknowledgement persistence pending", true);
    careerAcknowledgementsUnfenced.delete(op.opID); acceptedCareerDirty.delete(op.opID);
    const confirmed = new Map();
    for (const a of Object.values(op.attendees || {})) if (ON_OP_STATES.has(a.state)) confirmed.set(a.characterID, careerIdentity(op, a));
    careerAdmissionsConfirmed.set(op.opID, confirmed); careerAdmissionRetries.delete(op.opID);
    return { ready: true };
  }
  // G9: the pilot's own admission checks, bounded point reads with no save wait: an active member in this corp
  // flying the hull it joined with and still holding this op's ledger claim.
  function pilotReadyToFly(op, attendee) {
    if (!Number.isSafeInteger(attendee.joinedAtMs) || attendee.joinedAtMs <= 0 || typeof attendee.hullID !== "string" || !attendee.hullID) return false;
    const member = store.getMember(attendee.characterID);
    if (member?.state !== "active" || member.corporationID !== op.corporationID ||
        member.activeHullID !== attendee.hullID || activeHull(member)?.typeID !== attendee.shipTypeID) return false;
    if (!ledger) return true;
    const holder = ledger.holder(op.corporationID, attendee.characterID);
    return holder?.kind === "op" && holder.ref === holdRef(op.opID, attendee.characterID);
  }
  // B2 (and the leg-1 bound): one pilot that cannot fly must not freeze the op: it leaves the op, the op goes on without it.
  function leaveStuck(op, current, nowMs, base, errorMsg, holder, holderText, sinceMs, stuckEvent) {
    const mover = flightsOf() && typeof flightsOf().get === "function" ? flightsOf().get(toPositiveInt(current.characterID, 0)) : null;
    const ours = Boolean(mover && String(mover.opID) === String(op.opID));
    if (log) log.info(`[PlayerCorpOps] ${op.opID} ${current.characterID} leaves the op without flying: ${errorMsg}${holderText}`);
    return { attendee: { ...base, state: "returning", trip: null, returnArrivesAtMs: nowMs, stuckLeftAtMs: nowMs,
      ...(ours ? { flightReleasePending: true } : { returnFlightReleased: true }) }, changed: true, stuckEvent };
  }
  // ONE per-attendee rally step (join of batches 1, 2a, 3): home leg first (2a homeLegStep), then the flight is issued with
  // its refusal reason, retry and stuck clock (batch 1). Used by the op loop and by rallyReadyPilots while the career
  // admission waits. Returns { attendee, changed, stuckEvent }. issueOnly (admission pending): the flight is only
  // issued - staging stays behind the admission, and a pilot stuck for good leaves only after it.
  function rallyStep(op, attendee, nowMs, { issueOnly = false } = {}) {
    const due = (a) => a.state === "travelling" && a.flightRally && !a.rallyIssuedAtMs
      && Number(a.rallyAtMs) <= nowMs && (Number(a.rallyRetryAtMs) || 0) <= nowMs;
    if (!due(attendee)) return { attendee, changed: false };
    let current = attendee;
    let changed = false;
    const leg = homeLegStep(op, current, nowMs);
    if (leg && leg.stuck && !issueOnly) {
      return leaveStuck(op, current, nowMs, { ...current, rallyError: leg.stuck.errorMsg }, leg.stuck.errorMsg, null, "", leg.stuck.sinceMs,
        `${current.name} did not get home from its work in ${Math.round((nowMs - leg.stuck.sinceMs) / 60000)} min (its flight home never arrived): the op goes on without them`);
    }
    if (leg && leg.stuck) return { attendee: { ...current, rallyRetryAtMs: nowMs + FLIGHT_RETRY_MS }, changed: true };
    if (leg && leg.patch) {
      current = { ...current, ...leg.patch };
      changed = true;
      if (!due(current)) return { attendee: current, changed };
    }
    // Item 87 lane C (A1/§3b/BC3): wait for the task's end, send the real flight, then believe only the
    // flight. The op stays "rallying" until the flight is docked/holding at the rally station.
    const issued = issueFlightRally(op, current, nowMs);
    // a refusal text is cleared only when there was one (a clean flight keeps its row free of the keys)
    const clearedRallyError = current.rallyError || current.rallyErrorSinceMs ? { rallyError: null, rallyErrorSinceMs: null } : {};
    if (log && issued.ok) {
      log.info(`[PlayerCorpOps] ${op.opID} rally flight for ${current.characterID} issued${issueOnly ? " while career admission waits" : ""}: eta ${Math.round(Number(issued.etaMs) / 1000)}s, ${issued.physical ? "physical" : "virtual"}`);
    }
    if (!issueOnly && issued.ok && Number(issued.etaMs) <= 0 && flightAtRally(op, current)) {
      if (log) log.info(`[PlayerCorpOps] ${op.opID} rally flight for ${current.characterID} arrived (already at the rally)`);
      return { attendee: { ...current, ...clearedRallyError, state: "staged", stagedAtMs: nowMs, rallyIssuedAtMs: nowMs,
        etaAtMs: nowMs, arrivesAtMs: nowMs, flightOpID: op.opID,
        opIntentDestination: issued.savedIntent || current.opIntentDestination || null }, changed: true };
    }
    if (issued.ok) {
      return { attendee: { ...current, ...clearedRallyError, rallyIssuedAtMs: nowMs, etaAtMs: issued.etaAtMs, arrivesAtMs: issued.etaAtMs,
        flightOpID: op.opID, opIntentDestination: issued.savedIntent || current.opIntentDestination || null }, changed: true };
    }
    const sinceMs = Number(current.rallyErrorSinceMs) || nowMs;
    const waiting = { ...current, rallyRetryAtMs: nowMs + FLIGHT_RETRY_MS, rallyError: issued.errorMsg,
      rallyErrorHolder: issued.holder || null, rallyErrorSinceMs: sinceMs };
    const holderText = issued.holder ? ` (held by op ${issued.holder}${issued.holderState ? `, ${issued.holderState}` : ""})` : "";
    if (log) {
      log.warn(`[PlayerCorpOps] ${op.opID} rally flight for ${current.characterID} waits: ${issued.errorMsg}${holderText}`);
      if (current.rallyError !== issued.errorMsg || !current.rallyErrorSinceMs) {
        log.info(`[PlayerCorpOps] ${op.opID} rally flight for ${current.characterID} refused: ${issued.errorMsg}${holderText}`);
      }
    }
    if (!issueOnly && nowMs - sinceMs >= RALLY_STUCK_MS) {
      return leaveStuck(op, current, nowMs, waiting, issued.errorMsg, issued.holder, holderText, sinceMs,
        `${current.name} could not fly to the rally for ${Math.round((nowMs - sinceMs) / 60000)} min (${rallyErrorText(issued.errorMsg, issued.holder)}): the op goes on without them`);
    }
    return { attendee: waiting, changed: true };
  }
  // G9: send the rally flights of the pilots that are ready while the op's career admission still waits.
  // Flights move no money, ore or ship; the flight claim is the op's own and is released with the op as before.
  function rallyReadyPilots(opArg, nowMs) {
    if (opArg.status !== "rallying") return;
    const { row, op } = findOp(opArg.corporationID, opArg.opID);
    if (!op || op.status !== "rallying") return;
    const attendees = { ...op.attendees };
    let changed = false;
    for (const [id, attendee] of Object.entries(attendees)) {
      if (attendee.state !== "travelling" || !attendee.flightRally || attendee.rallyIssuedAtMs) continue;
      if (!pilotReadyToFly(op, attendee)) continue;
      const step = rallyStep(op, attendee, nowMs, { issueOnly: true });
      if (step.changed) { attendees[id] = step.attendee; changed = true; }
    }
    if (changed) saveOp(row, { ...op, attendees });
  }
  function careerActionBarrier(found, nowMs = now()) {
    const admission = acknowledgeCareerAdmission(found.op, nowMs);
    // A successful ack is another owning-row save. Commands must merge fresh.
    Object.assign(found, findOp(found.op.corporationID, found.op.opID));
    return admission.ready ? null : refusal("PLAYER_CORP_CAREER_HOLD_PENDING", {
      pending: true, reason: admission.reason, op: projectCareerAdmission(found.op),
    });
  }


  // Positive exact HOME evidence; never infer it from a missing ledger/record.
  // No Simulation call here, so the fixed reader cannot recurse into endOp.
  function acceptedCareerRelease(memberOrID, opID) {
    const member = memberOrID && typeof memberOrID === "object" ? memberOrID : store.getMember(Number(memberOrID));
    if (!member || member.state !== "active" || typeof store.readCareerHomePoint !== "function") return { success: false, pending: true, errorMsg: "CAREER_HOME_UNPROVEN" };
    const read = persisted => store.readCareerHomePoint(member.corporationID, opID, member.characterID, { persisted });
    let current = read(false), sql = read(true);
    if (!current.success || !sql.success || !current.data || !sql.data) {
      if (current.success && sql.success && current.state === "not-home" && sql.state === "not-home" &&
          current.isCurrent?.() === true && sql.isCurrent?.() === true) return { success: true, state: "not-home" };
      return { success: false, pending: true, errorMsg: "CAREER_HOME_SQL_PENDING" };
    }
    const same = JSON.stringify(current.data) === JSON.stringify(sql.data) && current.origin === sql.origin &&
      current.admissionCutAtMs === sql.admissionCutAtMs;
    if (!same || current.isCurrent?.() !== true || sql.isCurrent?.() !== true) return { success: false, pending: true, errorMsg: "CAREER_HOME_CHANGED" };
    return { success: true, state: "home", origin: current.origin, admissionCutAtMs: current.admissionCutAtMs, data: Object.freeze(current.data),
      isCurrent: () => current.isCurrent() === true && sql.isCurrent() === true };
  }
  function careerReleaseReady(op, attendee) {
    const marker = attendee.careerRelease;
    return marker?.schema === 1 && marker.acknowledged === true && marker.opID === op.opID && marker.characterID === attendee.characterID &&
      marker.corporationID === op.corporationID && marker.joinedAtMs === attendee.joinedAtMs && marker.hullID === attendee.hullID &&
      marker.homeAtMs === attendee.homeAtMs && marker.careerResumeAtMs === (attendee.careerResumeAtMs ?? null) &&
      marker.releasedAtMs === (attendee.careerResumeAtMs ?? attendee.homeAtMs);
  }
  function strictCareerRelease(op) {
    return typeof simulation?.finishAcceptedOpHold === "function" && (COMBAT_TYPES.has(op.type) || op.payoutTermsVersion === 2);
  }
  function settleCareerReleases(rowArg, opArg, atMs) {
    if (!strictCareerRelease(opArg)) return { success: true, ready: true, row: rowArg, op: opArg };
    let row = rowArg, op = opArg, pending = false;
    const attendees = { ...op.attendees };
    const waiting = [];
    for (const [id, attendee] of Object.entries(attendees)) {
      if (attendee.state !== "home" || careerReleaseReady(op, attendee)) continue;
      const answer = simulation.finishAcceptedOpHold(attendee.characterID, op.opID,
        attendee.careerResumeAtMs ?? attendee.homeAtMs);
      if (answer?.success !== true || answer.durable !== true || !answer.data) {
        pending = true;
        waiting.push([id, attendee.homeAtMs, answer?.errorMsg]);
        continue;
      }
      attendees[id] = { ...attendee, careerRelease: { ...cloneValue(answer.data), acknowledged: false } };
    }
    if (JSON.stringify(attendees) !== JSON.stringify(op.attendees)) {
      op = { ...op, attendees };
      const saved = saveOp(row, op); if (!saved.success) return saved;
      row = saved.data.row;
    }
    const awaitingMark = Object.values(op.attendees).some(a => a.state === "home" && a.careerRelease && !careerReleaseReady(op, a));
    if (awaitingMark) {
      {
        const next = { ...op.attendees };
        for (const [id, a] of Object.entries(next)) if (a.state === "home" && a.careerRelease && !careerReleaseReady(op, a)) {
          const proof = simulation.readOpReleaseAcknowledgement(a.characterID, op.opID, a.careerResumeAtMs ?? a.homeAtMs);
          if (proof?.success !== true || proof.durable !== true || JSON.stringify(proof.data) !== JSON.stringify((({ acknowledged, ...rest }) => rest)(a.careerRelease))) {
            pending = true;
            waiting.push([id, a.homeAtMs, "receipt", proof?.errorMsg]);
            continue;
          }
          next[id] = { ...a, careerRelease: { ...a.careerRelease, acknowledged: true } };
        }
        op = { ...op, attendees: next };
        const saved = saveOp(row, op); if (!saved.success) return saved;
        row = saved.data.row;
      }
    }
    pending ||= Object.values(op.attendees).some(a => a.state === "home" && !careerReleaseReady(op, a));
    // Once per op and change: the release wait used to be silent.
    const waitKey = pending ? JSON.stringify(waiting.map(w => [w[0], w[w.length - 1]])) : null;
    if (log && waitKey !== (careerReleaseLogged.get(op.opID) ?? null)) {
      if (waitKey) log.info(`[PlayerCorpOps] ${op.opID} career release waits: ${waiting.map(w => `${w[0]}:${w[w.length - 1] || "pending"}`).join(", ")}`);
      if (waitKey) careerReleaseLogged.set(op.opID, waitKey); else careerReleaseLogged.delete(op.opID);
    }
    const next = { ...op };
    if (pending) next.careerReleaseRetryAtMs = atMs + RETRY_MS;
    else delete next.careerReleaseRetryAtMs;
    if (JSON.stringify(next) !== JSON.stringify(op)) {
      const saved = saveOp(row, next); if (!saved.success) return saved;
      row = saved.data.row; op = next;
    }
    // One queued handoff for this bounded op batch; no per-attendee sync fence.
    // Only selected HOME + Simulation release receipt, never this return, is ACK.
    if (pending) wakeCareerAfterSave(op, JSON.stringify(waiting));
    else if (awaitingMark) store.queueCareerRows?.();
    return { success: true, ready: !pending, row, op, data: { op, pending } };
  }

  // ---- permissions and lookups ----

  function requireCEO(request) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const corporation = corporationID ? getCorporationRecord(corporationID) : null;
    if (!corporation || corporation.isNPC) return { error: refusal("PLAYER_CORP_REQUIRED") };
    if (toPositiveInt(corporation.ceoID, 0) !== toPositiveInt(request.requestedByCharacterID, 0)) {
      return { error: refusal("PLAYER_CORP_CEO_REQUIRED") };
    }
    return { corporation };
  }

  function nameOf(member) {
    return String(member && member.pilot && member.pilot.characterName || (member && member.characterID) || "");
  }

  function activeHull(member) {
    const hangar = Array.isArray(member.hangar) ? member.hangar : [];
    return member.activeHullID ? hangar.find((hull) => hull.hullID === member.activeHullID) || null : null;
  }

  // The rung a hull is on, and its career, over every ladder.
  function rungOf(member, typeID) {
    // ladders are per corp.
    const own = ladders.getLadder(member.careerRole, member.corporationID).find((rung) => rung.hullTypeID === typeID);
    if (own) return { rung: own, career: member.careerRole };
    for (const career of ladders.listCareers()) {
      const rung = ladders.getLadder(career, member.corporationID).find((entry) => entry.hullTypeID === typeID);
      if (rung) return { rung, career };
    }
    return null;
  }

  // The fleet role a member flies on an op: its hull's ladder decides it (a
  // miner in a Merlin flies DPS), else its career.
  function fleetRoleOf(member) {
    const hull = activeHull(member);
    if (!hull) return null;
    // a secondary ladder's ship (Tackle, Scout) flies that role.
    const branchRole = hull.branchID ? (occupationOf(hull.branchID) || {}).fleetRole : null;
    if (branchRole) return branchRole;
    const found = rungOf(member, toPositiveInt(hull.typeID, 0));
    return FLEET_ROLE_BY_CAREER[found ? found.career : member.careerRole] || null;
  }

  // Pt2 E: the fleet roles with a secondary ladder (Tackle, Scout: second-ship subs of Combat, occupations.js).
  const SECONDARY_ROLES = Object.freeze(["tackle", "scout"]);

  // The member's ship for a secondary role, from its hangar: { hasLadder, best: { hull, rung } | null, reason }.
  // hasLadder is false when the corp defines no ship for that ladder (no "[Auto Corp] Tackle 1" fit): the op then
  // works as before (the active hull flies the role the CEO gave). best is the highest ready step the pilot can
  // fly in a hull a saved fit covers; reason says why there is none.
  function secondaryShip(member, fleetRole, fitted) {
    const branchID = branchOfFleetRole(fleetRole);
    if (!branchID || typeof ladders.getBranchLadder !== "function") return { hasLadder: false, best: null, reason: "" };
    const rungs = (ladders.getBranchLadder(branchID, member.corporationID) || []).filter((rung) => rung && rung.hullTypeID && !rung.closed);
    if (rungs.length === 0) return { hasLadder: false, best: null, reason: "" };
    const word = (occupationOf(branchID) || {}).word || fleetRole;
    let best = null;
    let reason = `no ${word} ship yet (the ${word} ladder is still training or stocking)`;
    for (const hull of Array.isArray(member.hangar) ? member.hangar : []) {
      if (hull.branchID !== branchID) continue;
      const rung = rungs.find((entry) => entry.rungID === hull.rungID) || rungs.find((entry) => entry.hullTypeID === toPositiveInt(hull.typeID, 0));
      if (!rung) continue;
      const shipName = typeName(toPositiveInt(hull.typeID, 0)) || hull.name || "ship";
      if (!canFly(member, rung)) { reason = `cannot fly its ${shipName} (${word}) yet`; continue; }
      if (fitted && !fitted.has(toPositiveInt(hull.typeID, 0))) { reason = `no saved fit for its ${shipName} (${word})`; continue; }
      if (!best || rung.index > best.rung.index) best = { hull, rung };
    }
    return { hasLadder: true, best, reason: best ? "" : reason };
  }

  function slotFor(type, fleetRole) {
    const slots = SLOTS_BY_TYPE[type] || {};
    return Object.keys(slots).find((slot) => slots[slot].includes(fleetRole)) || null;
  }

  // Jumps from staging to every system within range: one bounded walk over
  // the gates per call, shared by every member's check.
  function jumpsFrom(stagingSystemID, range) {
    const start = toPositiveInt(stagingSystemID, 0);
    const seen = new Map(start ? [[start, 0]] : []);
    let ring = start ? [start] : [];
    for (let distance = 1; distance <= range && ring.length > 0; distance += 1) {
      const next = [];
      for (const systemID of ring) {
        for (const neighbour of neighbours(systemID) || []) {
          const id = toPositiveInt(neighbour, 0);
          if (id && !seen.has(id)) {
            seen.set(id, distance);
            next.push(id);
          }
        }
      }
      ring = next;
    }
    return seen;
  }

  function travelMs(jumps) {
    return UNDOCK_MS + Math.max(0, jumps) * JUMP_MS + WARP_MS;
  }

  // A virtual trip's legs, for LU Command's map, timed as travelMs times them.
  // { departAtMs, legs: [{ kind, ms, ... }] }: "dock" { stationID } undocks or
  // docks, "jump" { fromSystemID, toSystemID }, "warp" { systemID, from, to },
  // each end { itemID } (a station or belt) or { gateTo } (the gate to that
  // system), or null for the system itself. route: gatePath's systems.
  function outboundTrip(departAtMs, route, from, toBeltID, undock) {
    if (!Array.isArray(route) || route.length === 0) return null;
    const legs =undock ? [{ kind: "dock", ms: UNDOCK_MS, stationID: toPositiveInt(from && from.itemID, 0) }] : [];
    for (let index = 0; index + 1 < route.length; index += 1) {
      legs.push({ kind: "jump", ms: JUMP_MS, fromSystemID: route[index], toSystemID: route[index + 1] });
    }
    const last = route[route.length - 1];
    legs.push({
      kind: "warp",
      ms: WARP_MS,
      systemID: last,
      from: route.length > 1 ? { gateTo: route[route.length - 2] } : from,
      to: toPositiveInt(toBeltID, 0) ? { itemID: toPositiveInt(toBeltID, 0) } : null,
    });
    return { departAtMs, legs };
  }

  function homeTrip(departAtMs, route, fromBeltID, homeStationID) {
    if (!Array.isArray(route) || route.length === 0) return null;
    const legs =[{
      kind: "warp",
      ms: WARP_MS,
      systemID: route[0],
      from: toPositiveInt(fromBeltID, 0) ? { itemID: toPositiveInt(fromBeltID, 0) } : null,
      to: route.length > 1 ? { gateTo: route[1] } : { itemID: toPositiveInt(homeStationID, 0) },
    }];
    for (let index = 0; index + 1 < route.length; index += 1) {
      legs.push({ kind: "jump", ms: JUMP_MS, fromSystemID: route[index], toSystemID: route[index + 1] });
    }
    legs.push({ kind: "dock", ms: UNDOCK_MS, stationID: toPositiveInt(homeStationID, 0) });
    return { departAtMs, legs };
  }

  // ---- item 87 lane C: the normal op draft flies the real corp flight (design §3 A1, §3b; BC3) ----

  // The rally destination: the staging station anchor {systemID, anchorID}. Null when the op has no station anchor
  // (the flight cannot be sent; the caller states why and retries - never a straight line or a teleport).
  // G2 (pt1-rally): the anchor must be IN the staging system (the journey looks it up only there). The nearest
  // office in another system is not a rally; the staging system's own station is, else its staging belt.
  function rallyDestination(op) {
    const systemID = toPositiveInt(op.staging.solarSystemID, 0);
    if (!systemID) return null;
    let stationID = stagingStationOf(op);
    if (stationID && stationSystemOf && toPositiveInt(stationSystemOf(stationID), 0) !== systemID) stationID = 0;
    if (!stationID && stationInSystem) stationID = toPositiveInt(stationInSystem(systemID), 0);
    if (stationID) return { systemID, anchorID: stationID };
    const beltID = toPositiveInt(op.staging.beltID, 0);
    if (beltID && stationSystemOf) return { systemID, anchorID: beltID };
    const fallbackID = fallbackAnchorInSystem ? toPositiveInt(fallbackAnchorInSystem(systemID), 0) : 0;
    return fallbackID ? { systemID, anchorID: fallbackID } : null;
  }

  // When the member's current task ends, and so when its op hold starts and its rally flight is sent (A1: the
  // pilot FINISHES what it is doing; no mid-window cut). A member between windows leaves at once.
  function holdStartFor(characterID, nowMs) {
    if (!simulation || typeof simulation.describeMemberWindow !== "function") return nowMs;
    let described = null;
    try {
      described = simulation.describeMemberWindow(characterID, nowMs);
    } catch (_) {
      described = null;
    }
    if (!described || !described.inProgress) return nowMs;
    const seconds = Number(described.nextWindowInSeconds);
    return Number.isFinite(seconds) && seconds > 0 ? nowMs + seconds * 1000 : nowMs;
  }

  // Sends the member's flight to the rally: a docked member journeys.assign()s, a flying one journeys.divert()s,
  // both with the SAME corp work owner (BC3 - divert keeps j.ownerID). The op claim is saved on the flight row and
  // a second op is refused. Returns { ok, etaAtMs, etaMs } or { ok: false, errorMsg } (the op waits and retries).
  function issueFlightRally(op, attendee, nowMs, destination = null) {
    const flights = flightsOf();
    if (!flights || typeof flights.assign !== "function" || typeof flights.divert !== "function") {
      return { ok: false, errorMsg: "PLAYER_CORP_FLIGHTS_UNAVAILABLE" };
    }
    const characterID = toPositiveInt(attendee.characterID, 0);
    // The real member service has no getMember (hotfix 261214.2): the member rows live in the store.
    const member = store.getMember(characterID);
    if (!member) return { ok: false, errorMsg: "PLAYER_CORP_OP_MEMBER_GONE" };
    let mover = flights.get(characterID);
    if (!mover && typeof flights.ensure === "function") mover = flights.ensure(member, nowMs);
    if (!mover) return { ok: false, errorMsg: "PLAYER_CORP_FLIGHT_UNAVAILABLE" };
    // item 26b C3: a base change deferred while the flight worked completes before the op claims it.
    if (typeof flights.followBase === "function") {
      try { flights.followBase(characterID, "rally", nowMs); } catch (_error) { /* never fails a rally */ }
    }
    const holding = mover.opID || attendee.flightOpID;
    if (holding && String(holding) !== String(op.opID)) {
      const state = claimState(op.corporationID, holding);
      if (state !== "stale") return { ok: false, errorMsg: "PLAYER_CORP_FLIGHT_ON_ANOTHER_OP", holder: String(holding), holderState: state };
      // B1: the holder op is over (closed, or pruned after it closed): its claim is a leftover, not a second op.
      if (log) log.info(`[PlayerCorpOps] ${op.opID} stale claim ${holding} cleared on the flight of ${characterID}`);
      if (typeof flights.clearOp === "function") flights.clearOp(characterID);
      else if (typeof flights.saveFlight === "function") flights.saveFlight(characterID, { opID: null });
      mover.opID = null;
    }
    const rally = destination || attendee.rallyDestination || rallyDestination(op);
    if (!rally) return { ok: false, errorMsg: "PLAYER_CORP_OP_STAGING_STATION_MISSING" };
    // The pre-op target the pilot resumes at op end (BC3: divert back to the saved intent, never returnHome).
    const savedIntent = mover.missionJourney && mover.missionJourney.destination
      ? { systemID: Number(mover.missionJourney.destination.systemID) || 0, anchorID: Number(mover.missionJourney.destination.anchorID) || 0 }
      : (attendee.opIntentDestination || (mover.intent && mover.intent.destination) || null);
    // v2 claimOp is the frozen claim (one op per flight, saved on the mover); the saved pre-op target rides beside it.
    if (typeof flights.claimOp === "function") {
      const claimed = flights.claimOp(characterID, op.opID);
      if (!claimed || claimed.success === false) {
        return { ok: false, errorMsg: (claimed && claimed.errorMsg) || "PLAYER_CORP_FLIGHT_ON_ANOTHER_OP", savedIntent };
      }
    }
    if (typeof flights.saveFlight === "function") {
      flights.saveFlight(characterID, { opID: op.opID, opIntent: savedIntent || null });
    }
    mover.opID = op.opID;
    // Already docked AT the rally station (a member living in the staging system): no journey to fly.
    if (!mover.missionJourney && Number(mover.currentSystemID) === rally.systemID && Number(mover.stationID) === rally.anchorID) {
      return { ok: true, etaMs: 0, etaAtMs: nowMs, savedIntent: savedIntent || null };
    }
    // A site with a position (an ore anomaly): the flight resolves its anchor from the point it carries.
    if (rally.position && typeof flights.saveFlight === "function") {
      mover.capsuleerDestination = { systemID: rally.systemID, anchorID: rally.anchorID, position: rally.position };
      flights.saveFlight(characterID, { capsuleerDestination: mover.capsuleerDestination });
    }
    // Rally batch 2a (G1): leg 1 ended docked at home; its "returned" journey is retired before leg 2 assigns.
    if (mover.missionJourney && String(mover.missionJourney.status || "") === "returned" && typeof flights.dockAt === "function") {
      const homeStationID = toPositiveInt(member.homeStationID, 0) || toPositiveInt(mover.homeStationID, 0);
      const berthed = flights.dockAt(characterID, homeStationID, nowMs);
      if (berthed && berthed.success === false) return { ok: false, errorMsg: berthed.errorMsg || "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE", savedIntent };
    }
    const request = { ownerID: corpWorkOwner(characterID), kind: "corp_op", destination: rally, delayMs: 0 };
    const result = mover.missionJourney
      ? flights.divert(characterID, request.ownerID, rally, nowMs)
      : flights.assign(characterID, request, nowMs);
    if (!result || result.success === false) {
      return { ok: false, errorMsg: (result && result.errorMsg) || "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE", savedIntent };
    }
    // BC3(b): the ETA is the corp journey's own clock, not estimateEmpireResponseTravel over LU actors (which would
    // read a fallback hull). timing() answers for the journey now on the flight; without it the op waits one retry.
    const timing = typeof flights.timing === "function" ? flights.timing(characterID) : null;
    const etaMs = Number(timing && timing.etaMs);
    if (!Number.isFinite(etaMs) || etaMs < 0) {
      return { ok: false, errorMsg: "PLAYER_CORP_FLIGHT_ETA_UNAVAILABLE", savedIntent };
    }
    return { ok: true, etaMs, etaAtMs: nowMs + etaMs, savedIntent: savedIntent || null, physical: mover.materialized === true };
  }

  // Has the flight actually reached the rally? The prefix is re-read every time (the op never trusts its own
  // clock over the flight): docked at the rally station, or holding at its anchor, in the staging system.
  function flightAtRally(op, attendee) {
    const flights = flightsOf();
    const mover = flights && flights.get ? flights.get(toPositiveInt(attendee.characterID, 0)) : null;
    if (!mover) return false;
    const rally = attendee.rallyDestination || rallyDestination(op);
    if (!rally) return false;
    if (Number(mover.currentSystemID) !== Number(rally.systemID)) return false;
    if (Number(mover.stationID) === rally.anchorID) return true;
    const journey = mover.missionJourney;
    return Boolean(journey && journey.status === "arrived" && Number(journey.destination && journey.destination.anchorID) === rally.anchorID);
  }

  // Op end / send home (BC3): put the flight back on its saved pre-op target with the same corp work owner.
  // A member that never flew just stays docked. Never returnHome (that goes to j.home, not the saved task).
  function releaseFlightFromOp(op, attendee, nowMs) {
    const flights = flightsOf();
    if (!flights) return { ok: true, skipped: true };
    const characterID = toPositiveInt(attendee.characterID, 0);
    let mover = flights.get ? flights.get(characterID) : null;
    // B1: a mover not loaded yet still has its claim on the saved row: load it so the claim is cleared below.
    if (!mover && typeof flights.ensure === "function") {
      const member = store.getMember(characterID);
      if (member) mover = flights.ensure(member, nowMs);
    }
    if (!mover) return { ok: true, skipped: true };
    // Custody: another OPEN op's claim is never touched by this op's end.
    if (mover.opID && String(mover.opID) !== String(op.opID) && claimState(op.corporationID, mover.opID) !== "stale") {
      return { ok: true, skipped: true };
    }
    const owner = typeof flights.ownerOf === "function" ? flights.ownerOf(characterID) : corpWorkOwner(characterID);
    const savedIntent = attendee.opIntentDestination || mover.opIntent
      || (mover.intent && mover.intent.destination) || null;
    let result = { success: true };
    let homeEtaMs = 0;
    if (cutWorkWindowOf(characterID)) {
      // Rally batch 2a (G6): the pre-op work window was cut by the op's hold, so its point (the old belt) is no
      // target. The pilot is released from WHERE IT IS: back to its station on the legal route.
      result = flyMemberHome(characterID, mover, owner, nowMs);
      if (result && result.success !== false) homeEtaMs = Math.max(0, Number(result.etaMs) || 0);
    } else if (mover.missionJourney) {
      result = savedIntent && Number(savedIntent.systemID) > 0
        ? flights.divert(characterID, owner, { systemID: Number(savedIntent.systemID), anchorID: Number(savedIntent.anchorID) || 0 }, nowMs)
        : flights.returnHome(characterID, owner, nowMs);
    } else if (savedIntent && Number(savedIntent.systemID) > 0 && typeof flights.assign === "function") {
      result = flights.assign(characterID, { ownerID: owner, kind: "corp_work", destination: { systemID: Number(savedIntent.systemID), anchorID: Number(savedIntent.anchorID) || 0 }, delayMs: 0 }, nowMs);
    }
    if (result && result.success === false) {
      // The flight is still on the op: keep the claim (opID) so the retry is the same op, not a second one.
      if (log) log.warn(`[PlayerCorpOps] ${op.opID} flight release failed for ${characterID}: ${result.errorMsg}`);
      return { ok: false, errorMsg: result.errorMsg };
    }
    if (typeof flights.clearOp === "function") {
      const cleared = flights.clearOp(characterID);
      if (cleared && cleared.success === false) {
        if (log) log.warn(`[PlayerCorpOps] ${op.opID} flight release claim not cleared for ${characterID}: ${cleared.errorMsg}`);
        return { ok: false, errorMsg: cleared.errorMsg };
      }
    } else if (typeof flights.saveFlight === "function") flights.saveFlight(characterID, { opID: null });
    mover.opID = null;
    return { ok: true, homeEtaMs };
  }

  // Rally batch 2a (G1): leg 1 of the rally. Returns { patch } for the attendee or null (no home leg: send the
  // rally as before). A pilot whose sim work window was cut by the op and who is still out flies to its usual
  // station on the legal route (journeys.returnHome) and docks; that dock is where its own cargo/ore custody is
  // finished (the window settle books the ore once; no op code moves ore). Leg 2 follows when the flight is docked.
  function homeLegStep(op, attendee, nowMs) {
    if (attendee.rallyStage === "rally") return null;
    const flights = flightsOf();
    if (!flights || typeof flights.returnHome !== "function") return null;
    const characterID = toPositiveInt(attendee.characterID, 0);
    const mover = flights.get ? flights.get(characterID) : null;
    // P5 A1: a member that is not at home (its work left it in another system) gets the home leg too, window or not:
    // its rally flight is only planned from the home route, so a direct rally from there was refused for good.
    const away = flightIsAwayFromHome(characterID, mover);
    if (!mover || !(away || cutWorkWindowOf(characterID))) return null;
    if (attendee.rallyStage === "home") {
      if (releasedFlightIsHome(characterID, nowMs)) return { patch: { rallyStage: "rally", rallyRetryAtMs: 0, rallyError: undefined } };
      // Join C2: leg 1 is bounded like an issued flight (F3): 2x its planned time, at least RALLY_STUCK_MS.
      const sentAtMs = Number(attendee.homeLegSentAtMs) || 0;
      const plannedMs = Math.max(0, (Number(attendee.homeLegEndsAtMs) || sentAtMs) - sentAtMs);
      if (sentAtMs > 0 && nowMs - sentAtMs >= Math.max(RALLY_STUCK_MS, 2 * plannedMs)) {
        return { stuck: { errorMsg: "PLAYER_CORP_HOME_LEG_LATE", sinceMs: sentAtMs, late: true } };
      }
      return { patch: { rallyRetryAtMs: nowMs + FLIGHT_RETRY_MS } };
    }
    if (!away && flightIsHome(characterID)) return { patch: { rallyStage: "rally" } };
    const holding = mover.opID || attendee.flightOpID;
    if (holding && String(holding) !== String(op.opID)) return null; // issueFlightRally says why it is refused
    if (typeof flights.claimOp === "function") {
      const claimed = flights.claimOp(characterID, op.opID);
      if (!claimed || claimed.success === false) return null;
    }
    if (typeof flights.saveFlight === "function") flights.saveFlight(characterID, { opID: op.opID });
    mover.opID = op.opID;
    const owner = typeof flights.ownerOf === "function" ? flights.ownerOf(characterID) : corpWorkOwner(characterID);
    const status = String(mover.missionJourney && mover.missionJourney.status || "");
    let sent = { success: true, etaMs: 0 };
    if (mover.missionJourney && status !== "returning") sent = flyMemberHome(characterID, mover, owner, nowMs);
    else if (!mover.missionJourney) sent = flyMemberHome(characterID, mover, owner, nowMs);
    if (!sent || sent.success === false) {
      if (log) log.warn(`[PlayerCorpOps] ${op.opID} home leg for ${characterID} waits: ${sent && sent.errorMsg}`);
      const refusals = (Number(attendee.homeLegRefusals) || 0) + 1;
      const reason = (sent && sent.errorMsg) || "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE";
      if (refusals >= HOME_LEG_MAX_REFUSALS) {
        // G1-2: the home leg cannot be flown: fall back to the direct rally (the pre-b2a path), with the reason shown.
        if (log) log.warn(`[PlayerCorpOps] ${op.opID} home leg for ${characterID} refused ${refusals}x (${reason}): direct rally`);
        return { patch: { rallyStage: "rally", homeLegRefusals: refusals, rallyRetryAtMs: 0, rallyFallback: reason, rallyError: reason } };
      }
      return { patch: { rallyRetryAtMs: nowMs + FLIGHT_RETRY_MS, rallyError: reason, homeLegRefusals: refusals } };
    }
    const timing = typeof flights.timing === "function" ? flights.timing(characterID) : null;
    const etaMs = Math.max(Number(sent.etaMs) || 0, Number(timing && timing.etaMs) || 0);
    return { patch: { rallyStage: "home", homeLegSentAtMs: nowMs, homeLegEndsAtMs: nowMs + etaMs, flightOpID: op.opID, rallyRetryAtMs: nowMs + Math.max(1000, Math.min(etaMs, FLIGHT_RETRY_MS)), rallyError: undefined } };
  }

  // Rally batch 2a (G1, Opus C1): the rally ETA of a pilot on its home/offload leg = what is left of that leg + the
  // planned flight HOME -> RALLY. etaViewOf (batch 2b) wires this at the branch join: when attendee.rallyStage is "home" its
  // seconds replace the single-leg number. The home->rally price needs the flights' plannedTiming(characterID, rally,
  // { fromSystemID, fromStationID }) (3rd arg = start from the home berth; batch 2b's 2-arg plannedTiming prices from the
  // pilot's current spot). Without it the answer is null seconds: never a guess. Returns null when not on a home leg.
  function rallyEtaWhileHome(op, attendee, nowMs) {
    if (!attendee || attendee.rallyStage !== "home" || !(Number(attendee.homeLegEndsAtMs) > 0)) return null;
    const flights = flightsOf();
    const characterID = toPositiveInt(attendee.characterID, 0);
    let homeRestMs = Math.max(0, Number(attendee.homeLegEndsAtMs) - nowMs);
    try {
      const timing = flights && typeof flights.timing === "function" ? flights.timing(characterID) : null;
      if (timing && Number(timing.etaMs) >= 0) homeRestMs = Number(timing.etaMs);
    } catch (_error) { /* the saved end stands */ }
    let flightMs = NaN;
    try {
      const rally = attendee.rallyDestination || rallyDestination(op);
      const planned = rally && flights && typeof flights.plannedTiming === "function"
        ? flights.plannedTiming(characterID, rally, { fromSystemID: toPositiveInt(attendee.homeSystemID, 0), fromStationID: toPositiveInt(attendee.homeStationID, 0) }) : null;
      if (planned && Number(planned.etaMs) >= 0) flightMs = Number(planned.etaMs);
    } catch (_error) { flightMs = NaN; }
    const homeRestSeconds = Math.round(homeRestMs / 1000);
    return Number.isFinite(flightMs)
      ? { seconds: homeRestSeconds + Math.round(flightMs / 1000), homeRestSeconds, flightSeconds: Math.round(flightMs / 1000), projected: true, afterUnloading: true }
      : { seconds: null, homeRestSeconds, flightSeconds: null, projected: true, afterUnloading: true };
  }

  // Rally batch 2a (G6): did the sim's real work window of this member end under an op hold? Then its old point is
  // not a target to resume. Without a sim reader (or with no window yet) the saved target stays the rule.
  function cutWorkWindowOf(characterID) {
    if (!simulation || typeof simulation.describeMemberWindow !== "function") return false;
    try {
      const described = simulation.describeMemberWindow(characterID, now());
      return Boolean(described && described.lastWindow);
    } catch (_) {
      return false;
    }
  }

  // The flight home from where the pilot is: a flying one journeys.returnHome()s, a docked one at another station
  // is assigned to its own station; one already docked there has nothing to fly. Returns { success, etaMs }.
  function flyMemberHome(characterID, mover, owner, nowMs) {
    const flights = flightsOf();
    const member = store.getMember(characterID);
    const homeStationID = toPositiveInt(member && member.homeStationID, 0) || toPositiveInt(mover.homeStationID, 0);
    const homeSystemID = toPositiveInt(member && member.homeSystemID, 0) || toPositiveInt(mover.homeSystemID, 0);
    let result = { success: true };
    if (mover.missionJourney) {
      result = flights.returnHome(characterID, owner, nowMs);
    } else if (homeStationID && Number(mover.stationID) !== homeStationID && typeof flights.assign === "function") {
      result = flights.assign(characterID, { ownerID: owner, kind: "corp_work", destination: { systemID: homeSystemID, anchorID: homeStationID }, delayMs: 0 }, nowMs);
    } else {
      return { success: true, etaMs: 0 };
    }
    if (!result || result.success === false) return result || { success: false, errorMsg: "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE" };
    const timing = typeof flights.timing === "function" ? flights.timing(characterID) : null;
    const etaMs = Number(timing && timing.etaMs);
    return { success: true, etaMs: Number.isFinite(etaMs) && etaMs > 0 ? etaMs : 0 };
  }

  // P5 A1: a flight with no journey that sits in a system other than the member's home system (flightIsHome says
  // "home" for it because it has no journey; the rally from there needs a home leg first).
  function flightIsAwayFromHome(characterID, mover) {
    if (!mover || mover.missionJourney) return false;
    const member = store.getMember(characterID);
    const homeSystemID = toPositiveInt(member && member.homeSystemID, 0) || toPositiveInt(mover.homeSystemID, 0);
    const currentSystemID = toPositiveInt(mover.currentSystemID, 0);
    return Boolean(homeSystemID && currentSystemID && homeSystemID !== currentSystemID);
  }

  // Is the member's flight docked (or holding at its home berth), i.e. really home?
  function flightIsHome(characterID) {
    const flights = flightsOf();
    const mover = flights && typeof flights.get === "function" ? flights.get(characterID) : null;
    if (!mover) return true;
    if (!mover.missionJourney) return true;
    return mover.phase === "docked" || String(mover.missionJourney.status || "") === "returned";
  }

  // Rally batch 2a r2 (G6-1): after an op-end release the flight is home when it is docked, or its journey came
  // "returned", or it ARRIVED at the member's home station (an assign leg ends "arrived", never docked: dock it here).
  function releasedFlightIsHome(characterID, nowMs) {
    if (flightIsHome(characterID)) return true;
    const flights = flightsOf();
    const mover = flights && typeof flights.get === "function" ? flights.get(characterID) : null;
    const journey = mover && mover.missionJourney;
    if (!journey || String(journey.status || "") !== "arrived") return false;
    const member = store.getMember(characterID);
    const homeStationID = toPositiveInt(member && member.homeStationID, 0) || toPositiveInt(mover.homeStationID, 0);
    if (!homeStationID || toPositiveInt(journey.destination && journey.destination.anchorID, 0) !== homeStationID) return false;
    if (typeof flights.dockAt !== "function") return false;
    const docked = flights.dockAt(characterID, homeStationID, nowMs);
    return !docked || docked.success !== false;
  }

  // The attendee's trip while it still ends when its travel does; a trip left
  // over from an earlier leg, or travel timed some other way, reads as none.
  function liveTrip(attendee) {
    const trip = attendee.trip;
    const endsAtMs = attendee.state === "travelling" ? Number(attendee.arrivesAtMs)
      : attendee.state === "returning" ? Number(attendee.returnArrivesAtMs) : NaN;
    if (!trip || !Array.isArray(trip.legs) || !Number.isFinite(endsAtMs)) return null;
    const totalMs = trip.legs.reduce((sum, leg) => sum + (Number(leg.ms) || 0), 0);
    return Number(trip.departAtMs) + totalMs === endsAtMs ? cloneValue(trip) : null;
  }

  // The belt a mining op's miner squad was ordered to, or 0 while it has no
  // go order. A called mining op rallies at its staging system and waits
  // there: nobody flies to a belt until the CEO gives the order (the existing
  // OrderSquad with order "mine" and a belt, from LU Command or the window).
  function minerGoBelt(op) {
    const miner = op.squads && op.squads.miner;
    const order = miner && miner.order;
    return order && order.kind === "mine" ? toPositiveInt(order.beltID, 0) : 0;
  }

  function waitsForOrder(op) {
    return op.type === "mining" && (op.status === "rallying" || op.status === "running") && minerGoBelt(op) === 0;
  }

  // An op drafted or scheduled before the wait-for-order change carries the
  // old saved miner order (mine, with or without a belt, and no atMs: an order
  // the CEO gives is stamped atMs by orderSquad, so this one was never given).
  // Called after the update it must wait like a new op, not mine with no go
  // order. An op already called keeps its saved order (grandfathered).
  function withoutLegacyMineOrder(op) {
    const miner = op.squads && op.squads.miner;
    const order = miner && miner.order;
    if (op.type !== "mining" || !order || order.kind !== "mine" || order.atMs) return op;
    return { ...op, squads: { ...op.squads, miner: { ...miner, order: { kind: "standby" } } } };
  }

  // ---- create, schedule, edit ----

  function normalizeSlots(type, slots, fallback) {
    const base = { ...(fallback || DEFAULT_SLOTS[type] || {}) };
    for (const slot of Object.keys(SLOTS_BY_TYPE[type] || {})) {
      if (slots && slots[slot] !== undefined) {
        base[slot] = Math.max(0, Math.min(MAX_SLOT, Math.trunc(Number(slots[slot]) || 0)));
      }
    }
    return base;
  }

  function create(request = {}) {
    if (!opsEnabled()) return refusal("PLAYER_CORP_OPS_OFF");
    const checked = requireCEO(request);
    if (checked.error) return checked.error;
    const type = String(request.type || "mining").toLowerCase();
    if (!OP_TYPES.includes(type)) return refusal("PLAYER_CORP_OP_TYPE_INVALID");
    const corporationID = toPositiveInt(request.corporationID, 0);
    let stagingSystemID = toPositiveInt(request.stagingSystemID, 0);
    // A roam stages at the first system of its route.
    let route = null;
    if (type === "roam") {
      const planned = planRoamRoute(request, stagingSystemID);
      if (planned.error) return planned.error;
      route = planned.route;
      stagingSystemID = route.systemIDs[0];
    }
    if (!stagingSystemID || !systemExists(stagingSystemID)) return refusal("PLAYER_CORP_OP_STAGING_INVALID");
    let stagingBeltID = 0;
    let target = null;
    if (type === "mining") {
      // Item 18: "Mining op HERE" stages where the CEO is, and only where there is something to mine.
      if (request.needSite === true && miningSitesOf(stagingSystemID).length === 0) return refusal("PLAYER_CORP_OP_NO_SITE_HERE");
      const beltIDs = (belts(stagingSystemID) || []).map((belt) => toPositiveInt(belt && (belt.itemID ?? belt.beltID), 0)).filter(Boolean);
      stagingBeltID = toPositiveInt(request.stagingBeltID, 0);
      if (stagingBeltID && !beltIDs.includes(stagingBeltID)) return refusal("PLAYER_CORP_OP_STAGING_INVALID");
      // waitAtHome: no belt yet. A called op waits at its staging system until
      // the CEO's go order (orderSquad with a belt) sends the squad mining; a
      // belt named here (or the system's first) is the default that order uses.
      if (!stagingBeltID && request.waitAtHome !== true) {
        if (beltIDs.length === 0) return refusal("PLAYER_CORP_OP_NO_BELT");
        stagingBeltID = Math.min(...beltIDs);
      }
    } else if (type === "fleet") {
      const resolved = resolveTarget(stagingSystemID, request.target, corporationID);
      if (resolved.error) return resolved.error;
      target = resolved.target;
    }
    const roe = COMBAT_TYPES.has(type) ? combatRules.normalizeRoe(request.roe) : null;
    if (COMBAT_TYPES.has(type) && !roe) return refusal("PLAYER_CORP_OP_ROE_INVALID");
    const miningAppraisal = type === "mining" && Boolean(quoteMiningOre);
    const profitTerms = miningAppraisal || (COMBAT_TYPES.has(type) && typeof deps.quoteConsumedAmmo === "function");
    const acceptsShare = profitTerms || COMBAT_TYPES.has(type);
    const share = acceptsShare ? normalizeShare(request.attendeeSharePercent, profitTerms ? 0 : DEFAULT_ATTENDEE_SHARE_PERCENT) : null;
    if (acceptsShare && request.attendeeSharePercent != null && share === null) return refusal("PLAYER_CORP_OP_SHARE_INVALID");
    const row = readRow(corporationID);
    const open = Object.values(row.ops).filter(usesOpSlot);
    if (open.length >= MAX_OPEN_OPS) return refusal("PLAYER_CORP_OP_LIMIT");
    const serial = Math.max(1, toPositiveInt(row.nextSerial, 1));
    const nowMs = now();
    const op = {
      opID: `${corporationID}-${serial}`,
      corporationID,
      serial,
      type,
      name: String(request.name || "").trim().slice(0, 40) || `${TYPE_LABELS[type]} ${serial}`,
      status: "draft",
      createdAtMs: nowMs,
      createdBy: toPositiveInt(request.requestedByCharacterID, 0),
      staging: {
        solarSystemID: stagingSystemID,
        beltID: stagingBeltID || null,
        ...(target && target.siteID ? { siteID: target.siteID } : {}),
      },
      slots: normalizeSlots(type, request.slots),
      jumpRange: Math.max(0, Math.min(MAX_JUMP_RANGE, Math.trunc(Number(request.jumpRange ?? DEFAULT_JUMP_RANGE)))),
      roleOverrides: {},
      attendees: {},
      squads: defaultSquads(type),
      ore: {},
      ...(miningAppraisal ? { oreAppraisalTerms: 1 } : {}),
      ...(profitTerms ? { attendeeSharePercent: share, payoutTermsVersion: 2 } : {}),
      chunks: 0,
      events: [{ atMs: nowMs, text: "Drafted" }],
      ...(COMBAT_TYPES.has(type)
        ? {
          roe,
          attendeeSharePercent: share,
          combat: { bounty: 0, loot: 0, kills: 0, engagements: [] },
          stockAmmoUsage: { roundsByType: {}, complete: true },
        }
        : {}),
      ...(target ? { target } : {}),
      ...(route ? { route } : {}),
    };
    const saved = saveOp({ ...row, nextSerial: serial + 1 }, op);
    return saved.success ? { success: true, data: { op: cloneValue(op) } } : saved;
  }

  function normalizeShare(value, fallback) {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0 || numeric > 100) return null;
    return Math.round(numeric);
  }

  // Only a resolved dungeon target has a per-instance hull budget. An absent
  // instance field keeps the older non-dungeon route; malformed present IDs
  // cannot turn an existing dungeon into that route.
  function dungeonTarget(target) {
    return Boolean(target && target.kind === "rat_site" && Object.hasOwn(target, "instanceID"));
  }

  function targetProgress(target) {
    const p = target && target.killProgress;
    const total = combatRules.siteHullCount(target);
    const canonical = p?.schema === 2;
    const settledHulls = canonical ? p.settledHulls : p?.creditedHulls;
    if (!dungeonTarget(target) || !Number.isSafeInteger(target.instanceID) || target.instanceID <= 0 ||
        typeof target.siteID !== "string" || !target.siteID || !p || Array.isArray(p) ||
        Object.keys(p).sort().join(",") !== (canonical ? "creditedHulls,instanceID,schema,settledHulls,siteID,totalHulls" : "creditedHulls,instanceID,schema,siteID,totalHulls") ||
        (!canonical && p.schema !== 1) || p.siteID !== target.siteID || p.instanceID !== target.instanceID ||
        !Number.isSafeInteger(total) || total <= 0 || p.totalHulls !== total ||
        !Number.isSafeInteger(p.creditedHulls) || p.creditedHulls < 0 || p.creditedHulls > total ||
        !Number.isFinite(target.remainingValue) || target.remainingValue < 0 ||
        // Both writers finish value and hull progress together. A partial or
        // corrupt frontier cannot award cash for zero remaining hulls, nor
        // declare uncredited hulls complete merely because an estimate ran out.
        !Number.isSafeInteger(settledHulls) || settledHulls < p.creditedHulls || settledHulls > total ||
        ((settledHulls === total) !== (target.remainingValue <= 0.5)) ||
        Object.hasOwn(target, "progressHold")) return null;
    return p;
  }

  function validKillOrigin(origin) {
    if (!origin || Array.isArray(origin)) return false;
    const keys = Object.keys(origin).sort().join(",");
    const hasSlot = keys === "authoredSlot,dungeonSiteInstanceID,entityID" &&
      typeof origin.authoredSlot === "string" && origin.authoredSlot.length > 0 && origin.authoredSlot.length <= 512;
    return (keys === "dungeonSiteInstanceID,entityID" || hasSlot) &&
      Number.isSafeInteger(origin.entityID) && origin.entityID > 0 &&
      Number.isSafeInteger(origin.dungeonSiteInstanceID) && origin.dungeonSiteInstanceID >= 0;
  }

  // Snapshot caller-owned primitives before findOp/now can invoke other owners.
  function liveKillIdentity(origin) {
    return origin.authoredSlot || origin.entityID;
  }

  function capturedLiveKills(live) {
    return (Array.isArray(live.kills) ? live.kills : []).map(kill => {
      const origin = kill && kill.origin;
      const captured = origin && { entityID: origin.entityID, dungeonSiteInstanceID: origin.dungeonSiteInstanceID,
        ...(typeof origin.authoredSlot === "string" && origin.authoredSlot.length > 0 &&
          origin.authoredSlot.length <= 512 ? { authoredSlot: origin.authoredSlot } : {}),
      };
      return { name: String(kill && kill.name || ""), typeID: Number(kill && kill.typeID) || 0,
        bounty: Math.max(0, Number(kill && kill.bounty) || 0),
        killerCharacterID: toPositiveInt(kill && kill.killerCharacterID, 0),
        origin: validKillOrigin(origin) && validKillOrigin(captured) ? Object.freeze(captured) : null };
    });
  }

  // A fleet op's target in its system: a combat site or LU pirate camp by ID,
  // the first combat site when none is named, else the system to hold.
  function resolveTarget(systemID, wanted, corporationID = 0) {
    const kind = wanted && wanted.kind ? String(wanted.kind).toLowerCase() : null;
    if (kind && !TARGET_KINDS.includes(kind)) return { error: refusal("PLAYER_CORP_OP_TARGET_INVALID") };
    const security = systemSecurity(systemID);
    if (kind === "hold") {
      return { target: { kind: "hold", siteID: null, name: `Hold ${systemName(systemID)}`, value: null, remainingValue: null, security } };
    }
    const sites = (combatSites(systemID, corporationID) || []).filter((site) => site && site.siteID);
    const siteID = wanted && wanted.siteID ? String(wanted.siteID) : null;
    let site = siteID ? sites.find((entry) => String(entry.siteID) === siteID) : null;
    if (siteID && !site) return { error: refusal("PLAYER_CORP_OP_TARGET_INVALID") };
    // A site the CEO did not name may be changed at the call for one the
    // squad can take (callNow); a named one is refused instead.
    const autoPicked = !site;
    if (!site) site = sites.find((entry) => !kind || entry.kind === kind) || null;
    if (!site) {
      if (kind) return { error: refusal("PLAYER_CORP_OP_NO_TARGET") };
      return { target: { kind: "hold", siteID: null, name: `Hold ${systemName(systemID)}`, value: null, remainingValue: null, security } };
    }
    const value = combatRules.siteValue({ kind: site.kind, security, difficulty: site.difficulty });
    return {
      target: {
        kind: site.kind,
        siteID: String(site.siteID),
        name: String(site.name || site.siteID).slice(0, 60),
        difficulty: toPositiveInt(site.difficulty, 0) || null,
        // what the site's template says of its fight (issue 516): its
        // strongest wave and its hull count; absent when it has no notes.
        ...(Number(site.strength) > 0 ? { strength: Number(site.strength) } : {}),
        ...(toPositiveInt(site.hulls, 0) ? { hulls: toPositiveInt(site.hulls, 0) } : {}),
        ...(autoPicked ? { autoPicked: true } : {}),
        value,
        remainingValue: value,
        security,
        ...(site.instanceID ? { instanceID: toPositiveInt(site.instanceID, 0) } : {}),
        // Fresh resolution only. Never infer progress on a loaded active row
        // from global kills, ISK, or an absent counter.
        ...(site.kind === "rat_site" && Number.isSafeInteger(site.instanceID) && site.instanceID > 0 &&
            Number.isSafeInteger(combatRules.siteHullCount(site)) && combatRules.siteHullCount(site) > 0 ? {
          killProgress: { schema: 1, siteID: String(site.siteID), instanceID: site.instanceID,
            totalHulls: combatRules.siteHullCount(site), creditedHulls: 0 },
        } : {}),
        ...(site.flightID ? { flightID: String(site.flightID) } : {}),
      },
    };
  }

  // Waypoints ([systemID...]) or a length from the start, then gate paths.
  function planRoamRoute(request, startSystemID) {
    const waypoints = Array.isArray(request.route) && request.route.length > 0
      ? request.route
      : combatRules.autoRoute({ start: startSystemID, length: Number(request.roamLength) || DEFAULT_ROAM_LENGTH, neighbours });
    const systemIDs = combatRules.planRoute({ waypoints, shortestPath: gatePath });
    if (!systemIDs || systemIDs.some((id) => !systemExists(id))) return { error: refusal("PLAYER_CORP_OP_ROUTE_INVALID") };
    return { route: { systemIDs, index: 0, phase: "staging", legArrivesAtMs: null, dwellUntilMs: null, visits: [] } };
  }

  // The shortest gate path between two systems, bounded: a roam's legs are short.
  function gatePath(fromSystemID, toSystemID, maxJumps = combatRules.MAX_ROUTE_SYSTEMS) {
    const from = toPositiveInt(fromSystemID, 0);
    const to = toPositiveInt(toSystemID, 0);
    if (!from || !to) return [];
    if (from === to) return [from];
    const previous = new Map([[from, 0]]);
    let ring = [from];
    for (let depth = 0; depth < maxJumps && ring.length > 0; depth += 1) {
      const next = [];
      for (const systemID of ring) {
        for (const neighbour of neighbours(systemID) || []) {
          const id = toPositiveInt(neighbour, 0);
          if (!id || previous.has(id)) continue;
          previous.set(id, systemID);
          if (id === to) {
            const path = [to];
            for (let at = systemID; at; at = previous.get(at)) path.unshift(at);
            return path;
          }
          next.push(id);
        }
      }
      ring = next;
    }
    return [];
  }

  function defaultSquads(type) {
    const squadsByID = {};
    for (const slot of Object.keys(SLOTS_BY_TYPE[type] || {})) {
      let order;
      if (COMBAT_TYPES.has(type)) order = { kind: "engage" };
      // The miner squad mines only on the CEO's go order (OrderSquad "mine"
      // with a belt); until then it waits at the rally point.
      else if (slot === "miner") order = { kind: "standby" };
      else order = slot === "hauler" ? { kind: "haul" } : { kind: "escort" };
      squadsByID[slot] = { squadID: slot, label: SLOT_LABELS[slot] || slot, slot, order };
    }
    return squadsByID;
  }

  function event(op, text, atMs = now()) {
    return [...(op.events || []), { atMs, text }].slice(-30);
  }

  function editable(request, statuses) {
    const checked = requireCEO(request);
    if (checked.error) return checked;
    const { row, op } = findOp(request.corporationID, request.opID);
    if (!op) return { error: refusal("PLAYER_CORP_OP_NOT_FOUND") };
    if (statuses && !statuses.includes(op.status)) return { error: refusal("PLAYER_CORP_OP_WRONG_STATUS", { status: op.status }) };
    return { row, op, corporation: checked.corporation };
  }

  function setSlots(request = {}) {
    const found = editable(request, ["draft", "scheduled", "rallying", "running"]);
    if (found.error) return found.error;
    const op = {
      ...found.op,
      slots: normalizeSlots(found.op.type, request.slots, found.op.slots),
      ...(request.jumpRange !== undefined
        ? { jumpRange: Math.max(0, Math.min(MAX_JUMP_RANGE, Math.trunc(Number(request.jumpRange) || 0))) }
        : {}),
    };
    const saved = saveOp(found.row, op);
    return saved.success ? { success: true, data: { op: cloneValue(op) } } : saved;
  }

  // A combat op's rules of engagement and attendee share, until it heads home.
  function setCombatRules(request = {}) {
    const found = editable(request, ["draft", "scheduled", "rallying", "running"]);
    if (found.error) return found.error;
    const combat = COMBAT_TYPES.has(found.op.type);
    const miningShare = found.op.oreAppraisalTerms === 1 && request.attendeeSharePercent != null && request.roe === undefined &&
      (found.op.payoutTermsVersion === 2 || ["draft", "scheduled"].includes(found.op.status));
    if (!combat && !miningShare) return refusal("PLAYER_CORP_OP_TYPE_INVALID");
    let op = { ...found.op };
    if (request.roe !== undefined) {
      const roe = combatRules.normalizeRoe(request.roe, op.roe);
      if (!roe) return refusal("PLAYER_CORP_OP_ROE_INVALID");
      op = { ...op, roe, events: event(op, `Rules: ${combatRules.describeRoe(roe)}`) };
    }
    if (request.attendeeSharePercent !== undefined) {
      const share = normalizeShare(request.attendeeSharePercent, op.payoutTermsVersion === 2 ? null : op.attendeeSharePercent);
      if (share === null) return refusal("PLAYER_CORP_OP_SHARE_INVALID");
      op = { ...op, attendeeSharePercent: share, ...(miningShare ? { payoutTermsVersion: 2 } : {}) };
    }
    const saved = saveOp(found.row, op);
    if (!saved.success) return saved;
    notifySquads("onRoster", op);
    return { success: true, data: { op: cloneValue(op) } };
  }

  // a hold op's time limit, in minutes of running time. The
  // deadline is when a limit first applied to the running hold op
  // (`holdSinceMs`: set when it starts running as a hold, when a running site
  // op is moved to hold another system, or when a running op without one
  // first gets a limit; a hold op moved again keeps its clock) plus the
  // limit, so it survives a restart.
  function isHoldOp(op) {
    return op.type === "fleet" && Boolean(op.target) && op.target.kind === "hold";
  }

  // The setting's default limit: 0 is no limit; 1-9 count as the minimum.
  function defaultHoldLimitMinutes() {
    const minutes = Math.trunc(Number(holdLimitSetting()));
    if (!Number.isFinite(minutes)) return HOLD_LIMIT_DEFAULT_MINUTES;
    if (minutes <= 0) return 0;
    return Math.min(HOLD_LIMIT_MAX_MINUTES, Math.max(HOLD_LIMIT_MIN_MINUTES, minutes));
  }

  // The op's own limit (`/corpmember op limit`), else the setting's default;
  // null when no limit applies. The default is read on every check (the
  // setting itself is loaded at server start), never stored on the op, so a
  // changed setting covers every hold op without its own limit after a restart.
  function holdLimitMinutes(op) {
    if (!isHoldOp(op)) return null;
    const minutes = Math.trunc(Number(op.limitMinutes));
    if (minutes >= HOLD_LIMIT_MIN_MINUTES && minutes <= HOLD_LIMIT_MAX_MINUTES) return minutes;
    return defaultHoldLimitMinutes() || null;
  }

  // When a running hold op must stop; Infinity for any other op, and for one
  // whose clock has not started (adoptHold starts it).
  function holdDeadlineMs(op) {
    const minutes = holdLimitMinutes(op);
    const startMs = Number(op.holdSinceMs) || 0;
    return minutes && startMs ? startMs + minutes * 60_000 : Infinity;
  }

  // A running hold op without a clock (saved before the limit existed, or
  // running while no limit applied) starts its clock the first time it is
  // seen with a limit, not from its running start. One that no longer has a
  // limit (the setting turned to 0) drops its clock, so a limit applied later
  // counts from then, not from the old start.
  function adoptHold(op, nowMs) {
    if (op.status !== "running" || !isHoldOp(op)) return op;
    const limited = Boolean(holdLimitMinutes(op));
    if (limited && !op.holdSinceMs) return { ...op, holdSinceMs: nowMs };
    if (!limited && op.holdSinceMs !== undefined) {
      const { holdSinceMs, ...rest } = op;
      return rest;
    }
    return op;
  }

  function setLimit(request = {}) {
    const found = editable(request, ["draft", "scheduled", "rallying", "running"]);
    if (found.error) return found.error;
    if (!isHoldOp(found.op)) return refusal("PLAYER_CORP_OP_NOT_HOLD");
    const minutes = Number(request.minutes);
    if (!Number.isInteger(minutes) || minutes < HOLD_LIMIT_MIN_MINUTES || minutes > HOLD_LIMIT_MAX_MINUTES) {
      return refusal("PLAYER_CORP_OP_LIMIT_INVALID");
    }
    // A running op without a clock (saved before the limit existed, or
    // running with no limit) counts its new limit from now, not from when it
    // started running.
    const op = adoptHold({ ...found.op, limitMinutes: minutes, events: event(found.op, `Time limit: ${minutes} min`) }, now());
    const saved = saveOp(found.row, op);
    return saved.success ? { success: true, data: { op: cloneValue(op) } } : saved;
  }

  // whether the op's hulls warp out when about to die (luFleetCore
  // pilot brain escape). On by default; the CEO switches it per op. A running
  // op's hulls follow on the squads' next poll.
  function setEscape(request = {}) {
    const found = editable(request, ["draft", "scheduled", "rallying", "running"]);
    if (found.error) return found.error;
    if (!COMBAT_TYPES.has(found.op.type)) return refusal("PLAYER_CORP_OP_TYPE_INVALID");
    if (typeof request.on !== "boolean") return refusal("PLAYER_CORP_OP_ESCAPE_INVALID");
    const status = escapeStatus() || {};
    if (status.available !== true) return refusal("PLAYER_CORP_OP_ESCAPE_UNAVAILABLE", { reason: status.reason || null });
    const op = {
      ...found.op,
      escape: request.on,
      events: event(found.op, `Hulls warp out when about to die: ${request.on ? "on" : "off"}`),
    };
    const saved = saveOp(found.row, op);
    if (!saved.success) return saved;
    notifySquads("onRoster", op);
    return { success: true, data: { op: cloneValue(op) } };
  }

  // a member's hull warped out of the fight on grid (the pilot
  // brain's "escaping"): counted for the attendee and logged on the op.
  function noteEscape(corporationID, opID, characterID, options = {}) {
    const { row, op } = findOp(corporationID, opID);
    const id = toPositiveInt(characterID, 0);
    const attendee = op && op.attendees[id];
    if (!attendee) return refusal("PLAYER_CORP_OP_NOT_FOUND");
    const next = {
      ...op,
      attendees: { ...op.attendees, [id]: { ...attendee, escapes: (Number(attendee.escapes) || 0) + 1 } },
      events: event(op, escapeLine(attendee.name, options.hp)),
    };
    return saveOp(row, next);
  }

  // the op's escape switch and whether the server offers escape,
  // for the window and the commands.
  function escapeOf(op) {
    const status = escapeStatus() || {};
    return { on: op.escape !== false, available: status.available === true, reason: status.available === true ? null : status.reason || null };
  }

  // atMs in the future; null unschedules (back to draft).
  function schedule(op) {
    const dueAtMs = nextDueOf(op);
    if (Number.isFinite(dueAtMs)) queue.schedule(op.opID, dueAtMs, null);
    else queue.remove(op.opID);
    armTimer();
  }

  function profitShareRequired(op) {
    const share = op.attendeeSharePercent;
    return op.payoutTermsVersion === 2 && (!Number.isInteger(share) || share < 0 || share > 100);
  }

  function missingProfitShare() {
    return refusal("PLAYER_CORP_OP_SHARE_REQUIRED", { message: "Set a pilot profit share before calling the fleet." });
  }

  function scheduleOp(request = {}) {
    const found = editable(request, ["draft", "scheduled"]);
    if (found.error) return found.error;
    const atMs = request.atMs === null ? null : Number(request.atMs);
    // Taking a schedule away (atMs null) stays allowed when ops are off: it only moves the op back to draft.
    if (atMs !== null && !opsEnabled()) return refusal("PLAYER_CORP_OPS_OFF");
    if (atMs !== null && !(Number.isFinite(atMs) && atMs > now())) return refusal("PLAYER_CORP_OP_TIME_INVALID");
    if (atMs !== null && profitShareRequired(found.op)) return missingProfitShare();
    const op = {
      ...found.op,
      status: atMs === null ? "draft" : "scheduled",
      scheduledForMs: atMs,
      events: event(found.op, atMs === null ? "Unscheduled" : `Scheduled for ${new Date(atMs).toISOString()}`),
    };
    const saved = saveOp(found.row, op);
    return saved.success ? { success: true, data: { op: cloneValue(op) } } : saved;
  }

  // ---- eligibility and the call ----

  // The hull types the corp has a usable saved fit for: the same steps the
  // squads build their member hull profiles from (playerCorpOpSquads
  // profileFor). Null when the ladders cannot say (unavailable), which
  // refuses nobody.
  function fittedHullTypes(corporationID) {
    if (typeof ladders.listHullDoctrines !== "function" || !ladders.isAvailable()) return null;
    const out = new Set();
    for (const entry of ladders.listHullDoctrines(corporationID) || []) {
      const typeID = toPositiveInt(entry && entry.doctrine && entry.doctrine.shipTypeID, 0);
      if (typeID) out.add(typeID);
    }
    return out;
  }

  // Where a member is NOW, for the call's range check and the jumps column (playtest-6 item 15): the real corp
  // flight's system (docked at a station or in space), else the home system when there is no flight (switch off,
  // or no flight made yet). Home is where it lives, not where it stands: a miner docked in the staging station
  // is "In System", whatever its home.
  function systemNowOf(member) {
    const flights = flightDraftActive() ? flightsOf() : null;
    const characterID = toPositiveInt(member && member.characterID, 0);
    const mover = flights && characterID && typeof flights.get === "function" ? flights.get(characterID) : null;
    return toPositiveInt(mover && mover.currentSystemID, 0) || toPositiveInt(member && member.homeSystemID, 0);
  }

  // Every member of the corp and whether it can attend, with the reason.
  // only (dynamicCorp): a Set of characterIDs; the rest are left out of the answer (late joins).
  function eligibility(op, nowMs = now(), only = null) {
    const reach = jumpsFrom(op.staging.solarSystemID, op.jumpRange);
    let wide = null; // the wider walk, only when a member stands beyond the call's range
    const fitted = fittedHullTypes(op.corporationID);
    const slotsLeft = { ...op.slots };
    for (const attendee of Object.values(op.attendees || {})) {
      if (attendee.state !== "left" && slotsLeft[attendee.slot] !== undefined) slotsLeft[attendee.slot] -= 1;
    }
    const candidates = [];
    const refused = [];
    const onTheirOwn = [];
    const offline = []; // otherwise eligible, but logged off by schedule
    // the corp's ledger holds, read once (not once per member).
    const holds = ledger ? new Map(ledger.list(op.corporationID).map((entry) => [entry.memberID, entry])) : null;
    for (const member of members.listMembers(op.corporationID)) {
      const characterID = toPositiveInt(member.characterID, 0);
      if (only && !only.has(characterID)) continue;
      const base = { characterID, name: nameOf(member) };
      if (op.attendees && op.attendees[characterID] && op.attendees[characterID].state !== "left") continue;
      const elsewhere = attending.get(characterID);
      if (elsewhere && elsewhere.opID !== op.opID) { refused.push({ ...base, reason: "on another op" }); continue; }
      // B1: a loaded flight claimed by another OPEN op is refused here with the holder named (a stale claim is cleared at the rally).
      const claimed = flightsOf() && typeof flightsOf().get === "function" ? flightsOf().get(characterID) : null;
      if (claimed && claimed.opID && String(claimed.opID) !== String(op.opID) && claimState(op.corporationID, claimed.opID) === "open") {
        refused.push({ ...base, reason: `flight held by op ${claimed.opID}` });
        continue;
      }
      // a member holding other corp work (a courier, a haul, a PI
      // pickup, an install, a ship pickup trip) is not pulled in.
      if (holds) {
        const held = holds.get(characterID);
        if (held && held.ref !== holdRef(op.opID, characterID)) {
          refused.push({ ...base, reason: `busy: ${held.label || held.kind}` });
          continue;
        }
      }
      if (member.movement && member.movement.kind) {
        refused.push({ ...base, reason: member.movement.kind === "podded" ? "in its pod" : "relocating" });
        continue;
      }
      // The ship decides, not the career (2026-11-10): a member goes
      // in the hull it owns (its active hull, from its own hangar) if it can
      // fly it, whatever its career.
      const override = op.roleOverrides && op.roleOverrides[characterID];
      // Pt2 E: a CEO-given Tackle or Scout role flies the pilot's ladder ship for it (staged as its active
      // hull when the op is called). A corp with such a ladder refuses a pilot that has no ready ship, with the
      // reason; a corp without one keeps the old way (the active hull flies the role).
      let secondary = null;
      if (SECONDARY_ROLES.includes(override) && COMBAT_TYPES.has(op.type)) {
        const ship = secondaryShip(member, override, fitted);
        if (ship.hasLadder) {
          if (!ship.best) { refused.push({ ...base, reason: ship.reason }); continue; }
          secondary = ship.best;
        }
      }
      const previousHull = activeHull(member);
      const hull = secondary ? secondary.hull : previousHull;
      if (!hull) { refused.push({ ...base, reason: "no ship" }); continue; }
      const hullTypeID = toPositiveInt(hull.typeID, 0);
      const shipName = typeName(hullTypeID) || hull.name || "ship";
      const found = secondary ? { rung: secondary.rung, career: member.careerRole } : rungOf(member, hullTypeID);
      // A probe or analyzer hull is not a fighting ship: it stays out unless
      // the CEO gave its pilot a role. Checked before the fit, so the CEO is
      // not sent to save a fit that would not bring it; listed last, so these
      // do not crowd out the refusals the CEO can act on.
      if (found && found.career === "explorer" && !override) {
        onTheirOwn.push({ ...base, reason: `its ${shipName} is an exploration ship` });
        continue;
      }
      if (found && !canFly(member, found.rung)) {
        refused.push({ ...base, reason: `cannot fly its ${shipName} yet` });
        continue;
      }
      // A hull no saved fit of the corp flies cannot go on grid: the squads
      // have no profile for it. Refused here, where the CEO sees why.
      if (fitted && !fitted.has(hullTypeID)) {
        refused.push({ ...base, reason: `no saved fit for its ${shipName}` });
        continue;
      }
      const fleetRole = override || fleetRoleOf(member);
      const slot = slotFor(op.type, fleetRole);
      if (!slot) { refused.push({ ...base, reason: `no ${fleetRole || "role"} slot on a ${op.type} op` }); continue; }
      // In range when the member stands in range OR lives in range: a member on a task away is still drafted (it
      // finishes the task, then flies: item 87 A1), one standing at the staging system is never refused for its home.
      const fromSystemID = systemNowOf(member);
      const homeSystemID = toPositiveInt(member.homeSystemID, 0);
      if (!reach.has(fromSystemID) && !reach.has(homeSystemID)) { refused.push({ ...base, reason: `more than ${op.jumpRange} jumps away` }); continue; }
      // a member logged off by its schedule is not at the keyboard
      // (one on a break is, soon). Checked last, so only members who would
      // otherwise attend are listed as offline, and the op can wait for them.
      if (scheduled() && memberSchedule.stateAt(characterID, nowMs).online === false) {
        offline.push({ ...base, reason: "offline" });
        continue;
      }
      candidates.push({
        ...base,
        member,
        hull,
        fleetRole,
        slot,
        jumps: reach.has(fromSystemID) ? reach.get(fromSystemID) : reach.get(homeSystemID),
        // the distance it shows: from where it really is (null: farther than any call reaches)
        jumpsNow: reach.has(fromSystemID) ? reach.get(fromSystemID) : (wide || (wide = jumpsFrom(op.staging.solarSystemID, MAX_JUMP_RANGE))).get(fromSystemID) ?? null,
        rank: found ? found.rung.index : -1,
        ...(secondary && previousHull && previousHull.hullID !== hull.hullID ? { stagedFromHullID: previousHull.hullID } : {}),
        ...(override ? { overridden: true } : {}),
      });
    }
    // Pt2 E: a combat op's open Tackle and Scout slots go first to DPS pilots whose Tackle / Scout ladder ship is
    // ready (best step first), so the op assigns qualified pilots in their ladder hull without a manual role.
    if (COMBAT_TYPES.has(op.type)) {
      for (const role of SECONDARY_ROLES) {
        const slot = slotFor(op.type, role);
        let open = (slotsLeft[slot] || 0) - candidates.filter((candidate) => candidate.slot === slot).length;
        if (!slot || open <= 0) continue;
        const pool = [];
        for (const candidate of candidates) {
          if (candidate.overridden || candidate.stagedFromHullID || candidate.fleetRole !== "dps") continue;
          const ship = secondaryShip(candidate.member, role, fitted);
          if (ship.best) pool.push({ candidate, ship: ship.best });
        }
        pool.sort((left, right) => right.ship.rung.index - left.ship.rung.index || left.candidate.characterID - right.candidate.characterID);
        for (const { candidate, ship } of pool) {
          if (open <= 0) break;
          open -= 1;
          const at = candidates.indexOf(candidate);
          candidates[at] = { ...candidate, hull: ship.hull, fleetRole: role, slot, rank: ship.rung.index,
            ...(candidate.hull.hullID !== ship.hull.hullID ? { stagedFromHullID: candidate.hull.hullID } : {}) };
        }
      }
    }
    // The best hulls take the slots first.
    candidates.sort((left, right) => right.rank - left.rank || left.characterID - right.characterID);
    const accepted = [];
    for (const candidate of candidates) {
      if ((slotsLeft[candidate.slot] || 0) <= 0) {
        refused.push({ characterID: candidate.characterID, name: candidate.name, reason: `${SLOT_LABELS[candidate.slot] || candidate.slot} slots full` });
        continue;
      }
      slotsLeft[candidate.slot] -= 1;
      accepted.push(candidate);
    }
    refused.push(...onTheirOwn);
    return { accepted, refused, offline: offline.map((entry) => entry.characterID), slotsLeft, nowMs };
  }

  function attendeeFrom(candidate, op, nowMs) {
    const homeSystemID = toPositiveInt(candidate.member.homeSystemID, 0);
    const goBeltID = minerGoBelt(op);
    // A mining member already in the staging system is at the rally point:
    // docked while the squad waits for its order. Everyone else flies to the
    // staging system, or to the belt once the order names one.
    const docked = op.type === "mining" && homeSystemID === toPositiveInt(op.staging.solarSystemID, 0) && !goBeltID;
    const corpSuppliedHull = ["issued", "corp"].includes(candidate.hull.source);
    const homeStationID = toPositiveInt(candidate.member.homeStationID, 0);
    const route = docked ? [] : gatePath(candidate.member.homeSystemID, op.staging.solarSystemID, Math.max(1, candidate.jumps));
    // Item 87 lane C: with the corp flights wired, the attendee waits in "travelling" until its current task ends
    // (rallyAtMs), then the op sends its real flight (rallyIssuedAtMs) and arrives when the flight does. The
    // clock-made outboundTrip is not written: the flight is the one truth (Q6, BC3).
    const flightDraft = flightDraftActive();
    const holdStartMs = flightDraft ? holdStartFor(candidate.characterID, nowMs) : 0;
    return {
      characterID: candidate.characterID,
      name: candidate.name,
      careerRole: candidate.member.careerRole,
      fleetRole: candidate.fleetRole,
      slot: candidate.slot,
      squadID: candidate.slot,
      hullID: candidate.hull.hullID,
      shipTypeID: toPositiveInt(candidate.hull.typeID, 0),
      shipName: candidate.hull.name || typeName(candidate.hull.typeID) || String(candidate.hull.typeID),
      homeSystemID: toPositiveInt(candidate.member.homeSystemID, 0),
      homeStationID: toPositiveInt(candidate.member.homeStationID, 0),
      jumps: docked ? 0 : candidate.jumps,
      joinedAtMs: nowMs,
      overtimeUntilMs: overtimeUntilOf(candidate.characterID, nowMs),
      state: docked && !flightDraft ? "docked" : "travelling",
      arrivesAtMs: flightDraft ? holdStartMs : docked ? null : nowMs + travelMs(candidate.jumps),
      ...(flightDraft
        ? { flightRally: true, rallyAtMs: holdStartMs, rallyIssuedAtMs: null, etaAtMs: null, trip: null }
        : { trip: route.length > 0 ? outboundTrip(nowMs, route, { itemID: homeStationID }, goBeltID, true) : null }),
      ore: {},
      minedM3: 0,
      corpSuppliedHull,
      // Pt2 E: the active hull the member had before its Tackle / Scout ship was staged; put back when it is sent home.
      ...(candidate.stagedFromHullID ? { stagedFromHullID: candidate.stagedFromHullID } : {}),
      ...((COMBAT_TYPES.has(op.type) || (op.type === "mining" && candidate.slot === "miner")) &&
          corpSuppliedHull && toPositiveInt(candidate.hull.itemID, 0)
        ? { issuedHullItemID: toPositiveInt(candidate.hull.itemID, 0) } : {}),
      ...(COMBAT_TYPES.has(op.type)
        ? {
          hullClass: hullClassOf(toPositiveInt(candidate.hull.typeID, 0)) || null,
          progress: ladderProgress(candidate.member),
          kills: 0,
        }
        : {}),
    };
  }

  // The share of its next rung's levels a member has trained (1 at the top of
  // its ladder): what moves its combat pace and risk, as in idle ratting.
  // A member's trained skill levels by typeID; null when its actor is not
  // known, which says nothing about what it can fly.
  function skillLevels(member) {
    const actor = members.getMemberActor ? members.getMemberActor(member.characterID) : null;
    if (!actor || !Array.isArray(actor.pilotSkills)) return null;
    const levels = new Map();
    for (const entry of actor.pilotSkills) {
      const typeID = toPositiveInt(entry && entry.typeID, 0);
      if (typeID) levels.set(typeID, Math.max(levels.get(typeID) || 0, Math.trunc(Number(entry.level) || 0)));
    }
    return levels;
  }

  // Whether a member has the skills of the rung its hull stands for: the
  // fit's own when it has them (a plan's skills gate moving up, not flying a
  // ship held). A member whose skills are not known is not refused.
  function canFly(member, rung) {
    const levels = skillLevels(member);
    if (!levels) return true;
    const needs = flightRequirements(rung);
    return needs.every((requirement) => (levels.get(requirement.typeID) || 0) >= requirement.level);
  }

  function ladderProgress(member) {
    const levels = skillLevels(member) || new Map();
    for (const rung of ladders.getLadder(member.careerRole, member.corporationID)) {
      let need = 0;
      let have = 0;
      for (const requirement of rung.requirements || []) {
        need += requirement.level;
        have += Math.min(levels.get(requirement.typeID) || 0, requirement.level);
      }
      if (have < need) return need > 0 ? Math.round((have / need) * 1000) / 1000 : 1;
    }
    return 1;
  }

  // Pulls every eligible member: their idle windows end now, pro rata.
  function pullEligible(op, nowMs, only = null, checked = null, deferBegin = false) {
    const { accepted, refused, offline } = checked || eligibility(op, nowMs, only);
    const attendees = { ...op.attendees };
    const taken = [];
    for (const candidate of accepted) {
      // the claim is the first thing that happens; a member that
      // got other work since the check stays out.
      const held = holdMember(op.corporationID, op.opID, candidate.characterID);
      if (held.success === false) {
        const reason = held.holder ? `busy: ${held.holder.label || held.holder.kind}` : `ledger not written (${held.errorMsg || "unknown"})`;
        refused.push({ characterID: candidate.characterID, name: candidate.name, reason });
        continue;
      }
      // Pt2 E: stage the Tackle / Scout ladder ship as the member's active hull (the op identity is the active hull).
      if (candidate.stagedFromHullID && typeof members.setActiveHull === "function") {
        const set = members.setActiveHull(candidate.characterID, candidate.hull.hullID);
        if (!set || set.success !== true) {
          unholdMember(op.corporationID, op.opID, candidate.characterID);
          refused.push({ characterID: candidate.characterID, name: candidate.name, reason: `its ${candidate.fleetRole} ship could not be staged` });
          continue;
        }
      }
      taken.push(candidate);
      const prior = attendees[candidate.characterID];
      const next = attendeeFrom(candidate, op, nowMs);
      if (op.payoutTermsVersion === 2 && prior?.state === "left") {
        next.priorOrdersMs = timeUnderOrders(prior);
        next.priorRepairCents = pilotRepairCents(prior);
      }
      attendees[candidate.characterID] = next;
      if (simulation && !deferBegin && !strictCareerAdmission) {
        const begun = simulation.beginOp(candidate.characterID, op.opID, nowMs);
        if (!begun || begun.success !== true) {
          if (log) log.warn(`[PlayerCorpOps] ${op.opID} idle cut failed for ${candidate.characterID}: ${begun && begun.errorMsg}`);
        }
      }
    }
    return { attendees, accepted: taken, refused, offline };
  }

  // Pt2 E: back to the active hull the member had before a Tackle / Scout ship was staged. Only if the staged hull is
  // still the active one (a courier or another job that moved it since keeps its choice); a lost hull changes nothing.
  function restoreStagedHull(characterID, previousHullID, stagedHullID) {
    if (!previousHullID || !stagedHullID || typeof members.setActiveHull !== "function") return;
    try { members.setActiveHull(characterID, previousHullID, stagedHullID); } catch (error) {
      if (log) log.warn(`[PlayerCorpOps] staged hull restore failed for ${characterID}: ${error.message}`);
    }
  }

  // the op was not saved after a pull: the holds it took go again.
  function unpull(op, pulled) {
    const pending = [];
    for (const candidate of pulled.accepted) {
      restoreStagedHull(candidate.characterID, candidate.stagedFromHullID, candidate.hull && candidate.hull.hullID);
      const released = unholdMember(op.corporationID, op.opID, candidate.characterID);
      if (!released || released.success !== true) pending.push(candidate.characterID);
    }
    return pending;
  }

  // ---- the squad against its site (issue 516) ----

  // An eligibility candidate as the combat rules read an attendee.
  function strengthEntry(candidate) {
    return {
      characterID: candidate.characterID,
      fleetRole: candidate.fleetRole,
      hullClass: hullClassOf(toPositiveInt(candidate.hull && candidate.hull.typeID, 0)) || null,
      progress: ladderProgress(candidate.member),
    };
  }

  // squad: the candidates already read by strengthEntry (once per call: each
  // reads the member's skills).
  function squadCheck(squad, target) {
    return combatRules.strengthCheck({ attendees: squad, target });
  }

  function describeCheck(check) {
    const needs = Math.round(check.site * combatRules.MIN_STRENGTH_RATIO * 10) / 10;
    return `squad strength ${check.squad}, site ${check.site}, needs ${needs}`;
  }

  // Whether a fleet op's site is within the squad about to be called:
  // { op } to call (its target perhaps changed), or { refused, text, check }.
  // A target the CEO did not name is changed for the strongest site in the
  // system the squad can take; a named one, or none that fits, refuses the
  // call. Holds, unrated sites and a call nobody answers yet are not checked.
  function fitTarget(op, accepted, nowMs, allowEmpty = true) {
    if (op.type !== "fleet" || !op.target || op.target.kind === "hold" || (allowEmpty && accepted.length === 0)) return { op };
    const squad = accepted.map(strengthEntry);
    const check = squadCheck(squad, op.target);
    if (check.enough) return { op };
    const name = op.target.name || "the target";
    if (op.target.autoPicked) {
      let best = null;
      for (const site of combatSites(op.staging.solarSystemID, op.corporationID) || []) {
        if (!site || !site.siteID || String(site.siteID) === String(op.target.siteID)) continue;
        // the kind the op was drafted for (a rat site, a pirate camp) stays.
        if (op.target.kind && site.kind !== op.target.kind) continue;
        const rated = squadCheck(squad, { kind: site.kind, difficulty: site.difficulty, strength: site.strength });
        if (!rated.rated || !rated.enough) continue;
        if (!best || rated.site > best.check.site) best = { site, check: rated };
      }
      const resolved = best ? resolveTarget(op.staging.solarSystemID, { siteID: best.site.siteID }, op.corporationID) : null;
      if (resolved && resolved.target) {
        const target = { ...resolved.target, autoPicked: true };
        const staging = { ...op.staging, siteID: target.siteID };
        const text = `Target changed: ${name} is too strong for the squad (${describeCheck(check)}); sent to ${target.name} instead`;
        return { op: { ...op, target, staging, events: event(op, text, nowMs) } };
      }
    }
    return {
      refused: true,
      check,
      text: `Not called: the squad is too weak for ${name} (${describeCheck(check)}). Bring bigger or better-trained hulls, or pick an easier site`,
    };
  }

  function callOp(request = {}) {
    const found = editable(request, ["draft", "scheduled"]);
    if (found.error) return found.error;
    return callNow(found.row, found.op, now());
  }

  // Item 87 lane C (A1): take the sim's op hold for each accepted member. The simulation already cuts at the
  // current window's end when one is pending; read the real cut back so the rally flight is sent at the task's
  // end, not at call time. A failed cut leaves the pre-rally time the window estimate gave.
  function takeAcceptedHolds(row, op, accepted, nowMs) {
    let adjusted = null;
    for (const candidate of accepted) {
      const begun = simulation.beginOp(candidate.characterID, op.opID, nowMs);
      if (!begun || begun.success !== true) {
        if (log) log.warn(`[PlayerCorpOps] ${op.opID} idle cut failed for ${candidate.characterID}: ${begun && begun.errorMsg}`);
        continue;
      }
      const cutAtMs = Number(begun.data && begun.data.cutAtMs);
      const attendee = op.attendees[candidate.characterID];
      if (flightDraftActive() && attendee && Number.isFinite(cutAtMs) && cutAtMs > Number(attendee.rallyAtMs)) {
        adjusted = adjusted || { ...op.attendees };
        adjusted[candidate.characterID] = { ...attendee, rallyAtMs: cutAtMs, arrivesAtMs: cutAtMs };
      }
    }
    if (!adjusted) return { op };
    const resaved = saveOp(row, { ...op, attendees: adjusted });
    if (resaved.success) return { op: resaved.data && resaved.data.op ? resaved.data.op : { ...op, attendees: adjusted } };
    if (log) log.warn(`[PlayerCorpOps] ${op.opID} rally hold time not saved: ${resaved.errorMsg}`);
    return { op };
  }

  function callNow(row, foundOp, nowMs) {
    // A draft or scheduled op saved by the build before the wait change: its
    // saved miner order was never given, so it waits like a new op (a called
    // op never reaches this path and keeps its order).
    const opArgIn = withoutLegacyMineOrder(foundOp);
    if (!opsEnabled()) {
      // A scheduled op that comes due (or a call) with Operations off: nobody is pulled; a scheduled op goes back to
      // draft with a line saying why, so it does not start the moment the switch is turned on again.
      if (opArgIn.status === "scheduled") {
        const saved = saveOp(row, { ...opArgIn, status: "draft", scheduledForMs: null,
          events: event(opArgIn, "Not called: Operations are turned off", nowMs) });
        if (!saved.success) {
          if (Number(opArgIn.scheduledForMs) <= nowMs) {
            queue.schedule(opArgIn.opID, nowMs + RETRY_MS, null);
            armTimer();
          }
          return saved;
        }
      }
      return refusal("PLAYER_CORP_OPS_OFF");
    }
    if (profitShareRequired(opArgIn)) {
      if (opArgIn.status === "scheduled") {
        const saved = saveOp(row, { ...opArgIn, status: "draft", scheduledForMs: null,
          events: event(opArgIn, "Not called: pilot profit share is unset", nowMs) });
        if (!saved.success) {
          if (Number(opArgIn.scheduledForMs) <= nowMs) {
            queue.schedule(opArgIn.opID, nowMs + RETRY_MS, null);
            armTimer();
          }
          return saved;
        }
      }
      return missingProfitShare();
    }
    const checked = eligibility(opArgIn, nowMs);
    if (checked.accepted.length === 0 && checked.offline.length === 0 && checked.refused.length > 0) {
      // Members were checked and every one refused, and nobody is only offline:
      // a call would leave the op "rallying" with no ship in it, for ever. It
      // stays draft and says why (a scheduled one is not tried again in a loop,
      // as a too-weak fleet op). A corp with no members at all keeps the
      // pre-existing empty-rally behavior (playerCorpFightOpClaimBoundaries).
      const text = `Not called: nobody could come (${refusalSummary(checked.refused)})`;
      const kept = { ...opArgIn, status: "draft", scheduledForMs: null, events: event(opArgIn, text, nowMs) };
      const saved = saveOp(row, kept);
      if (log) log.info(`[PlayerCorpOps] ${kept.opID} not called: nobody eligible (${checked.refused.length} refused)`);
      return refusal("PLAYER_CORP_OP_NOBODY_ELIGIBLE", {
        op: cloneValue(saved.success ? kept : opArgIn),
        message: text,
        refused: refusedList(checked.refused, checked.offline),
      });
    }
    const fit = fitTarget(opArgIn, checked.accepted, nowMs);
    if (fit.refused) {
      // Nobody is pulled. The op keeps its target and goes back to draft
      // (a scheduled one is not called again in a loop); its log says why.
      const kept = { ...opArgIn, status: "draft", scheduledForMs: null, events: event(opArgIn, fit.text, nowMs) };
      const keptSaved = saveOp(row, kept);
      if (log) log.info(`[PlayerCorpOps] ${kept.opID} not called: ${fit.text}`);
      return refusal("PLAYER_CORP_OP_TOO_WEAK", {
        op: cloneValue(keptSaved.success ? kept : opArgIn),
        message: fit.text,
        strength: fit.check,
      });
    }
    // Claims can fail after eligibility. Recheck the actual group before any
    // idle window is cut, and keep the existing automatic-site policy.
    const pulled = pullEligible(fit.op, nowMs, null, checked, true);
    const actual = fitTarget(fit.op, pulled.accepted, nowMs, checked.accepted.length === 0);
    if (actual.refused) {
      const claimReleasePending = unpull(fit.op, pulled);
      const kept = { ...opArgIn, status: "draft", scheduledForMs: null, events: event(opArgIn, actual.text, nowMs) };
      const saved = saveOp(row, kept);
      return refusal("PLAYER_CORP_OP_TOO_WEAK", {
        op: cloneValue(saved.success ? kept : opArgIn), message: actual.text, strength: actual.check,
        ...(claimReleasePending.length ? { claimReleasePending } : {}),
      });
    }
    const opArg = actual.op;
    // A post-claim automatic target change is in the same system, but the
    // attendees' outbound trip must name the final site's actual identity.
    if (opArg.target?.siteID !== fit.op.target?.siteID) {
      pulled.attendees = { ...opArg.attendees };
      for (const candidate of pulled.accepted) pulled.attendees[candidate.characterID] = attendeeFrom(candidate, opArg, nowMs);
    }
    let op = {
      ...opArg,
      status: "rallying",
      calledAtMs: nowMs,
      attendees: pulled.attendees,
      ...awaitField(pulled.offline),
      refusedAtCall: refusedList(pulled.refused, pulled.offline, 40),
      refusedCallTotal: pulled.refused.length + (pulled.offline.length ? 1 : 0),
      events: event(opArg, `Called: ${pulled.accepted.length} member(s) answered`, nowMs),
    };
    const saved = saveOp(row, op);
    if (!saved.success) {
      const claimReleasePending = unpull(op, pulled);
      return claimReleasePending.length ? { ...saved, data: { ...(saved.data || {}), claimReleasePending } } : saved;
    }
    // Only the accepted saved call may cut idle work. Refusal/save failure
    // above leaves both real simulation rows and their clocks untouched.
    breakWingsForOp(op, pulled.accepted, nowMs);
    if (strictCareerAdmission) acknowledgeCareerAdmission(op, nowMs);
    else if (simulation) {
      const held = takeAcceptedHolds(row, op, pulled.accepted, nowMs);
      op = held.op;
    }
    for (const candidate of pulled.accepted) members.publishMember && members.publishMember(candidate.characterID);
    notifySquads("onCalled", op);
    if (log) log.info(`[PlayerCorpOps] ${op.opID} called: ${pulled.accepted.length} attending, ${pulled.refused.length} not eligible`);
    return { success: true, data: { op: projectCareerAdmission(findOp(op.corporationID, op.opID).op || op), attending: pulled.accepted.length, refused: refusedList(pulled.refused, pulled.offline) } };
  }

  // A member who became eligible while the op runs joins it (docked again,
  // or a new hull). The CEO asks for it: no member is pulled behind its back.
  function reinforce(request = {}) {
    if (!opsEnabled()) return refusal("PLAYER_CORP_OPS_OFF");
    const found = editable(request, ["rallying", "running"]);
    if (found.error) return found.error;
    if (recallPendingOf(found.op, now())) return refusal("PLAYER_CORP_OP_RECALL_PENDING");
    const nowMs = now();
    const pulled = pullEligible(found.op, nowMs);
    let op = {
      ...found.op,
      attendees: pulled.attendees,
      ...awaitField(pulled.offline),
      events: event(found.op, `Reinforced: ${pulled.accepted.length} more`, nowMs),
    };
    const saved = saveOp(found.row, op);
    if (!saved.success) {
      unpull(op, pulled);
      return saved;
    }
    breakWingsForOp(op, pulled.accepted, nowMs);
    if (strictCareerAdmission) acknowledgeCareerAdmission(op, nowMs);
    else if (simulation && pulled.accepted.length > 0) op = takeAcceptedHolds(saved.data && saved.data.row ? saved.data.row : found.row, op, pulled.accepted, nowMs).op;
    if (pulled.accepted.length > 0) notifySquads("onCalled", findOp(op.corporationID, op.opID).op || op);
    return { success: true, data: { op: projectCareerAdmission(findOp(op.corporationID, op.opID).op || op), attending: pulled.accepted.length, refused: refusedList(pulled.refused, pulled.offline) } };
  }

  // The player moves a member into another slot (fleet role) on the op.
  function setFleetRole(request = {}) {
    const found = editable(request, ["draft", "scheduled", "rallying", "running"]);
    if (found.error) return found.error;
    const fleetRole = String(request.fleetRole || "").toLowerCase();
    if (!FLEET_ROLES.includes(fleetRole)) return refusal("PLAYER_CORP_OP_ROLE_INVALID");
    const slot = slotFor(found.op.type, fleetRole);
    if (!slot) return refusal("PLAYER_CORP_OP_ROLE_INVALID");
    const characterID = toPositiveInt(request.characterID, 0);
    if (!members.isMember(found.op.corporationID, characterID)) return refusal("PLAYER_CORP_MEMBER_NOT_FOUND");
    let op = { ...found.op, roleOverrides: { ...(found.op.roleOverrides || {}), [characterID]: fleetRole } };
    const attendee = op.attendees[characterID];
    if (attendee && attendee.state !== "left" && attendee.slot !== slot) {
      const used = Object.values(op.attendees).filter((entry) => entry.state !== "left" && entry.slot === slot).length;
      if (used >= (op.slots[slot] || 0)) return refusal("PLAYER_CORP_OP_SLOT_FULL");
      op = { ...op, attendees: { ...op.attendees, [characterID]: { ...attendee, fleetRole, slot, squadID: slot } } };
    } else if (attendee) {
      op = { ...op, attendees: { ...op.attendees, [characterID]: { ...attendee, fleetRole } } };
    }
    const saved = saveOp(found.row, op);
    if (!saved.success) return saved;
    notifySquads("onRoster", op);
    return { success: true, data: { op: cloneValue(op) } };
  }

  // the LU Corp window's pickers for a drafted op. What a fleet
  // op in a system can be sent to, the same list resolveTarget checks a named
  // site against.
  function targetsIn(systemID, corporationID = 0) {
    return (combatSites(toPositiveInt(systemID, 0), toPositiveInt(corporationID, 0)) || [])
      .filter((site) => site && site.siteID)
      .map((site) => ({
        siteID: String(site.siteID),
        kind: site.kind,
        name: String(site.name || site.siteID).slice(0, 60),
        difficulty: toPositiveInt(site.difficulty, 0) || null,
        strength: combatRules.siteStrength({ kind: site.kind, difficulty: site.difficulty, strength: site.strength }),
      }));
  }

  // a drafted (or scheduled) fleet op's target, chosen again as
  // `create` chooses it: { siteID } or { kind: rat_site|hostile_site|hold }.
  function setTarget(request = {}) {
    const found = editable(request, ["draft", "scheduled"]);
    if (found.error) return found.error;
    if (found.op.type !== "fleet") return refusal("PLAYER_CORP_OP_TYPE_INVALID");
    // unlike `create`, a retarget must name its target.
    const named = request.target || {};
    if (!named.siteID && !String(named.kind || "").trim()) return refusal("PLAYER_CORP_OP_TARGET_INVALID");
    const resolved = resolveTarget(found.op.staging.solarSystemID, request.target, found.op.corporationID);
    if (resolved.error) return resolved.error;
    const staging = { ...found.op.staging };
    delete staging.siteID;
    if (resolved.target.siteID) staging.siteID = resolved.target.siteID;
    const op = { ...found.op, target: resolved.target, staging, events: event(found.op, `Target: ${resolved.target.name}`) };
    // a hold op retargeted to hold keeps its own time limit; any other
    // retarget drops it, so it cannot come back stale (a new hold follows the
    // playerCorpHoldLimitMinutes setting).
    if (resolved.target.kind !== "hold" || !isHoldOp(found.op)) delete op.limitMinutes;
    const saved = saveOp(found.row, op);
    return saved.success ? { success: true, data: { op: cloneValue(op) } } : saved;
  }

  // a drafted (or scheduled) roam's route, planned again for a
  // number of systems from its first system, as `create` plans it.
  function setRoamLength(request = {}) {
    const found = editable(request, ["draft", "scheduled"]);
    if (found.error) return found.error;
    if (found.op.type !== "roam") return refusal("PLAYER_CORP_OP_TYPE_INVALID");
    // a whole number of systems, 1 to the longest route.
    const length = Number(request.roamLength);
    if (!Number.isInteger(length) || length < 1 || length > combatRules.MAX_ROUTE_SYSTEMS) return refusal("PLAYER_CORP_OP_ROUTE_INVALID");
    const planned = planRoamRoute({ roamLength: request.roamLength }, found.op.route.systemIDs[0]);
    if (planned.error) return planned.error;
    const op = { ...found.op, route: planned.route, events: event(found.op, `Route: ${planned.route.systemIDs.length} systems`) };
    const saved = saveOp(found.row, op);
    return saved.success ? { success: true, data: { op: cloneValue(op) } } : saved;
  }

  // ---- squad orders ----

  // order: { kind: mine|haul|escort|standby, beltID?, targetID? }. Saved on
  // the op so a squad that materializes later takes it up; applied at once to
  // live ships.
  // The recall is accepted but waits (live ore still being banked): { why, secondsLeft }, else null.
  function recallPendingOf(op, nowMs) {
    if (!op || !(op.returnAfterCondition || op.returnAfterCombatCredit)) return null;
    const retryAtMs = Number(op.returnAfterCondition && op.returnAfterCondition.retryAtMs) || 0;
    return { why: String((op.returnAfterCondition && op.returnAfterCondition.why) || op.returnAfterCombatCredit || "recall"),
      secondsLeft: Math.max(0, Math.round((retryAtMs - nowMs) / 1000)),
      // Item 26 r2: the flights are already ordered home; only the ore/credit settle is pending.
      headingHome: Object.values(op.attendees || {}).some((entry) => entry.state === "returning" || entry.state === "home") };
  }

  function orderSquad(request = {}) {
    const found = editable(request, ["rallying", "running"]);
    if (found.error) return found.error;
    // Item 19: a recall waiting for the ore to be banked is final: no new work meanwhile.
    if (recallPendingOf(found.op, now())) return refusal("PLAYER_CORP_OP_RECALL_PENDING");
    const careerBlocked = (String(request.order || "").toLowerCase() === "standby" && !request.beltID && !request.solarSystemID) ? null : careerActionBarrier(found);
    if (careerBlocked) {
      if (log) log.info(`[PlayerCorpOps] ${found.op.opID} squad ${request.squadID} ${request.order} refused: ${careerBlocked.errorMsg}`);
      return careerBlocked;
    }
    const squad = found.op.squads[String(request.squadID || "")];
    if (!squad) return refusal("PLAYER_CORP_OP_SQUAD_NOT_FOUND");
    const kind = String(request.order || "").toLowerCase();
    if (!(SQUAD_ORDERS_BY_TYPE[found.op.type] || SQUAD_ORDERS).includes(kind)) return refusal("PLAYER_CORP_OP_ORDER_INVALID");
    // A belt (in the staging system unless another is named) moves the op.
    let askedBeltID = toPositiveInt(request.beltID, 0);
    const askedSystemID = toPositiveInt(request.solarSystemID, 0);
    // The squad's Mine button sends no belt: use the belt the op already has, else say plainly to pick one (live 15 Dec).
    if (kind === "mine" && !askedBeltID && !askedSystemID && waitsForOrder(found.op) && !COMBAT_TYPES.has(found.op.type)) {
      askedBeltID = toPositiveInt(squad.order && squad.order.beltID, 0) || toPositiveInt(found.op.staging && found.op.staging.beltID, 0);
      if (!askedBeltID) {
        if (log) log.info(`[PlayerCorpOps] ${found.op.opID} squad ${squad.squadID} mine refused: PLAYER_CORP_OP_BELT_REQUIRED`);
        return refusal("PLAYER_CORP_OP_BELT_REQUIRED");
      }
    }
    if ((askedBeltID || askedSystemID) && COMBAT_TYPES.has(found.op.type)) return refusal("PLAYER_CORP_OP_ORDER_INVALID");
    const beltSystemID = askedSystemID || found.op.staging.solarSystemID;
    const askedSite = askedBeltID ? findMiningSite(beltSystemID, askedBeltID) : null;
    if ((askedSystemID && !askedBeltID) || (askedBeltID && !askedSite)) {
      return refusal("PLAYER_CORP_OP_STAGING_INVALID");
    }
    // Another system: within the op's jump range of where it was first sent from (the picker's own
    // reach), so a re-order cannot walk the op further away one hop at a time.
    if (askedSite && beltSystemID !== found.op.staging.solarSystemID &&
      !jumpsFrom(reachBaseOf(found.op), found.op.jumpRange).has(beltSystemID)) {
      return refusal("PLAYER_CORP_OP_OUT_OF_RANGE");
    }
    const nowMs = now();
    if (miningRecoveryPending(found.op, nowMs)) return refusal("PLAYER_CORP_MINING_CYCLE_PENDING");
    const wasWaiting = waitsForOrder(found.op);
    let base = found.op;
    let dispatched = false;
    if (askedBeltID) {
      // An ore anomaly's rocks go to the persisted mining table before anyone flies there
      // (the NPC picker's own step); a site that cannot be seeded is gone or taken.
      if (askedSite.kind === "anomaly" && oreAnomalies.seed(beltSystemID, askedSite.site) === false) {
        return refusal("PLAYER_CORP_OP_SITE_UNAVAILABLE");
      }
      const sent = sendToBelt(found.op, beltSystemID, askedBeltID, nowMs, askedSite.position || null);
      if (sent.error) return sent.error;
      if (sent.pending) {
        const saved = saveOp(found.row, sent.pending);
        return saved.success ? refusal("PLAYER_CORP_MINING_CYCLE_PENDING") : saved;
      }
      base = sent.op;
      dispatched = sent.dispatched;
    }
    const order = {
      kind,
      beltID: askedBeltID || (kind === "mine" ? squad.order && squad.order.beltID || base.staging.beltID : null),
      targetID: toPositiveInt(request.targetID, 0) || null,
      atMs: nowMs,
    };
    const op = {
      ...base,
      squads: { ...base.squads, [squad.squadID]: { ...squad, order } },
      // A new mine order re-arms the one-note 'site gone' report (a second 'gone' after a re-send is news).
      ...(kind === "mine" ? { siteGoneNotedID: 0 } : {}),
      // The first belt order starts the ore clock: time spent waiting for it
      // is not mined retroactively.
      ...(wasWaiting && order.kind === "mine" && order.beltID && base.status === "running"
        ? { chunkedThroughMs: nowMs }
        : {}),
      events: event(base, `${squad.label}: ${kind}${order.targetID ? ` rock ${order.targetID}` : ""}`),
    };
    let applied = null;
    if (squads && typeof squads.orderSquad === "function") {
      applied = squads.orderSquad(op, squad.squadID, order);
      if (applied && applied.success === false && applied.errorMsg !== "PLAYER_CORP_OP_NOT_LIVE") return applied;
    }
    const saved = saveOp(found.row, op);
    if (!saved.success) return saved;
    if (dispatched) notifySquads("onRoster", op);
    if (log) log.info(`[PlayerCorpOps] ${op.opID} squad ${squad.squadID} ${kind} accepted${order.beltID ? ` (belt ${order.beltID})` : ""}${dispatched ? ", pilots sent" : ""}`);
    return { success: true, data: { op: cloneValue(op), applied: applied && applied.success ? applied.data || true : null } };
  }

  // The name the picker shows for an ore anomaly: the site's own name. A site with no name of its own is
  // labelled "<Family> Site <number>" (or a bare number) by the dungeon service: that is an ID, not a name,
  // so the picker words the site by its ore instead ("Veldspar, Scordite ore anomaly").
  const ID_SITE_LABEL = /^\s*(?:(?:[\w'-]+\s+){0,3}site\s*#?\s*)?\d+\s*$/i;
  function anomalySiteName(site) {
    const anchor = (site && site.anchor) || {};
    const named = String(anchor.itemName || anchor.slimName || "").trim();
    if (named && !ID_SITE_LABEL.test(named)) return named;
    const ores = [];
    for (const rock of Array.isArray(site && site.rocks) ? site.rocks : []) {
      const name = typeName(toPositiveInt(rock && (rock.miningYieldTypeID ?? rock.oreTypeID), 0));
      if (name && !ores.includes(name)) ores.push(name);
      if (ores.length >= 3) break;
    }
    return ores.length ? `${ores.join(", ")} ore anomaly` : "Ore anomaly";
  }

  // The mining sites of one system: its belts, then its usable ore anomalies
  // ([{ id, name, kind: belt|anomaly, site? }]). An unreadable anomaly list is none.
  function miningSitesOf(systemID, prefetched = null) {
    const sites = (belts(systemID) || [])
      .map((belt) => ({
        id: toPositiveInt(belt && (belt.itemID ?? belt.beltID), 0),
        name: String((belt && (belt.itemName || belt.itemID)) || ""),
        kind: "belt",
      }))
      .filter((site) => site.id > 0);
    if (!oreAnomalies) return sites;
    let listed = [];
    if (Array.isArray(prefetched)) listed = prefetched;
    else {
      try {
        listed = oreAnomalies.list(systemID) || [];
      } catch (_error) {
        listed = [];
      }
    }
    for (const entry of Array.isArray(listed) ? listed : []) {
      const id = toPositiveInt(entry && entry.siteID, 0);
      if (!id || !entry.site) continue;
      const anchor = entry.site.anchor || {};
      sites.push({
        id, name: anomalySiteName(entry.site), kind: "anomaly", site: entry.site,
        ...(anchor.position ? { position: { x: Number(anchor.position.x) || 0, y: Number(anchor.position.y) || 0, z: Number(anchor.position.z) || 0 } } : {}),
      });
    }
    return sites;
  }

  function findMiningSite(systemID, siteID) {
    return miningSitesOf(systemID).find((site) => site.id === siteID) || null;
  }

  // What the window's picker offers a waiting mining op: the sites of its staging system, then of
  // the systems within the op's jump range, nearest first, at most MAX_SITE_PICKS.
  // Where the op was first sent from: the reach of its jump range is measured from there.
  function reachBaseOf(op) {
    return toPositiveInt(op.reachBaseID, 0) || toPositiveInt(op.staging.solarSystemID, 0);
  }

  // Item 18 B: a cap per system (not one global cap that nearer systems fill), and the CEO's own
  // system right after the staging one when it is within reach: the owner picks where he stands.
  const MAX_SITES_PER_SYSTEM = 8;
  const MAX_SITE_PICKS = 120;
  const SITE_PICK_TTL_MS = 30 * 1000;
  const sitePickCache = new Map();
  function reachableSites(op, ceoSystemID = 0) {
    const key = `${reachBaseOf(op)}:${op.jumpRange}:${toPositiveInt(ceoSystemID, 0)}`;
    const nowMs = now();
    const cached = sitePickCache.get(key);
    if (cached && nowMs >= cached.atMs && nowMs - cached.atMs < SITE_PICK_TTL_MS) return cached.picks;
    const picks = reachableSitesUncached(op, toPositiveInt(ceoSystemID, 0));
    if (sitePickCache.size >= 64) sitePickCache.clear();
    sitePickCache.set(key, { atMs: nowMs, picks });
    return picks;
  }
  function reachableSitesUncached(op, ceoSystemID) {
    const staging = toPositiveInt(op.staging.solarSystemID, 0);
    const reach = [...jumpsFrom(reachBaseOf(op), op.jumpRange)]
      .sort((left, right) => left[1] - right[1] || left[0] - right[0]);
    const rank = (systemID) => (systemID === staging ? 0 : systemID === ceoSystemID ? 1 : 2);
    // Stable: staging first, then the CEO's system, then nearest first as before.
    reach.sort((left, right) => rank(left[0]) - rank(right[0]));
    const picks = [];
    for (const [systemID, jumps] of reach) {
      // Never cap the staging system nor the CEO's: the owner picks where he stands. Elsewhere only belts
      // are capped (a 9-belt system must still offer its ore anomaly), and the global cap spares both.
      const own = systemID === staging || systemID === ceoSystemID;
      let belts = 0;
      for (const site of miningSitesOf(systemID)) {
        if (!own && site.kind === "belt" && ++belts > MAX_SITES_PER_SYSTEM) continue;
        if (!own && picks.length >= MAX_SITE_PICKS) break;
        picks.push({ id: site.id, name: site.name, kind: site.kind, systemID, systemName: systemName(systemID), jumps });
      }
    }
    return picks;
  }

  // Points a mining op at a belt. Members waiting docked undock and fly
  // there from home; an op out in another system flies across the gates;
  // one already in that system only changes belt, and the squads adapter
  // moves its hulls. { op, dispatched } or { error }.
  function sendToBelt(opArg, systemID, beltID, nowMs, sitePosition = null) {
    const op = settleRunning(opArg, nowMs);
    if (op.pendingMiningChunk) return { pending: op };
    const from = op.staging.solarSystemID;
    const paths = new Map();
    const pathBetween = (fromID, toID, range) => {
      const key = `${fromID}:${toID}`;
      if (!paths.has(key)) paths.set(key, fromID === toID ? [fromID] : gatePath(fromID, toID, range));
      return paths.get(key);
    };
    const jumpsBetween = (fromID, toID, range) => {
      const path = pathBetween(fromID, toID, range);
      return path.length > 0 ? path.length - 1 : null;
    };
    const attendees = { ...op.attendees };
    let dispatched = false;
    for (const [id, attendee] of Object.entries(attendees)) {
      const homeID = toPositiveInt(attendee.homeSystemID, 0);
      if (attendee.flightRally) {
        // Item 87 lane C: the go order is a real flight to the belt anchor, never a clock-made leg.
        if (!["docked", "staged", "travelling"].includes(attendee.state) || !beltID) continue;
        // An ore anomaly's beacon is in no static scene and an empty scene is disposed: the flight carries the
        // site's position (capsuleerDestination, as the NPC expeditions carry theirs) so the anchor resolves.
        const destination = { systemID, anchorID: beltID, ...(sitePosition ? { position: sitePosition } : {}) };
        const moved = { ...attendee, rallyDestination: destination, rallyAtMs: Number(attendee.rallyAtMs) || nowMs };
        if (attendee.rallyIssuedAtMs) {
          const issued = issueFlightRally({ ...op, staging: { ...op.staging, solarSystemID: systemID } }, moved, nowMs, destination);
          // rallyIssuedAtMs restarts: the late limit of this flight counts from the order (as in moveOp).
          attendees[id] = issued.ok
            ? { ...moved, state: "travelling", rallyIssuedAtMs: nowMs, etaAtMs: issued.etaAtMs, arrivesAtMs: issued.etaAtMs, flightOpID: op.opID }
            : refusedDivert(moved, issued, nowMs);
        } else {
          attendees[id] = { ...moved, state: "travelling", arrivesAtMs: moved.rallyAtMs };
        }
        dispatched = true;
        continue;
      }
      if (attendee.state === "docked") {
        const jumps = jumpsBetween(homeID, systemID, MAX_JUMP_RANGE);
        if (jumps === null) return { error: refusal("PLAYER_CORP_OP_OUT_OF_RANGE") };
        attendees[id] = {
          ...attendee,
          state: "travelling",
          arrivesAtMs: nowMs + travelMs(jumps),
          jumps,
          trip: outboundTrip(nowMs, pathBetween(homeID, systemID, MAX_JUMP_RANGE), { itemID: attendee.homeStationID }, beltID, true),
        };
        dispatched = true;
      } else if (systemID !== from && (attendee.state === "staged" || attendee.state === "travelling")) {
        const legJumps = jumpsBetween(from, systemID, MAX_JUMP_RANGE);
        if (legJumps === null) return { error: refusal("PLAYER_CORP_OP_OUT_OF_RANGE") };
        const leaveAtMs = attendee.state === "travelling" ? Math.max(nowMs, Number(attendee.arrivesAtMs) || nowMs) : nowMs;
        const back = jumpsBetween(systemID, homeID, MAX_JUMP_RANGE * 2);
        attendees[id] = {
          ...attendee,
          state: "travelling",
          arrivesAtMs: leaveAtMs + legJumps * JUMP_MS + WARP_MS,
          jumps: back === null ? attendee.jumps + legJumps : back,
          trip: outboundTrip(leaveAtMs, pathBetween(from, systemID, MAX_JUMP_RANGE),
            op.staging.beltID ? { itemID: op.staging.beltID } : null, beltID, false),
        };
        dispatched = true;
      }
    }
    const miner = op.squads && op.squads.miner;
    const squadsNext = miner && miner.order && miner.order.kind === "mine"
      ? { ...op.squads, miner: { ...miner, order: { ...miner.order, beltID, targetID: null } } }
      : op.squads;
    const text = systemID === from && !dispatched ? null : `Sent to ${systemName(systemID)}`;
    return {
      dispatched,
      op: {
        ...op,
        reachBaseID: reachBaseOf(op),
        attendees,
        staging: { ...op.staging, solarSystemID: systemID, beltID },
        squads: squadsNext,
        ...(text ? { events: event(op, text, nowMs) } : {}),
      },
    };
  }

  // Per-ship orders on live hulls go straight to the adapter.
  function shipOrder(request = {}) {
    const found = editable(request, ["rallying", "running"]);
    if (found.error) return found.error;
    const careerBlocked = ["stop", "hold", "retreat"].includes(String(request.order || "").toLowerCase()) ? null : careerActionBarrier(found);
    if (careerBlocked) return careerBlocked;
    if (!squads || typeof squads.shipOrder !== "function") return refusal("PLAYER_CORP_OP_NOT_LIVE");
    return squads.shipOrder(found.op, request);
  }

  // ---- the player's fleet control (Phase 10) ----

  // Fleet-wide calls (primary, secondary, clear) on live hulls, and the
  // formation, which is kept on the op so the fleet forms that way whenever
  // it comes on grid.
  function fleetOrder(request = {}) {
    const found = editable(request, ["draft", "scheduled", "rallying", "running"]);
    if (found.error) return found.error;
    const careerBlocked = String(request.order || "").toLowerCase() === "clear" ? null : careerActionBarrier(found);
    if (careerBlocked) return careerBlocked;
    if (!COMBAT_TYPES.has(found.op.type)) return refusal("PLAYER_CORP_OP_TYPE_INVALID");
    const kind = String(request.order || "").toLowerCase();
    if (kind === "formation") {
      const formation = String(request.formation || "").toLowerCase();
      if (!FORMATIONS.includes(formation)) return refusal("PLAYER_CORP_OP_FORMATION_INVALID");
      const op = { ...found.op, formation, events: event(found.op, `Formation: ${formation}`) };
      const saved = saveOp(found.row, op);
      if (!saved.success) return saved;
      const applied = squads && typeof squads.fleetOrder === "function"
        ? squads.fleetOrder(op, { order: "formation", formation })
        : null;
      return { success: true, data: { op: cloneValue(op), applied: applied && applied.success ? applied.data : null } };
    }
    if (!["rallying", "running"].includes(found.op.status)) return refusal("PLAYER_CORP_OP_WRONG_STATUS", { status: found.op.status });
    if (!squads || typeof squads.fleetOrder !== "function") return refusal("PLAYER_CORP_OP_NOT_LIVE");
    return squads.fleetOrder(found.op, { order: kind, targetID: toPositiveInt(request.targetID, 0) });
  }

  function attendeesOf(op, characterIDs) {
    const wanted = [...new Set((Array.isArray(characterIDs) ? characterIDs : []).map((id) => toPositiveInt(id, 0)).filter(Boolean))];
    return wanted.map((characterID) => op.attendees[characterID]).filter(Boolean);
  }

  // Members leave the op and fly home, from wherever they are: off grid at
  // once, live hulls after warping out. The op goes on without them, and
  // recalls itself once nobody is left on it.
  function sendHome(request = {}) {
    const found = editable(request, ["rallying", "running"]);
    if (found.error) return found.error;
    return sendHomeOf(found, request.characterIDs, {});
  }

  // the op itself sends a member home from grid (an escaped hull
  // that cannot fight on, or has no fleet to go back to): the CEO's send-home
  // path without the CEO check. damaged: it left the fight damaged (the
  // report says so).
  function sendHomeFromGrid(corporationID, opID, characterIDs, options = {}) {
    const { row, op } = findOp(corporationID, opID);
    if (!op) return refusal("PLAYER_CORP_OP_NOT_FOUND");
    if (!["rallying", "running"].includes(op.status)) return refusal("PLAYER_CORP_OP_WRONG_STATUS", { status: op.status });
    return sendHomeOf({ row, op }, characterIDs, { damaged: options.damaged === true });
  }

  function sendHomeOf(found, characterIDs, { damaged = false, reason = null }) { // split out of sendHome; reason: the event's lead words
    if (pendingLiveLossOf(found.op)) return refusal("PLAYER_CORP_LIVE_LOSS_PENDING");
    const ids = Array.isArray(characterIDs) ? characterIDs : [];
    if (ids.length === 0 || ids.length > MAX_MEMBERS_PER_ORDER) return refusal("PLAYER_CORP_OP_MEMBERS_REQUIRED");
    const nowMs = now();
    if (miningRecoveryPending(found.op, nowMs)) return refusal("PLAYER_CORP_MINING_CYCLE_PENDING");
    let op = settleRunning(found.op, nowMs);
    if (op.pendingMiningChunk) {
      const saved = saveOp(found.row, op);
      return saved.success ? refusal("PLAYER_CORP_MINING_CYCLE_PENDING") : saved;
    }
    const onOp = (attendee) => ["travelling", "staged", "docked"].includes(attendee.state);
    const leaving = attendeesOf(op, ids).filter(onOp);
    if (leaving.length === 0) return refusal("PLAYER_CORP_OP_MEMBER_NOT_ON_OP");
    if (squads && typeof squads.leave === "function") {
      const left = squads.leave(op, leaving.map((attendee) => attendee.characterID));
      if (left && left.success === false) return left;
    }
    const at = currentSystemOf(op);
    const attendees = { ...op.attendees };
    for (const attendee of leaving) {
      let back;
      let trip = null;
      if (attendee.flightRally) {
        // Item 87 lane C: the flight takes the member off the op; the release retries in advanceOp, then home.
        attendees[attendee.characterID] = { ...attendee, state: "returning", returnArrivesAtMs: nowMs,
          flightReleasePending: true, sentHomeAtMs: nowMs, trip: null,
          ...(damaged ? { leftDamaged: true } : {}) };
        continue;
      }
      if (attendee.state === "docked") {
        back = 0;
      } else if (attendee.state === "travelling") {
        back = Math.max(0, travelMs(attendee.jumps) - Math.max(0, attendee.arrivesAtMs - nowMs));
      } else {
        const path = at === op.staging.solarSystemID && op.type !== "roam"
          ? null
          : gatePath(at, attendee.homeSystemID, MAX_JUMP_RANGE + combatRules.MAX_ROUTE_SYSTEMS);
        back = travelMs(path && path.length > 0 ? path.length - 1 : attendee.jumps);
        trip = homeTrip(nowMs, path && path.length > 0 ? path : gatePath(at, attendee.homeSystemID, Math.max(1, attendee.jumps)),
          at === op.staging.solarSystemID ? op.staging.beltID : 0, attendee.homeStationID);
      }
      attendees[attendee.characterID] = {
        ...attendee,
        state: "returning",
        returnArrivesAtMs: nowMs + back,
        sentHomeAtMs: nowMs,
        trip,
        ...(damaged ? { leftDamaged: true } : {}),
      };
    }
    const names = leaving.map((attendee) => attendee.name).slice(0, 3).join(", ") + (leaving.length > 3 ? ` and ${leaving.length - 3} more` : "");
    // a hull the pilot brain judged unfit to fight on.
    const text = damaged ? leaving.map((attendee) => damagedLine(attendee.name)).join("; ") : `${reason || "Sent home"}: ${names}`;
    op = { ...op, attendees, events: event(op, text, nowMs) };
    const nobodyLeft = !Object.values(attendees).some(onOp);
    if (nobodyLeft) return startReturn(found.row, op, nowMs, "Everyone sent home");
    const saved = saveOp(found.row, op);
    if (!saved.success) return saved;
    notifySquads("onRoster", op);
    return { success: true, data: { op: cloneValue(op), sent: leaving.length } };
  }

  // Members move into another squad of the op: its orders are theirs now.
  function joinSquad(request = {}) {
    if (!opsEnabled()) return refusal("PLAYER_CORP_OPS_OFF");
    const found = editable(request, ["draft", "scheduled", "rallying", "running"]);
    if (found.error) return found.error;
    const squad = found.op.squads[String(request.squadID || "")];
    if (!squad) return refusal("PLAYER_CORP_OP_SQUAD_NOT_FOUND");
    const ids = Array.isArray(request.characterIDs) ? request.characterIDs : [];
    if (ids.length === 0 || ids.length > MAX_MEMBERS_PER_ORDER) return refusal("PLAYER_CORP_OP_MEMBERS_REQUIRED");
    const moving = attendeesOf(found.op, ids).filter((attendee) => !["left", "lost", "home", "returning"].includes(attendee.state));
    if (moving.length === 0) return refusal("PLAYER_CORP_OP_MEMBER_NOT_ON_OP");
    const attendees = { ...found.op.attendees };
    for (const attendee of moving) attendees[attendee.characterID] = { ...attendee, squadID: squad.squadID };
    const op = {
      ...found.op,
      attendees,
      events: event(found.op, `${moving.length === 1 ? moving[0].name : `${moving.length} members`} joined ${squad.label}`),
    };
    const saved = saveOp(found.row, op);
    if (!saved.success) return saved;
    notifySquads("onRoster", op);
    return { success: true, data: { op: cloneValue(op), moved: moving.length } };
  }

  // A fleet op moves to hold another system: everyone on it flies there.
  function moveOp(request = {}) {
    if (!opsEnabled()) return refusal("PLAYER_CORP_OPS_OFF");
    const found = editable(request, ["rallying", "running"]);
    if (found.error) return found.error;
    if (recallPendingOf(found.op, now())) return refusal("PLAYER_CORP_OP_RECALL_PENDING");
    const careerBlocked = careerActionBarrier(found);
    if (careerBlocked) return careerBlocked;
    if (found.op.type !== "fleet") return refusal("PLAYER_CORP_OP_TYPE_INVALID");
    const to = toPositiveInt(request.solarSystemID, 0);
    if (!to || !systemExists(to)) return refusal("PLAYER_CORP_OP_STAGING_INVALID");
    if (found.op.pendingLiveCombat || found.op.returnAfterCombatCredit || pendingLiveLossOf(found.op)) return refusal("PLAYER_CORP_LIVE_CAPTURE_PENDING");
    const nowMs = now();
    let op = settleRunning(found.op, nowMs);
    if (op.ammoRetryAtMs) {
      const saved = saveOp(found.row, op);
      return saved.success ? refusal("PLAYER_CORP_AMMO_PENDING") : saved;
    }
    // Past a hold op's time limit (or otherwise over) the op is ending, not moving.
    if (op.endWhy) return refusal("PLAYER_CORP_OP_WRONG_STATUS");
    const from = op.staging.solarSystemID;
    if (to === from) return refusal("PLAYER_CORP_OP_ALREADY_THERE");
    const path = gatePath(from, to, MAX_JUMP_RANGE);
    if (path.length === 0) return refusal("PLAYER_CORP_OP_OUT_OF_RANGE");
    const legMs = (path.length - 1) * JUMP_MS + WARP_MS;
    const homeJumps = new Map();
    const jumpsHome = (attendee) => {
      const homeID = toPositiveInt(attendee.homeSystemID, 0);
      if (!homeJumps.has(homeID)) {
        const back = gatePath(to, homeID, MAX_JUMP_RANGE * 2);
        homeJumps.set(homeID, back.length > 0 ? back.length - 1 : attendee.jumps + path.length - 1);
      }
      return homeJumps.get(homeID);
    };
    const attendees = { ...op.attendees };
    // Item 87 lane C: the flight rallies at the NEW system's station anchor (deps stagingStationOf takes the op).
    const movedStaging = { ...op, staging: { ...op.staging, solarSystemID: to, beltID: null } };
    const newRally = rallyDestination(movedStaging);
    for (const [id, attendee] of Object.entries(attendees)) {
      if (attendee.state !== "staged" && attendee.state !== "travelling") continue;
      if (attendee.flightRally) {
        if (!newRally) continue;
        const moved = { ...attendee, rallyDestination: newRally };
        if (attendee.rallyIssuedAtMs) {
          const issued = issueFlightRally(movedStaging, moved, nowMs, newRally);
          // rallyIssuedAtMs restarts: the late limit of this flight counts from the move, not from the first rally.
          attendees[id] = issued.ok
            ? { ...moved, state: "travelling", rallyIssuedAtMs: nowMs, etaAtMs: issued.etaAtMs, arrivesAtMs: issued.etaAtMs, flightOpID: op.opID }
            : refusedDivert(moved, issued, nowMs);
        } else {
          attendees[id] = moved;
        }
        continue;
      }
      const leaveAtMs = attendee.state === "travelling" ? Math.max(nowMs, attendee.arrivesAtMs) : nowMs;
      attendees[id] = {
        ...attendee,
        state: "travelling",
        arrivesAtMs: leaveAtMs + legMs,
        jumps: jumpsHome(attendee),
        trip: outboundTrip(leaveAtMs, path, null, null, false),
      };
    }
    // The fleet's ground was the old system; the new one is held.
    const resolved = resolveTarget(to, { kind: "hold" });
    const wasHold = isHoldOp(op);
    op = {
      ...op,
      attendees,
      staging: { ...op.staging, solarSystemID: to, beltID: null },
      target: resolved.target,
      events: event(op, `Moving to ${systemName(to)} (${path.length - 1} jumps)`, nowMs),
    };
    // a site op becomes a hold op now: the setting's limit, counted
    // from this moment. A hold op moved again keeps its limit and its clock.
    if (!wasHold) {
      delete op.limitMinutes;
      if (op.status === "running" && holdLimitMinutes(op)) op.holdSinceMs = nowMs;
    }
    const saved = saveOp(found.row, op);
    if (!saved.success) return saved;
    notifySquads("onRoster", op);
    return { success: true, data: { op: cloneValue(op), jumps: path.length - 1 } };
  }

  // ---- recall and close ----

  // P8: the ordered ore site expired (anomaly despawned, mined out, rats): the squad moves to the nearest other
  // site of the SAME system (else a random one), through the CEO's own mine order (hulls stand down, ore delivered,
  // respawn there; ore stays exact); with no site left the op returns home and settles. { expired: false } when
  // the belt is not the op's current site or is still a live site. Retried by the squad poll until it is taken.
  let siteReadWarned = "";
  function siteExpired(request = {}) {
    const notExpired = { success: true, data: { expired: false } };
    const corporationID = toPositiveInt(request.corporationID, 0);
    const beltID = toPositiveInt(request.beltID, 0);
    const { op } = findOp(corporationID, request.opID);
    if (!op || op.type !== "mining" || op.idle || !beltID || !oreAnomalies || !["rallying", "running"].includes(op.status)) return notExpired;
    if ((minerGoBelt(op) || toPositiveInt(op.staging.beltID, 0)) !== beltID) return notExpired;
    const systemID = toPositiveInt(op.staging.solarSystemID, 0);
    // One strict read serves the expiry check and the new-site pool; unreadable = do nothing this poll (never "gone").
    let listed;
    try { listed = typeof oreAnomalies.listStrict === "function" ? oreAnomalies.listStrict(systemID) : oreAnomalies.list(systemID); } catch (_error) { listed = null; }
    if (!Array.isArray(listed)) {
      if (log && siteReadWarned !== `${op.opID}:${beltID}`) {
        siteReadWarned = `${op.opID}:${beltID}`;
        log.warn(`[PlayerCorpOps] ${op.opID} ore sites of ${systemID} unreadable: site ${beltID} kept this poll`);
      }
      return notExpired;
    }
    const sites = miningSitesOf(systemID, listed);
    if (sites.some((site) => site.id === beltID)) return notExpired;
    const corporation = getCorporationRecord(corporationID) || {};
    const asCEO = { corporationID, opID: op.opID, requestedByCharacterID: toPositiveInt(corporation.ceoID, 0) };
    const from = request.position && Number.isFinite(Number(request.position.x)) ? request.position : null;
    const distance = (site) => {
      if (!from || !site.position) return Infinity;
      return Math.hypot(site.position.x - from.x, site.position.y - from.y, site.position.z - from.z);
    };
    const rolled = createRandom ? createRandom(`site-expired:${op.opID}:${beltID}`) : Math.random;
    const pool = sites.filter((site) => site.id !== beltID);
    const nearest = pool.filter((site) => Number.isFinite(distance(site))).sort((a, b) => distance(a) - distance(b));
    const rest = pool.filter((site) => !Number.isFinite(distance(site)));
    // Random pick of the unpositioned ones: the rest, rotated by one draw.
    const turn = rest.length ? Math.floor((Number(rolled()) || 0) * rest.length) % rest.length : 0;
    const ordered = [...nearest, ...rest.slice(turn), ...rest.slice(0, turn)];
    for (const site of ordered.slice(0, 4)) {
      const result = orderSquad({ ...asCEO, squadID: "miner", order: "mine", beltID: site.id });
      if (result && result.success) {
        if (log) log.info(`[PlayerCorpOps] ${op.opID} ore site ${beltID} expired: squad moved to ${site.kind} ${site.id}`);
        return { success: true, data: { expired: true, movedTo: site.id } };
      }
      if (!result || result.errorMsg !== "PLAYER_CORP_OP_SITE_UNAVAILABLE") return { success: false, errorMsg: result && result.errorMsg || "PLAYER_CORP_OP_ORDER_FAILED" };
    }
    const returned = recall(asCEO);
    if (returned && returned.success) {
      if (log) log.info(`[PlayerCorpOps] ${op.opID} ore site ${beltID} expired: no other site in the system, returning home`);
      return { success: true, data: { expired: true, returning: true } };
    }
    return { success: false, errorMsg: returned && returned.errorMsg || "PLAYER_CORP_OP_RECALL_FAILED" };
  }

  function recall(request = {}) {
    const found = editable(request, ["rallying", "running"]);
    if (found.error) return found.error;
    return startReturn(found.row, found.op, now(), "Recalled");
  }

  function needsNativeRecallRecovery(op) {
    return op.type === "fleet" && !squads?.isLive?.(op) && deps.hasUnresolvedNativeRecallFlight?.(op);
  }

  // Item 26: one flight-rally attendee's order home (op-end release); movement never waits for settlement.
  function sendFlightHome(op, attendee, nowMs) {
    if (!attendee.flightRally || !["travelling", "staged", "docked"].includes(attendee.state)) return attendee;
    const released = releaseFlightFromOp(op, attendee, nowMs);
    return released.ok
      ? { ...attendee, state: "returning", returnArrivesAtMs: nowMs + (Number(released.homeEtaMs) || 0), returnFlightReleased: true,
        ...(released.homeEtaMs > 0 ? { returnFlightHome: true } : {}), trip: null }
      : { ...attendee, state: "returning", returnArrivesAtMs: nowMs + FLIGHT_RETRY_MS, trip: null, flightReleasePending: true };
  }

  // Item 26 r2: every pilot is ordered home now (real flights released, timer pilots start their trip). markFighters keeps
  // an ordered fighter in the settle's fighter set (settleFighter) until the pending chunk/credit has settled; the full
  // return clears the mark.
  function homeAttendees(op, nowMs, markFighters) {
    const attendees = {};
    // A roam's fleet flies home from where the route has got to.
    const roamAt = op.type === "roam" ? currentSystemOf(op) : 0;
    const jumpsHome = new Map();
    const homeJumps = (attendee) => {
      if (!roamAt || roamAt === op.staging.solarSystemID) return attendee.jumps;
      const homeID = toPositiveInt(attendee.homeSystemID, 0);
      if (!jumpsHome.has(homeID)) {
        const path = gatePath(roamAt, homeID, MAX_JUMP_RANGE + combatRules.MAX_ROUTE_SYSTEMS);
        jumpsHome.set(homeID, path.length > 0 ? path.length - 1 : attendee.jumps + op.route.index);
      }
      return jumpsHome.get(homeID);
    };
    const fromID = roamAt || op.staging.solarSystemID;
    const homeRoutes = new Map();
    const homeRoute = (attendee) => {
      const homeID = toPositiveInt(attendee.homeSystemID, 0);
      if (!homeRoutes.has(homeID)) homeRoutes.set(homeID, gatePath(fromID, homeID, Math.max(1, homeJumps(attendee))));
      return homeRoutes.get(homeID);
    };
    for (const [id, attendee] of Object.entries(op.attendees)) {
      if (attendee.flightRally) {
        // Item 87 lane C (BC3): the op end re-targets the real flight to the saved pre-op task with the same corp
        // work owner and lets it go; the op books the member home when the release lands (retried, never dropped).
        attendees[id] = sendFlightHome(op, attendee, nowMs);
      } else if (attendee.state === "docked") {
        attendees[id] = { ...attendee, state: "returning", returnArrivesAtMs: nowMs, trip: null };
      } else if (attendee.state === "travelling" || attendee.state === "staged") {
        // Those still on the way turn round from where they are.
        const outboundLeft = attendee.state === "travelling" ? Math.max(0, attendee.arrivesAtMs - nowMs) : 0;
        const back = attendee.state === "staged"
          ? travelMs(homeJumps(attendee))
          : Math.max(0, travelMs(attendee.jumps) - outboundLeft);
        const trip = attendee.state === "staged"
          ? homeTrip(nowMs, homeRoute(attendee), fromID === op.staging.solarSystemID ? op.staging.beltID : 0, attendee.homeStationID)
          : null;
        attendees[id] = { ...attendee, state: "returning", returnArrivesAtMs: nowMs + back, trip };
      } else {
        attendees[id] = attendee;
      }
    }
    for (const [id, entry] of Object.entries(attendees)) {
      const was = op.attendees[id];
      if (markFighters && was?.state === "staged" && entry.state === "returning") attendees[id] = { ...entry, settleFighter: true };
      else if (entry.settleFighter) { const { settleFighter, ...rest } = entry; attendees[id] = rest; }
    }
    return attendees;
  }

  // An ordered-home pilot (settleFighter) still belongs to the chunk or credit that is waiting to settle.
  function isFighter(attendee) {
    return attendee?.state === "staged" || (attendee?.state === "returning" && attendee.settleFighter === true);
  }

  function orderHomeNow(op, nowMs) {
    return { ...op, attendees: homeAttendees(op, nowMs, true) };
  }

  function startReturn(row, opArg, nowMs, why, alreadySettled = false) {
    if (opArg.pendingLiveCombat || pendingLiveLossOf(opArg)) {
      const deferred = { ...orderHomeNow(opArg, nowMs), returnAfterCombatCredit: opArg.returnAfterCombatCredit || why };
      const saved = saveOp(row, deferred);
      return saved.success ? { success: true, data: { op: cloneValue(deferred), pending: true } } : saved;
    }
    if (miningRecoveryPending(opArg, nowMs) || needsNativeRecallRecovery(opArg)) {
      const deferred = { ...orderHomeNow(opArg, nowMs), returnAfterCondition: { why: opArg.returnAfterCondition?.why || why, retryAtMs: nowMs + RETRY_MS } };
      const saved = saveOp(row, deferred);
      return saved.success ? { success: true, data: { op: cloneValue(deferred), pending: true } } : saved;
    }
    const { returnAfterCombatCredit, returnAfterCondition, ...ready } = opArg;
    let op = alreadySettled ? ready : settleRunning(ready, nowMs);
    if (op.pendingMiningChunk) return startReturn(row, op, nowMs, why, true);
    if (pendingLiveLossOf(op)) return startReturn(row, op, nowMs, why, true);
    if (op.ammoRetryAtMs) {
      // The last chunk settles when the ammo lands, with these same fighters; the flights do not wait for it.
      op = { ...orderHomeNow(op, nowMs), returnAfterAmmo: why };
      const saved = saveOp(row, op);
      return saved.success ? { success: true, data: { op: cloneValue(op) } } : saved;
    }
    if (op.returnAfterAmmo) {
      const { returnAfterAmmo, ...rest } = op;
      op = rest;
    }
    if (op.endWhy || op.virtualSiteRetryAtMs) {
      const { endWhy, virtualSiteRetryAtMs, ...rest } = op;
      op = rest;
    }
    // whether a player of the corp watched the op stop, read
    // before the ships stand down (the CEO is mailed if nobody did).
    // A roam between two systems (route.index is already the destination) is
    // watched from either one.
    let watched = false;
    try {
      watched = systemsToWatch(op).some((systemID) => Boolean(watchedBy(op.corporationID, systemID)));
    } catch (error) {
      if (log) log.warn(`[PlayerCorpOps] ${op.opID} watch check failed: ${error.message}`);
    }
    // Ore in live holds comes off the ships as they stand down.
    if (squads && typeof squads.standDown === "function") {
      const stood = squads.standDown(op);
      if (op.type === "mining") {
        // A synchronous custody callback may have acknowledged ore on the same op.
        // Preserve that acceptance when this earlier return snapshot is saved.
        const latest = findOp(op.corporationID, op.opID);
        if (Object.keys(latest.op?.miningDeliveryCredits || {}).some(id => !Object.hasOwn(op.miningDeliveryCredits || {}, id))) {
          row = latest.row;
          const attendees = { ...op.attendees };
          for (const [id, attendee] of Object.entries(attendees)) {
            const credited = latest.op.attendees[id];
            if (credited) attendees[id] = { ...attendee, ore: credited.ore, minedM3: credited.minedM3 };
          }
          op = { ...op, attendees, ore: latest.op.ore, miningDeliveryCredits: latest.op.miningDeliveryCredits,
            ...(latest.op.oreAppraisal ? { oreAppraisal: latest.op.oreAppraisal } : {}) };
        }
      }
      if (["PLAYER_CORP_ISSUED_CONDITION_PENDING", "PLAYER_CORP_MINING_CYCLE_PENDING"].includes(stood?.errorMsg)) {
        const deferred = { ...orderHomeNow(op, nowMs), returnAfterCondition: { why, retryAtMs: nowMs + RETRY_MS } };
        const saved = saveOp(row, deferred);
        return saved.success ? { success: true, data: { op: cloneValue(deferred), pending: true } } : saved;
      }
      if (stood && stood.success && stood.data) {
        let live = stood.data;
        // R1: in a paid op his ore must not enter op.ore unappraised (the gross would never match and the
        // pay never plan): it waits on the op row and is credited with its appraisal before the payment plans.
        if (op.oreAppraisalTerms === 1) {
          const held = {};
          const rest = {};
          for (const [id, entry] of Object.entries(live.byCharacter || {})) {
            if (!op.attendees[id] && entry && entry.contributor === true && Array.isArray(entry.ore) && entry.ore.length) held[id] = entry;
            else rest[id] = entry;
          }
          if (Object.keys(held).length) {
            let hold = op.contributorHold || {};
            for (const [id, entry] of Object.entries(held)) {
              hold = { ...hold, [id]: { ore: oreList(addOre(addOre({}, (hold[id] || {}).ore || []), entry.ore)), contributor: true } };
            }
            op = { ...op, contributorHold: hold };
            live = { ...live, byCharacter: rest };
          }
        }
        op = absorbLive(op, live);
      }
    }
    const attendees = homeAttendees(op, nowMs, false);
    op = {
      ...op,
      attendees,
      status: "returning",
      returningAtMs: nowMs,
      endedWhy: why,
      watchedAtEnd: watched,
      events: event(op, why, nowMs),
    };
    const saved = saveOp(row, op);
    if (!saved.success) return saved;
    return advanceOp(op.corporationID, op.opID, nowMs);
  }

  // live: { byCharacter: { [characterID]: { ore: [{typeID, quantity}], lost?: true } } }
  function absorbLive(op, live) {
    const attendees = { ...op.attendees };
    let ore = op.ore;
    let contributors = op.contributors;
    for (const [id, entry] of Object.entries(live.byCharacter || {})) {
      const attendee = attendees[id];
      if (!attendee) {
        // Item 23: a member's own can emptied by an op hauler. Not an attendee,
        // so listed as a contributor; the ore is the op's.
        const given = entry && entry.contributor === true && Array.isArray(entry.ore) ? entry.ore : [];
        if (given.length) {
          const prior = (contributors || {})[id] || { characterID: toPositiveInt(id, 0), ore: [], minedM3: 0 };
          contributors = { ...(contributors || {}), [id]: { ...prior, ore: addOre(prior.ore, given), minedM3: (prior.minedM3 || 0) + volumeOf(given) } };
          ore = addOre(ore, given);
        }
        continue;
      }
      const mined = Array.isArray(entry.ore) ? entry.ore : [];
      attendees[id] = { ...attendee, ore: addOre(attendee.ore, mined), minedM3: (attendee.minedM3 || 0) + volumeOf(mined) };
      ore = addOre(ore, mined);
    }
    return contributors === op.contributors ? { ...op, attendees, ore } : { ...op, attendees, ore, contributors };
  }

  function volumeOf(ore) {
    return (ore || []).reduce((sum, entry) => sum + (Number(typeVolume(entry.typeID)) || 0) * (Number(entry.quantity) || 0), 0);
  }

  // Draft or scheduled: dropped. Called: recalled first, then closes itself
  // once everyone is home.
  function closeOp(request = {}) {
    const found = editable(request, ["draft", "scheduled", "rallying", "running", "returning"]);
    if (found.error) return found.error;
    if (CALLED_STATUSES.has(found.op.status)) {
      if (found.op.status === "returning") return { success: true, data: { op: cloneValue(found.op), closing: true } };
      return startReturn(found.row, found.op, now(), "Closed: everyone heads home");
    }
    const op = { ...found.op, status: "cancelled", closedAtMs: now(), events: event(found.op, "Cancelled") };
    const rest = { ...found.row.ops };
    delete rest[op.opID];
    const saved = saveRow({ ...found.row, ops: rest });
    if (!saved.success) return saved;
    queue.remove(op.opID);
    waitLog.delete(op.opID);
    acceptedCareerDirty.delete(op.opID);
    careerAdmissionRetries.delete(op.opID);
    careerWriteWakes.delete(op.opID);
    careerAdmissionsConfirmed.delete(op.opID);
    careerAcknowledgementsUnfenced.delete(op.opID);
    careerIntentStamps.delete(op.opID);
    careerAckStamps.delete(op.opID);
    armTimer();
    return { success: true, data: { op: cloneValue(op) } };
  }

  // The CEO's ONE emergency draft of a called op (item 87 lane D1, BC3): holds
  // cut NOW, every drafted flight claims the op and retargets to the rally, a
  // hauler's trip parks (the drop happens on docking, BC2 i). Behind lane A's
  // playerCorpFlightsEnabled switch: without the flight runtime it is off.
  function emergencyDraft(request = {}) {
    if (!flightDraftActive()) return refusal("PLAYER_CORP_OP_EMERGENCY_OFF");
    const found = editable(request, null);
    if (found.error) return found.error;
    const result = emergency.issue(found.op, { roles: request.roles, atMs: now() });
    if (!result.success) return result;
    return {
      success: true,
      data: { op: cloneValue(result.data.op), drafted: result.data.drafted, skipped: result.data.skipped, notes: result.data.notes },
    };
  }

  // The flight layer tells ops a drafted member DOCKED (lane A onArrived/dockAt):
  // the cargo drop happens here, at the rally, never at issue (BC2 i).
  function emergencyDocked(request = {}) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const found = findOp(corporationID, String(request.opID || ""));
    if (!found.op) return refusal("PLAYER_CORP_OP_NOT_FOUND");
    const answered = emergency.docked(found.op, request.characterID,
      { stationID: toPositiveInt(request.stationID, 0) }, now());
    if (!answered || answered.success === false) {
      return { success: false, errorMsg: (answered && answered.errorMsg) || "PLAYER_CORP_OP_EMERGENCY_OFF", data: answered ? { op: answered.op } : undefined };
    }
    // Rally batch 2a (G2): the cargo was dropped at the usual station: now the hauler flies on to the rally (leg 2).
    const rallyID = toPositiveInt(stagingStationOf(found.op), 0);
    const dockedAt = toPositiveInt(request.stationID, 0);
    const parkedHere = answered.park && toPositiveInt(answered.park.stationID, 0) === dockedAt;
    if (parkedHere && rallyID && dockedAt !== rallyID && !answered.ignored) {
      const attendee = (found.op.attendees || {})[String(toPositiveInt(request.characterID, 0))];
      const rally = rallyDestination(found.op);
      if (attendee && rally) {
        const sent = issueFlightRally(found.op, attendee, now(), rally);
        if (!sent.ok && log) log.warn(`[PlayerCorpOps] ${found.op.opID} drafted hauler ${request.characterID} rally leg waits: ${sent.errorMsg}`);
      }
    }
    return { success: true, data: { op: answered.op, park: answered.park } };
  }

  // ---- member schedules (dynamicCorp) ----

  // The refusals to show: the actionable ones, then the members logged off by
  // their schedule as ONE summary entry (up to a thousand of them would bury
  // the rest). max keeps the summary inside the cut.
  function refusedList(refused, offlineIDs, max = Infinity) {
    const count = Array.isArray(offlineIDs) ? offlineIDs.length : 0;
    if (!count) return refused.slice(0, max);
    return [...refused.slice(0, Math.max(0, max - 1)), { characterID: 0, name: `${count} offline`, reason: "offline", count }];
  }

  // The top reasons a call pulled nobody, for its one-line refusal
  // ("8 no ship, 2 on another op").
  function refusalSummary(refused, max = 3) {
    const counts = new Map();
    for (const entry of Array.isArray(refused) ? refused : []) {
      const reason = String((entry && entry.reason) || "unknown");
      counts.set(reason, (counts.get(reason) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, max)
      .map(([reason, count]) => `${count} ${reason}`)
      .join(", ");
  }

  // The op's field for the members waiting on their logon (none without schedules).
  function awaitField(offlineIDs) {
    if (!scheduled()) return {};
    return { awaitLogon: (Array.isArray(offlineIDs) ? offlineIDs : []).slice(0, MAX_AWAITING_LOGON) };
  }

  // When an attendee that is online at atMs has to leave: its session's end
  // plus the pool's overtime cap. null: it stays as long as needed (hardcore,
  // or no schedule). Stored on the attendee, so a restart recomputes nothing.
  function overtimeUntilOf(characterID, atMs) {
    if (!scheduled()) return null;
    const state = memberSchedule.stateAt(characterID, atMs);
    const end = Number(state && state.sessionEndsAtMs);
    const cap = overtimeCaps[state && state.pool];
    if (!state || state.online === false || !Number.isFinite(end) || !Number.isFinite(cap)) return null;
    return end + cap;
  }

  // An attendee's saved overtime end: a number, or null (none: it stays).
  const overtimeOf = (attendee) => (attendee.overtimeUntilMs === null || attendee.overtimeUntilMs === undefined
    || !Number.isFinite(Number(attendee.overtimeUntilMs)) ? null : Number(attendee.overtimeUntilMs));

  // The next moment a logon or an overtime end needs the op looked at.
  function scheduleDueOf(op) {
    if (!scheduled()) return Infinity;
    let due = Infinity;
    for (const attendee of Object.values(op.attendees || {})) {
      const until = overtimeOf(attendee);
      if (ON_OP_STATES.has(attendee.state) && until !== null) due = Math.min(due, until);
    }
    const waiting = Array.isArray(op.awaitLogon) ? op.awaitLogon : [];
    if (waiting.length) {
      const nowMs = now();
      let logon = Infinity;
      for (const characterID of waiting) {
        const held = op.attendees && op.attendees[characterID];
        if (held && held.state !== "left") continue; // already on the op: nothing to wait for
        const state = memberSchedule.stateAt(characterID, nowMs);
        logon = Math.min(logon, state.online === false ? (Number(state.nextLogonAtMs) || Infinity) : nowMs);
      }
      if (Number.isFinite(logon)) due = Math.min(due, Math.max(logon, (lateCheckedAtMs.get(op.opID) || 0) + LATE_JOIN_BATCH_MS));
    }
    return due;
  }

  // Run when an op's schedule deadline passes: attendees past their overtime go
  // home the way a sent-home attendee does; members who logged on since the
  // call join (the ones that were refused only as "offline").
  function schedulePass(corporationID, opID, nowMs) {
    if (!scheduled()) return;
    let { row, op } = findOp(corporationID, opID);
    if (!op || (op.status !== "rallying" && op.status !== "running")) {
      lateCheckedAtMs.delete(opID); // the op is over: its late-join clock goes
      return;
    }
    const leaving = [];
    let attendees = null;
    for (const [id, attendee] of Object.entries(op.attendees || {})) {
      const until = overtimeOf(attendee);
      if (!ON_OP_STATES.has(attendee.state) || until === null || until > nowMs) continue;
      const characterID = toPositiveInt(id, 0);
      attendees = attendees || { ...op.attendees };
      if (memberSchedule.stateAt(characterID, nowMs).online !== false) {
        // In a later session: the cap counts from that one's end.
        attendees[id] = { ...attendee, overtimeUntilMs: overtimeUntilOf(characterID, nowMs) };
      } else {
        leaving.push(characterID);
      }
    }
    if (attendees) {
      op = { ...op, attendees };
      const saved = saveOp(row, op);
      if (!saved.success) return;
      row = saved.data.row;
    }
    if (leaving.length) {
      // sendHomeOf takes at most MAX_MEMBERS_PER_ORDER members: a bigger crowd
      // (a restart, a late timer) goes in batches, each from the op as saved.
      for (let from = 0; from < leaving.length; from += MAX_MEMBERS_PER_ORDER) {
        const batch = leaving.slice(from, from + MAX_MEMBERS_PER_ORDER);
        const current = from === 0 ? { row, op } : findOp(corporationID, opID);
        if (!current.op || (current.op.status !== "rallying" && current.op.status !== "running")) break;
        const sent = sendHomeOf(current, batch, { reason: "Session ended, left the op" });
        if (sent && sent.success === false) {
          // Not sent: look again in a minute, not in a loop.
          const retry = { ...current.op.attendees };
          for (const characterID of batch) {
            if (retry[characterID]) retry[characterID] = { ...retry[characterID], overtimeUntilMs: nowMs + RETRY_MS };
          }
          saveOp(current.row, { ...current.op, attendees: retry });
        }
      }
      return;
    }
    const waiting = Array.isArray(op.awaitLogon) ? op.awaitLogon : [];
    if (!waiting.length || nowMs - (lateCheckedAtMs.get(opID) || 0) < LATE_JOIN_BATCH_MS) return;
    const here = (id) => op.attendees && op.attendees[id] && op.attendees[id].state !== "left";
    // Looked at now, whatever the outcome: a stale entry (already attending, a
    // logon time in the past) must not make the op due again at once.
    lateCheckedAtMs.set(opID, nowMs);
    const online = waiting.filter((id) => !here(id) && memberSchedule.stateAt(id, nowMs).online !== false);
    if (!online.length) return;
    const pulled = pullEligible(op, nowMs, new Set(online));
    const stillOffline = waiting.filter((id) => !here(id) && !online.includes(id));
    const next = {
      ...op,
      attendees: pulled.attendees,
      awaitLogon: stillOffline.slice(0, MAX_AWAITING_LOGON),
      ...(pulled.accepted.length ? { events: event(op, `Logged on, joined late: ${pulled.accepted.length}`, nowMs) } : {}),
    };
    const saved = saveOp(row, next);
    if (!saved.success) {
      unpull(next, pulled);
      return;
    }
    for (const candidate of pulled.accepted) members.publishMember && members.publishMember(candidate.characterID);
    if (strictCareerAdmission) acknowledgeCareerAdmission(next, nowMs);
    if (pulled.accepted.length > 0) notifySquads("onCalled", findOp(next.corporationID, next.opID).op || next);
  }

  // ---- the clock ----

  // P5 B1: did a repair, ammo or money step ever start for this returning attendee? homeRepair is saved BEFORE the
  // first repair call and issuedAmmoUse before the ammo proof is asked, so no such field = nothing was asked or charged.
  function returnStepStarted(op, attendee) {
    return Boolean(attendee.homeRepair) || repairing.has(holdRef(op.opID, attendee.characterID)) || Boolean(attendee.issuedAmmoUse) ||
      Number(attendee.ammoUseRetryAtMs) > 0 || squads?.departurePending?.(op, attendee.characterID) === true;
  }

  // P5 B3: what keeps a 'returning' attendee from being due now (null = it is due).
  function returningGateOf(op, attendee, nowMs) {
    if (repairing.has(holdRef(op.opID, attendee.characterID))) return "repairing";
    if (Number(attendee.returnArrivesAtMs) > nowMs) return "returnArrivesAtMs";
    if (Number(attendee.departureRetryAtMs) > nowMs) return "departureRetryAtMs";
    if (Number(attendee.ammoUseRetryAtMs) > nowMs) return "ammoUseRetryAtMs";
    if (Number(attendee.homeRepair?.retryAtMs) > nowMs) return "homeRepair";
    return null;
  }

  // P5 B3: a returning op where no attendee is due says why, once per op and gate set (so the next diag has a line).
  function noteReturningGates(op) {
    const nowMs = now();
    const waiting = Object.values(op.attendees || {}).filter((attendee) => attendee.state === "returning");
    if (waiting.length === 0) { returningGateLogged.delete(op.opID); return; }
    const gates = waiting.map((attendee) => ({ attendee, gate: returningGateOf(op, attendee, nowMs) }));
    if (gates.some((entry) => !entry.gate)) return;
    // A repair that keeps waiting alternates repairing <-> homeRepair every minute: one gate kind, one line.
    const kindOf = (gate) => (gate === "repairing" || gate === "homeRepair" ? "repair" : gate);
    const signature = gates.map((entry) => `${entry.attendee.characterID}:${kindOf(entry.gate)}`).join(",");
    if (returningGateLogged.get(op.opID) === signature) return;
    returningGateLogged.set(op.opID, signature);
    const text = gates.map(({ attendee, gate }) => {
      const untilMs = gate === "returnArrivesAtMs" ? Number(attendee.returnArrivesAtMs)
        : gate === "departureRetryAtMs" ? Number(attendee.departureRetryAtMs)
          : gate === "ammoUseRetryAtMs" ? Number(attendee.ammoUseRetryAtMs)
            : gate === "homeRepair" ? Number(attendee.homeRepair?.retryAtMs) : 0;
      return `${attendee.characterID} waits on ${gate}${untilMs > 0 ? ` for ${Math.round((untilMs - nowMs) / 1000)}s` : ""}`;
    }).join("; ");
    if (log) log.info(`[PlayerCorpOps] ${op.opID} is returning and nobody is due: ${text}`);
  }

  function nextDueOf(op) {
    if (op.pendingMiningChunk) return Number(op.pendingMiningChunk.retryAtMs) || now();
    if (pendingLiveLossOf(op)) return Number(op.liveLossRetryAtMs) || now();
    if (op.pendingLiveCombat) return Math.max(Number(op.pendingLiveCombat.retryAtMs) || now(), Number(op.ammoRetryAtMs) || 0);
    if (op.returnAfterCondition) return Math.max(now(), Number(op.returnAfterCondition.retryAtMs) || 0);
    if (op.returnAfterCombatCredit) return now();
    if (needsGrossCredit(op)) {
      return paying.has(op.opID) ? Infinity : Number(op.proceeds?.retryAtMs) || now();
    }
    if (careerAdmissionPending(op)) return careerAdmissionRetries.get(op.opID)?.atMs || now();
    if (op.status === "scheduled") return Number(op.scheduledForMs) || Infinity;
    if (op.status === "rallying" || op.status === "running" || op.status === "returning") {
      let due = Infinity;
      for (const attendee of Object.values(op.attendees || {})) {
        if (attendee.state === "travelling") {
          // Item 87: a flight-drafted member is due first when its task ends (send the rally), then when its
          // flight says it arrives; the op never uses the old clock for it.
          // Hotfix 261214.2: a refused rally waits for its retry time (never due in the past, or the op spins).
          const at = attendee.flightRally && !attendee.rallyIssuedAtMs
            ? Math.max(Number(attendee.rallyAtMs) || Number(attendee.arrivesAtMs) || 0, Number(attendee.rallyRetryAtMs) || 0)
            : Number(attendee.arrivesAtMs) || 0;
          due = Math.min(due, at);
        }
        // An ordered-home fighter on a running op belongs to the pending chunk/credit; advanceOp skips it, so it is not a due time.
        const settleHeld = attendee.settleFighter === true && op.status === "running";
        if (attendee.state === "returning" && !settleHeld && !repairing.has(holdRef(op.opID, attendee.characterID))) {
          due = Math.min(due, Math.max(Number(attendee.returnArrivesAtMs) || 0,
            Number(attendee.homeRepair?.retryAtMs) || 0, Number(attendee.departureRetryAtMs) || 0, Number(attendee.ammoUseRetryAtMs) || 0));
        }
        if (attendee.state === "returning" && !settleHeld) {
          // P5 B2: a repair in flight is looked at again when it would be hung; P5 B1: and when the stuck bound passes.
          const startedAtMs = repairingSince.get(holdRef(op.opID, attendee.characterID));
          if (startedAtMs) due = Math.min(due, startedAtMs + REPAIR_HUNG_MS);
          const boundMs = (Number(attendee.returnArrivesAtMs) || 0) + RETURN_STUCK_MS;
          if (Number(attendee.returnArrivesAtMs) > 0) {
            // not booked yet: wake at the bound; past it, wake now only when advanceOp will book it (a gate holds it, no step started)
            if (boundMs > now()) due = Math.min(due, boundMs);
            else if (returningGateOf(op, attendee, now()) && !returnStepStarted(op, attendee)) due = Math.min(due, now());
          }
        }
      }
      if (op.status === "returning") noteReturningGates(op);
      if (op.status !== "returning") due = Math.min(due, scheduleDueOf(op)); // logons and overtime
      if (op.status === "returning" && !Object.values(op.attendees || {}).some((entry) => entry.state === "returning")) {
        // Everyone is home: close now, or when a refused hangar grant or a
        // held payout may retry. A payout in flight re-arms the op itself.
        const depositRetryMs = op.deposit && !op.deposit.done ? Number(op.deposit.retryAtMs) || 0 : 0;
        const paymentRetryMs = paying.has(op.opID) ? Infinity : op.payment && !op.payment.done
          ? Number(op.payment.retryAtMs) || 0
          : Number(op.ammoValuationRetryMs) || 0;
        due = Math.min(due, Math.max(depositRetryMs, paymentRetryMs, Number(op.careerReleaseRetryAtMs) || 0) || now());
      }
      if (Number(op.careerReleaseRetryAtMs) > 0) due = Math.min(due, Number(op.careerReleaseRetryAtMs));
      if (op.status === "running" && op.type === "roam") {
        const route = op.route || {};
        const stopDue = Number(route.phase === "jump" ? route.legArrivesAtMs : route.dwellUntilMs) || now();
        due = Math.min(due, Math.max(stopDue, Number(op.ammoRetryAtMs) || 0));
      } else if (op.status === "running") {
        const chunkDue = squads?.isDrainingMining?.(op) ? now() + RETRY_MS
          : (Number(op.chunkedThroughMs) || Number(op.runningAtMs) || now()) + CHUNK_MS;
        const storedRetry = Number(op.target && op.target.progressRetryAtMs);
        const progressRetry = op.type === "fleet" && dungeonTarget(op.target) && !targetProgress(op.target)
          ? Number.isFinite(storedRetry) && storedRetry > 0 ? storedRetry : now() + RETRY_MS : 0;
        const ammoRetry = Number(op.ammoRetryAtMs) || 0;
        // A waiting mining squad has no chunk clock: its order starts it.
        if (!waitsForOrder(op)) due = Math.min(due, Math.max(chunkDue, progressRetry, ammoRetry, Number(op.virtualSiteRetryAtMs) || 0));
        due = Math.min(due, Math.max(ammoRetry, adoptHold(op, 0) !== op ? now() : holdDeadlineMs(op)));
      }
      return due;
    }
    return Infinity;
  }

  function armTimer() {
    if (stopped) return;
    const head = queue.peek();
    const dueAtMs = head ? head.dueAtMs : Infinity;
    if (dueAtMs === timerDueAtMs && timer) return;
    if (timer) clearTimer(timer);
    timer = null;
    timerDueAtMs = dueAtMs;
    if (!Number.isFinite(dueAtMs)) return;
    timer = setTimer(() => {
      timer = null;
      timerDueAtMs = Infinity;
      processDue(now());
    }, Math.max(0, Math.min(MAX_TIMER_DELAY_MS, dueAtMs - now())));
  }

  // 101 G3: the queue's own watchdog. An op whose saved row has not changed for IDLE_WARN_MS while it keeps being advanced is
  // stuck behind something: ONE WARN names its last wait reason, then at most one more per hour while it stays unchanged.
  const opIdle = new Map();
  function watchOpIdle(opID, snapshot, nowMs) {
    if (snapshot === null) { opIdle.delete(opID); priorClosed.delete(opID); return; }
    const seen = opIdle.get(opID);
    if (!seen || seen.snapshot !== snapshot) { opIdle.set(opID, { snapshot, sinceMs: nowMs, warnedAtMs: 0 }); return; }
    if (nowMs - seen.sinceMs < IDLE_WARN_MS) return;
    if (seen.warnedAtMs && nowMs - seen.warnedAtMs < WAIT_LOG_REPEAT_MS) return;
    seen.warnedAtMs = nowMs;
    if (log) {
      const why = waitLog.get(opID);
      log.warn(`[PlayerCorpOps] ${opID} watchdog: not advanced for ${Math.round((nowMs - seen.sinceMs) / 60000)} min (row unchanged); last wait reason: ${why ? why.reason : "none recorded"}`);
    }
  }

  function processDue(nowMs = now()) {
    if (running || stopped) return [];
    running = true;
    const advanced = [];
    // Hotfix 261214.2: an op popped again in this pass whose saved row did not change since its last advance
    // cannot make progress at this clock: it waits SPIN_GUARD_MS (never due at <= nowMs), so the main loop never spins.
    const lastSnapshot = new Map();
    const snapshotOf = (corporationID, key) => {
      try { const found = findOp(corporationID, key); return found && found.op ? JSON.stringify(found.op) : null; } catch (_) { return null; }
    };
    try {
      for (let entry = queue.popDue(nowMs); entry; entry = queue.popDue(nowMs)) {
        const corporationID = corpIDOf(entry.key);
        if (lastSnapshot.has(entry.key)) {
          const before = lastSnapshot.get(entry.key);
          if (before !== null && before === snapshotOf(corporationID, entry.key)) {
            queue.schedule(entry.key, nowMs + SPIN_GUARD_MS, null);
            if (log && !spinLogged.has(entry.key)) {
              spinLogged.add(entry.key);
              log.warn(`[PlayerCorpOps] ${entry.key} was due again without change; held ${SPIN_GUARD_MS} ms (spin guard)`);
            }
            continue;
          }
        }
        try {
          const result = advanceOp(corporationID, entry.key, nowMs);
          if (result && result.success) advanced.push(entry.key);
        } catch (error) {
          if (log) log.warn(`[PlayerCorpOps] ${entry.key} failed to advance: ${error.message}`);
          queue.schedule(entry.key, nowMs + RETRY_MS, null);
        }
        const afterSnapshot = snapshotOf(corporationID, entry.key);
        lastSnapshot.set(entry.key, afterSnapshot);
        watchOpIdle(entry.key, afterSnapshot, nowMs);
      }
    } finally {
      running = false;
      armTimer();
    }
    return advanced;
  }

  // Moves an op along: a scheduled op is called, arrivals stage, a rally
  // whose members are all there runs, miners mine their chunks, returning
  // members land home, and an op with everyone home closes.
  // G2 (ops 15-16): an op that waits says why. noteWait logs once per reason change and once per hour (once per
  // minute while a release watch runs on the op), so a stuck op is never silent. advanceOp wraps the step: any
  // pending answer that named no reason still gets one line.
  const waitLog = new Map();
  const releaseWatch = new Map();
  const releaseRun = { ids: [], results: new Map(), settled: false, onSettled: null };
  let waitNamed = false;
  function noteWait(opID, reason, nowMs) {
    waitNamed = true;
    const watched = releaseWatch.has(opID);
    const last = waitLog.get(opID);
    const gap = watched ? RELEASE_WAIT_LOG_MS : WAIT_LOG_REPEAT_MS;
    if (last && last.reason === reason && nowMs - last.atMs < gap) return;
    waitLog.set(opID, { reason, atMs: nowMs });
    if (!log) return;
    if (watched) log.info(`[PlayerCorpOps] release ${opID}: waits on ${reason}`);
    else log.info(`[PlayerCorpOps] ${opID} waits: ${reason}`);
  }

  function advanceOp(corporationID, opID, nowMs) {
    waitNamed = false;
    const frozen = releaseWatch.get(opID);
    if (frozen && frozen.closePending) {
      if (!frozen.blocked) runReleaseClose(corporationID, opID, nowMs, frozen);
      if (frozen.closePending) {
        noteWait(opID, `paid-mining close ${frozen.blocked ? "refused" : "in flight"} (${frozen.lastError || "pending"})`, nowMs);
        queue.schedule(opID, nowMs + RETRY_MS, null);
        armTimer();
        return { success: true, data: { op: findOp(corporationID, opID).op, pending: true } };
      }
    }
    const result = advanceOpStep(corporationID, opID, nowMs);
    if (result && result.success === false && result.errorMsg && !waitNamed) noteWait(opID, `refused ${result.errorMsg}`, nowMs);
    else if (result && result.data && (result.data.pending === true || result.data.held === true || result.data.paying === true) && !waitNamed) {
      noteWait(opID, `${result.data.pending === true ? "pending" : result.data.held ? "payment held" : "payment in flight"}${result.data.reason ? " " + result.data.reason : " (no reason given)"}`, nowMs);
    }
    expireReleaseWatch(opID, nowMs);
    return result;
  }

  const priorClosed = new Set(); // ops whose prior-boot paid slots were closed (hold ore credited) on THIS boot
  const closesPriorPaidSlots = (op) => op.type === "mining" && typeof deps.closePaidMining === "function" &&
    (op.status === "returning" || Boolean(op.returnAfterCondition));
  function closeReturningPaidSlots(corporationID, opID, nowMs) {
    let closed;
    try {
      closed = deps.closePaidMining(corporationID, opID, nowMs, creditMiningDelivery, { reason: "returning op" });
    } catch (error) {
      closed = { success: false, errorMsg: `CLOSE_THREW_${error.message}` };
    }
    if (log) {
      for (const slot of (closed && closed.closed) || []) {
        log.info(`[PlayerCorpOps] ${opID}: closed paid slot of ${slot.characterID} (hull ${slot.issuedHullID}, module ${slot.issuedModuleID}, system ${slot.systemID}, target ${slot.targetID}); no ore granted, no rock debited`);
      }
      for (const hold of (closed && closed.holds) || []) {
        const lines = (hold.rows || []).filter((entry) => entry.quantity > 0);
        if (lines.length) log.info(`[PlayerCorpOps] ${opID}: retained hull ore of ${hold.characterID} credited once: ${oreText(lines)}`);
      }
    }
    return closed || { success: false, errorMsg: "unknown" };
  }

  function advanceOpStep(corporationID, opID, nowMs) {
    let { row, op: found } = findOp(corporationID, opID);
    if (COMBAT_TYPES.has(found?.type) && CALLED_STATUSES.has(found.status) && !found.pendingLiveCombat &&
        (found.returnAfterCondition || found.status === "returning" || !squads?.isLive?.(found))) {
      // After a boot, recall can run before the pilot bodies are rebuilt.
      // Existing Ops credit owns accepted deaths even while nobody is on grid.
      const recovered = deps.readIssuedSiteVictories?.(found) || [];
      const exactReceipt = entry => entry.issuedDungeonVictory || entry.issuedVictoryWreckID;
      const assigned = recovered.filter(entry => !exactReceipt(entry));
      const receipts = recovered.filter(exactReceipt);
      const deliveries = assigned.length ? [{ kills: assigned }, ...receipts] : receipts;
      for (const delivery of deliveries) {
        const accepted = creditLiveCombat(corporationID, opID, delivery);
        if (!accepted.success) {
          queue.schedule(opID, nowMs + RETRY_MS, null);
          armTimer();
          return accepted;
        }
      }
      if (deliveries.length) ({ row, op: found } = findOp(corporationID, opID));
    }
    if (found?.pendingMiningChunk) return acceptVirtualMiningChunk(row, found, nowMs);
    if (found?.type === "mining" && CALLED_STATUSES.has(found.status) && deps.recoverForeignCans) {
      // Item 23: ore a restart caught between a member pilot's own can and this op.
      recoverForeignCanReceipts(corporationID, opID, nowMs, creditContributorReceipt);
      ({ row, op: found } = findOp(corporationID, opID));
    }
    if (found?.type === "mining" && CALLED_STATUSES.has(found.status) && deps.recoverMiningCustody) {
      let restored = deps.recoverMiningCustody(corporationID, opID, nowMs, creditMiningDelivery);
      if (!restored.success) {
        // Custody has already retried sealed deliveries. Older paid work needs
        // its ship back, which requires revalidating the saved career hold on
        // this boot. Keep the recovery fence in place while admitting it.
        if (restored.errorMsg === "PLAYER_CORP_PAID_MINING_RECOVERY_PENDING" && careerAdmissionPending(found)) {
          const admission = acknowledgeCareerAdmission(found, nowMs);
          ({ op: found } = findOp(corporationID, opID));
          if (!admission.ready) {
            noteWait(opID, `mining custody: ${restored.errorMsg}; career admission ${admission.reason}`, nowMs);
            return { success: true, data: { op: projectCareerAdmission(found), pending: true, reason: admission.reason } };
          }
        }
      }
      // 101 G1: a returning op (or one with a deferred recall) never spawns the hull that would finish a prior-boot paid
      // slot, so the slot and the op wait for each other for ever. The same close the ops 15-16 release used (journal
      // tombstone, then the retained hull ore through the cold handoff) frees it; it is idempotent and credits once.
      // The close runs on EVERY pass of such an op until it succeeds once this boot - also when the custody poll already
      // answers success (the tombstone is written first, so a hold credit that failed after it, or a stop between the two,
      // is no longer visible to the poll): the op never moves on while its hull ore is not credited (as the release froze it).
      if (closesPriorPaidSlots(found) && !priorClosed.has(opID) &&
          (restored.success || restored.errorMsg === "PLAYER_CORP_PAID_MINING_RECOVERY_PENDING")) {
        const closed = closeReturningPaidSlots(corporationID, opID, nowMs);
        if (closed.success) {
          priorClosed.add(opID);
          ({ row, op: found } = findOp(corporationID, opID));
          restored = { success: true, completed: 1 };
        } else {
          noteWait(opID, `paid-mining close ${closed.pending === true ? "in flight" : "refused"} (${closed.errorMsg || "unknown"})`, nowMs);
          queue.schedule(opID, nowMs + RETRY_MS, null);
          armTimer();
          return { success: true, data: { op: found, pending: true } };
        }
      }
      if (!restored.success) {
        noteWait(opID, `mining custody: ${restored.errorMsg}`, nowMs);
        queue.schedule(opID, nowMs + RETRY_MS, null);
        armTimer();
        return { success: true, data: { op: found, pending: true } };
      }
      if (restored.completed) ({ row, op: found } = findOp(corporationID, opID));
    }
    const casualty = found && pendingLiveLossOf(found);
    if (casualty) {
      if (Number(found.liveLossRetryAtMs) > nowMs) {
        noteWait(opID, "live loss settlement retry", nowMs);
        schedule(found);
        return { success: true, data: { op: found, pending: true } };
      }
      return settleLiveLoss(row, found, casualty);
    }
    schedulePass(corporationID, opID, nowMs);
    ({ row, op: found } = findOp(corporationID, opID));
    if (!found) return refusal("PLAYER_CORP_OP_NOT_FOUND");
    if (found.pendingLiveCombat) {
      if (Number(found.pendingLiveCombat.retryAtMs) > nowMs) {
        noteWait(opID, "live combat credit retry", nowMs);
        schedule(found);
        return { success: true, data: { op: found, pending: true } };
      }
      if (acceptedVirtualBeforeLive(found)) {
        if (Number(found.ammoRetryAtMs) > nowMs) {
          schedule(found);
          return { success: true, data: { op: found, pending: true } };
        }
        const settled = settleFleetChunks(found, nowMs, true);
        if (settled !== found) {
          const saved = saveOp(row, settled);
          if (!saved.success) {
            queue.schedule(opID, nowMs + RETRY_MS, null);
            armTimer();
            return saved;
          }
          ({ row, op: found } = findOp(corporationID, opID));
        }
        if (acceptedVirtualBeforeLive(found)) {
          if (settled === found) {
            queue.schedule(opID, nowMs + RETRY_MS, null);
            armTimer();
          }
          return { success: true, data: { op: found, pending: true } };
        }
      }
      const applied = applyLiveCapture(corporationID, opID);
      if (!applied.success) return applied;
      ({ row, op: found } = findOp(corporationID, opID));
    }
    if (found.returnAfterCombatCredit || found.returnAfterCondition) {
      if (Number(found.returnAfterCondition?.retryAtMs) > nowMs) {
        noteWait(opID, "return condition retry", nowMs);
        schedule(found);
        return { success: true, data: { op: found, pending: true } };
      }
      if (strictCareerAdmission && found.returnAfterCondition && needsNativeRecallRecovery(found)) {
        // A saved staged pilot must revalidate its career hold after a boot.
        // A deferred recall must not skip the authority that lets it recover
        // the original paid missile when its observer returns.
        const admission = acknowledgeCareerAdmission(found, nowMs);
        ({ row, op: found } = findOp(corporationID, opID));
        if (!admission.ready) {
          noteWait(opID, `career admission ${admission.reason}`, nowMs);
          return { success: true, data: { op: projectCareerAdmission(found), pending: true, reason: admission.reason } };
        }
      }
      const returned = startReturn(row, found, nowMs, found.returnAfterCondition?.why || found.returnAfterCombatCredit, true);
      if (!returned.success) {
        queue.schedule(opID, nowMs + RETRY_MS, null);
        armTimer();
      }
      return returned;
    }
    if (strictCareerAdmission && ["rallying", "running"].includes(found.status)) {
      const admission = acknowledgeCareerAdmission(found, nowMs);
      ({ row, op: found } = findOp(corporationID, opID));
      if (!admission.ready) {
        // G9 (rally batch 3): the admission waits for durable saves (minutes in the log); the pilots that are ready
        // still fly. Staging, the op start and every payout stay behind the admission.
        rallyReadyPilots(found, nowMs);
        ({ op: found } = findOp(corporationID, opID));
        noteWait(opID, `career admission ${admission.reason}`, nowMs);
        return { success: true, data: { op: projectCareerAdmission(found), pending: true, reason: admission.reason } };
      }
    }
    if (found.status === "scheduled") {
      if (Number(found.scheduledForMs) > nowMs) {
        schedule(found);
        return { success: true, data: { op: found } };
      }
      return callNow(row, found, nowMs);
    }
    if (needsGrossCredit(found)) return settleGrossCredit(row, found, nowMs);
    if (!CALLED_STATUSES.has(found.status)) return { success: true, data: { op: found } };
    // 1.0.1 B4-1 (F7, option B): receipts are never dropped (each one is the dedupe record). A running mining op that is
    // within headroom of the receipt cap starts its normal return, so the hard refusal at the cap is never reached.
    if (found.status === "running" && found.type === "mining" &&
        Object.keys(found.miningDeliveryCredits || {}).length >= MINING_RECEIPT_CAP - Object.keys(found.attendees || {}).length - MINING_RECEIPT_MARGIN) {
      return startReturn(row, found, nowMs, "Delivery receipts full");
    }
    let op = found;
    let changed = false;
    const attendees = { ...op.attendees };
    const landed = [];
    const stuckEvents = [];
    const dueRepairs = [];
    let repairRowsConfirmed;
    for (const [id, attendee] of Object.entries(attendees)) {
      // Ordered home, but its chunk/credit has not settled yet: it stays on the op's books until then.
      if (attendee.settleFighter && op.status === "running") continue;
      if (attendee.state === "travelling" && attendee.flightRally) {
        if (!attendee.rallyIssuedAtMs) {
          // the one rally step: home leg (2a), then the flight with its reasons, retries and stuck clock (1)
          const step = rallyStep(op, attendee, nowMs);
          if (step.changed) {
            attendees[id] = step.attendee;
            if (step.stuckEvent) stuckEvents.push(step.stuckEvent);
            changed = true;
          }
        } else if (Number(attendee.arrivesAtMs) <= nowMs) {
          if (flightAtRally(op, attendee)) {
            if (log) log.info(`[PlayerCorpOps] ${op.opID} rally flight for ${attendee.characterID} arrived`);
            attendees[id] = { ...attendee, state: "staged", stagedAtMs: Number(attendee.arrivesAtMs) };
          } else {
            // The flight is not there yet (held, re-routed, slowed): the op waits, it never invents an arrival.
            // F3: but not for ever. An issued flight that has not arrived after twice its own planned time (at least
            // RALLY_STUCK_MS) leaves the op like a refused one (B2): the op goes on without the pilot.
            const issuedAtMs = Number(attendee.rallyIssuedAtMs) || nowMs;
            const plannedMs = Math.max(0, (Number(attendee.etaAtMs) || issuedAtMs) - issuedAtMs);
            const lateAfterMs = Math.max(RALLY_STUCK_MS, 2 * plannedMs);
            if (nowMs - issuedAtMs >= lateAfterMs) {
              const mover = flightsOf() && typeof flightsOf().get === "function" ? flightsOf().get(toPositiveInt(attendee.characterID, 0)) : null;
              const ours = Boolean(mover && String(mover.opID) === String(op.opID));
              attendees[id] = { ...attendee, state: "returning", trip: null, returnArrivesAtMs: nowMs, stuckLeftAtMs: nowMs,
                rallyError: "PLAYER_CORP_RALLY_FLIGHT_LATE",
                ...(ours ? { flightReleasePending: true } : { returnFlightReleased: true }) };
              stuckEvents.push(`${attendee.name} did not reach the rally in ${Math.round((nowMs - issuedAtMs) / 60000)} min (its flight was due in ${Math.round(plannedMs / 60000)} min): the op goes on without them`);
              if (log) log.info(`[PlayerCorpOps] ${op.opID} ${attendee.characterID} leaves the op: rally flight issued ${Math.round((nowMs - issuedAtMs) / 1000)}s ago, planned ${Math.round(plannedMs / 1000)}s, not arrived`);
            } else {
              attendees[id] = { ...attendee, arrivesAtMs: nowMs + FLIGHT_RETRY_MS };
            }
          }
          changed = true;
        }
      } else if (attendee.state === "travelling" && Number(attendee.arrivesAtMs) <= nowMs) {
        attendees[id] = { ...attendee, state: "staged", stagedAtMs: Number(attendee.arrivesAtMs) };
        changed = true;
      } else if (attendee.state === "returning" && Number(attendee.returnArrivesAtMs) <= nowMs) {
        if (attendee.returnFlightReleased) {
          // Rally batch 2a (G6): a flight sent home books the member home only when it is really docked.
          if (attendee.returnFlightHome && !releasedFlightIsHome(toPositiveInt(attendee.characterID, 0), nowMs)) {
            const waits = (Number(attendee.returnHomeWaits) || 0) + 1;
            if (waits < RELEASE_HOME_MAX_WAITS) {
              attendees[id] = { ...attendee, returnArrivesAtMs: nowMs + FLIGHT_RETRY_MS, returnHomeWaits: waits };
              changed = true;
              continue;
            }
            // G6-1: bounded wait - the member is booked home with a logged reason, never held for ever.
            if (log) log.warn(`[PlayerCorpOps] ${op.opID} released flight of ${attendee.characterID} never docked after ${waits} checks: booked home`);
          }
          // Item 87 lane C: the flight already took the op-end order; the member is home now (released below).
          attendees[id] = { ...attendee, state: "home", homeAtMs: Number(attendee.returnArrivesAtMs) || nowMs, trip: null };
          landed.push(attendees[id]);
          changed = true;
          continue;
        }
        if (attendee.flightReleasePending) {
          // Item 87 lane C: the op-end flight release retried; the member is home only when the flight took the order.
          const released = releaseFlightFromOp(op, attendee, nowMs);
          if (released.ok) {
            attendees[id] = { ...attendee, state: "home", homeAtMs: nowMs, homeRepair: undefined, flightReleasePending: false,
              returnFlightReleased: true, trip: null };
            landed.push(attendees[id]);
          } else {
            // Item 26: bounded. A permanent route fault (or the last try) clears the op's claim and books the member
            // home where it is, with a logged reason; the flight itself is a separate item.
            const tries = (Number(attendee.releaseTries) || 0) + 1;
            if (PERMANENT_RELEASE_ERRORS.has(released.errorMsg) || tries >= RELEASE_RETRY_MAX) {
              const characterID = toPositiveInt(attendee.characterID, 0);
              const flights = flightsOf();
              let cleared = { success: true };
              if (flights && typeof flights.clearOp === "function") cleared = flights.clearOp(characterID);
              else if (flights && typeof flights.saveFlight === "function") cleared = flights.saveFlight(characterID, { opID: null });
              const mover = flights && flights.get ? flights.get(characterID) : null;
              if (cleared && cleared.success === false && tries < RELEASE_RETRY_MAX * 2) {
                // The claim could not be cleared: keep the retry going (bounded) instead of booking home with a stuck claim.
                if (log) log.warn(`[PlayerCorpOps] ${op.opID} claim of ${characterID} not cleared (${cleared.errorMsg}); retry ${tries}`);
                attendees[id] = { ...attendee, returnArrivesAtMs: nowMs + FLIGHT_RETRY_MS, releaseTries: tries };
                changed = true;
                continue;
              }
              if (cleared && cleared.success === false && log) log.warn(`[PlayerCorpOps] ${op.opID} claim of ${characterID} still not cleared after ${tries} tries (${cleared.errorMsg}); booked home anyway`);
              if (mover && String(mover.opID) === String(op.opID)) mover.opID = null;
              if (log) log.warn(`[PlayerCorpOps] ${op.opID} flight release of ${characterID} gave up after ${tries} tries (${released.errorMsg}): claim cleared, booked home where it is`);
              attendees[id] = { ...attendee, state: "home", homeAtMs: nowMs, homeRepair: undefined, flightReleasePending: false,
                releaseTries: undefined, releaseGaveUp: String(released.errorMsg || "release refused"), trip: null };
              landed.push(attendees[id]);
            } else {
              attendees[id] = { ...attendee, returnArrivesAtMs: nowMs + FLIGHT_RETRY_MS, releaseTries: tries };
            }
          }
          changed = true;
          continue;
        }
        // P5 B2: a repair promise that never settles must not block the member for ever and silently. The slot is
        // dropped with a WARN; the repair is then asked again under the SAME operation id (the repair runtime
        // is idempotent on it: one debit key, one receipt), so a late answer of the old run cannot charge twice.
        const stuckKey = holdRef(op.opID, attendee.characterID);
        const repairStartedAtMs = repairingSince.get(stuckKey);
        if (repairing.has(stuckKey) && repairStartedAtMs && nowMs - repairStartedAtMs >= REPAIR_HUNG_MS) {
          if (log) log.warn(`[PlayerCorpOps] ${op.opID} home repair of ${attendee.characterID} did not answer for ${Math.round((nowMs - repairStartedAtMs) / 60000)} min: slot dropped, asked again (same operation id, never charged twice)`);
          repairing.delete(stuckKey);
          repairingSince.delete(stuckKey);
        }
        // P5 B1: 'returning' for a long time after the return time. Booked home ONLY when no repair, ammo or money step
        // ever started for the member (homeRepair is saved BEFORE the first repair call, so no row = nothing was asked
        // or charged); any such step keeps its custody and settles through its own flow, with a WARN naming the gate.
        if (nowMs - (Number(attendee.returnArrivesAtMs) || 0) >= RETURN_STUCK_MS) {
          const gate = returningGateOf(op, attendee, nowMs) || "none (due)";
          const started = returnStepStarted(op, attendee);
          if (!started && gate !== "none (due)") {
            if (log) log.warn(`[PlayerCorpOps] ${op.opID} ${attendee.characterID} was returning ${Math.round((nowMs - Number(attendee.returnArrivesAtMs)) / 60000)} min after its return time (gate ${gate}): booked home, nothing was charged or moved`);
            attendees[id] = { ...attendee, state: "home", homeAtMs: Number(attendee.returnArrivesAtMs) || nowMs, trip: null,
              returnStuckGaveUp: gate };
            landed.push(attendees[id]);
            changed = true;
            continue;
          }
          const warnedAtMs = returnStuckWarnedAt.get(stuckKey) || 0;
          if (started && nowMs - warnedAtMs >= RETURN_STUCK_MS) {
            returnStuckWarnedAt.set(stuckKey, nowMs);
            if (log) log.warn(`[PlayerCorpOps] ${op.opID} ${attendee.characterID} is still returning ${Math.round((nowMs - Number(attendee.returnArrivesAtMs)) / 60000)} min after its return time (gate ${gate}): a repair/ammo step already started, so custody is kept and it is not booked home`);
          }
        }
        if (typeof deps.readIssuedAmmoUse === "function" && attendee.issuedHullItemID && COMBAT_TYPES.has(op.type)) {
          if (Number(attendee.ammoUseRetryAtMs) > nowMs) continue;
          if (squads?.departurePending?.(op, attendee.characterID)) {
            attendees[id] = { ...attendee, ammoUseRetryAtMs: nowMs + RETRY_MS };
            changed = true;
            continue;
          }
          if (!attendee.issuedAmmoUse) {
            const proof = deps.readIssuedAmmoUse(op, attendee);
            if (!proof?.success || proof.data) {
              attendees[id] = { ...attendee,
                ...(proof?.data ? { issuedAmmoUse: proof.data } : {}),
                ammoUseRetryAtMs: proof?.success ? nowMs + 1 : nowMs + RETRY_MS,
              };
              changed = true;
              continue;
            }
          } else if (!flushPaymentRows() || !deps.acknowledgeIssuedAmmoUse(op, attendee, attendee.issuedAmmoUse)) {
            attendees[id] = { ...attendee, ammoUseRetryAtMs: nowMs + RETRY_MS };
            changed = true;
            continue;
          }
        }
        if (Number(attendee.departureRetryAtMs) > nowMs) continue;
        if (squads?.departurePending?.(op, attendee.characterID)) {
          attendees[id] = { ...attendee, departureRetryAtMs: nowMs + RETRY_MS };
          changed = true;
          continue;
        }
        const homeAtMs = Number(attendee.returnArrivesAtMs);
        if (requiresHomeRepair(op, attendee)) {
          const key = holdRef(op.opID, attendee.characterID);
          if (repairing.has(key) || Number(attendee.homeRepair?.retryAtMs) > nowMs) continue;
          const care = attendee.homeRepair || { retryAtMs: nowMs };
          if (!care.retired) {
            if (!attendee.homeRepair) {
              attendees[id] = { ...attendee, homeAtMs, homeRepair: care };
              changed = true;
            }
            dueRepairs.push(attendees[id]);
            continue;
          }
          repairRowsConfirmed ??= flushPaymentRows();
          if (!repairRowsConfirmed) {
            attendees[id] = { ...attendee, homeRepair: { ...care, retryAtMs: nowMs + RETRY_MS } };
            changed = true;
            continue;
          }
        }
        attendees[id] = { ...attendee, state: "home", homeAtMs,
          ...(attendee.homeRepair?.retired ? { careerResumeAtMs: Math.max(homeAtMs, nowMs) } : {}) };
        landed.push(attendees[id]);
        changed = true;
      }
    }
    op = { ...op, attendees };
    if (op.status === "returning") {
      const waiting = Object.values(attendees).filter((entry) => entry.state === "returning");
      if (waiting.length) {
        noteWait(opID, `${waiting.length} returning member(s) not home yet (` + waiting.map((entry) =>
          `${entry.characterID}: ${returningGateOf(op, entry, nowMs) || "due"}`).join(", ") + ")", nowMs);
      }
    }
    for (const text of stuckEvents) op = { ...op, events: event(op, text, nowMs) };
    if (op.status === "rallying") {
      const stillTravelling = Object.values(attendees).some((entry) => entry.state === "travelling" || entry.state === "docked");
      if (!stillTravelling) {
        op = { ...op, status: "running", runningAtMs: nowMs, chunkedThroughMs: nowMs, events: event(op, "Everyone at staging: running", nowMs) };
        if (holdLimitMinutes(op)) op.holdSinceMs = nowMs; // the hold clock starts here
        if (op.type === "roam") {
          const firstID = op.route.systemIDs[0];
          op = {
            ...op,
            route: {
              ...op.route,
              index: 0,
              phase: "dwell",
              dwellUntilMs: nowMs + ROAM_DWELL_MS,
              visits: [{ index: 0, systemID: firstID, arrivedAtMs: nowMs }],
            },
            events: event(op, `Roaming: ${systemName(firstID)}`, nowMs),
          };
        }
        changed = true;
      }
    }
    if (op.status === "running") {
      const settled = settleRunning(op, nowMs);
      if (settled !== op) { op = settled; changed = true; }
      if (op.endWhy || (op.returnAfterAmmo && !op.ammoRetryAtMs)) {
        const why = op.returnAfterAmmo || op.endWhy;
        const { endWhy, ...rest } = op;
        return startReturn(row, rest, nowMs, why, true);
      }
    }
    const everyoneHome = op.status === "returning" &&
      !Object.values(op.attendees).some((entry) => entry.state === "returning");
    if (everyoneHome && !COMBAT_TYPES.has(op.type) && op.payoutTermsVersion !== 2) {
      const result = finishOp(row, op, nowMs);
      if (members.publishMember) for (const attendee of landed) members.publishMember(attendee.characterID);
      return result;
    }
    let saved = changed ? saveOp(row, op) : (schedule(op), { success: true });
    if (!saved.success) return saved;
    // P7: Local shows a member in the system of its LAST presence publish; staged/returning flips changed the
    // presence (presenceOf) without one. One batch (every flipped attendee, no cap, no persistence); landed members
    // publish through releaseMember/finishOp.
    if (changed && members.publishMember) {
      const landedIDs = new Set(landed.map((attendee) => String(attendee.characterID)));
      const flipped = Object.keys(op.attendees || {}).filter((id) => !landedIDs.has(String(id)) &&
        found.attendees?.[id] && found.attendees[id].state !== op.attendees[id].state);
      for (const id of flipped) members.publishMember(toPositiveInt(op.attendees[id].characterID, 0) || Number(id));
    }
    const career = settleCareerReleases(saved.data?.row || row, op, nowMs);
    if (!career.success) return career;
    row = career.row; op = career.op; saved = { success: true, data: { row, op } };
    for (const attendee of landed) releaseMember(op, op.attendees[attendee.characterID] || attendee);
    if (dueRepairs.length > 0) {
      for (const attendee of dueRepairs) runIssuedHomeRepair(op, attendee);
      schedule(op);
    }
    if (everyoneHome) {
      // The roster has landed. A held wallet may delay the report, but the
      // members can resume their careers from their recorded arrival.
      return finishOp(saved.data?.row || row, op, nowMs);
    }
    if (changed) notifySquads("onRoster", op);
    return { success: true, data: { op } };
  }

  function requiresHomeRepair(op, attendee) {
    return typeof repairIssuedShip === "function" && (COMBAT_TYPES.has(op.type) || op.payoutTermsVersion === 2) &&
      Boolean(attendee.homeRepair || (!op.payment && attendee.issuedHullItemID));
  }

  const repairWaitLogged = new Set();

  function runIssuedHomeRepair(op, attendee) {
    const key = holdRef(op.opID, attendee.characterID);
    repairing.add(key);
    const startedAtMs = now();
    repairingSince.set(key, startedAtMs);
    let saved = false;
    void Promise.resolve().then(async () => {
      let result;
      const prior = attendee.homeRepair.receipt;
      try {
        if (!flushPaymentRows()) result = refusal("PLAYER_CORP_HOME_REPAIR_SAVE_PENDING");
        else if (prior) result = await acknowledgeIssuedRepair(prior);
        else if (!moneyFlowEnabled()) result = refusal("PLAYER_CORP_MONEY_FLOW_STOPPED");
        else result = await repairIssuedShip(op, attendee);
      } catch (error) {
        result = refusal(error.message || "PLAYER_CORP_HOME_REPAIR_PENDING");
      }
      const current = findOp(op.corporationID, op.opID);
      const selected = current.op?.attendees[attendee.characterID];
      if (selected?.state !== "returning" || selected.issuedHullItemID !== attendee.issuedHullItemID ||
          selected.homeRepair?.retired || selected.homeRepair?.receipt?.operationID !== prior?.operationID) return;
      const receipt = result?.data;
      const done = result?.success === true && result.durable === true && receipt?.itemID === attendee.issuedHullItemID &&
        receipt.operationID === "assigned-repair:" + op.opID + ":" + attendee.characterID &&
        Number.isFinite(receipt.chargedAmount) && receipt.chargedAmount >= 0;
      const waitReason = result?.errorMsg || "PLAYER_CORP_HOME_REPAIR_PENDING";
      const nowT = now();
      // Item 26c: a refused repair (custody/money) logs once per attendee and reason, and is bounded: after
      // HOME_REPAIR_GIVE_UP_MS the repair is skipped (no charge, no custody change) and the member is booked home.
      // A care saved by an older version has no reachedRuntime flag: a saved waitReason that is not one of our own refusals is a runtime answer.
      const savedReason = selected.homeRepair?.waitReason;
      const wasRuntime = Boolean(selected.homeRepair?.reachedRuntime) || (Boolean(savedReason) && !HOME_REPAIR_OWN_REFUSALS.has(savedReason));
      const reachedRuntime = wasRuntime || result?.success === true ||
        (Boolean(result?.errorMsg) && !HOME_REPAIR_OWN_REFUSALS.has(result.errorMsg));
      // The give-up clock starts at the FIRST custody refusal (not at arrival), and only while the runtime was never reached.
      const custodyRefusal = waitReason === "PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING";
      const waitSinceMs = Number(selected.homeRepair?.waitSinceMs) || (custodyRefusal ? nowT : 0);
      const refused = !prior && !reachedRuntime && result?.success !== true && HOME_REPAIR_GIVE_UP_REASONS.has(waitReason);
      const giveUp = !done && refused && waitSinceMs > 0 && nowT - waitSinceMs >= HOME_REPAIR_GIVE_UP_MS;
      if (!done && !(prior && result?.success && result.durable)) {
        const logKey = key + "|" + waitReason;
        if (!repairWaitLogged.has(logKey)) {
          repairWaitLogged.add(logKey);
          const where = result?.detail ? ` (hull at ${result.detail.hullLocationID}, home ${result.detail.homeStationID}, op saved ${result.detail.opHomeStationID})` : "";
          if (log) log.warn(`[PlayerCorpOps] ${op.opID} home repair of ${attendee.characterID} waits: ${waitReason}${where}`);
        }
      }
      if (giveUp && log) log.warn(`[PlayerCorpOps] ${op.opID} home repair of ${attendee.characterID} gave up after ${Math.round((nowT - waitSinceMs) / 60000)} min (${waitReason}): repair skipped, booked home`);
      const care = prior && result?.success && result.durable
        ? { receipt: prior, retired: true, retryAtMs: 0 }
        : done ? { receipt, retryAtMs: 0 }
          : giveUp ? { retired: true, skipped: true, skipReason: waitReason, skippedAtMs: nowT, retryAtMs: 0,
            receipt: { itemID: attendee.issuedHullItemID, operationID: "skipped-repair:" + op.opID + ":" + attendee.characterID,
              chargedAmount: 0, skipped: true } }
            : { ...selected.homeRepair, retryAtMs: nowT + RETRY_MS, waitReason, ...(waitSinceMs ? { waitSinceMs } : {}),
              ...(reachedRuntime ? { reachedRuntime: true } : {}) };
      saved = saveOp(current.row, { ...current.op, attendees: { ...current.op.attendees,
        [attendee.characterID]: { ...selected, homeRepair: care },
      } }).success;
    }).catch(error => {
      if (log) log.warn("[PlayerCorpOps] issued home repair failed: " + error.message);
    }).finally(() => {
      // P5 B2: only the run that owns the slot clears it (a dropped hung run finishing late must not clear a newer one).
      if (repairingSince.get(key) === startedAtMs) { repairing.delete(key); repairingSince.delete(key); }
      const current = findOp(op.corporationID, op.opID).op;
      if (!current || stopped) return;
      if (saved) schedule(current);
      else {
        queue.schedule(op.opID, now() + RETRY_MS, null);
        armTimer();
      }
    });
  }

  // The member is home: the directory shows it docked again, and its idle
  // windows resume from its arrival.
  function releaseMember(op, attendee) {
    const characterID = toPositiveInt(attendee.characterID, 0);
    if (strictCareerRelease(op) && !careerReleaseReady(op, attendee)) return;
    dropAttending(characterID, op.opID, op.corporationID); // the index and the ledger hold
    restoreStagedHull(characterID, attendee.stagedFromHullID, attendee.hullID);
    // Always: saveOp has already dropped a landed member from the index, and
    // endOp is idempotent when finishOp released it first.
    if (simulation && !strictCareerRelease(op)) simulation.endOp(characterID, op.opID, Number(attendee.careerResumeAtMs) || Number(attendee.homeAtMs) || now());
    if (members.publishMember) members.publishMember(characterID);
  }

  // Virtual mining at staging, chunk by chunk, for staged miners while the
  // squads are not on grid. Each chunk is one roid transaction keyed by op,
  // member and chunk, so the belt depletes exactly once.
  function miningRecoveryPending(op, nowMs) {
    return op.type === "mining" && (Boolean(op.pendingMiningChunk) || squads?.hasPendingMiningRecovery?.(op, nowMs) === true);
  }

  function settleChunks(opArg, nowMs) {
    if (!idleMining || opArg.type !== "mining" || miningRecoveryPending(opArg, nowMs) || miningQuotes.has(opArg.opID)) return opArg;
    // Waiting for the CEO's order: no ore, and no chunk clock either (the
    // order starts it), so nothing is mined retroactively.
    if (waitsForOrder(opArg)) return opArg;
    let op = opArg;
    let through = Number(op.chunkedThroughMs) || Number(op.runningAtMs) || 0;
    if (!through || op.status !== "running") return op;
    let guard = 0;
    while (through + CHUNK_MS <= nowMs && guard < 48) {
      guard += 1;
      const chunkEnd = through + CHUNK_MS;
      if (op.oreAppraisalTerms === 1) {
        const sink = {};
        const plans = [...plannedMiningContributions(op, through, chunkEnd, nowMs, sink)];
        op = noteSiteGone(op, sink, nowMs);
        if (plans.length) return { ...op, pendingMiningChunk: { through, chunkEnd, index: op.chunks || 0, plans } };
      } else {
        op = mineChunk(op, through, chunkEnd, nowMs);
      }
      through = chunkEnd;
      op = { ...op, chunkedThroughMs: through, chunks: (op.chunks || 0) + 1 };
    }
    return op;
  }

  function mineChunk(op, startMs, endMs, nowMs) {
    const sink = {};
    for (const { characterID, plan } of plannedMiningContributions(op, startMs, endMs, nowMs, sink)) {
      const result = idleMining.commit(plan, nowMs);
      if (result.success) op = absorbLive(op, { byCharacter: { [characterID]: { ore: result.data.ore || [] } } });
    }
    return noteSiteGone(op, sink, nowMs);
  }

  // Item 18 C: the ordered site is gone, mined out or unusable: the chunk mined nothing (never another
  // belt's ore). One log line and one op event per site, so the CEO sees it and picks again.
  function noteSiteGone(op, sink, nowMs) {
    const siteID = toPositiveInt(sink && sink.siteGoneID, 0);
    if (!siteID || toPositiveInt(op.siteGoneNotedID, 0) === siteID) return op;
    if (log && typeof log.warn === "function") log.warn(`[PlayerCorpOps] ${op.opID}: mining site ${siteID} gone or mined out; chunk mined nothing`);
    return { ...op, siteGoneNotedID: siteID, events: event(op, `Site ${siteID} gone or mined out: nobody mines until you pick a new site`, nowMs) };
  }

  function* plannedMiningContributions(op, startMs, endMs, nowMs, sink = null) {
    const live = squads && typeof squads.isLive === "function" && squads.isLive(op);
    if (live) return;
    const beltID = minerGoBelt(op) || null;
    if (!beltID) return;
    for (const [id, attendee] of Object.entries(op.attendees)) {
      if (attendee.slot !== "miner" || !isFighter(attendee)) continue;
      const fromMs = Math.max(startMs, Number(attendee.stagedAtMs) || startMs);
      if (fromMs >= endMs) continue;
      const member = store.getMember(toPositiveInt(id, 0));
      if (!member) continue;
      const found = rungOf(member, attendee.shipTypeID);
      if (!found || !Array.isArray(found.rung.modules) || found.rung.modules.length === 0) continue;
      const actor = members.getMemberActor(attendee.characterID);
      const key = `pco:${op.opID}:${attendee.characterID}:${op.chunks || 0}`;
      const planned = idleMining.plan({
        homeSystemID: op.staging.solarSystemID,
        jumpRange: 0,
        preferBeltID: beltID,
        onSite: true,
        shipTypeID: attendee.shipTypeID,
        modules: found.rung.modules,
        charges: found.rung.charges || [],
        pilotSkills: actor && Array.isArray(actor.pilotSkills) ? actor.pilotSkills : [],
        windowMs: endMs - fromMs,
        spread: 0,
        random: createRandom ? createRandom(key) : Math.random,
        nowMs,
      });
      if (planned.success) yield { characterID: attendee.characterID, plan: { ...planned.data, key, characterID: attendee.characterID } };
      else if (sink && planned.errorMsg === "SITE_GONE") sink.siteGoneID = beltID;
    }
  }

  function acceptVirtualMiningChunk(row, op, nowMs) {
    const chunk = op.pendingMiningChunk;
    const retry = (deadline = nowMs + RETRY_MS) => {
      queue.schedule(op.opID, deadline, null);
      armTimer();
      return { success: true, data: { op, pending: true } };
    };
    if (!flushPaymentRows()) return retry();
    if (chunk.accepted) {
      // The quantities, quote and chunk cursor are already one durable save.
      // Clear the scheduling marker only after that save is acknowledged.
      const { pendingMiningChunk, ...accepted } = op;
      return saveOp(row, accepted);
    }
    if ((Number(op.chunkedThroughMs) || Number(op.runningAtMs)) !== chunk.through || (op.chunks || 0) !== chunk.index) {
      return refusal("PLAYER_CORP_MINING_CHUNK_CHANGED");
    }
    if (!chunk.contributions) {
      const contributions = {};
      for (const { characterID, plan } of chunk.plans) {
        const result = idleMining.commit(plan, nowMs);
        if (!result.success) return retry();
        const ore = result.data?.ore || [];
        if (ore.length) contributions[characterID] = { ore };
      }
      const saved = saveOp(row, { ...op, pendingMiningChunk: { ...chunk, plans: [], contributions } });
      return saved.success ? saved : retry();
    }
    let ore = {};
    for (const contribution of Object.values(chunk.contributions)) ore = addOre(ore, contribution.ore);
    const lines = oreList(ore);
    const fingerprint = "virtual-mining:" + chunk.index;
    const quote = lines.length ? queueOreAppraisal(op, fingerprint, lines) : [];
    if (!quote) return retry();
    const appraisal = applyOreAppraisal(op, quote);
    if (!appraisal) return refusal("PLAYER_CORP_ORE_APPRAISAL_INVALID");
    const accepted = absorbLive(op, { byCharacter: chunk.contributions });
    const saved = saveOp(row, { ...accepted, oreAppraisal: appraisal, chunkedThroughMs: chunk.chunkEnd, chunks: chunk.index + 1,
      pendingMiningChunk: { accepted: true } });
    if (!saved.success) return retry();
    if (miningQuotes.get(op.opID)?.fingerprint === fingerprint) miningQuotes.delete(op.opID);
    return saved;
  }

  // ---- combat ops ----

  // Where an op's fleet is: a roam's current stop (or the system it is
  // jumping into), else the staging system.
  function currentSystemOf(op) {
    if (op.type === "roam" && op.route && Array.isArray(op.route.systemIDs)) {
      return toPositiveInt(op.route.systemIDs[Math.min(op.route.index || 0, op.route.systemIDs.length - 1)], 0) ||
        op.staging.solarSystemID;
    }
    return op.staging.solarSystemID;
  }

  // the systems a player may watch an op from: where it is, and
  // for a roam mid-jump also the system it is leaving.
  function systemsToWatch(op) {
    const here = currentSystemOf(op);
    const route = op.type === "roam" ? op.route : null;
    if (route && route.phase === "jump" && Array.isArray(route.systemIDs)) {
      const from = toPositiveInt(route.systemIDs[(Number(route.index) || 0) - 1], 0);
      if (from && from !== here) return [from, here];
    }
    return [here];
  }

  function settleRunning(op, nowMs) {
    if (careerAdmissionPending(op)) return op;
    if (op.status !== "running" || Number(op.ammoRetryAtMs) > nowMs) return op;
    if (op.type === "fleet") return settleFleetChunks(op, nowMs);
    if (op.type === "roam") return stepRoam(op, nowMs);
    return settleChunks(op, nowMs);
  }

  function fighters(op) {
    return Object.values(op.attendees || {}).filter(isFighter);
  }

  function isAnyoneOnTheWay(op) {
    return Object.values(op.attendees || {}).some((attendee) => attendee.state === "travelling" || attendee.state === "docked");
  }

  function isLiveNow(op) {
    return Boolean(squads && typeof squads.isLive === "function" && squads.isLive(op));
  }

  function observerReturnReason(op) {
    if (!virtualDungeonCombat?.requiresObserver?.(op)) return null;
    return `${op.target.name || "Target"} requires an observer for its existing combat wave`;
  }

  function returnFromObserverRequiredSite(op, reason, chunk, chunkEndMs, nowMs) {
    if (!op.ammoRetryAtMs) return { ...op, endWhy: reason };
    // The observed chunk may have planned a stock withdrawal before the
    // observer left. Only replay keys already recorded for this exact slot.
    const settled = burnAmmo(op, chunk, Object.values(op.attendees), chunkEndMs, true);
    if (!settled) return { ...op, ammoRetryAtMs: nowMs + RETRY_MS };
    const { ammoRetryAtMs, ...reconciled } = settled;
    return { ...reconciled, endWhy: reason };
  }

  // A fleet op fought off grid, chunk by chunk. A chunk while the squads are
  // on grid is theirs: they credit what they kill (creditLiveCombat).
  function settleFleetChunks(opArg, nowMs, acceptedOnly = false) {
    if (opArg.target?.cleared) return opArg;
    let op = adoptHold(opArg, nowMs);
    let through = Number(op.chunkedThroughMs) || Number(op.runningAtMs) || 0;
    if (!through) return op;
    // Whole chunks up to now; past a hold op's deadline also the chunk the
    // deadline falls in, cut at the deadline, so the last minutes of a hold
    // are fought and paid for those minutes only. Nothing is fought past the
    // deadline (none with no time limit: the deadline is then Infinity).
    const deadlineMs = holdDeadlineMs(op);
    const lastChunkEndMs = nowMs >= deadlineMs ? deadlineMs + CHUNK_MS - 1 : nowMs;
    let guard = 0;
    while (through < deadlineMs && through + CHUNK_MS <= lastChunkEndMs && guard < MAX_FLEET_CHUNKS_PER_SETTLE && !op.endWhy) {
      guard += 1;
      const chunk = op.chunks || 0;
      const chunkEndMs = Math.min(through + CHUNK_MS, deadlineMs);
      let fought;
      const accepted = virtualDungeonCombat && dungeonTarget(op.target)
        ? virtualDungeonCombat.recover(op, chunk, chunkEndMs) : null;
      if (acceptedOnly && !accepted) break;
      if (accepted || !isLiveNow(op)) {
        if (!accepted && Number(op.virtualSiteRetryAtMs) > nowMs) return op;
        if (dungeonTarget(op.target) && !targetProgress(op.target)) {
          const reason = !accepted && observerReturnReason(op);
          if (reason) return returnFromObserverRequiredSite(op, reason, chunk, chunkEndMs, nowMs);
          // Unknown target work stays owned, with the existing queue delay.
          // In particular, do not consume its chunk/time frontier or ammo.
          op = { ...op, target: { ...op.target,
            progressHold: op.target.progressHold || "Dungeon target progress unproven",
            progressRetryAtMs: nowMs + RETRY_MS } };
          break;
        }
        fought = accepted?.pending ? null : fightChunk(op, chunk, chunkEndMs, chunkEndMs - through, accepted);
      } else {
        // Tracked issued fits spend their real ammunition on grid.
        fought = burnAmmo(op, chunk, fighters(op), chunkEndMs, false, true);
      }
      if (fought === false) {
        const reason = observerReturnReason(op);
        return reason ? returnFromObserverRequiredSite(op, reason, chunk, chunkEndMs, nowMs)
          : { ...op, virtualSiteRetryAtMs: nowMs + RETRY_MS };
      }
      if (!fought) return { ...op, ammoRetryAtMs: nowMs + RETRY_MS };
      const { ammoRetryAtMs, virtualSiteRetryAtMs, ...settled } = fought;
      through = chunkEndMs;
      op = { ...settled, chunkedThroughMs: through, chunks: chunk + 1 };
      if (acceptedOnly || op.returnAfterAmmo || pendingLiveLossOf(op)) break;
      // A fleet that moves to another system has nobody staged while it flies there: it is not empty.
      if (!op.endWhy && fighters(op).length === 0 && Object.keys(op.attendees).length > 0 && !isAnyoneOnTheWay(op)) {
        op = { ...op, endWhy: "No ships left on the op" };
      }
    }
    if (!op.endWhy && nowMs >= deadlineMs) op = { ...op, endWhy: HOLD_LIMIT_WHY };
    return op;
  }

  function stockAmmoUsageOf(op) {
    if (op.stockAmmoUsage) return op.stockAmmoUsage;
    // Operations already under way at upgrade can have older loads with only
    // a slot marker or resolved stop. Later receipts establish a subtotal.
    if (Number.isInteger(op.ammoSlot) || op.route?.visits?.some(visit => visit.resolved)) {
      return { roundsByType: {}, complete: false };
    }
    return null;
  }

  // Each armed pilot's stock draw is keyed by op, 20-minute slot or roam
  // stop, and member. The op saves receipt quantities and its frontier
  // together. Partial replay tracks only the members with saved draws so the
  // remaining pilots can still draw if combat resumes within that slot.
  function burnAmmo(opArg, unitOrChunk, present, atMs, replayOnly = false, physical = false) {
    if (!ammo) return opArg;
    // Saved stock keys still belong to their original slot after a role change.
    let armed = replayOnly ? present : present.filter(attendee =>
      (attendee.fleetRole === "dps" || attendee.fleetRole === "tackle") &&
      !(deps.physicalAmmoAccounting && physical && attendee.issuedHullItemID));
    let op = opArg;
    let unit = unitOrChunk;
    let slot = null;
    let settledInSlot = [];
    if (typeof unitOrChunk === "number") {
      slot = Math.floor(unitOrChunk / AMMO_CHUNKS_PER_LOAD);
      const previous = Number.isInteger(op.ammoSlot) ? op.ammoSlot : -1;
      if (previous > slot || (previous === slot && !Array.isArray(op.ammoSlotMembers))) return op;
      if (previous === slot) {
        settledInSlot = op.ammoSlotMembers;
        armed = armed.filter(attendee => !settledInSlot.includes(attendee.characterID));
      }
      unit = `slot:${slot}`;
    }
    if (armed.length === 0) return op;
    let drawn;
    try {
      drawn = ammo({ corporationID: op.corporationID, opID: op.opID, unit, attendees: armed, atMs, replayOnly });
    } catch (error) {
      if (log) log.warn(`[PlayerCorpOps] ${op.opID} ammo for ${unit} failed: ${error.message}`);
      return null;
    }
    if (drawn?.pending) return null;
    if (replayOnly && !drawn?.settledCharacterIDs?.length) return op;
    const missing = toPositiveInt(drawn && drawn.missing, 0);
    const priorUsage = stockAmmoUsageOf(op);
    if (drawn?.roundsByType || drawn?.loads || priorUsage) {
      const roundsByType = { ...priorUsage?.roundsByType };
      for (const [typeID, quantity] of Object.entries(drawn?.roundsByType || {})) {
        roundsByType[typeID] = (roundsByType[typeID] || 0) + quantity;
      }
      op = { ...op, stockAmmoUsage: {
        roundsByType,
        complete: priorUsage?.complete !== false && Boolean(drawn?.roundsByType) && !drawn?.unverifiedLoads,
      } };
    }
    if (slot !== null) {
      const { ammoSlotMembers, ...rest } = op;
      const settled = replayOnly ? drawn.settledCharacterIDs : armed.map(attendee => attendee.characterID);
      op = { ...rest, ammoSlot: slot, ammoSlotMembers: [...settledInSlot, ...settled] };
    }
    return missing > 0 ? { ...op, ammoShort: (Number(op.ammoShort) || 0) + missing } : op;
  }

  // durationMs: how much of the chunk is fought (less than CHUNK_MS only for
  // the one a hold op's deadline cuts).
  function captureIssuedLosses(op, lostIDs) {
    const lost = [];
    for (const characterID of lostIDs) {
      const attendee = op.attendees[characterID];
      const member = store.getMember(characterID);
      const hull = member?.hangar.find(row => row.hullID === member.activeHullID);
      if (!hull?.itemID || member.corporationID !== op.corporationID ||
          !isFighter(attendee) || attendee.shipTypeID !== hull.typeID) return null;
      const ownerID = hull.source === "corp" ? member.corporationID : hull.source === "issued" ? characterID : null;
      const route = ownerID ? issuedHullRoute(hull.itemID, ownerID, hull.typeID) : null;
      if (!route) return null;
      const loss = { characterID, ...route };
      if (attendee.issuedHullItemID && typeof deps.readIssuedAmmoUse === "function") {
        if (route.itemID !== attendee.issuedHullItemID) return null;
        const proof = deps.readIssuedAmmoUse(op, attendee);
        if (!proof?.success) return null;
        if (proof.data) loss.issuedAmmoUse = proof.data;
      }
      lost.push(loss);
    }
    return lost;
  }

  function bookIssuedLosses(op, losses) {
    for (const loss of losses) {
      const { characterID, itemID } = loss;
      if (!members.recordLoss?.({ corporationID: op.corporationID, characterID, key: `op:${op.opID}:${characterID}`,
        hullItemID: itemID, issuedLoss: loss, solarSystemID: op.staging.solarSystemID })?.success) return false;
    }
    return true;
  }

  function fightChunk(opArg, chunk, atMs, durationMs = CHUNK_MS, accepted = null) {
    let op = opArg;
    const target = op.target || { kind: "hold" };
    const present = fighters(op);
    if (present.length === 0) return op;
    const usesDungeon = Boolean(virtualDungeonCombat && dungeonTarget(target));
    const prepared = usesDungeon && !accepted ? virtualDungeonCombat.prepare(op, chunk, atMs) : null;
    // No outcome or ammo write was started. Recalling is still safe.
    if (usesDungeon && !accepted && !prepared) return false;
    const rolled = accepted || combatRules.rollFleetChunk({
      kind: target.kind,
      difficulty: target.difficulty, // danger follows the site's difficulty
      // the squad against the site (issue 516): pace and kills follow it
      strength: target.strength,
      siteHulls: target.hulls,
      ...(dungeonTarget(target) ? { remainingSiteHulls: prepared?.available ?? (targetProgress(target).totalHulls - targetProgress(target).creditedHulls) } : {}),
      siteValue: target.value,
      security: systemSecurity(op.staging.solarSystemID),
      remainingValue: target.kind === "hold" ? null : prepared?.quotedValue ?? (Number(target.remainingValue) || 0),
      attendees: present,
      hours: prepared?.available === 0 ? 0 : durationMs / 3_600_000,
      random: createRandom ? createRandom(`pco:${op.opID}:fight:${chunk}`) : Math.random,
      riskMultiplier: riskMultiplier(),
    });
    const issued = usesDungeon && !accepted ? captureIssuedLosses(op, rolled.losses) : [];
    if (!issued) return null;
    const outcome = usesDungeon && !accepted
      ? virtualDungeonCombat.apply(op, chunk, atMs, rolled, prepared, issued) : rolled;
    if (!outcome || (outcome.issuedLosses && !bookIssuedLosses(op, outcome.issuedLosses))) return null;
    op = creditCombat(op, {
      bounty: outcome.bounty,
      loot: outcome.loot,
      kills: outcome.kills,
      credited: present.filter((attendee) => attendee.fleetRole === "dps" || attendee.fleetRole === "tackle"),
      engagement: {
        atMs,
        systemID: op.staging.solarSystemID,
        live: false,
        engaged: outcome.earned > 0,
        text: outcome.earned > 0
          ? `Fought at ${target.name || "the target"}: ${outcome.kills} kill(s)`
          : outcome.stalled
            ? `Too weak to fight at ${target.name || "the target"}`
            : `Nothing to fight at ${target.name || "the target"}`,
      },
    });
    if (target.kind !== "hold") {
      const progress = dungeonTarget(target) ? targetProgress(target) : null;
      op = { ...op, target: { ...op.target, remainingValue: outcome.remainingValue,
        ...(progress ? { killProgress: { ...progress, creditedHulls: progress.creditedHulls + outcome.kills,
          ...(outcome.settledHulls === undefined ? {} : { schema: 2, settledHulls: outcome.settledHulls }) } } : {}),
        ...(outcome.nativeDebit === undefined ? {} : { canonicalNativeDebit: outcome.nativeDebit }) } };
    }
    // A replay can have a different outcome after an observer goes away. Even
    // without new earnings, reconcile any stock already committed for the slot.
    op = burnAmmo(op, chunk, present, atMs, outcome.earned <= 0);
    if (!op) return null;
    // Accepted losses can replay after the original item has been deleted.
    // Carry the prior observed usage from the site receipt with the exact loss.
    for (const loss of outcome.issuedLosses || []) {
      if (!loss.issuedAmmoUse) continue;
      const attendee = op.attendees[loss.characterID];
      op.attendees[loss.characterID] = { ...attendee, issuedAmmoUse: loss.issuedAmmoUse };
    }
    op = usesDungeon
      ? applyLosses(op, outcome.losses, op.staging.solarSystemID, atMs, Boolean(outcome.issuedLosses))
      : stageNonSiteLosses(op, outcome.losses, op.staging.solarSystemID, atMs);
    if (!op) return null;
    if (outcome.cleared) op = { ...op, target: { ...op.target, cleared: true, remainingValue: 0 }, endWhy: `${target.name || "Target"} cleared` };
    // A squad at or under the bar (a hull lost, a site rated after the call)
    // earns nothing here and would only go on rolling losses: it goes home,
    // as the pilot brain warps it out on grid (issue 516).
    if (!op.endWhy && outcome.stalled) {
      op = { ...op, endWhy: `Squad too weak for ${target.name || "the target"} (${describeCheck(outcome.strength)})` };
    }
    return op;
  }

  // Adds proceeds to the op: { bounty, loot, kills, credited: [attendee],
  // engagement }. Kills are shared out over the credited attendees.
  function creditCombat(opArg, credit) {
    const combat = opArg.combat || { bounty: 0, loot: 0, kills: 0, engagements: [] };
    const kills = toPositiveInt(credit.kills, 0);
    const attendees = { ...opArg.attendees };
    const credited = (credit.credited || []).filter((attendee) => attendees[attendee.characterID]);
    credited.forEach((attendee, index) => {
      const share = Math.floor(kills / credited.length) + (index < kills % credited.length ? 1 : 0);
      const current = attendees[attendee.characterID];
      attendees[attendee.characterID] = { ...current, kills: (current.kills || 0) + share };
    });
    const engagements = credit.engagement
      ? [...(combat.engagements || []), credit.engagement].slice(-MAX_ENGAGEMENTS_KEPT)
      : combat.engagements || [];
    return {
      ...opArg,
      attendees,
      combat: {
        ...combat,
        bounty: Math.round(((Number(combat.bounty) || 0) + (Number(credit.bounty) || 0)) * 100) / 100,
        loot: Math.round(((Number(combat.loot) || 0) + (Number(credit.loot) || 0)) * 100) / 100,
        kills: (combat.kills || 0) + kills,
        engagements,
      },
    };
  }

  function stageNonSiteLosses(op, lostIDs, solarSystemID, atMs) {
    if (!lostIDs?.length) return op;
    const attendees = { ...op.attendees };
    const legacy = [];
    for (const characterID of lostIDs) {
      const attendee = attendees[characterID];
      if (!isFighter(attendee)) continue;
      const member = store.getMember(characterID);
      const hull = member?.hangar.find(row => row.hullID === attendee.hullID);
      if (!attendee.issuedHullItemID && !hull?.itemID) {
        legacy.push(characterID);
        continue;
      }
      if (!hull?.itemID || member.corporationID !== op.corporationID || hull.typeID !== attendee.shipTypeID ||
          (attendee.issuedHullItemID && hull.itemID !== attendee.issuedHullItemID)) return null;
      const ownerID = hull.source === "issued" ? characterID : hull.source === "corp" ? member.corporationID : null;
      const route = ownerID && issuedHullRoute?.(hull.itemID, ownerID, hull.typeID);
      if (!route || route.itemID !== hull.itemID) return null;
      const issued = { ...attendee, issuedHullItemID: hull.itemID };
      const proof = deps.readIssuedAmmoUse?.(op, issued);
      if (proof && !proof.success) return null;
      // Save the exact casualty with the result. The ordinary Ops deadline can
      // then use its loss owner after the row is durable, even on a cold boot.
      attendees[characterID] = {
        ...issued,
        ...(proof?.data ? { issuedAmmoUse: proof.data } : {}),
        pendingLiveLoss: { ...route, characterID, solarSystemID, atMs },
      };
    }
    return applyLosses({ ...op, attendees }, legacy, solarSystemID, atMs);
  }

  // R13 (F1): a member whose hull is gone leaves this op's flight claim too (only this op's own claim), so a
  // member that lost its ship is not held by the op after it. Called from both loss paths (applyLosses, markLost).
  function clearLostFlightClaim(op, characterID) {
    const lostFlights = flightsOf();
    const lostID = toPositiveInt(characterID, 0);
    const lostMover = lostFlights && typeof lostFlights.get === "function" ? lostFlights.get(lostID) : null;
    if (!lostMover || lostMover.opID !== op.opID) return;
    const cleared = typeof lostFlights.clearOp === "function" ? lostFlights.clearOp(lostID)
      : typeof lostFlights.saveFlight === "function" ? lostFlights.saveFlight(lostID, { opID: null }) : { success: true };
    if (cleared && cleared.success === false) {
      if (log) log.warn(`[PlayerCorpOps] ${op.opID} loss claim not cleared for ${characterID}: ${cleared.errorMsg}`);
      return;
    }
    lostMover.opID = null;
  }

  // Hulls lost on the op: off the op, and the member's loss is booked with an
  // op key, which files its SRP claim (cause "op") and pods it home.
  function applyLosses(opArg, characterIDs, solarSystemID, atMs, alreadyBooked = false) {
    let op = opArg;
    for (const characterID of characterIDs || []) {
      const attendee = op.attendees[characterID];
      if (!attendee || attendee.state === "lost") continue;
      op = {
        ...op,
        attendees: { ...op.attendees, [characterID]: { ...attendee, state: "lost", lost: true, lostAtMs: atMs } },
        events: event(op, `${attendee.name} lost its ${attendee.shipName}`, atMs),
      };
      dropAttending(toPositiveInt(characterID, 0), op.opID, op.corporationID);
      if (simulation) simulation.endOp(characterID, op.opID, atMs);
      clearLostFlightClaim(op, characterID);
      if (!alreadyBooked && typeof members.recordLoss === "function") {
        const lost = members.recordLoss({ characterID, solarSystemID, key: `op:${op.opID}:${characterID}` });
        if (lost && lost.success === false && log) log.warn(`[PlayerCorpOps] ${op.opID} loss of ${characterID} not booked: ${lost.errorMsg}`);
      }
    }
    return op;
  }

  // G7: where a roam stop's flights land: a station of the system, else its fallback anchor (gate/belt).
  function roamStopDestination(systemID) {
    let anchorID = stationInSystem ? toPositiveInt(stationInSystem(systemID), 0) : 0;
    if (!anchorID && fallbackAnchorInSystem) anchorID = toPositiveInt(fallbackAnchorInSystem(systemID), 0);
    return systemID && anchorID ? { systemID, anchorID } : null;
  }
  function flightLanded(characterID, dest) {
    const flights = flightsOf();
    const mover = flights && flights.get ? flights.get(characterID) : null;
    if (!mover || Number(mover.currentSystemID) !== Number(dest.systemID)) return false;
    if (Number(mover.stationID) === dest.anchorID) return true;
    const journey = mover.missionJourney;
    return Boolean(journey && journey.status === "arrived" && Number(journey.destination && journey.destination.anchorID) === dest.anchorID);
  }
  // Every flight sent on the leg is really at its stop (a fighter that left the op no longer counts).
  function roamLegLanded(op) {
    const fighting = new Set(fighters(op).map((attendee) => toPositiveInt(attendee.characterID, 0)));
    return Object.entries(op.route.legFlights || {}).every(([id, dest]) => !fighting.has(toPositiveInt(id, 0)) || flightLanded(toPositiveInt(id, 0), dest));
  }
  // G7: send each fighter's real flight to the next stop. The leg takes as long as the slowest flight (the clock
  // time for a pilot whose flight cannot be sent). Returns { arrivesAtMs, flights } (flights null = clock leg).
  function sendRoamLeg(op, systemID, nowMs, clockArrivesAtMs) {
    const flights = flightDraftActive() ? flightsOf() : null;
    const dest = flights && typeof flights.divert === "function" && typeof flights.assign === "function" ? roamStopDestination(systemID) : null;
    if (!dest) return { arrivesAtMs: clockArrivesAtMs, flights: null };
    const sent = {};
    let arrivesAtMs = 0;
    for (const attendee of fighters(op)) {
      const characterID = toPositiveInt(attendee.characterID, 0);
      const mover = flights.get ? flights.get(characterID) : null;
      let etaAtMs = clockArrivesAtMs;
      if (mover && attendee.flightRally && String(mover.opID) === String(op.opID)) {
        const owner = typeof flights.ownerOf === "function" ? flights.ownerOf(characterID) : corpWorkOwner(characterID);
        const result = mover.missionJourney ? flights.divert(characterID, owner, dest, nowMs)
          : flights.assign(characterID, { ownerID: owner, kind: "corp_op", destination: dest, delayMs: 0 }, nowMs);
        const timing = result && result.success !== false && typeof flights.timing === "function" ? flights.timing(characterID) : null;
        const etaMs = timing ? Number(timing.etaMs) : NaN;
        if (Number.isFinite(etaMs) && etaMs >= 0) { sent[characterID] = dest; etaAtMs = nowMs + etaMs; }
        else if (log) log.warn(`[PlayerCorpOps] ${op.opID} roam flight for ${characterID} not sent (${result?.errorMsg || "no ETA"}): clock leg`);
      }
      arrivesAtMs = Math.max(arrivesAtMs, etaAtMs);
    }
    return Object.keys(sent).length ? { arrivesAtMs: arrivesAtMs || clockArrivesAtMs, flights: sent } : { arrivesAtMs: clockArrivesAtMs, flights: null };
  }

  // A roam moves stop by stop: it dwells in a system, settles what it met
  // there, jumps to the next, and turns for home after the last.
  function stepRoam(opArg, nowMs) {
    let op = opArg;
    let guard = 0;
    while (guard < 4 * combatRules.MAX_ROUTE_SYSTEMS && !op.endWhy) {
      guard += 1;
      const route = op.route;
      if (route.phase === "dwell" && Number(route.dwellUntilMs) <= nowMs) {
        const resolved = resolveRoamStop(op, Number(route.dwellUntilMs));
        if (!resolved) return { ...op, ammoRetryAtMs: nowMs + RETRY_MS };
        const { ammoRetryAtMs, ...settled } = resolved;
        op = settled;
        if (op.returnAfterAmmo || op.endWhy || pendingLiveLossOf(op)) break;
        if (fighters(op).length === 0) {
          op = { ...op, endWhy: "No ships left on the roam" };
          break;
        }
        if (route.index >= route.systemIDs.length - 1) {
          op = { ...op, route: { ...op.route, phase: "done" }, endWhy: "Roam complete" };
          break;
        }
        const nextIndex = route.index + 1;
        const clockArrivesAtMs = Number(route.dwellUntilMs) + JUMP_MS + WARP_MS;
        // G7: with real flights the leg is the flights' own route time; the clock stays the fallback.
        const leg = sendRoamLeg(op, toPositiveInt(route.systemIDs[nextIndex], 0), nowMs, clockArrivesAtMs);
        op = {
          ...op,
          route: { ...op.route, phase: "jump", index: nextIndex, legArrivesAtMs: leg.arrivesAtMs,
            ...(leg.flights ? { legFlights: leg.flights, legDeadlineMs: leg.arrivesAtMs + ROAM_FLIGHT_GRACE_MS } : {}) },
        };
        continue;
      }
      if (route.phase === "jump" && Number(route.legArrivesAtMs) <= nowMs) {
        // G7: the roam never invents an arrival while its flights are still flying (bounded by the leg deadline).
        if (route.legFlights && nowMs < Number(route.legDeadlineMs) && !roamLegLanded(op)) {
          return { ...op, route: { ...route, legArrivesAtMs: nowMs + FLIGHT_RETRY_MS } };
        }
        if (route.legFlights && !roamLegLanded(op) && log) log.warn(`[PlayerCorpOps] ${op.opID} roam leg flights late: the roam moves on by the clock`);
        const { legFlights, legDeadlineMs, ...legless } = route;
        const systemID = toPositiveInt(route.systemIDs[route.index], 0);
        const arrivedAtMs = Number(route.legArrivesAtMs);
        op = {
          ...op,
          route: {
            ...legless,
            phase: "dwell",
            dwellUntilMs: arrivedAtMs + ROAM_DWELL_MS,
            visits: [...(route.visits || []), { index: route.index, systemID, arrivedAtMs }],
          },
          events: event(op, `Roaming: ${systemName(systemID)}`, arrivedAtMs),
        };
        continue;
      }
      break;
    }
    return op;
  }

  // What the roam met at its current stop. A stop the squads fought on grid
  // is already credited; anything else is rolled once, keyed by the stop.
  function resolveRoamStop(opArg, atMs) {
    let op = opArg;
    const route = op.route;
    const visits = [...(route.visits || [])];
    const visitIndex = visits.findIndex((visit) => visit.index === route.index);
    const visit = visitIndex >= 0 ? visits[visitIndex] : { index: route.index, systemID: route.systemIDs[route.index], arrivedAtMs: atMs };
    if (visit.resolved) return op;
    const systemID = toPositiveInt(visit.systemID, 0);
    const present = fighters(op);
    let resolved = { ...visit, resolved: true, leftAtMs: atMs };
    if (visit.live) {
      resolved = { ...resolved, text: visit.text || "Fought on grid" };
      // the squads only burn ammo where they fought: a kill the
      // op recorded on grid at this stop (an engagement of the visit's system
      // since the fleet arrived).
      const fought = ((op.combat && op.combat.engagements) || []).some((entry) => entry.live === true &&
        toPositiveInt(entry.systemID, 0) === systemID && Number(entry.atMs) >= (Number(visit.arrivedAtMs) || 0));
      op = burnAmmo(op, `stop:${route.index}`, present, atMs, !fought, true);
      if (!op) return null;
    } else if (present.length === 0) {
      resolved = { ...resolved, text: "Nobody left to fight" };
    } else {
      const outcome = combatRules.rollRoamStop({
        security: systemSecurity(systemID),
        roe: op.roe,
        attendees: present,
        random: createRandom ? createRandom(`pco:${op.opID}:stop:${route.index}`) : Math.random,
        riskMultiplier: riskMultiplier(),
      });
      const met = outcome.met ? `${outcome.met.count} ${outcome.met.hullSize}${outcome.met.count === 1 ? "" : "s"}` : null;
      const text = !outcome.met
        ? `${systemName(systemID)}: nothing hostile`
        : outcome.engaged
          ? `${systemName(systemID)}: engaged ${met}, ${outcome.kills} kill(s)`
          : `${systemName(systemID)}: left ${met} alone (${outcome.reason})`;
      op = creditCombat(op, {
        bounty: outcome.bounty,
        loot: outcome.loot,
        kills: outcome.kills,
        credited: present.filter((attendee) => attendee.fleetRole === "dps" || attendee.fleetRole === "tackle"),
        engagement: { atMs, systemID, live: false, engaged: outcome.engaged, met: outcome.met, reason: outcome.reason, text },
      });
      op = burnAmmo(op, `stop:${route.index}`, present, atMs, !outcome.engaged);
      if (!op) return null;
      op = stageNonSiteLosses(op, outcome.losses, systemID, atMs);
      if (!op) return null;
      resolved = { ...resolved, text, engaged: outcome.engaged, met: outcome.met };
    }
    if (visitIndex >= 0) visits[visitIndex] = resolved;
    else visits.push(resolved);
    op = { ...op, route: { ...op.route, visits } };
    if (fighters(op).length === 0) op = { ...op, endWhy: "No ships left on the roam" };
    return op;
  }

  // What the squads killed on grid: { kills: [{ name, typeID, hullSize,
  // bounty, killerCharacterID }], cleared?, text? }. The op books each rat's
  // bounty, as off grid: eve.js pays none of it, since the member hulls are
  // flown by LU pilots and the bounty runtime pays player characters only
  // (bountyRuntime isPayableCharacterID: IDs up to PLAYER_CHARACTER_ID_MAX).
  // Loot was not scooped, so it is valued as a share of the bounty, as off
  // grid. The site's remaining value drops by both.
  function acceptedVirtualBeforeLive(op) {
    if (!virtualDungeonCombat || op.status !== "running" || !dungeonTarget(op.target)) return null;
    const through = Number(op.chunkedThroughMs) || Number(op.runningAtMs);
    return through ? virtualDungeonCombat.recover(op, op.chunks || 0, through + CHUNK_MS) : null;
  }

  function deferLiveCapture(row, op, nowMs) {
    const retryAtMs = nowMs + RETRY_MS;
    const saved = saveOp(row, { ...op, pendingLiveCombat: { ...op.pendingLiveCombat, retryAtMs } });
    if (!saved.success) {
      queue.schedule(op.opID, retryAtMs, null);
      armTimer();
    }
  }

  function applyLiveCapture(corporationID, opID, planDurable = false) {
    const current = findOp(corporationID, opID);
    const pending = current.op?.pendingLiveCombat;
    if (!pending) return refusal("PLAYER_CORP_LIVE_CAPTURE_MISSING");
    if (!planDurable && !flushPaymentRows()) {
      deferLiveCapture(current.row, current.op, now());
      return refusal("PLAYER_CORP_LIVE_CAPTURE_PENDING");
    }
    const credited = creditLiveCombat(corporationID, opID, pending, true);
    if (!credited.success) {
      const live = findOp(corporationID, opID);
      if (live.op?.pendingLiveCombat) deferLiveCapture(live.row, live.op, now());
    }
    return credited;
  }

  function acceptLiveCapture(row, op, kills, text) {
    const identity = kills.map(kill => liveKillIdentity(kill.origin));
    if (new Set(identity).size !== identity.length) return refusal("PLAYER_CORP_LIVE_CAPTURE_INVALID");
    // The rated hull estimate can be wrong. Credit actual kills and let the
    // existing target progress guard hold virtual work on a mismatch.
    const plan = { instanceID: op.target.instanceID, kills, text: String(text || ""), retryAtMs: 0 };
    if (op.pendingLiveCombat) {
      const { retryAtMs, ...old } = op.pendingLiveCombat;
      const { retryAtMs: _, ...next } = plan;
      if (!require("node:util").isDeepStrictEqual(old, next)) return refusal("PLAYER_CORP_LIVE_CAPTURE_PENDING");
    } else {
      const saved = saveOp(row, { ...op, pendingLiveCombat: plan });
      if (!saved.success) return saved;
    }
    if (!flushPaymentRows()) return refusal("PLAYER_CORP_LIVE_CAPTURE_PENDING");
    if (acceptedVirtualBeforeLive(op)) return { success: true, data: { pending: true } };
    const applied = applyLiveCapture(op.corporationID, op.opID, true);
    // The scene can release after the owning row has a durable plan. The
    // existing Ops clock owns application from that point, including reboot.
    return { success: true, data: { pending: !applied.success } };
  }

  function creditLiveCombat(corporationID, opID, live = {}, applying = false) {
    const dungeon = live.issuedDungeonVictory;
    const victory = dungeon ? deps.readIssuedDungeonVictory?.(dungeon.hullItemID, dungeon.token)
      : live.issuedVictoryWreckID ? deps.readIssuedVictory?.(live.issuedVictoryWreckID) : null;
    if ((dungeon || live.issuedVictoryWreckID) && (!victory?.kill || victory.opID !== opID || victory.corporationID !== corporationID)) {
      return refusal("PLAYER_CORP_ISSUED_VICTORY_UNCONFIRMED");
    }
    if (victory) live = { kills: [victory.kill] };
    const captured = capturedLiveKills(live);
    const capturedCleared = Boolean(live.cleared);
    const { row, op: found } = findOp(corporationID, opID);
    if (!found || !COMBAT_TYPES.has(found.type) || !CALLED_STATUSES.has(found.status)) return refusal("PLAYER_CORP_OP_NOT_FOUND");
    if (dungeon && found.type === "fleet" && dungeonTarget(found.target) &&
        victory.kill.origin?.dungeonSiteInstanceID === found.target.instanceID) {
      return refusal("PLAYER_CORP_ISSUED_VICTORY_UNCONFIRMED");
    }
    if (victory && (found.creditedIssuedVictories?.[victory.hullItemID] === victory.token ||
      found.creditedIssuedVictoryTokens?.[victory.hullItemID]?.includes(victory.token))) {
      return flushPaymentRows() ? { success: true } : refusal("PLAYER_CORP_ISSUED_VICTORY_PENDING");
    }
    const nowMs = now();
    const bounded = found.type === "fleet" && dungeonTarget(found.target);
    const creditedSiteEntities = bounded ? new Set(found.creditedLiveSiteEntities || []) : null;
    const kills = bounded ? captured.filter(kill => kill.origin?.dungeonSiteInstanceID !== found.target.instanceID ||
      !creditedSiteEntities.has(liveKillIdentity(kill.origin))) : (Array.isArray(live.kills) ? live.kills : []);
    const exactSiteBatch = bounded && !capturedCleared && kills.length > 0 && kills.every(kill =>
      kill.origin && kill.origin.dungeonSiteInstanceID === found.target.instanceID);
    if (!victory && !applying && exactSiteBatch) return acceptLiveCapture(row, found, kills, live.text);
    if (!applying && bounded && (found.pendingLiveCombat || acceptedVirtualBeforeLive(found))) {
      return refusal("PLAYER_CORP_LIVE_CAPTURE_PENDING");
    }
    let op = found;
    if (applying) {
      if (!exactSiteBatch || found.pendingLiveCombat?.instanceID !== found.target.instanceID) {
        return refusal("PLAYER_CORP_LIVE_CAPTURE_INVALID");
      }
      const { pendingLiveCombat, ...current } = op;
      op = { ...current, creditedLiveSiteEntities: [...(op.creditedLiveSiteEntities || []), ...kills.map(kill => liveKillIdentity(kill.origin))] };
    }
    if (kills.length > 0) {
      const bounty = kills.reduce((sum, kill) => sum + Math.max(0, Number(kill.bounty) || 0), 0);
      const loot = Math.round(bounty * combatRules.LOOT_SHARE / (1 - combatRules.LOOT_SHARE) * 100) / 100;
      const byKiller = new Map();
      for (const kill of kills) {
        const killerID = toPositiveInt(kill.killerCharacterID, 0);
        if (killerID && op.attendees[killerID]) byKiller.set(killerID, (byKiller.get(killerID) || 0) + 1);
      }
      const attendees = { ...op.attendees };
      for (const [killerID, count] of byKiller) {
        attendees[killerID] = { ...attendees[killerID], kills: (attendees[killerID].kills || 0) + count };
      }
      const names = kills.slice(0, 3).map((kill) => kill.name || kill.typeID).join(", ");
      op = creditCombat({ ...op, attendees }, {
        bounty,
        loot,
        kills: 0,
        credited: [],
        engagement: {
          atMs: nowMs,
          systemID: currentSystemOf(op),
          live: true,
          engaged: true,
          text: `${systemName(currentSystemOf(op))}: killed ${names}${kills.length > 3 ? ` and ${kills.length - 3} more` : ""} on grid`,
        },
      });
      op = { ...op, combat: { ...op.combat, kills: (op.combat.kills || 0) + kills.length } };
      if (bounded) {
        const progress = targetProgress(op.target);
        const matched = kills.filter(kill => validKillOrigin(kill.origin) && kill.origin.dungeonSiteInstanceID === op.target.instanceID);
        const unknown = kills.some(kill => !validKillOrigin(kill.origin));
        const count = progress ? progress.creditedHulls + matched.length : 0;
        if (!progress || unknown || count > progress.totalHulls) {
          // Preserve every actual bounty/global kill. Ambiguous site attribution
          // blocks only further virtual work; it is not guessed from money.
          op = { ...op, target: { ...op.target, progressHold: "Dungeon kill attribution unproven", progressRetryAtMs: nowMs + RETRY_MS } };
        } else {
          const siteBounty = matched.reduce((sum, kill) => sum + kill.bounty, 0);
          const siteLoot = Math.round(siteBounty * combatRules.LOOT_SHARE / (1 - combatRules.LOOT_SHARE) * 100) / 100;
          op = { ...op, target: { ...op.target,
            killProgress: { ...progress, creditedHulls: count,
              ...(progress.schema === 2 ? { settledHulls: Math.min(progress.totalHulls, progress.settledHulls + matched.length) } : {}) },
            ...(op.target.canonicalNativeDebit === undefined ? {} :
              { canonicalNativeDebit: Math.round((op.target.canonicalNativeDebit + siteBounty + siteLoot) * 100) / 100 }),
            remainingValue: count === progress.totalHulls ? 0 : Math.max(0, Math.round((Number(op.target.remainingValue) - siteBounty - siteLoot) * 100) / 100) } };
        }
      } else if (op.target && op.target.kind !== "hold" && op.target.remainingValue !== null) {
        op = { ...op, target: { ...op.target, remainingValue: Math.max(0, Math.round((Number(op.target.remainingValue) - bounty - loot) * 100) / 100) } };
      }
    }
    if (op.type === "roam" && op.route && op.route.phase === "dwell") {
      const visits = [...(op.route.visits || [])];
      const at = visits.findIndex((visit) => visit.index === op.route.index);
      if (at >= 0 && !visits[at].resolved) {
        visits[at] = { ...visits[at], live: true, text: live.text || visits[at].text || `${systemName(visits[at].systemID)}: fought on grid` };
        op = { ...op, route: { ...op.route, visits } };
      }
    }
    if ((bounded ? capturedCleared : live.cleared) && op.type === "fleet" && op.target && op.target.kind !== "hold" && op.status === "running") {
      op = { ...op, target: { ...op.target, cleared: true, remainingValue: 0 } };
      return startReturn(row, op, nowMs, `${op.target.name || "Target"} cleared`);
    }
    if (victory) {
      const hullID = victory.hullItemID;
      const previous = [op.creditedIssuedVictories?.[hullID], ...(op.creditedIssuedVictoryTokens?.[hullID] || [])];
      const stillBound = new Set(victory.flightTokens || []);
      const retained = [...new Set(previous)].filter(token => token && token !== victory.token && stillBound.has(token));
      const creditedIssuedVictoryTokens = { ...op.creditedIssuedVictoryTokens };
      if (retained.length) creditedIssuedVictoryTokens[hullID] = retained;
      else delete creditedIssuedVictoryTokens[hullID];
      op = { ...op, creditedIssuedVictories: {
        ...op.creditedIssuedVictories, [hullID]: victory.token,
      }, creditedIssuedVictoryTokens };
    }
    const saved = saveOp(row, op);
    if (victory && saved.success && !flushPaymentRows()) return refusal("PLAYER_CORP_ISSUED_VICTORY_PENDING");
    return saved;
  }

  // A member's hull destroyed on grid, booked as on any combat op.
  const nativeLossCleanups = new Map();

  function pendingLiveLossOf(op) {
    return Object.values(op.attendees || {}).find(attendee => attendee.pendingLiveLoss);
  }

  function saveLiveLoss(row, op, attendee) {
    return saveOp(row, { ...op, attendees: { ...op.attendees, [attendee.characterID]: attendee } });
  }

  function deferLiveLoss(op, reason) {
    // A timed retry also handles a cold boot with no observed squad. Keep the
    // accepted payload in the existing op row; it can never select a spare.
    const retryAtMs = now() + RETRY_MS;
    const current = findOp(op.corporationID, op.opID);
    const saved = saveOp(current.row, { ...current.op, liveLossRetryAtMs: retryAtMs });
    if (!saved.success) {
      queue.schedule(op.opID, retryAtMs, null);
      armTimer();
    }
    return reason || refusal("PLAYER_CORP_LIVE_LOSS_PENDING");
  }

  function settleLiveLoss(row, op, attendee) {
    const { characterID, pendingLiveLoss: loss } = attendee;
    if (!flushPaymentRows()) return deferLiveLoss(op);
    if (loss.waitingIssuedFlights) {
      const proof = deps.readIssuedAmmoUse?.(op, attendee);
      if (!proof?.success || !proof.data) return deferLiveLoss(op);
      const { waitingIssuedFlights, ...confirmedLoss } = loss;
      attendee = { ...attendee, issuedAmmoUse: proof.data, pendingLiveLoss: confirmedLoss };
      const saved = saveLiveLoss(row, op, attendee);
      if (!saved.success) return deferLiveLoss(op, saved);
      if (!flushPaymentRows()) return deferLiveLoss(op);
      ({ row, op } = saved.data);
    }
    const key = holdRef(op.opID, characterID);
    const cleanup = nativeLossCleanups.get(key);
    if (cleanup) {
      const retired = cleanup();
      if (retired?.success !== true) return deferLiveLoss(op, retired);
      nativeLossCleanups.delete(key);
    }
    if (attendee.state !== "lost") {
      const booked = members.recordLoss({
        corporationID: op.corporationID, characterID, key: holdRef(op.opID, characterID),
        hullItemID: loss.itemID, issuedLoss: loss, solarSystemID: loss.solarSystemID,
      });
      if (!booked?.success) return deferLiveLoss(op, booked);
      if (!flushPaymentRows()) return deferLiveLoss(op);
      attendee = { ...attendee, state: "lost", lost: true, lostAtMs: loss.atMs };
      const marked = saveLiveLoss(row, {
        ...op, events: event(op, attendee.name + " lost its " + attendee.shipName, loss.atMs),
      }, attendee);
      if (!marked.success) return deferLiveLoss(op, marked);
      if (!flushPaymentRows()) return deferLiveLoss(op);
      ({ row, op } = marked.data);
    }
    const ended = simulation?.endOp(characterID, op.opID, loss.atMs);
    if (ended?.success === false || ended?.data?.deferred || !flushPaymentRows()) return deferLiveLoss(op);
    const released = unholdMember(op.corporationID, op.opID, characterID);
    if (released?.success === false) return deferLiveLoss(op);
    const { pendingLiveLoss, ...settled } = attendee;
    const { liveLossRetryAtMs, ...ready } = op;
    const saved = saveLiveLoss(row, ready, settled);
    if (!saved.success) return deferLiveLoss(op, saved);
    members.publishMember?.(characterID);
    return saved;
  }

  function markLostLive(corporationID, opID, characterID, { captureIssuedItemID, cleanup, waitingIssuedFlights = false } = {}) {
    const acknowledge = pendingOp => {
      if (cleanup) nativeLossCleanups.set(holdRef(opID, characterID), cleanup);
      if (!flushPaymentRows()) return { ...deferLiveLoss(pendingOp), pending: true };
      return { success: true };
    };
    const { row, op } = findOp(corporationID, opID);
    const attendee = op?.attendees[toPositiveInt(characterID, 0)];
    if (!attendee) return refusal("PLAYER_CORP_OP_NOT_FOUND");
    if (captureIssuedItemID && (attendee.issuedHullItemID !== captureIssuedItemID ||
        (attendee.state !== "staged" && attendee.state !== "returning"))) {
      return refusal("PLAYER_CORP_LOSS_CUSTODY_MISMATCH");
    }
    if (attendee.pendingLiveLoss) {
      if (!captureIssuedItemID) return settleLiveLoss(row, op, attendee);
      return acknowledge(op);
    }
    if (attendee.state === "lost") return { success: true };
    if (!issuedHullRoute) return saveOp(row, applyLosses(op, [characterID], currentSystemOf(op), now()));
    const member = store.getMember(characterID);
    const hull = member?.hangar.find(entry => entry.hullID === attendee.hullID);
    if (!hull || member.corporationID !== op.corporationID || hull.typeID !== attendee.shipTypeID ||
        (attendee.issuedHullItemID && attendee.issuedHullItemID !== hull.itemID)) {
      return refusal("PLAYER_CORP_LOSS_CUSTODY_MISMATCH");
    }
    if (!hull.itemID && hull.hullID === member.activeHullID) {
      return saveOp(row, applyLosses(op, [characterID], currentSystemOf(op), now()));
    }
    const ownerID = hull.source === "corp" ? op.corporationID : hull.source === "issued" ? characterID : null;
    const route = ownerID && issuedHullRoute(hull.itemID, ownerID, hull.typeID);
    if (!route) return refusal("PLAYER_CORP_LOSS_CUSTODY_MISMATCH");
    const ammoProof = captureIssuedItemID ? deps.readIssuedAmmoUse?.(op, attendee, waitingIssuedFlights) : null;
    if (ammoProof && !ammoProof.success) return refusal("PLAYER_CORP_LIVE_AMMO_PENDING");
    const pending = { ...attendee, ...(ammoProof?.data ? { issuedAmmoUse: ammoProof.data } : {}),
      pendingLiveLoss: { ...route, characterID, solarSystemID: currentSystemOf(op), atMs: now(),
        ...(waitingIssuedFlights ? { waitingIssuedFlights: true } : {}) },
    };
    const saved = saveLiveLoss(row, op, pending);
    if (!saved.success) return saved;
    if (captureIssuedItemID) return acknowledge(saved.data.op);
    return settleLiveLoss(saved.data.row, saved.data.op, pending);
  }

  // ---- combat proceeds ----

  // Bounties and loot: the attendees' share split evenly over everyone who
  // flew (the lost included), the rest to the corp's master wallet.
  function usesOpSlot(op) {
    if (!OPEN_STATUSES.has(op.status)) return false;
    const payingOnly = op.status === "returning" && (op.payment?.termsVersion === 2 || op.payoutTermsVersion === 2) &&
      Object.values(op.attendees).every(pilot => ["home", "lost", "left"].includes(pilot.state));
    return !payingOnly;
  }

  function cents(amount) {
    const value = Math.round(amount * 100);
    return typeof amount === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  function grossCents(op) {
    const bounty = cents(op.combat?.bounty ?? 0);
    const loot = cents(op.combat?.loot ?? 0);
    return bounty !== null && loot !== null && Number.isSafeInteger(bounty + loot) ? bounty + loot : null;
  }

  // The first transfer retains its original amount and key. A supplemental
  // transfer records the total it will cover before asking the wallet to act.
  function creditedGrossCents(op) {
    const proceeds = op.proceeds;
    if (!proceeds?.paid) return 0;
    const base = cents(proceeds.amount);
    const through = proceeds.throughCents ?? base;
    return base !== null && Number.isSafeInteger(through) && through >= base ? through : null;
  }

  function nextGrossCredit(op) {
    const gross = grossCents(op);
    const proceeds = op.proceeds;
    if (gross === null || gross === 0) return null;
    if (!proceeds?.paid) {
      const amount = proceeds?.amount == null ? gross : cents(proceeds.amount);
      if (!amount || amount > gross) return null;
      return { key: "gross", amountCents: amount, throughCents: amount };
    }
    const credited = creditedGrossCents(op);
    const through = proceeds.pendingThroughCents ?? gross;
    if (credited === null || !Number.isSafeInteger(through) || through <= credited || through > gross) return null;
    return { key: "gross:" + through, amountCents: through - credited, throughCents: through };
  }

  function timeUnderOrders(attendee) {
    const end = attendee.lostAtMs ?? attendee.homeAtMs ?? attendee.leftAtMs;
    const joined = attendee.joinedAtMs;
    const prior = Object.hasOwn(attendee, "priorOrdersMs") ? attendee.priorOrdersMs : 0;
    const total = end - joined + prior;
    if (!["home", "lost", "left"].includes(attendee.state) ||
        !Number.isSafeInteger(end) || !Number.isSafeInteger(joined) || end < joined || joined < 0 ||
        !Number.isSafeInteger(prior) || prior < 0 || !Number.isSafeInteger(total)) return null;
    return total;
  }

  function pilotRepairCents(attendee) {
    const care = attendee.homeRepair;
    if (care && !care.retired) return null;
    const current = care ? cents(care.receipt?.chargedAmount) : 0;
    const prior = Object.hasOwn(attendee, "priorRepairCents") ? attendee.priorRepairCents : 0;
    return current !== null && Number.isSafeInteger(prior) && prior >= 0 &&
      Number.isSafeInteger(prior + current) ? prior + current : null;
  }

  function confirmedAmmoUsage(op) {
    const stock = stockAmmoUsageOf(op);
    const roundsByType = {};
    const counts = [stock?.roundsByType, ...Object.values(op.attendees).map(pilot => pilot.issuedAmmoUse?.rounds)];
    for (const used of counts) {
      for (const [typeID, quantity] of Object.entries(used || {})) {
        const id = toPositiveInt(typeID, 0);
        const total = (roundsByType[id] || 0) + quantity;
        if (!id || !Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(total)) return null;
        roundsByType[id] = total;
      }
    }
    return { roundsByType, complete: stock?.complete !== false };
  }

  function settleAmmoValuation(op, atMs, usage) {
    const waiting = { success: true, data: { op, pending: true } };
    if (paying.has(op.opID) || Number(op.ammoValuationRetryMs) > atMs) return waiting;
    paying.add(op.opID);
    async function lockValuation() {
      // There may be a verified subtotal of a historical incomplete window.
      const quote = await deps.quoteConsumedAmmo?.(op, usage.roundsByType);
      const { row, op: current } = findOp(op.corporationID, op.opID);
      if (!current || current.status !== "returning" || current.payment || current.ammoValuation) return true;
      if (!quote || JSON.stringify(confirmedAmmoUsage(current)) !== JSON.stringify(usage)) return false;
      const { ammoValuationRetryMs, ...next } = current;
      const saved = saveOp(row, { ...next, ammoValuation: { ...quote, complete: usage.complete } });
      return saved.success && flushPaymentRows();
    }
    void lockValuation().catch(error => {
      if (log) log.warn(`[PlayerCorpOps] ${op.opID} ammo valuation pending: ${error.message}`);
      return false;
    }).then(locked => {
      paying.delete(op.opID);
      if (stopped) return;
      const { row, op: current } = findOp(op.corporationID, op.opID);
      if (!current) return;
      if (locked) schedule(current);
      else {
        const retryAtMs = now() + RETRY_MS;
        if (!current.ammoValuation) saveOp(row, { ...current, ammoValuationRetryMs: retryAtMs });
        queue.schedule(op.opID, retryAtMs, null);
        armTimer();
      }
    });
    return waiting;
  }

  function miningGrossCents(op) {
    if (!op.deposit?.done) return null;
    if (!op.deposit.delivered) return 0;
    const appraisal = op.oreAppraisal;
    if (!appraisal || !Number.isSafeInteger(appraisal.totalCents) || appraisal.totalCents < 0) return null;
    const ore = oreList(op.ore);
    const types = Object.keys(appraisal.byType || {});
    if (ore.length !== types.length) return null;
    let totalCents = 0;
    for (const { typeID, quantity } of ore) {
      const line = appraisal.byType[typeID];
      if (line?.quantity !== quantity || !Number.isSafeInteger(line.valueCents) || line.valueCents < 0) return null;
      totalCents += line.valueCents;
    }
    return totalCents === appraisal.totalCents ? totalCents : null;
  }

  function planProfitPayment(op) {
    const mining = op.type === "mining";
    const gross = mining ? miningGrossCents(op) : grossCents(op);
    const percent = op.attendeeSharePercent;
    if (gross === null || !Number.isInteger(percent) || percent < 0 || percent > 100 ||
        (!mining && creditedGrossCents(op) !== gross)) return null;
    const ammoCost = op.ammoValuation?.totalCents ?? 0;
    if (!Number.isSafeInteger(ammoCost) || ammoCost < 0) return null;
    let operatingCents = ammoCost;
    const participants = [];
    for (const pilot of Object.values(op.attendees)) {
      const cost = pilotRepairCents(pilot);
      const duration = timeUnderOrders(pilot);
      if (cost === null || duration === null || !Number.isSafeInteger(pilot.characterID) || pilot.characterID <= 0) return null;
      operatingCents += cost;
      if (duration > 0) participants.push({ id: pilot.characterID, duration: BigInt(duration) });
    }
    if (!Number.isSafeInteger(operatingCents)) return null;
    const profitCents = Math.max(0, gross - operatingCents);
    const totalTime = participants.reduce((sum, pilot) => sum + pilot.duration, 0n);
    const pool = totalTime > 0n ? BigInt(profitCents) * BigInt(percent) / 100n : 0n;
    const distribution = totalTime > 0n ? participants.map(({ id, duration }) => {
      const claim = pool * duration;
      return { id, whole: claim / totalTime, remainder: claim % totalTime };
    }) : [];
    distribution.sort((a, b) => a.remainder === b.remainder ? a.id - b.id : a.remainder > b.remainder ? -1 : 1);
    const unassigned = Number(pool - distribution.reduce((sum, pilot) => sum + pilot.whole, 0n));
    const memberShares = {};
    for (const [index, pilot] of distribution.entries()) {
      const amount = Number(pilot.whole) + Number(index < unassigned);
      if (amount > 0) memberShares[pilot.id] = amount / 100;
    }
    return {
      termsVersion: 2,
      ...(mining ? { proceedsKind: "ore_appraisal" } : {}),
      done: gross === 0 || (mining && pool === 0n),
      total: gross / 100,
      operatingCosts: operatingCents / 100,
      ...(op.ammoValuation ? { ammoValuation: op.ammoValuation } : {}),
      profit: profitCents / 100,
      pilotPool: Number(pool) / 100,
      sharePercent: percent,
      corpShare: (gross - Number(pool)) / 100,
      memberShares,
      corpPaid: true,
      membersPaid: [],
      recorded: false,
      note: gross === 0 ? "nothing to pay" : null,
    };
  }

  function needsGrossCredit(op) {
    return COMBAT_TYPES.has(op.type) && op.status === "returning" && op.payoutTermsVersion === 2 && !op.payment &&
      (grossCents(op) !== creditedGrossCents(op) || op.proceeds?.pendingThroughCents !== undefined);
  }

  function settleGrossCredit(row, op, nowMs) {
    const waiting = { success: true, data: { op, pending: true } };
    if (paying.has(op.opID) || Number(op.proceeds?.retryAtMs) > nowMs) return waiting;
    const creditPlan = nextGrossCredit(op);
    if (!creditPlan || !corpWallet || !moneyFlowEnabled()) {
      const held = saveOp(row, { ...op, proceeds: { ...op.proceeds,
        retryAtMs: nowMs + RETRY_MS, note: "gross credit awaiting confirmation" } });
      return held.success ? waiting : held;
    }
    const { key, amountCents, throughCents } = creditPlan;
    const amount = amountCents / 100;
    const initial = key === "gross";
    const proceeds = initial ? { amount, paid: false, retryAtMs: 0 }
      : { ...op.proceeds, pendingThroughCents: throughCents, retryAtMs: 0 };
    paying.add(op.opID);
    const saved = saveOp(row, { ...op, proceeds });
    if (!saved.success || !flushPaymentRows()) {
      paying.delete(op.opID);
      queue.schedule(op.opID, nowMs + RETRY_MS, null);
      armTimer();
      return saved.success ? waiting : saved;
    }
    async function credit() {
      const outcome = await corpWallet.adjust(op.corporationID, MASTER_WALLET, amount, {
        idempotencyKey: "pco:" + op.opID + ":" + key,
        requireExactCredit: true,
        description: TYPE_LABELS[op.type] + " bounties and loot: " + op.name,
        entryTypeID: BOUNTY_ENTRY_TYPE_ID,
        ownerID1: CONCORD_CORPORATION_ID,
        ownerID2: op.corporationID,
        referenceID: op.corporationID,
      }, { source: "player-corp-op-gross" });
      const { row: currentRow, op: current } = findOp(op.corporationID, op.opID);
      const pending = current && nextGrossCredit(current);
      if (pending?.key !== key || pending.amountCents !== amountCents ||
          (!initial && current.proceeds.pendingThroughCents !== throughCents)) return false;
      const paid = outcome?.success === true;
      const next = { ...current.proceeds, retryAtMs: paid ? 0 : now() + RETRY_MS,
        note: paid ? null : outcome?.errorMsg || "gross credit pending" };
      if (paid && initial) next.paid = true;
      if (paid && !initial) {
        next.throughCents = throughCents;
        delete next.pendingThroughCents;
      }
      return saveOp(currentRow, { ...current, proceeds: next }).success;
    }
    void credit().catch(error => {
      if (log) log.warn("PlayerCorpOps gross credit pending: " + error.message);
      return false;
    }).then(savedCredit => {
      paying.delete(op.opID);
      if (stopped) return;
      const current = findOp(op.corporationID, op.opID).op;
      if (!current) return;
      if (savedCredit) schedule(current);
      else {
        queue.schedule(op.opID, now() + RETRY_MS, null);
        armTimer();
      }
    });
    return waiting;
  }

  function fundPilotShare(op, id, amount) {
    return corpWallet?.adjust(op.corporationID, MASTER_WALLET, -amount, {
      idempotencyKey: "pco:" + op.opID + ":fund-share:" + id,
      automaticMainSpend: true,
      description: "Fund pilot share of " + op.name,
      ownerID1: op.corporationID,
      ownerID2: Number(id),
      referenceID: op.corporationID,
    }, { source: "player-corp-op-share" });
  }
  function planPayment(op) {
    if (op.payoutTermsVersion === 2) return planProfitPayment(op);
    const combat = op.combat || {};
    const total = Math.round(((Number(combat.bounty) || 0) + (Number(combat.loot) || 0)) * 100) / 100;
    const sharers = Object.values(op.attendees || {}).filter((attendee) => attendee.state !== "left");
    const percent = Math.max(0, Math.min(100, Number(op.attendeeSharePercent) || 0));
    const each = sharers.length > 0 ? Math.floor(total * percent / 100 / sharers.length * 100) / 100 : 0;
    const memberShares = {};
    for (const attendee of sharers) if (each > 0) memberShares[attendee.characterID] = each;
    const shared = Math.round(each * Object.keys(memberShares).length * 100) / 100;
    return {
      done: total <= 0,
      total,
      sharePercent: percent,
      corpShare: Math.round((total - shared) * 100) / 100,
      memberShares,
      corpPaid: false,
      membersPaid: [],
      recorded: false,
      note: total <= 0 ? "nothing to pay" : null,
    };
  }

  // A new profit-terms plan with the shares of members at their wallet cap held
  // (see the top): only "cap" holds, so a player or a crew pilot (no member row)
  // is paid as before. Decided here, once: the plan is saved before any payout.
  function holdAtCap(op, payment) {
    if (!payment || payment.termsVersion !== 2 || !payGate) return payment;
    const memberShares = {};
    const heldAtCap = {};
    for (const [characterID, amount] of Object.entries(payment.memberShares || {})) {
      let decision = null;
      try {
        decision = payGate.check(Number(characterID), op.corporationID);
      } catch (error) {
        if (log) log.warn(`[PlayerCorpOps] ${op.opID} wallet cap of ${characterID} unreadable: ${error.message}; paid`);
      }
      if (decision && decision.pay === false && decision.why === "cap") heldAtCap[characterID] = amount;
      else memberShares[characterID] = amount;
    }
    return Object.keys(heldAtCap).length ? { ...payment, memberShares, heldAtCap } : payment;
  }

  // { done, op } once paid; otherwise { done: false, result } while a payout
  // runs or is held (the money-flow switch, or a refused wallet write).
  function settlePayment(row, opArg, nowMs) {
    if (COMBAT_TYPES.has(opArg.type) && opArg.payoutTermsVersion === 2 && !opArg.payment && !opArg.ammoValuation) {
      const usage = confirmedAmmoUsage(opArg);
      if (!usage) return { done: false, result: refusal("PLAYER_CORP_OP_AMMO_EVIDENCE_INVALID") };
      if (Object.keys(usage.roundsByType).length || !usage.complete) {
        return { done: false, result: settleAmmoValuation(opArg, nowMs, usage) };
      }
    }
    if (opArg.contributorHold && Object.keys(opArg.contributorHold).length) {
      const flushed = flushContributorHold(row, opArg);
      if (!flushed.op) {
        queue.schedule(opArg.opID, nowMs + RETRY_MS, null);
        armTimer();
        return { done: false, result: flushed.result };
      }
      opArg = flushed.op;
    }
    const payment = opArg.payment || holdAtCap(opArg, planPayment(opArg));
    if (!payment) {
      queue.schedule(opArg.opID, nowMs + RETRY_MS, null);
      armTimer();
      return { done: false, result: refusal("PLAYER_CORP_OP_PROFIT_EVIDENCE_PENDING") };
    }
    if (payment.done) return { done: true, op: { ...opArg, payment } };
    const op = { ...opArg, payment };
    if (paying.has(op.opID)) return { done: false, result: { success: true, data: { op, paying: true } } };
    if (Number(payment.retryAtMs) > nowMs) {
      return { done: false, result: { success: true, data: { op, held: true } } };
    }
    if (!moneyFlowEnabled()) {
      const held = { ...op, payment: { ...payment, retryAtMs: nowMs + RETRY_MS, note: "money flow is stopped" } };
      const saved = saveOp(row, held);
      return { done: false, result: saved.success ? { success: true, data: { op: held, held: true } } : saved };
    }
    paying.add(op.opID);
    const saved = saveOp(row, { ...op, payment: { ...payment, retryAtMs: 0 } });
    if (!saved.success) {
      paying.delete(op.opID);
      queue.schedule(op.opID, nowMs + RETRY_MS, null);
      return { done: false, result: saved };
    }
    // The amount and recipient set live on the op. Persist them before the
    // first wallet side effect so a restart can only replay the same plan.
    if (!flushPaymentRows()) {
      paying.delete(op.opID);
      const held = { ...saved.data.op, payment: { ...payment, retryAtMs: nowMs + RETRY_MS, note: "payout plan save pending" } };
      return { done: false, result: saveOp(saved.data.row, held) };
    }
    runPayment(op.corporationID, op.opID)
      .catch((error) => {
        if (log) log.warn(`[PlayerCorpOps] ${op.opID} payout failed: ${error.message}`);
        const { row: currentRow, op: current } = findOp(op.corporationID, op.opID);
        if (current?.payment && !current.payment.done) saveOp(currentRow, {
          ...current, payment: { ...current.payment, retryAtMs: now() + RETRY_MS, note: "payout retry pending" },
        });
      })
      .finally(() => {
        paying.delete(op.opID);
        if (stopped) return;
        const { op: after } = findOp(op.corporationID, op.opID);
        if (after) schedule(after);
      });
    return { done: false, result: { success: true, data: { op, paying: true } } };
  }

  // The Corp Ops plan, personal journals and treasury entries have the
  // same table owner, so a batch can use its existing durability fence.
  function flushPaymentRows() {
    if (typeof store.flushWallets !== "function") return true;
    try {
      return store.flushWallets("corp.ops.payout")?.success === true;
    } catch (error) {
      if (log) log.warn(`[PlayerCorpOps] payout persistence pending: ${error.message}`);
      return false;
    }
  }

  // Each step is saved on the op before the next: a restart resumes it, and
  // the corp credit carries a command ID per op.
  async function runPayment(corporationID, opID) {
    const save = (patch) => {
      const { row, op } = findOp(corporationID, opID);
      if (!op) return null;
      const next = { ...op, payment: { ...op.payment, ...patch } };
      const saved = saveRow({ ...row, ops: { ...row.ops, [opID]: next } });
      return saved.success ? next : null;
    };
    let { op } = findOp(corporationID, opID);
    if (!op || !op.payment || op.payment.done) return;
    let payment = op.payment;
    const profitTerms = payment.termsVersion === 2;
    const mining = op.type === "mining";
    if (profitTerms && (!payment.corpPaid || (mining
      ? payment.proceedsKind !== "ore_appraisal" || miningGrossCents(op) !== cents(payment.total)
      : creditedGrossCents(op) !== cents(payment.total)))) {
      save({ retryAtMs: now() + RETRY_MS, note: "gross credit pending" });
      return;
    }
    if (!payment.corpPaid && payment.corpShare > 0) {
      if (corpWallet) {
        let result;
        try {
          result = await corpWallet.adjust(corporationID, opWalletKey(corporationID), payment.corpShare, {
            description: `${TYPE_LABELS[op.type]} bounties and loot: ${op.name} (${100 - payment.sharePercent}% of ${payment.total.toLocaleString("en-US")} ISK)`,
            entryTypeID: BOUNTY_ENTRY_TYPE_ID,
            ownerID1: CONCORD_CORPORATION_ID,
            ownerID2: corporationID,
            referenceID: corporationID,
          }, { commandID: `pco-pay:${opID}:corp`, source: "player-corp-op-proceeds" });
        } catch (error) {
          result = { success: false, errorMsg: error.message };
        }
        if (!result || result.success !== true) {
          // The fixed 'unsure' text is what the boot pin 'wallet/scheduler non-ok outcome handled' looks for after a non-ok wallet
          // outcome; a definite refusal (INSUFFICIENT_FUNDS, CORPORATION_NOT_FOUND) moves nothing and needs none. Amount whole (display only).
          const reason = result && result.errorMsg || "no answer";
          if (log && reason !== "INSUFFICIENT_FUNDS" && reason !== "CORPORATION_NOT_FOUND") log.warn(`[PlayerCorpOps] fund move of ${Math.round(payment.corpShare)} ISK unsure: ${reason} (retried under pco-pay:${opID}:corp)`);
          save({ retryAtMs: now() + RETRY_MS, note: `corp wallet refused: ${result && result.errorMsg || "unknown"}` });
          return;
        }
      }
      const saved = save({ corpPaid: true, note: corpWallet ? null : "no corp wallet on this server" });
      if (!saved) return;
      payment = saved.payment;
    }
    const paid = new Set((payment.membersPaid || []).map(String));
    const previousPaid = paid.size;
    let refusedShare = null;
    for (const [characterID, amount] of Object.entries(payment.memberShares || {})) {
      if (paid.has(String(characterID))) continue;
      if (profitTerms) {
        const funded = wallets?.retireOpShare && await fundPilotShare(op, characterID, amount);
        if (funded?.success !== true) {
          refusedShare ||= "pilot share owed: " + (funded?.errorMsg || "unconfirmed funding");
          continue;
        }
      }
      if (wallets) {
        const posted = wallets.post({
          characterID: toPositiveInt(characterID, 0),
          // Corp economy step 3a: a profit share is debited from the corp's wallet, so like other corp pay it repays
          // the member's debt to this corp first (the journal entry keeps the whole share; repaid rides on it).
          ...(profitTerms ? { retainOpShare: true, repay: true, corporationID } : {}),
          key: `pco:${opID}:share`,
          amount,
          reason: `Share of ${op.name} (${TYPE_LABELS[op.type].toLowerCase()})`,
        });
        if (posted?.success !== true || (profitTerms && !posted.data?.entry) ||
            (posted.data?.entry && posted.data.entry.amount !== amount)) {
          refusedShare ||= `member wallet refused: ${posted?.errorMsg || "unconfirmed share"}`;
          continue;
        }
      }
      paid.add(String(characterID));
    }
    if (paid.size !== previousPaid) {
      if (profitTerms && !flushPaymentRows()) {
        save({ retryAtMs: now() + RETRY_MS, note: "pilot wallet receipt pending" });
        return;
      }
      // Keep every acknowledged share. An unpaid pilot must retain its same
      // journal key and amount even when its fleetmates already got paid.
      const saved = save({ membersPaid: [...paid] });
      if (!saved) return;
      payment = saved.payment;
    }
    if (profitTerms && paid.size > 0) {
      if (!flushPaymentRows()) {
        save({ retryAtMs: now() + RETRY_MS, note: "paid markers pending" });
        return;
      }
      for (const id of paid) {
        if (wallets.retireOpShare(Number(id), "pco:" + opID + ":share")?.success !== true) {
          refusedShare ||= "pilot wallet receipt retirement pending";
        }
      }
    }
    if (refusedShare) {
      save({ retryAtMs: now() + RETRY_MS, note: refusedShare });
      return;
    }
    if (!mining && !payment.recorded && treasury && typeof treasury.recordOp === "function") {
      ({ op } = findOp(corporationID, opID));
      const recorded = treasury.recordOp({
        corporationID,
        opID,
        name: op.name,
        activity: op.type === "roam" ? "roam_op" : "fleet_op",
        gross: payment.total,
        corpShare: payment.corpShare,
        memberShares: Object.values(payment.memberShares || {}).reduce((sum, amount) => sum + amount, 0),
        kills: toPositiveInt(op.combat && op.combat.kills, 0),
        atMs: now(),
      });
      if (recorded?.success !== true) {
        save({ retryAtMs: now() + RETRY_MS, note: `treasury save pending: ${recorded?.errorMsg || "unknown"}` });
        return;
      }
    }
    if (!flushPaymentRows()) {
      save({ retryAtMs: now() + RETRY_MS, note: "payout receipts pending" });
      return;
    }
    save({ recorded: true, done: true, paidAtMs: now(), note: null });
  }

  // Ore into the corp hangar, the report written, the op closed.
  function finishOp(rowArg, opArg, nowMs) {
    let row = rowArg;
    let op = opArg;
    // Item 87 lane D1 (BC3): an emergency-drafted op ends by sending every
    // drafted flight back to its saved pre-op task (never returnHome) and
    // releasing each parked trip; while a park is not delivered yet the row is
    // KEPT and this runs again (the haul/courier code closes it on resume).
    if (emergency && op.emergencyDraft) {
      const ended = emergency.end(op, { atMs: nowMs });
      if (!ended.success) return ended;
      row = readRow(op.corporationID);
      op = (row.ops && row.ops[op.opID]) || ended.data.op;
      if (!ended.data.done) {
        queue.schedule(op.opID, nowMs + RETRY_MS, null);
        armTimer();
        return { success: true, data: { op: cloneValue(op), pending: true } };
      }
    }
    const career = settleCareerReleases(row, op, nowMs);
    if (!career.success || !career.ready) return career;
    row = career.row; op = career.op;
    if (COMBAT_TYPES.has(op.type)) {
      const paid = settlePayment(row, op, nowMs);
      if (!paid.done) return paid.result;
      op = paid.op;
    }
    if (op.type === "mining" && deps.recoverForeignCans) {
      const foreign = returnForeignReceiptsAtClose(op, nowMs);
      if (foreign && Number(foreign.pending) > 0) {
        // Item 23 follow-up (a): a receipt credit still waiting on a durability fence (or a row
        // flush) RESCHEDULES the close. Closing over it would leave the receipt open under a
        // deleted op, resolvable only by the next boot's orphan sweep, which hands his ore to
        // his hangar under an op that meant to pay it into its gross.
        queue.schedule(op.opID, nowMs + RETRY_MS, null);
        armTimer();
        return { success: true, data: { op: cloneValue(op), pending: true } };
      }
      ({ row, op } = { row: readRow(op.corporationID), op: findOp(op.corporationID, op.opID).op || op });
    }
    const ore = oreList(op.ore);
    let deposit = op.deposit || null;
    if (!deposit || !deposit.done) {
      const receiptKey = `pco:${op.opID}:ore`;
      if (ore.length === 0) {
        deposit = { done: true, delivered: false, note: "no ore" };
      } else if (!home) {
        deposit = { done: true, delivered: false, note: "no corp hangar on this server" };
      } else {
        // The office is chosen once, saved with the op, and kept: a retry
        // after an ambiguous write (or a restart) must go to the same office
        // as the first try, even if a nearer office opens meanwhile.
        // An unfinished deposit saved before step 2 holds no office: its first
        // try went to the HQ office under this receipt key, so the retry does too.
        let officeID = toPositiveInt(op.deposit && op.deposit.officeID, 0);
        const legacy = Boolean(op.deposit) && !officeID;
        const nearSystemID = legacy ? undefined : op.staging && op.staging.solarSystemID;
        if (!officeID && !legacy && typeof home.officeFor === "function") {
          const chosen = home.officeFor(op.corporationID, { nearSystemID });
          officeID = chosen ? toPositiveInt(chosen.officeID, 0) : 0;
          if (officeID) {
            deposit = { done: false, officeID };
            op = { ...op, deposit };
            const pinned = saveOp(row, op);
            if (!pinned.success) return pinned;
            row = pinned.data.row;
          }
        }
        const result = home.dropToHangar({
          corporationID: op.corporationID,
          items: ore,
          // ops 15-16 release: a pinned division (the corp's industry role) wins over the fixed one.
          division: toPositiveInt(op.deposit && op.deposit.division, 0) || ORE_HANGAR_DIVISION,
          key: receiptKey,
          officeID: officeID || undefined,
          nearSystemID,
        });
        if (result.success) {
          deposit = {
            done: true,
            delivered: true,
            officeID: result.data.officeID,
            stationID: result.data.stationID,
            stationName: result.data.stationName,
            flagID: result.data.flagID,
            receiptKey,
          };

        } else if (result.ambiguous) {
          deposit = { done: false, officeID: officeID || undefined, retryAtMs: nowMs + RETRY_MS, note: result.errorMsg,
            ...(op.deposit && op.deposit.division ? { division: op.deposit.division } : {}) };
          op = { ...op, deposit };
          noteWait(op.opID, `ore deposit retry (${result.errorMsg})`, nowMs);
          return saveOp(row, op);
        } else {
          // 1.0.1 B4-1 (F5): a refusal (office lost or moved, bad division) never loses the ore. Like the ambiguous
          // branch the delivery stays pending; the pinned office is cleared so every poll retries at the corp's
          // current office, and the op stays 'returning' with a wait line that names the reason.
          // The retry time is NOT saved (B7 watchdog compares the op row; a row that changes every poll hides the wait):
          // the row is written once when the deposit becomes 'kept', then each poll only re-arms the queue.
          deposit = { done: false, note: result.errorMsg,
            ...(op.deposit && op.deposit.division ? { division: op.deposit.division } : {}) };
          noteWait(op.opID, result.errorMsg === "PLAYER_CORP_OFFICE_REQUIRED" ? "no corp office for the ore (kept, retrying)" : `ore deposit refused (${result.errorMsg}), kept, retrying`, nowMs);
          if (JSON.stringify(op.deposit) === JSON.stringify(deposit)) {
            queue.schedule(op.opID, nowMs + RETRY_MS, null);
            armTimer();
            return { success: true, data: { op: cloneValue(op), pending: true } };
          }
          op = { ...op, deposit };
          return saveOp(row, op);
        }
      }
    }
    if (op.type === "mining" && op.payoutTermsVersion === 2) {
      if (op.deposit !== deposit) {
        const saved = saveOp(row, { ...op, deposit });
        if (!saved.success) {
          queue.schedule(op.opID, nowMs + RETRY_MS, null);
          armTimer();
          return saved;
        }
        row = saved.data.row;
        op = saved.data.op;
      }
      // The hangar receipt stays available until the op has acknowledged the
      // deposited inventory. Only then may its appraisal trigger payment.
      if (!flushPaymentRows()) {
        queue.schedule(op.opID, nowMs + RETRY_MS, null);
        armTimer();
        return { success: true, data: { op, pending: true } };
      }
      const paid = settlePayment(row, op, nowMs);
      if (!paid.done) {
        noteWait(op.opID, `payment ${op.payment?.note || (paid.result?.data?.paying ? "in flight" : "not settled yet")}`, nowMs);
        return paid.result;
      }
      op = paid.op;
    }
    const report = buildReport({ ...op, deposit }, nowMs);
    // saved before the op's row goes, so a crash after it keeps the mail.
    if (onClosing) {
      try {
        onClosing(cloneValue(report), cloneValue(op));
      } catch (error) {
        if (log) log.warn(`[PlayerCorpOps] ${op.opID} closing hook failed: ${error.message}`);
      }
    }
    const rest = { ...row.ops };
    delete rest[op.opID];
    const saved = saveRow({ ...row, ops: rest, reports: [report, ...(row.reports || [])].slice(0, MAX_REPORTS) });
    if (!saved.success) {
      // The all-home row otherwise requeues immediately while processDue is still draining it.
      queue.schedule(op.opID, nowMs + RETRY_MS, null);
      armTimer();
      return saved;
    }
    queue.remove(op.opID);
    acceptedCareerDirty.delete(op.opID);
    careerAdmissionRetries.delete(op.opID);
    careerWriteWakes.delete(op.opID);
    careerAdmissionsConfirmed.delete(op.opID);
    careerAcknowledgementsUnfenced.delete(op.opID);
    careerIntentStamps.delete(op.opID);
    careerAckStamps.delete(op.opID);
    if (deposit.delivered && deposit.receiptKey && typeof home?.releaseReceipt === "function" && flushPaymentRows()) {
      home.releaseReceipt(deposit.receiptKey, op.corporationID);
    }
    // the report is saved; whoever wants it (the CEO's mail) is told once.
    let mailNote = onReport ? "failed" : "no hook";
    if (onReport) {
      try {
        onReport(cloneValue(report), cloneValue(op));
        mailNote = "sent";
      } catch (error) {
        if (log) log.warn(`[PlayerCorpOps] ${op.opID} report hook failed: ${error.message}`);
      }
    }
    for (const attendee of Object.values(op.attendees)) {
      // the attendee index and the ledger hold, every attendee.
      dropAttending(toPositiveInt(attendee.characterID, 0), op.opID, op.corporationID);
      // Combat survivors already resumed when they reached home, even if
      // their payout is still pending. Mining closes through this path.
      if (simulation && attendee.state !== "left" && !((COMBAT_TYPES.has(op.type) || op.payoutTermsVersion === 2) && attendee.state === "home")) {
        simulation.endOp(attendee.characterID, op.opID, Number(attendee.careerResumeAtMs) || Number(attendee.homeAtMs) || Number(attendee.lostAtMs) || nowMs);
      }
    }
    armTimer();
    notifySquads("onClosed", { ...op, status: "closed" });
    if (releaseWatch.has(op.opID)) releaseFinished(op, deposit, mailNote, nowMs);
    if (log) {
      const yieldText = report.combat
        ? `${report.combat.kills} kill(s), ${report.combat.bounty} ISK bounty, ${report.losses.length} lost`
        : `${report.oreM3.toFixed(0)} m3 of ore`;
      log.info(`[PlayerCorpOps] ${op.opID} closed: ${report.attendance.length} attended, ${yieldText}`);
    }
    return { success: true, data: { op: { ...op, status: "closed", closedAtMs: nowMs }, report } };
  }

  function buildReport(op, nowMs) {
    const stockAmmoUsage = COMBAT_TYPES.has(op.type) ? stockAmmoUsageOf(op) : null;
    const ore = oreList(op.ore).map((entry) => ({
      ...entry,
      name: typeName(entry.typeID) || String(entry.typeID),
      volumeM3: Math.round((Number(typeVolume(entry.typeID)) || 0) * entry.quantity),
      value: op.oreAppraisalTerms === 1 ? (op.oreAppraisal?.byType?.[entry.typeID]?.valueCents ?? 0) / 100
        : Math.round((Number(oreValue(entry.typeID)) || 0) * entry.quantity),
      ...(op.oreAppraisal?.byType?.[entry.typeID] ? { priceSources: op.oreAppraisal.byType[entry.typeID].sources } : {}),
    }));
    const attendance = Object.values(op.attendees).map((attendee) => ({
      characterID: attendee.characterID,
      name: attendee.name,
      fleetRole: attendee.fleetRole,
      shipName: attendee.shipName,
      ...(careerReleaseReady(op, attendee) ? { careerRelease: cloneValue(attendee.careerRelease) } : {}),
      minedM3: Math.round(attendee.minedM3 || 0),
      lost: attendee.state === "lost" || attendee.lost === true,
      left: attendee.state === "left",
      ...(op.payment?.termsVersion === 2 ? { activeOrdersMs: timeUnderOrders(attendee) } : {}),
      ...(op.payment?.proceedsKind === "ore_appraisal" ? { share: op.payment.memberShares[attendee.characterID] ?? 0 } : {}),
      ...(attendee.issuedAmmoUse ? { issuedAmmoSpent: { ...attendee.issuedAmmoUse.rounds } } : {}),
      ...(attendee.homeRepair?.retired ? { homeAtMs: attendee.homeAtMs, careerResumeAtMs: attendee.careerResumeAtMs,
        repairCost: attendee.homeRepair.receipt.chargedAmount } : {}),
      ...(COMBAT_TYPES.has(op.type)
        ? {
          kills: attendee.kills || 0,
          share: Number(op.payment && op.payment.memberShares && op.payment.memberShares[attendee.characterID]) || 0,
          // warped out of the fight (luFleetCore escape), and
          // whether it then left damaged.
          escapes: Number(attendee.escapes) || 0,
          leftDamaged: attendee.leftDamaged === true,
        }
        : {}),
    }));
    const losses = attendance.filter((entry) => entry.lost).map((entry) => ({
      characterID: entry.characterID,
      name: entry.name,
      shipName: entry.shipName,
      srpOwed: cashSrpForLoss(op, op.attendees[entry.characterID]),
    }));
    const startMs = Number(op.calledAtMs) || nowMs;
    return {
      opID: op.opID,
      name: op.name,
      type: op.type,
      staging: { ...op.staging, systemName: systemName(op.staging.solarSystemID) },
      calledAtMs: op.calledAtMs || null,
      runningAtMs: op.runningAtMs || null,
      returningAtMs: op.returningAtMs || null,
      closedAtMs: nowMs,
      durationMs: Math.max(0, nowMs - startMs),
      attendance,
      // Item 23: members' pilots whose own cans the op's haulers emptied.
      ...(op.contributors && Object.keys(op.contributors).length ? {
        contributors: Object.values(op.contributors).map((entry) => ({
          characterID: entry.characterID,
          name: characterName(entry.characterID) || String(entry.characterID),
          ore: oreList(entry.ore).map((line) => ({ ...line, name: typeName(line.typeID) || String(line.typeID) })),
          minedM3: Math.round(entry.minedM3 || 0),
          // Value at the op's appraisal (paid ops) or the plain ore price: his ore is the op's gross.
          value: oreList(entry.ore).reduce((sum, line) => {
            const priced = op.oreAppraisalTerms === 1 ? op.oreAppraisal?.byType?.[line.typeID] : null;
            return sum + (priced && priced.quantity > 0 ? priced.valueCents / 100 * line.quantity / priced.quantity : Number(oreValue(line.typeID)) * line.quantity || 0);
          }, 0),
        })),
      } : {}),
      ore,
      oreM3: ore.reduce((sum, entry) => sum + entry.volumeM3, 0),
      oreValue: op.oreAppraisal ? op.oreAppraisal.totalCents / 100 : ore.reduce((sum, entry) => sum + entry.value, 0),
      ...miningPaymentSummary(op),
      losses,
      repairCost: Math.round(Object.values(op.attendees).reduce((sum, attendee) =>
        sum + (Number(attendee.homeRepair?.receipt?.chargedAmount) || 0), 0) * 100) / 100,
      srpOwed: losses.reduce((sum, entry) => sum + entry.srpOwed, 0),
      deposit: op.deposit,
      chunks: op.chunks || 0,
      // how it ended, whether a player of the corp saw it stop,
      // and the ammo the fleet was short of ("ammo short: <n> loads missing").
      endWhy: op.endedWhy || null,
      watched: op.watchedAtEnd !== false, // an op closed with no record of it counts as watched: no mail
      ammoShort: Number(op.ammoShort) || 0,
      ...(stockAmmoUsage ? { stockAmmoUsage } : {}),
      ...(COMBAT_TYPES.has(op.type) ? combatSummary(op) : {}),
      // the fleet's warp-outs (luFleetCore escape).
      ...(COMBAT_TYPES.has(op.type)
        ? {
          escapes: {
            warpedOut: attendance.reduce((sum, entry) => sum + (entry.escapes || 0), 0),
            leftDamaged: attendance.filter((entry) => entry.leftDamaged).length,
          },
        }
        : {}),
    };
  }

  function cashSrpForLoss(op, attendee) {
    if (attendee.corpSuppliedHull === true || attendee.issuedHullItemID) return 0;
    const quote = () => Math.round(Number(srpAmount(op.corporationID, attendee.shipTypeID)) || 0);
    if (attendee.corpSuppliedHull === false) return quote();

    // An open legacy operation may not have saved its hull provenance.
    const key = holdRef(op.opID, attendee.characterID);
    const member = store.getMember(attendee.characterID);
    const loss = member?.lastLoss;
    if (member?.corporationID === op.corporationID && loss?.key === key &&
        loss.typeID === attendee.shipTypeID && loss.source) {
      return ["issued", "corp"].includes(loss.source) ? 0 : quote();
    }
    const claim = store.getPrograms?.(op.corporationID)?.claims?.find(row =>
      row.lossKey === key && row.characterID === attendee.characterID && row.typeID === attendee.shipTypeID);
    // A claim kept unpaid at the member's wallet cap paid nothing, as a denied one.
    return claim && claim.status !== "denied" && claim.status !== "kept" && !["issued", "corp"].includes(claim.hullSource)
      ? Math.round(Number(claim.amount) || 0) : 0;
  }

  function miningPaymentSummary(op) {
    if (op.oreAppraisalTerms !== 1) return {};
    const payment = op.payment;
    return {
      oreAppraisal: op.oreAppraisal || null,
      attendeeSharePercent: op.attendeeSharePercent ?? null,
      ...(payment?.proceedsKind === "ore_appraisal" ? { payment: {
        proceedsKind: payment.proceedsKind,
        gross: payment.total,
        operatingCosts: payment.operatingCosts,
        profit: payment.profit,
        sharePercent: payment.sharePercent,
        pilotPool: payment.pilotPool,
        memberShares: Object.fromEntries(Object.entries(payment.memberShares)),
        // Shares held at the members' wallet cap: never paid, they stay in the master wallet.
        ...(payment.heldAtCap ? { heldAtCap: { ...payment.heldAtCap } } : {}),
        membersPaid: [...payment.membersPaid],
        done: payment.done,
        note: payment.note,
      } } : {}),
    };
  }

  // The combat half of a report or a description.
  function combatSummary(op) {
    const combat = op.combat || {};
    const payment = op.payment || null;
    return {
      roe: op.roe || null,
      roeText: combatRules.describeRoe(op.roe),
      attendeeSharePercent: op.attendeeSharePercent ?? null,
      ...(op.payoutTermsVersion === 2 ? { profitShare: true } : {}),
      combat: {
        bounty: Math.round(Number(combat.bounty) || 0),
        loot: Math.round(Number(combat.loot) || 0),
        kills: combat.kills || 0,
        engagements: (combat.engagements || []).slice(-10).map((entry) => ({
          ...entry,
          systemName: entry.systemID ? systemName(entry.systemID) : null,
        })),
      },
      ...(op.target
        ? {
          target: {
            kind: op.target.kind,
            siteID: op.target.siteID || null,
            name: op.target.name,
            value: op.target.value,
            remainingValue: op.target.remainingValue,
            cleared: op.target.cleared === true,
          },
        }
        : {}),
      ...(op.route ? { route: describeRoute(op.route) } : {}),
      payment: payment
        ? {
          total: Math.round(payment.total || 0),
          corpShare: Math.round(payment.corpShare || 0),
          memberShares: Math.round(Object.values(payment.memberShares || {}).reduce((sum, amount) => sum + amount, 0)),
          // Shares held at the members' wallet cap: they stayed in the master wallet (see the top).
          ...(payment.heldAtCap ? { heldAtCap: Math.round(Object.values(payment.heldAtCap).reduce((sum, amount) => sum + amount, 0)) } : {}),
          done: payment.done === true,
          note: payment.note || null,
          ...(payment.termsVersion === 2 ? { termsVersion: 2, gross: payment.total,
            operatingCosts: payment.operatingCosts, profit: payment.profit,
            ...(payment.ammoValuation ? { ammoValuation: payment.ammoValuation } : {}),
            pilotPool: payment.pilotPool, sharePercent: payment.sharePercent } : {}),
        }
        : null,
    };
  }

  function describeRoute(route, nowMs = now()) {
    const visits = new Map((route.visits || []).map((visit) => [visit.index, visit]));
    return {
      index: route.index || 0,
      phase: route.phase,
      secondsLeft: route.phase === "dwell"
        ? Math.max(0, Math.round((Number(route.dwellUntilMs) - nowMs) / 1000))
        : route.phase === "jump" ? Math.max(0, Math.round((Number(route.legArrivesAtMs) - nowMs) / 1000)) : null,
      systems: route.systemIDs.map((systemID, index) => ({
        systemID,
        name: systemName(systemID),
        security: Math.round((Number(systemSecurity(systemID)) || 0) * 10) / 10,
        visited: visits.has(index),
        text: visits.has(index) ? visits.get(index).text || null : null,
      })),
    };
  }

  // ---- member events ----

  // A kicked member leaves its op; a lost hull on an op is recorded by the
  // squads adapter through members.recordLoss with an op key.
  function onMemberDeparted(member) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    const current = attending.get(characterID);
    if (!current) return;
    const { row, op } = findOp(current.corporationID, current.opID);
    dropAttending(characterID, current.opID, current.corporationID);
    if (!op || !op.attendees[characterID]) return;
    const next = {
      ...op,
      attendees: { ...op.attendees, [characterID]: { ...op.attendees[characterID], state: "left",
        ...(op.payoutTermsVersion === 2 ? { leftAtMs: now() } : {}),
      } },
      events: event(op, `${op.attendees[characterID].name} left the corporation`),
    };
    saveOp(row, next);
    notifySquads("onRoster", next);
  }

  function markLost(corporationID, opID, characterID) {
    const { row, op } = findOp(corporationID, opID);
    const attendee = op && op.attendees[toPositiveInt(characterID, 0)];
    if (!attendee) return refusal("PLAYER_CORP_OP_NOT_FOUND");
    let next = {
      ...op,
      attendees: { ...op.attendees, [attendee.characterID]: { ...attendee, state: "lost", lost: true, lostAtMs: now() } },
      events: event(op, `${attendee.name} lost its ${attendee.shipName}`),
    };
    // BC2(iv): a loss while its cargo is parked books the HULL only; the parked
    // goods and the trip stay (the A-side jobs and the v4 guard settle nothing
    // lost while the park answers). markLost checks the park row first.
    const park = cargo.parkOf(next, attendee.characterID);
    if (park) {
      const held = cargo.lost(next, attendee.characterID, now());
      if (held.success) next = held.op;
    }
    dropAttending(attendee.characterID, op.opID, op.corporationID);
    if (simulation) simulation.endOp(attendee.characterID, op.opID, now());
    clearLostFlightClaim(op, attendee.characterID);
    return saveOp(row, next);
  }

  // Where an attendee is, for the pilot directory: in space at staging (or on
  // its way), until it is home.
  function presenceOf(characterID) {
    const current = attending.get(toPositiveInt(characterID, 0));
    if (!current) return null;
    const { op } = findOp(current.corporationID, current.opID);
    const attendee = op && projectCareerAdmission(op).attendees[toPositiveInt(characterID, 0)];
    if (!attendee) return null;
    return {
      opID: op.opID,
      state: attendee.state,
      solarSystemID: attendee.state === "staged" ? currentSystemOf(op) : attendee.homeSystemID,
    };
  }

  function notifySquads(name, op) {
    if (!squads || typeof squads[name] !== "function") return;
    try {
      squads[name](projectCareerAdmission(findOp(op.corporationID, op.opID).op || op));
    } catch (error) {
      if (log) log.warn(`[PlayerCorpOps] squads ${name} for ${op.opID} failed: ${error.message}`);
    }
  }

  // ---- reading ----

  // The soonest an attendee on the op has to leave (its session's overtime
  // end), in seconds, or null when none has a clock. A waiting op has no time
  // limit of its own; this is the only clock the window can show.
  function waitingTimeoutOf(op, nowMs) {
    let soonest = Infinity;
    for (const attendee of Object.values(op.attendees || {})) {
      if (!ON_OP_STATES.has(attendee.state)) continue;
      const until = overtimeOf(attendee);
      if (until !== null) soonest = Math.min(soonest, until);
    }
    return Number.isFinite(soonest) ? Math.max(0, Math.round((soonest - nowMs) / 1000)) : null;
  }

  // Playtest-1 B (14 Dec): one pilot's ETA to the op's rally point (the staging system, where the CEO called
  // the op), read only from what the op and the pilot's flight already hold, never invented:
  //   { kind: arrived | travelling | returning | unknown, seconds, source, why? }
  // source "flight" = the corp flight's own journey clock (jumps, warps and the hull's speed: flights.timing,
  // else the ETA the flight reported when it was sent); "estimate" = the op's clock trip (flights off);
  // unknown carries a plain-words why. A returning pilot's seconds are the way home, not to the rally.
  function etaViewOf(op, attendee, nowMs) {
    // G10: a staged pilot only shown as travelling while the career admission waits is at the rally, not late.
    if (attendee.projectedFromState === "staged") return { kind: "arrived", seconds: 0, source: "op" };
    const state = attendee.state;
    if (state !== "travelling" && state !== "returning") {
      return ON_OP_STATES.has(state)
        ? { kind: "arrived", seconds: 0, source: "op" }
        : { kind: "unknown", seconds: null, why: "it is not on the op" };
    }
    const kind = state === "returning" ? "returning" : "travelling";
    const flights = flightsOf();
    const characterID = toPositiveInt(attendee.characterID, 0);
    // A refused rally (or home leg) shows its reason before any journey the pilot still holds (an old belt journey is not a rally).
    if (kind === "travelling" && attendee.flightRally && !attendee.rallyIssuedAtMs && attendee.rallyError) {
      const text = rallyErrorText(attendee.rallyError, attendee.rallyErrorHolder);
      return { kind: "unknown", seconds: null, reason: attendee.rallyError, why: `${text.charAt(0).toUpperCase()}${text.slice(1)}; the op keeps trying` };
    }
    // Join (2a seam): a pilot on its home/offload leg is not yet on its way to the rally: rest of that leg + the planned
    // home -> rally flight, labelled "after unloading". No price for home -> rally = unknown, never the single-leg number.
    if (kind === "travelling" && attendee.rallyStage === "home" && !attendee.rallyIssuedAtMs && !attendee.rallyError) {
      const whileHome = rallyEtaWhileHome(op, attendee, nowMs);
      if (whileHome) {
        return Number.isFinite(whileHome.seconds)
          ? { kind, seconds: whileHome.seconds, source: "flight", projected: true, afterUnloading: true,
            homeRestSeconds: whileHome.homeRestSeconds, flightSeconds: whileHome.flightSeconds }
          : { kind: "unknown", seconds: null, projected: true, afterUnloading: true, homeRestSeconds: whileHome.homeRestSeconds,
            why: "it is unloading at its station first; the flight from there to the rally has no price yet" };
      }
    }
    // Real travel only (owner 14 Dec): the pilot's own flight journey clock (jumps, warps, hull speed).
    if (flights && typeof flights.get === "function" && typeof flights.timing === "function") {
      try {
        const mover = flights.get(characterID);
        const mine = mover && mover.missionJourney && (kind === "returning" || String(mover.opID) === String(op.opID)) ? mover.missionJourney : null;
        // timing() has no arrived check: an arrived journey still answers a leg estimate. Arrived is arrived.
        if (mine && kind === "travelling" && mine.status === "arrived") return { kind: "arrived", seconds: 0, source: "flight" };
        // A returning pilot's clock is only the journey home; a rally journey kept by a pending release is not.
        const timing = mine && (kind === "travelling" || mine.status === "returning") ? flights.timing(characterID) : null;
        const etaMs = timing && timing.etaMs != null ? Number(timing.etaMs) : NaN;
        if (Number.isFinite(etaMs) && etaMs >= 0) {
          // timing() counts the whole current leg: take off the part of it already flown (journey legStartedAtMs).
          const journey = mover.missionJourney;
          const flown = journey.stage === "travel" && Number(journey.legStartedAtMs) > 0
            ? Math.max(0, Math.min(Number(journey.legDurationMs) || 0, nowMs - Number(journey.legStartedAtMs))) : 0;
          return { kind, seconds: Math.round(Math.max(0, etaMs - flown) / 1000), source: "flight" };
        }
      } catch (_error) { /* fall through */ }
    }
    if (state === "returning") {
      return { kind: "unknown", seconds: null, why: "its flight home has no travel time to read" };
    }
    if (attendee.flightRally && !attendee.rallyIssuedAtMs) {
      const leaveIn = Math.max(0, Math.round(((Number(attendee.rallyAtMs) || nowMs) - nowMs) / 1000));
      // G4: price the planned route now (path + the hull's own leg estimates), shown as a projection "after unloading".
      let planned = null;
      try {
        const rally = attendee.rallyDestination || rallyDestination(op);
        planned = rally && flights && typeof flights.plannedTiming === "function"
          ? flights.plannedTiming(characterID, rally) : null;
      } catch (_error) { planned = null; }
      const flightMs = planned && Number(planned.etaMs) >= 0 ? Number(planned.etaMs) : NaN;
      if (Number.isFinite(flightMs)) {
        return { kind, seconds: leaveIn + Math.round(flightMs / 1000), source: "flight", projected: true, afterUnloading: true,
          leavesInSeconds: leaveIn, flightSeconds: Math.round(flightMs / 1000) };
      }
      return leaveIn > 0
        ? { kind: "unknown", seconds: null, leavesInSeconds: leaveIn, why: "it is finishing its current work first, then flies to the rally" }
        : { kind: "unknown", seconds: null, why: "its flight is being ordered (no route or arrival time yet)" };
    }
    if (attendee.flightRally && Number(attendee.etaAtMs) > 0) {
      // The ETA the flight gave when sent (its own travel calculation). Past due and not arrived = late.
      return Number(attendee.etaAtMs) > nowMs
        ? { kind, seconds: Math.round((Number(attendee.etaAtMs) - nowMs) / 1000), source: "flight" }
        : { kind: "unknown", seconds: null, why: "its flight has not arrived yet (late or re-routed); the op keeps checking" };
    }
    if (!attendee.flightRally) {
      return { kind: "unknown", seconds: null, why: "corp flights are off, so there is no real travel to read (the op only keeps a clock)" };
    }
    return { kind: "unknown", seconds: null, why: "its flight has no arrival time yet" };
  }

  // The card row is one line, the status clipped at its end on a small window: the presence text is short (<= 40
  // characters, so it always fits) and is drawn FIRST; a long reason is cut with "..." instead of dropped mid-word.
  const PRESENCE_MAX = 40;
  const presenceText = (text) => (text.length > PRESENCE_MAX ? `${text.slice(0, PRESENCE_MAX - 3)}...` : text);
  function cardPresenceOf(op, attendee, liveError) {
    const characterID = toPositiveInt(attendee.characterID, 0);
    const state = attendee.state;
    if (attendee.stuckLeftAtMs) {
      const why = attendee.rallyError === "PLAYER_CORP_RALLY_FLIGHT_LATE" ? "flight did not arrive" : rallyErrorText(attendee.rallyError, attendee.rallyErrorHolder);
      return { kind: "virtual", text: presenceText(`Left op: ${why}`) };
    }
    if (!ON_OP_STATES.has(state) && state !== "returning") return { kind: "none", text: "" };
    try {
      if (squads && typeof squads.holds === "function" && squads.holds(characterID)) return { kind: "physical", text: "In space (on grid)" };
      const flights = flightsOf();
      const mover = flights && typeof flights.get === "function" ? flights.get(characterID) : null;
      if (mover && mover.materialized === true) return { kind: "physical", text: "In space (flying)" };
    } catch (_error) { /* a card line never fails the op view */ }
    let why;
    if (state === "travelling" || state === "returning") why = "ship on its way";
    else if (liveError) why = liveError;
    else if (op.type === "mining" && !(op.staging && op.staging.beltID) && waitsForOrder(op)) why = "no belt ordered yet";
    else why = "not placed on grid yet";
    return { kind: "virtual", text: presenceText(`Virtual: ${why}`) };
  }

  function describeOp(op, nowMs, ceoSystemID = 0) {
    op = projectCareerAdmission(op);
    const liveError = squads && typeof squads.describe === "function" ? ((squads.describe(op) || {}).error || null) : null;
    const attendees = Object.values(op.attendees || {}).map((attendee) => ({
      characterID: attendee.characterID,
      name: attendee.name,
      fleetRole: attendee.fleetRole,
      slot: attendee.slot,
      squadID: attendee.squadID,
      shipName: attendee.shipName,
      shipTypeID: attendee.shipTypeID,
      state: attendee.state,
      careerHoldPending: attendee.careerHoldPending === true,
      arrivesInSeconds: attendee.state === "travelling" ? Math.max(0, Math.round((attendee.arrivesAtMs - nowMs) / 1000)) : null,
      eta: etaViewOf(op, attendee, nowMs),
      presence: cardPresenceOf(op, attendee, liveError),
      homeInSeconds: attendee.state === "returning" ? Math.max(0, Math.round((attendee.returnArrivesAtMs - nowMs) / 1000)) : null,
      trip: liveTrip(attendee),
      minedM3: Math.round(attendee.minedM3 || 0),
      kills: attendee.kills || 0,
      escapes: Number(attendee.escapes) || 0,
      leftDamaged: attendee.leftDamaged === true,
    }));
    const live = squads && typeof squads.describe === "function" ? squads.describe(op) : null;
    return {
      opID: op.opID,
      serial: op.serial,
      name: op.name,
      careerAdmission: op.careerAdmission || null,
      type: op.type,
      status: op.status,
      // Playtest-1 B: whether the CEO sits in the staging system (null when the caller did not say where the CEO is).
      ceoAtStaging: ceoSystemID ? ceoSystemID === toPositiveInt(op.staging.solarSystemID, 0) : null,
      staging: {
        solarSystemID: op.staging.solarSystemID,
        systemName: systemName(op.staging.solarSystemID),
        beltID: op.staging.beltID || null,
        // A called mining op waiting for its order: the belts the window's
        // "Send the squad" picker offers (the same list the map's right-click
        // shows). It waits at the staging system until one is picked.
        ...(waitsForOrder(op)
          ? {
            belts: (belts(op.staging.solarSystemID) || [])
              .map((belt) => ({
                id: toPositiveInt(belt && (belt.itemID ?? belt.beltID), 0),
                name: String((belt && (belt.itemName || belt.itemID)) || ""),
              }))
              .filter((belt) => belt.id > 0),
            // Playtest-2 item 8: belts and ore anomalies here and in nearby systems.
            sites: reachableSites(op, ceoSystemID),
          }
          : {}),
      },
      slots: Object.entries(op.slots).map(([slot, size]) => ({
        slot,
        label: SLOT_LABELS[slot] || slot,
        size,
        used: attendees.filter((entry) => entry.slot === slot && entry.state !== "left").length,
      })),
      jumpRange: op.jumpRange,
      ...((op.status === "draft" || op.status === "scheduled") && profitShareRequired(op)
        ? { requiresPilotProfitShare: true } : {}),
      scheduledInSeconds: op.status === "scheduled" ? Math.max(0, Math.round((op.scheduledForMs - nowMs) / 1000)) : null,
      calledAtMs: op.calledAtMs || null,
      runningSeconds: op.runningAtMs ? Math.max(0, Math.round((nowMs - op.runningAtMs) / 1000)) : null,
      // The window's countdown to the next ore: mining settles in CHUNK_MS chunks.
      // Nothing counts down while the squad waits for the CEO's order.
      recallPending: recallPendingOf(op, nowMs),
      // Item 26c: why a returning op still waits (home repair refused), so the window never shows a silent 'Returning'.
      returnWait: op.status === "returning"
        ? (Object.values(op.attendees || {}).find((entry) => entry.state === "returning" && entry.homeRepair && !entry.homeRepair.retired && entry.homeRepair.waitReason) || {}).homeRepair?.waitReason || null
        : null,
      // Item 26: everybody is home and only the settlement (pay, ore deposit) remains: the window says so, not 'Returning'.
      homeSettling: op.status === "returning" && !Object.values(op.attendees || {}).some((entry) => entry.state === "returning"),
      nextChunkSeconds: op.status === "running" && op.type === "mining" && !waitsForOrder(op)
        ? Math.max(0, Math.round(
          ((Number(op.chunkedThroughMs) || Number(op.runningAtMs) || nowMs) + CHUNK_MS - nowMs) / 1000,
        ))
        : null,
      // A called mining op with no go order yet: the window says it waits for
      // the CEO. waitingTimeoutSeconds is the soonest an attendee's session
      // overtime ends (null: no clock); the op itself has no time limit.
      waitingForOrder: waitsForOrder(op),
      waitingTimeoutSeconds: waitsForOrder(op) ? waitingTimeoutOf(op, nowMs) : null,
      // Why members did not answer the call (the window's "stayed home" list).
      ...(CALLED_STATUSES.has(op.status)
        ? {
          refusedAtCall: (op.refusedAtCall || []).map((entry) => ({ ...entry })),
          refusedCallTotal: Number(op.refusedCallTotal) || (op.refusedAtCall || []).length,
        }
        : {}),
      attendees,
      squads: Object.values(op.squads || {}).map((squad) => ({
        squadID: squad.squadID,
        label: squad.label,
        slot: squad.slot,
        order: squad.order,
        members: attendees.filter((entry) => entry.squadID === squad.squadID && entry.state !== "left").map((entry) => entry.characterID),
      })),
      ore: oreList(op.ore).map((entry) => ({ ...entry, name: typeName(entry.typeID) || String(entry.typeID) })),
      oreM3: Math.round(Object.values(op.attendees || {}).reduce((sum, entry) => sum + (entry.minedM3 || 0), 0)),
      // Item 87 lane D1: only on an op that has one, so the window shows the
      // control on every called op until the CEO issues it.
      ...(op.emergencyDraft ? { emergencyDraft: emergency.describe(op) } : {}),
      live,
      events: (op.events || []).slice(-8),
      currentSystemID: currentSystemOf(op),
      holdLimit: holdLimitOf(op, nowMs),
      ammoShort: Number(op.ammoShort) || 0,
      ...miningPaymentSummary(op),
      ...(COMBAT_TYPES.has(op.type) ? { ...combatSummary(op), formation: FORMATIONS.includes(op.formation) ? op.formation : "doctrine" } : {}),
      ...(COMBAT_TYPES.has(op.type) ? { escape: escapeOf(op) } : {}),
    };
  }

  // a hold op's limit for the window and the commands: null on
  // any other op; secondsLeft counts running time once the op runs.
  function holdLimitOf(op, nowMs) {
    const minutes = holdLimitMinutes(op);
    if (!minutes) return null;
    return {
      minutes,
      secondsLeft: op.status === "running" && op.runningAtMs
        ? Math.max(0, Math.round((holdDeadlineMs(adoptHold(op, nowMs)) - nowMs) / 1000))
        : null,
    };
  }

  function describe(request = {}) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const corporation = corporationID ? getCorporationRecord(corporationID) : null;
    if (!corporation || corporation.isNPC) return refusal("PLAYER_CORP_REQUIRED");
    const row = readRow(corporationID);
    const nowMs = now();
    const open = Object.values(row.ops)
      .filter((op) => OPEN_STATUSES.has(op.status))
      .sort((left, right) => left.serial - right.serial);
    return {
      success: true,
      data: {
        corporationID,
        isCEO: toPositiveInt(corporation.ceoID, 0) === toPositiveInt(request.characterID, 0),
        live: Boolean(squads),
        ops: open.map((op) => ({
          ...describeOp(op, nowMs, toPositiveInt(request.ceoSystemID, 0)),
          ...(op.status === "draft" || op.status === "scheduled" ? { preview: previewOf(op, nowMs) } : {}),
        })),
        reports: (row.reports || []).slice(0, 10),
        limits: {
          maxOpen: MAX_OPEN_OPS,
          openUsed: open.filter(usesOpSlot).length,
          maxSlot: MAX_SLOT,
          maxJumpRange: MAX_JUMP_RANGE,
          holdLimitMinutes: { default: defaultHoldLimitMinutes(), min: HOLD_LIMIT_MIN_MINUTES, max: HOLD_LIMIT_MAX_MINUTES },
        },
      },
    };
  }

  function previewOf(op, nowMs) {
    const { accepted, refused, offline } = eligibility(op, nowMs);
    // the squad against its site, so the CEO sees it before the call (issue
    // 516). Only before the call, and only with someone to call, as callNow
    // checks it: once called, accepted holds the reinforcements alone.
    const precall = (op.status === "draft" || op.status === "scheduled") && accepted.length > 0;
    const strength = precall && op.type === "fleet" && op.target && op.target.kind !== "hold"
      ? squadCheck(accepted.map(strengthEntry), op.target)
      : null;
    return {
      ...(strength && strength.rated ? { strength } : {}),
      attending: accepted.map((entry) => ({ characterID: entry.characterID, name: entry.name, fleetRole: entry.fleetRole, slot: entry.slot, jumps: entry.jumpsNow, inSystem: entry.jumpsNow === 0 })),
      refused: refusedList(refused, offline, 20),
      refusedTotal: refused.length + (offline.length ? 1 : 0),
    };
  }

  function getOp(corporationID, opID) {
    const { op } = findOp(corporationID, opID);
    return op ? projectCareerAdmission(op) : null;
  }

  // The open op a member attends, for the squads adapter and the roster.
  function opOf(characterID) {
    const current = attending.get(toPositiveInt(characterID, 0));
    return current ? { ...current } : null;
  }

  // Ops whose staging is the given system and that are called: what the
  // squads adapter materializes for an observer there.
  function calledOpsIn(solarSystemID) {
    const out = [];
    const seen = new Set();
    for (const current of attending.values()) {
      if (seen.has(current.opID)) continue;
      seen.add(current.opID);
      const { op } = findOp(current.corporationID, current.opID);
      if (op && CALLED_STATUSES.has(op.status) && currentSystemOf(op) === toPositiveInt(solarSystemID, 0)) out.push(projectCareerAdmission(op));
    }
    return out;
  }

  // Every called op (rallying, running or returning), read by ID through the
  // attendee index: what the squads adapter polls.
  function listCalledOps() {
    const out = [];
    const seen = new Set();
    for (const current of attending.values()) {
      if (seen.has(current.opID)) continue;
      seen.add(current.opID);
      const { op } = findOp(current.corporationID, current.opID);
      if (op && CALLED_STATUSES.has(op.status)) out.push(projectCareerAdmission(op));
    }
    return out;
  }

  // Item 23: ore custody recovered after a restart for a member pilot's own can. Once per
  // receipt key (kept in the op row, in the same save as the credit), so a replay is a no-op.
  // F4: in an ore-appraisal (paid) op the gross is the sum of the appraised lines and must match op.ore
  // exactly (miningGrossCents), so a member pilot's ore enters op.ore only together with its appraisal:
  // { appraisal } to save with it, {} when nothing needs one, { pending } while the quote is out.
  // His ore is the op's gross; the pilot pool still goes to the attendees by time under orders, so he
  // is listed with its value in the report but gets no member share (design: contributor ore is op ore).
  function appraiseContributorOre(op, byCharacter, tag) {
    if (op.oreAppraisalTerms !== 1) return {};
    let given = {};
    for (const [id, entry] of Object.entries(byCharacter || {})) {
      if (!op.attendees[id] && entry && entry.contributor === true && Array.isArray(entry.ore)) given = addOre(given, entry.ore);
    }
    const lines = oreList(given).map(({ typeID, quantity }) => ({ typeID, quantity })).sort((a, b) => a.typeID - b.typeID);
    if (!lines.length) return {};
    if (op.pendingMiningChunk) return { pending: "PLAYER_CORP_MINING_CYCLE_PENDING" };
    const fingerprint = "contributor:" + tag;
    const quote = queueOreAppraisal(op, fingerprint, lines);
    if (!quote) return { pending: "PLAYER_CORP_ORE_APPRAISAL_PENDING" };
    const appraisal = applyOreAppraisal(op, quote);
    if (!appraisal) return { pending: "PLAYER_CORP_ORE_APPRAISAL_INVALID" };
    return { appraisal, fingerprint };
  }

  // R1: his ore that came off the hauler holds at stand-down in a paid op: appraised, then credited.
  function flushContributorHold(row, op) {
    const byCharacter = op.contributorHold;
    const tag = "live:hold:" + op.opID + ":" + JSON.stringify(Object.entries(byCharacter).map(([id, e]) => [id, oreList(addOre({}, e.ore || []))]));
    const priced = appraiseContributorOre(op, byCharacter, tag);
    if (priced.pending) return { result: refusal(priced.pending) };
    const { contributorHold, ...rest } = absorbLive(op, { byCharacter });
    const next = priced.appraisal ? { ...rest, oreAppraisal: priced.appraisal } : rest;
    const saved = saveOp(row, next);
    if (!saved || saved.success !== true) return { result: saved || refusal("PLAYER_CORP_OP_SAVE_FAILED") };
    if (priced.fingerprint && miningQuotes.get(op.opID)?.fingerprint === priced.fingerprint) miningQuotes.delete(op.opID);
    return { op: next };
  }

  function recoverForeignCanReceipts(corporationID, opID, nowMs, credit) {
    if (!deps.recoverForeignCans) return null;
    try {
      return deps.recoverForeignCans(corporationID, opID, nowMs, credit);
    } catch (error) {
      if (log) log.warn(`[PlayerCorpOps] ${opID} foreign can recovery failed: ${error.message}`);
      return null;
    }
  }

  // R5: at op close a receipt the op cannot take yet (the quote is still out) goes back to his hangar, never waits
  // for the next boot sweep. A credit that failed for any other reason stays open (it may already be saved).
  // Returns the recovery result: `pending` counts the receipts that stayed open on a durability fence.
  function returnForeignReceiptsAtClose(op, nowMs) {
    return recoverForeignCanReceipts(op.corporationID, op.opID, nowMs, (receipt) => {
      const outcome = creditContributorReceipt(receipt);
      if (outcome && outcome.success !== true && outcome.pending === true &&
          (outcome.errorMsg === "PLAYER_CORP_ORE_APPRAISAL_PENDING" || outcome.errorMsg === "PLAYER_CORP_ORE_APPRAISAL_INVALID")) {
        return { success: false, terminal: true, errorMsg: "OP_CLOSING_NO_QUOTE" };
      }
      return outcome;
    });
  }

  function creditContributorReceipt(receipt) {
    const { row, op } = findOp(receipt.corporationID, receipt.opID);
    if (!op || !CALLED_STATUSES.has(op.status)) return { success: false, terminal: true, errorMsg: "PLAYER_CORP_OP_NOT_FOUND" };
    if (op.contributorReceipts && op.contributorReceipts[receipt.key]) return { success: true, duplicate: true };
    const ore = (receipt.lines || []).map((line) => ({ typeID: line.typeID, quantity: line.units }));
    const byCharacter = { [receipt.characterID]: { ore, contributor: true } };
    const priced = appraiseContributorOre(op, byCharacter, String(receipt.key));
    if (priced.pending) return { success: false, pending: true, errorMsg: priced.pending };
    // R5: his pickup (the custody receipt and the can's emptying in the items table) is on disk BEFORE the credit,
    // so a crash after the credit's flush can never leave his can full on disk with the op already credited.
    if (typeof deps.fenceForeignOre === "function") {
      let fenced = false;
      try { fenced = deps.fenceForeignOre() === true; } catch (error) { if (log) log.warn(`[PlayerCorpOps] ${op.opID} receipt ${receipt.key} fence failed: ${error.message}`); }
      if (!fenced) return { success: false, pending: true, errorMsg: "PLAYER_CORP_ORE_PICKUP_FENCE_PENDING" };
    }
    const credited = absorbLive(op, { byCharacter });
    if (priced.appraisal) credited.oreAppraisal = priced.appraisal;
    const kept = Object.entries({ ...(op.contributorReceipts || {}), [receipt.key]: 1 }).slice(-256);
    const saved = saveOp(row, { ...credited, contributorReceipts: Object.fromEntries(kept) });
    if (saved && saved.success === true && priced.fingerprint && miningQuotes.get(op.opID)?.fingerprint === priced.fingerprint) miningQuotes.delete(op.opID);
    if (!(saved && saved.success === true)) return { success: false, pending: true, errorMsg: saved && saved.errorMsg };
    // R4: the receipt is closed by the caller only after this credit is on disk.
    if (!flushPaymentRows()) return { success: false, pending: true, errorMsg: "PLAYER_CORP_ORE_DELIVERY_SAVE_PENDING" };
    return { success: true };
  }

  // Ore the squads delivered on grid: { [characterID]: { ore: [...] } }.
  function creditLiveOre(corporationID, opID, byCharacter) {
    const { row, op } = findOp(corporationID, opID);
    if (!op || !CALLED_STATUSES.has(op.status)) return refusal("PLAYER_CORP_OP_NOT_FOUND");
    const tag = "live:" + opID + ":" + JSON.stringify(Object.entries(byCharacter || {}).filter(([, e]) => e && e.contributor === true).map(([id, e]) => [id, oreList(addOre({}, e.ore || []))]));
    const priced = appraiseContributorOre(op, byCharacter, tag);
    if (priced.pending) return { success: false, pending: true, errorMsg: priced.pending };
    const credited = absorbLive(op, { byCharacter });
    const saved = saveOp(row, priced.appraisal ? { ...credited, oreAppraisal: priced.appraisal } : credited);
    if (saved && saved.success === true && priced.fingerprint && miningQuotes.get(op.opID)?.fingerprint === priced.fingerprint) miningQuotes.delete(op.opID);
    return saved;
  }

  // Accept a private, custody-owned delivery exactly once. The receipt and
  // the participant's totals travel in the same Corp operation row.
  function completeMiningObservationHandoff(corporationID, opID, atMs) {
    const { row, op } = findOp(corporationID, opID);
    if (op?.type !== "mining" || !CALLED_STATUSES.has(op.status) || !Number.isSafeInteger(atMs) || atMs <= 0) {
      return refusal("PLAYER_CORP_MINING_HANDOFF_WRONG_OWNER");
    }
    if (op.status === "running" && atMs > (Number(op.chunkedThroughMs) || 0)) {
      const saved = saveOp(row, { ...op, chunkedThroughMs: atMs });
      if (!saved.success) return saved;
    }
    if (!flushPaymentRows()) return { success: false, pending: true };
    return { success: true, durable: true };
  }

  function queueOreAppraisal(op, fingerprint, lines) {
    let existing = miningQuotes.get(op.opID);
    if (existing?.fingerprint === fingerprint && existing.value) return existing.value;
    // R2: a resolved quote of a live batch that has since grown can never be consumed: it must not hold the slot.
    if (existing && existing.value && existing.volatile && existing.fingerprint !== fingerprint) {
      miningQuotes.delete(op.opID);
      existing = null;
    }
    if (existing && existing.retryAtMs > now()) return null;
    if (!quoteMiningOre) return null;
    const request = { fingerprint, retryAtMs: Infinity, volatile: fingerprint.startsWith("contributor:live:") };
    miningQuotes.set(op.opID, request);
    void Promise.resolve().then(() => quoteMiningOre(op, lines)).then(quoted => {
      if (miningQuotes.get(op.opID) !== request) return;
      if (!Array.isArray(quoted) || quoted.length !== lines.length) throw new Error("ore quote unavailable");
      const value = quoted.map((row, index) => {
        const expected = lines[index];
        const valueCents = cents(row.unitPrice * row.quantity);
        if (row.typeID !== expected.typeID || row.quantity !== expected.quantity || !Number.isFinite(row.unitPrice) ||
            row.unitPrice <= 0 || valueCents === null || !["bid", "history", "catalog"].includes(row.source)) {
          throw new Error("ore quote did not match the accepted units");
        }
        const fallback = row.fallback;
        if (fallback && (row.source !== "bid" || !["history", "catalog"].includes(fallback.source) ||
            !Number.isSafeInteger(fallback.covered) || fallback.covered <= 0 || fallback.covered >= row.quantity)) {
          throw new Error("invalid ore quote fallback");
        }
        return { ...expected, valueCents, source: row.source, ...(fallback ? { fallback } : {}) };
      });
      request.value = value;
      request.retryAtMs = Infinity;
      if (!stopped) {
        queue.schedule(op.opID, now(), null);
        armTimer();
      }
    }).catch(error => {
      if (miningQuotes.get(op.opID) !== request) return;
      request.retryAtMs = now() + RETRY_MS;
      if (log) log.warn(`[PlayerCorpOps] ${op.opID} ore appraisal pending: ${error.message}`);
      if (!stopped) {
        queue.schedule(op.opID, request.retryAtMs, null);
        armTimer();
      }
    });
    return null;
  }

  function applyOreAppraisal(op, quote) {
    const byType = { ...(op.oreAppraisal?.byType || {}) };
    let totalCents = op.oreAppraisal?.totalCents ?? 0;
    for (const line of quote) {
      const previous = byType[line.typeID] || { quantity: 0, valueCents: 0, sources: {} };
      const sources = { ...previous.sources };
      const fallbackUnits = line.fallback?.covered || 0;
      sources[line.source] = (sources[line.source] || 0) + line.quantity - fallbackUnits;
      if (line.fallback) sources[line.fallback.source] = (sources[line.fallback.source] || 0) + fallbackUnits;
      const quantity = previous.quantity + line.quantity;
      const valueCents = previous.valueCents + line.valueCents;
      totalCents += line.valueCents;
      if (![quantity, valueCents, totalCents, ...Object.values(sources)].every(Number.isSafeInteger)) return null;
      byType[line.typeID] = { quantity, valueCents, sources };
    }
    return { totalCents, byType };
  }

  function creditMiningDelivery(delivery) {
    const owner = delivery?.corpOp;
    const validID = id => Number.isSafeInteger(id) && id > 0;
    if (!owner || !validID(owner.corporationID) || !validID(owner.characterID) || !validID(owner.issuedHullItemID) ||
        typeof owner.opID !== "string" || !owner.opID.startsWith(owner.corporationID + "-") ||
        typeof delivery.manifestID !== "string" || !/^[0-9A-Za-z][0-9A-Za-z_:-]{1,150}$/.test(delivery.manifestID) ||
        !Array.isArray(delivery.lines) || delivery.lines.length === 0 || delivery.lines.length > 256 ||
        typeof store.flushWallets !== "function") return refusal("PLAYER_CORP_ORE_DELIVERY_INVALID");
    const lines = delivery.lines.map(line => ({ typeID: line?.typeID, quantity: line?.units }));
    if (!lines.every(line => validID(line.typeID) && validID(line.quantity))) return refusal("PLAYER_CORP_ORE_DELIVERY_INVALID");
    lines.sort((a, b) => a.typeID - b.typeID);
    if (lines.some((line, index) => index > 0 && line.typeID === lines[index - 1].typeID)) {
      return refusal("PLAYER_CORP_ORE_DELIVERY_INVALID");
    }
    const { row, op } = findOp(owner.corporationID, owner.opID);
    const attendee = op?.attendees[owner.characterID];
    if (op?.type !== "mining" || !CALLED_STATUSES.has(op.status) || attendee?.issuedHullItemID !== owner.issuedHullItemID) {
      return refusal("PLAYER_CORP_ORE_DELIVERY_WRONG_OWNER");
    }
    const resumeAtMs = delivery.observationResumeAtMs;
    if (resumeAtMs !== undefined && (!validID(resumeAtMs) || delivery.trigger !== "paid_mining_cold_handoff")) {
      return refusal("PLAYER_CORP_ORE_DELIVERY_INVALID");
    }
    const fingerprint = createHash("sha256").update(JSON.stringify([
      owner.corporationID, owner.opID, owner.characterID, owner.issuedHullItemID, lines,
      ...(resumeAtMs === undefined ? [] : [resumeAtMs]),
    ])).digest("hex");
    const receiptID = delivery.manifestID;
    const receipts = op.miningDeliveryCredits || {};
    const prior = Object.hasOwn(receipts, receiptID) ? receipts[receiptID] : null;
    if (prior && prior !== fingerprint) return refusal("PLAYER_CORP_ORE_DELIVERY_CONFLICT");
    if (!prior) {
      if (Object.keys(receipts).length >= MINING_RECEIPT_CAP) return refusal("PLAYER_CORP_ORE_DELIVERY_CAPACITY");
      let appraisal;
      if (op.oreAppraisalTerms === 1) {
        if (op.pendingMiningChunk) return { success: false, pending: true, errorMsg: "PLAYER_CORP_MINING_CYCLE_PENDING" };
        const quote = queueOreAppraisal(op, fingerprint, lines);
        if (!quote) return { success: false, pending: true, errorMsg: "PLAYER_CORP_ORE_APPRAISAL_PENDING" };
        appraisal = applyOreAppraisal(op, quote);
        if (!appraisal) return refusal("PLAYER_CORP_ORE_APPRAISAL_INVALID");
      }
      const credited = absorbLive(op, { byCharacter: { [owner.characterID]: { ore: lines } } });
      if (appraisal) credited.oreAppraisal = appraisal;
      if (op.status === "running" && resumeAtMs > (Number(op.chunkedThroughMs) || 0)) {
        credited.chunkedThroughMs = resumeAtMs;
      }
      const saved = saveOp(row, { ...credited, miningDeliveryCredits: { ...receipts, [receiptID]: fingerprint } });
      if (!saved.success) return saved;
      if (miningQuotes.get(op.opID)?.fingerprint === fingerprint) miningQuotes.delete(op.opID);
    }
    if (!flushPaymentRows()) return { success: false, pending: true, errorMsg: "PLAYER_CORP_ORE_DELIVERY_SAVE_PENDING" };
    return { success: true, durable: true, duplicate: Boolean(prior), data: { receiptID, fingerprint } };
  }

  // ---- ops 15-16 one-time release ----
  const sumOre = (list) => list.reduce((total, entry) => total + entry.quantity, 0);
  const oreText = (list) => list.map((entry) => `${entry.typeID} x${entry.quantity}`).join(", ") || "none";

  function releaseResult(opID, state, note) {
    const watch = releaseWatch.get(opID);
    releaseRun.results.set(opID, { state, note: note || "", expected: watch ? watch.expectedTotal : 0, deposited: watch ? watch.depositedTotal || 0 : 0 });
    settleRelease();
  }

  // One summary once every requested id has a terminal answer; the request file is only retired when all went well.
  function settleRelease() {
    if (releaseRun.settled || !releaseRun.ids.length) return;
    const results = releaseRun.ids.map((id) => ({ opID: id, ...(releaseRun.results.get(id) || { state: "open" }) }));
    if (results.some((entry) => entry.state === "open")) return;
    releaseRun.settled = true;
    const expected = results.reduce((total, entry) => total + (entry.state === "finished" ? entry.expected : 0), 0);
    const deposited = results.reduce((total, entry) => total + (entry.state === "finished" ? entry.deposited : 0), 0);
    // Less ore deposited than expected = ore lost. More only means deliveries settled after the close; it is not a loss.
    const mismatch = deposited < expected;
    const text = results.map((entry) => `${entry.opID} ${entry.state === "finished" ? "FINISHED" : entry.state === "absent" ? "ABSENT (already finished)" : `HELD: ${entry.note || entry.state}`}`).join(", ");
    if (log) {
      log.info(`[PlayerCorpOps] release summary: ${text}; ore expected ${expected} = deposited ${deposited}`);
      if (mismatch) log.warn(`[PlayerCorpOps] release summary: ORE MISMATCH expected ${expected}, deposited ${deposited}`);
    }
    const ok = !mismatch && results.every((entry) => entry.state === "finished" || entry.state === "absent");
    if (typeof releaseRun.onSettled === "function") {
      try { releaseRun.onSettled({ ok, expected, deposited, results }); } catch (error) { if (log) log.warn(`[PlayerCorpOps] release settle hook failed: ${error.message}`); }
    }
  }

  function expireReleaseWatch(opID, nowMs) {
    const watch = releaseWatch.get(opID);
    if (!watch || nowMs - watch.startedMs < RELEASE_WATCH_MS) return;
    if (!findOp(corpIDOf(opID), opID).op) return;
    // A close that never settled keeps its watch (and the freeze): the op must not finish ahead of its hold ore.
    if (watch.closePending) { if (watch.expiredLogged) return; watch.expiredLogged = true; } else releaseWatch.delete(opID);
    const reason = waitLog.get(opID)?.reason || "unknown";
    if (log) log.warn(`[PlayerCorpOps] release ${opID} HELD after ${Math.round((nowMs - watch.startedMs) / 60000)} min: still open, last wait: ${reason}`);
    releaseRun.results.set(opID, { state: "held", note: `still open, waits on ${reason}`, expected: watch.expectedTotal, deposited: 0 });
    settleRelease();
  }

  function releaseFinished(op, deposit, mailNote, nowMs) {
    const watch = releaseWatch.get(op.opID);
    if (!watch) return;
    releaseWatch.delete(op.opID);
    const ore = oreList(op.ore);
    const total = sumOre(ore);
    const attendees = Object.values(op.attendees || {});
    const homeCount = attendees.filter((entry) => entry.state === "home" || entry.state === "left").length;
    const payment = op.payment ? (op.payment.done ? "done" : `held: ${op.payment.note || "pending"}`) : "none";
    const where = deposit.delivered
      ? `office ${deposit.officeID} station ${deposit.stationID} division ${watch.division || ORE_HANGAR_DIVISION} flag ${deposit.flagID} receipt ${deposit.receiptKey}`
      : `NOT DELIVERED (${deposit.note || "no deposit"})`;
    watch.depositedTotal = deposit.delivered ? total : 0;
    if (log) {
      log.info(`[PlayerCorpOps] release ${op.opID} FINISHED: ore ${oreText(ore)} total ${total} -> ${where}; payment ${payment}; members home ${homeCount}/${attendees.length}; CEO mail ${mailNote}`);
    }
    releaseRun.results.set(op.opID, { state: deposit.delivered || total === 0 ? "finished" : "held", note: deposit.delivered ? "" : `ore not delivered: ${deposit.note || "no deposit"}`,
      expected: watch.expectedTotal, deposited: watch.depositedTotal });
    settleRelease();
  }

  // One run of the paid-mining close for a released op. Idempotent: closed slots stay closed, a saved delivery is settled again,
  // holds that still have rows are delivered. 'pending' (credit in flight) keeps the op frozen in advanceOp until it settles, so the
  // op can never finish ahead of a hold whose ore was not credited yet; a hard refusal blocks it the same way (fail safe, HELD).
  function runReleaseClose(corporationID, opID, nowMs, watch) {
    const info = (text) => { if (log) log.info(`[PlayerCorpOps] release ${opID}: ${text}`); };
    let closed;
    try {
      closed = deps.closePaidMining(corporationID, opID, nowMs, creditMiningDelivery,
        RELEASE_CUSTODY_CREDIT_ALLOWLIST.includes(opID) ? { custodyExcess: "credit" } : {});
    } catch (error) {
      closed = { success: false, errorMsg: `CLOSE_THREW_${error.message}` };
    }
    for (const slot of (closed && closed.closed) || []) {
      info(`closed paid slot of ${slot.characterID} (hull ${slot.issuedHullID}, module ${slot.issuedModuleID}, system ${slot.systemID}, target ${slot.targetID}); no ore granted, no rock debited`);
    }
    for (const hold of (closed && closed.holds) || []) {
      const lines = (hold.rows || []).filter((entry) => entry.quantity > 0);
      watch.retainedTotal += sumOre(lines);
      if (lines.length) info(`retained hull ore of ${hold.characterID} credited once: ${oreText(lines)}`);
    }
    if (closed && closed.success) {
      const current = findOp(corporationID, opID);
      if (!current.op) return;
      const observed = sumOre(oreList(current.op.ore));
      watch.closePending = false;
      watch.blocked = false;
      priorClosed.add(opID); // the general close of advanceOpStep need not repeat what the release just did this boot
      watch.expectedTotal = observed;
      const accounted = watch.oreBeforeTotal + watch.retainedTotal;
      info(`paid-mining close done; op ore ${observed} (before ${watch.oreBeforeTotal} + hull ore ${watch.retainedTotal}${observed === accounted ? "" : `; ${observed - accounted} more came from deliveries restored this boot or settled while in flight`})`);
      const result = releaseRun.results.get(opID);
      if (result) result.expected = observed;
      return;
    }
    if (closed && closed.pending === true) {
      watch.closePending = true;
      watch.lastError = closed.errorMsg;
      noteWait(opID, `paid-mining close in flight (${closed.errorMsg})`, nowMs);
      return;
    }
    watch.closePending = true;
    watch.blocked = true;
    watch.lastError = closed?.errorMsg || "unknown";
    if (log) log.warn(`[PlayerCorpOps] release ${opID} HELD: paid-mining close refused (${watch.lastError}); the op stays frozen so no hold ore is left behind`);
    releaseRun.results.set(opID, { state: "held", note: `paid-mining close refused: ${watch.lastError}`, expected: 0, deposited: 0 });
    settleRelease();
  }

  // The one-time release of corp ops 98000001-15 and -16 (a returning mining op stuck behind a prior-boot paid slot).
  // Allowlist only; idempotent (a finished op is 'absent'); runs between prepare() and resume(). Never touches payout math.
  function releaseStuckOps(ids, options = {}) {
    const nowMs = now();
    const wanted = [...new Set((Array.isArray(ids) && ids.length ? ids : RELEASE_ALLOWLIST).map(String))];
    releaseRun.ids = wanted;
    releaseRun.results = new Map();
    releaseRun.settled = false;
    releaseRun.onSettled = options.onSettled || null;
    const info = (text) => { if (log) log.info(`[PlayerCorpOps] release ${text}`); };
    const warn = (text) => { if (log) log.warn(`[PlayerCorpOps] release ${text}`); };
    for (const opID of wanted) {
      if (!RELEASE_ALLOWLIST.includes(opID)) {
        warn(`${opID} refused: not on the one-time allowlist`);
        releaseResult(opID, "refused", "not on the allowlist");
        continue;
      }
      const corporationID = corpIDOf(opID);
      const { row, op } = findOp(corporationID, opID);
      if (!op) {
        info(`${opID}: absent (already finished)`);
        releaseResult(opID, "absent");
        continue;
      }
      if (op.type !== "mining" || !CALLED_STATUSES.has(op.status)) {
        warn(`${opID} refused: ${op.type} op in status ${op.status}`);
        releaseResult(opID, "refused", `${op.type} op in status ${op.status}`);
        continue;
      }
      if (typeof deps.closePaidMining !== "function") {
        warn(`${opID} refused: no paid-mining close hook on this server`);
        releaseResult(opID, "refused", "no close hook");
        continue;
      }
      const oreBefore = oreList(op.ore);
      info(`${opID} BEFORE: status ${op.status}, ore ${oreText(oreBefore)} total ${sumOre(oreBefore)}, deposit ${JSON.stringify(op.deposit || null)}, ` +
        `payment ${op.payment ? (op.payment.done ? "done" : "open") : "none"}, attendees ` + Object.values(op.attendees || {}).map((entry) =>
          `${entry.characterID}:${entry.state}${entry.homeRepair ? " homeRepair" : ""}${entry.returnFlightReleased ? " flightReleased" : ""}`).join(", "));
      // Where the ore goes: the HQ office (no nearSystemID), the corp's industry division - only when nothing was dropped or pinned yet.
      let pin = null;
      if (!op.deposit) {
        const dropped = typeof home?.readDropState === "function" ? home.readDropState(corporationID, `pco:${opID}:ore`) : { record: null, unreadable: false };
        if (dropped.unreadable) {
          warn(`${opID} HELD: the ore drop record cannot be read`);
          releaseResult(opID, "held", "drop record unreadable");
          continue;
        }
        if (dropped.record) {
          warn(`${opID}: ore was already dropped at office ${dropped.record.officeID} station ${dropped.record.stationID}; it is never moved`);
        } else {
          const hq = typeof home?.officeFor === "function" ? home.officeFor(corporationID) : null;
          const officeID = toPositiveInt(hq && hq.officeID, 0);
          if (!officeID) {
            warn(`${opID} HELD: the corp has no HQ office to take the ore`);
            releaseResult(opID, "held", "no HQ office");
            continue;
          }
          const division = toPositiveInt(typeof deps.industryDivision === "function" ? deps.industryDivision(corporationID) : 0, 0) || ORE_HANGAR_DIVISION;
          pin = { officeID, division, stationID: toPositiveInt(hq.stationID, 0) };
        }
      } else {
        info(`${opID}: deposit record kept as it is (${JSON.stringify(op.deposit)})`);
      }
      const current0 = findOp(corporationID, opID);
      // The pin and the watch come BEFORE the close: a close that answers 'pending' (the appraisal quote of the
      // credit is asynchronous) must never leave the op to finish at the nearest office.
      let next = current0.op;
      if (pin) next = { ...next, deposit: { done: false, officeID: pin.officeID, division: pin.division } };
      const attendees = { ...next.attendees };
      for (const [id, attendee] of Object.entries(attendees)) {
        if (attendee.state === "returning" && attendee.returnFlightReleased && attendee.returnFlightHome) {
          attendees[id] = { ...attendee, returnHomeWaits: RELEASE_HOME_MAX_WAITS - 1, returnArrivesAtMs: Math.min(Number(attendee.returnArrivesAtMs) || nowMs, nowMs) };
        }
      }
      next = { ...next, attendees };
      const saved = saveOp(current0.row, next);
      if (!saved.success) {
        warn(`${opID} HELD: the op could not be saved (${saved.errorMsg})`);
        releaseResult(opID, "held", `save refused: ${saved.errorMsg}`);
        continue;
      }
      if (pin) info(`${opID}: ore deposit pinned to HQ office ${pin.officeID}${pin.stationID ? ` (station ${pin.stationID})` : ""}, division ${pin.division}`);
      const watch = { startedMs: nowMs, expectedTotal: null, oreBeforeTotal: sumOre(oreBefore), retainedTotal: 0, closePending: true, blocked: false,
        division: pin ? pin.division : toPositiveInt(next.deposit?.division, 0) };
      releaseWatch.set(opID, watch);
      releaseRun.results.set(opID, { state: "open", expected: 0, deposited: 0 });
      runReleaseClose(corporationID, opID, nowMs, watch);
      if (releaseWatch.has(opID)) {
        queue.schedule(opID, nowMs, null);
        armTimer();
        info(`${opID}: released; ${watch.closePending ? "paid-mining close in flight" : `ore expected ${watch.expectedTotal}`}; advancing now`);
      }
    }
    settleRelease();
    return { success: true, data: { results: wanted.map((opID) => ({ opID, ...(releaseRun.results.get(opID) || { state: "open" }) })) } };
  }

  // ---- lifecycle ----

  // One read of every corp's ops row: rebuilds the attendee index and the
  // queue. Arrivals and calls overdue after downtime run on the first pass.
  function prepare() {
    stopped = true;
    let open = 0;
    for (const row of store.listOps()) {
      for (const op of Object.values(row.ops || {})) {
        if (!OPEN_STATUSES.has(op.status)) continue;
        open += 1;
        index(op, true);
        schedule(op);
      }
    }
    return { success: true, data: { open, attending: attending.size } };
  }

  function resume() {
    stopped = false;
    if (deps.sweepForeignCans) {
      try {
        deps.sweepForeignCans((corporationID, opID) => Boolean(findOp(corporationID, opID).op));
      } catch (error) {
        if (log) log.warn(`[PlayerCorpOps] foreign can receipt sweep failed: ${error.message}`);
      }
    }
    // R5: a receipt a restart caught is credited (or closed) now, not on the op's next advance.
    if (deps.recoverForeignCans) {
      for (const row of store.listOps()) {
        for (const op of Object.values(row.ops || {})) {
          if (op.type === "mining" && CALLED_STATUSES.has(op.status)) recoverForeignCanReceipts(op.corporationID, op.opID, now(), creditContributorReceipt);
        }
      }
    }
    const head = queue.peek();
    if (head && head.dueAtMs <= now()) processDue(now());
    else armTimer();
    return { success: true };
  }

  // A restart can catch a drop between its keyed move and the op-row save
  // (park state "dropping"): the keyed move replays as a duplicate and the row
  // lands, so the goods are never parked twice or orphaned (BC2 v/vi, R5).
  function retryCargoDrops() {
    let retried = 0;
    for (const row of store.listOps()) {
      for (const op of Object.values(row.ops || {})) {
        for (const [key, park] of Object.entries(op.cargoParks || {})) {
          if (!park || park.state !== "dropping") continue;
          try {
            cargo.onDocked(op, toPositiveInt(key, 0), {}, now());
            retried += 1;
          } catch (error) {
            if (log) log.warn(`[PlayerCorpOps] ${op.opID} cargo drop retry failed: ${error.message}`);
          }
        }
      }
    }
    return retried;
  }

  function start() {
    const prepared = prepare();
    retryCargoDrops();
    resume();
    return prepared;
  }

  function stop() {
    miningQuotes.clear();
    acceptedCareerDirty.clear();
    careerAdmissionRetries.clear();
    careerWriteWakes.clear();
    careerAdmissionsConfirmed.clear();
    careerAcknowledgementsUnfenced.clear();
    for (const [id, stamp] of careerIntentStamps) if (stamp.fence.isDurable() === true) careerIntentStamps.delete(id);
    for (const [id, stamp] of careerAckStamps) if (stamp.fence.isDurable() === true) careerAckStamps.delete(id);
    stopped = true;
    nativeLossCleanups.clear();
    if (timer) clearTimer(timer);
    timer = null;
    timerDueAtMs = Infinity;
    queue.clear();
  }

  // the members the open ops hold, for the ledger's reconcile.
  function activeHolds(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const out = [];
    for (const [characterID, current] of attending) {
      if (current.corporationID !== corpID) continue;
      out.push({ memberID: characterID, kind: "op", ref: holdRef(current.opID, characterID), label: "Fleet op" });
    }
    return out;
  }
  if (ledger && typeof ledger.registerSource === "function") ledger.registerSource("ops", activeHolds, ["op"]);

  function setSquads(adapter) {
    squads = adapter || null;
  }

  return Object.freeze({
    acceptedCareerHold,
    acceptedCareerRelease,
    advanceOp,
    callOp,
    calledOpsIn,
    closeOp,
    create,
    creditLiveCombat,
    creditLiveOre,
    completeMiningObservationHandoff,
    creditMiningDelivery,
    creditContributorReceipt,
    currentSystemOf: (op) => currentSystemOf(op),
    describe,
    emergencyDraft,
    emergencyDocked,
    rallyEtaWhileHome,
    fleetOrder,
    eligibility: (corporationID, opID) => {
      const { op } = findOp(corporationID, opID);
      return op ? previewOf(op, now()) : null;
    },
    activeHolds,
    getOp,
    // R4: the flights' readers (miner/haul/duty) ask whether a flight claim is of an open op; never edits.
    claimState,
    joinSquad,
    listCalledOps,
    markLost,
    markLostLive,
    moveOp,
    onMemberDeparted,
    opOf,
    orderSquad,
    presenceOf,
    prepare,
    resume,
    releaseStuckOps,
    processDue,
    recall,
    siteExpired,
    reinforce,
    scheduleOp,
    sendHome,
    sendHomeFromGrid,
    noteEscape,
    setEscape,
    setCombatRules,
    setFleetRole,
    setLimit,
    setRoamLength,
    setSlots,
    setSquads,
    setTarget,
    shipOrder,
    start,
    stop,
    targetsIn,
  });
}

module.exports = {
  repairStationFor,
  CHUNK_MS,
  COMBAT_TYPES,
  DEFAULT_ATTENDEE_SHARE_PERCENT,
  DEFAULT_SLOTS,
  FORMATIONS,
  MAX_MEMBERS_PER_ORDER,
  ROAM_DWELL_MS,
  FLEET_ROLES,
  FLEET_ROLE_BY_CAREER,
  JUMP_MS,
  OP_STATUSES,
  OP_TYPES,
  SLOTS_BY_TYPE,
  SQUAD_ORDERS,
  UNDOCK_MS,
  WARP_MS,
  OVERTIME_CAPS_MS,
  LATE_JOIN_BATCH_MS,
  RELEASE_ALLOWLIST,
  createOps,
};
